/*
 * Riverbend — Original Tames GBA starter game.
 * Cozy village lantern lighting adventure with rotating rounds, SRAM persistence & PSG audio.
 * Controls: D-pad Move, A Light/Interact, B Sprint, L/R Time of day,
 *           Start Next round / HUD, Select Return to crossroads.
 */
#include <stdint.h>

#define REG_DISPCNT    (*(volatile uint16_t *)0x04000000)
#define REG_VCOUNT     (*(volatile uint16_t *)0x04000006)
#define REG_KEYINPUT   (*(volatile uint16_t *)0x04000130)
#define REG_WAITCNT    (*(volatile uint16_t *)0x04000204)
#define REG_DMA3SAD    (*(volatile uint32_t *)0x040000D4)
#define REG_DMA3DAD    (*(volatile uint32_t *)0x040000D8)
#define REG_DMA3CNT    (*(volatile uint32_t *)0x040000DC)

#define REG_SOUNDCNT_L (*(volatile uint16_t *)0x04000080)
#define REG_SOUNDCNT_H (*(volatile uint16_t *)0x04000082)
#define REG_SOUNDCNT_X (*(volatile uint16_t *)0x04000084)
#define REG_SOUND1CNT_L (*(volatile uint16_t *)0x04000060)
#define REG_SOUND1CNT_H (*(volatile uint16_t *)0x04000062)
#define REG_SOUND1CNT_X (*(volatile uint16_t *)0x04000064)

#define PAL_RAM  ((volatile uint16_t *)0x05000000)
#define VRAM_P0  ((volatile uint32_t *)0x06000000)
#define VRAM_P1  ((volatile uint32_t *)0x0600A000)
#define SRAM     ((volatile uint8_t  *)0x0E000000)
#define FB       ((uint8_t *)0x02000000)
#define BG_CACHE ((uint8_t *)0x02010000)

#define W 240
#define H 160

#define KEY_A      (1u << 0)
#define KEY_B      (1u << 1)
#define KEY_SELECT (1u << 2)
#define KEY_START  (1u << 3)
#define KEY_RIGHT  (1u << 4)
#define KEY_LEFT   (1u << 5)
#define KEY_UP     (1u << 6)
#define KEY_DOWN   (1u << 7)
#define KEY_R      (1u << 8)
#define KEY_L      (1u << 9)

static inline uint16_t rgb15(int r, int g, int b) {
    if (r < 0) r = 0;
    if (r > 31) r = 31;
    if (g < 0) g = 0;
    if (g > 31) g = 31;
    if (b < 0) b = 0;
    if (b > 31) b = 31;
    return (uint16_t)((r) | (g << 5) | (b << 10));
}

enum {
    C_INK = 0,
    C_GRASS, C_GRASS_HI, C_GRASS_LO, C_LEAF, C_DEEP,
    C_SAND, C_DIRT, C_LIGHT, C_WOOD, C_WOOD_HI,
    C_WALL, C_ROOF, C_ROOF_HI, C_ROOF_DK, C_GLASS, C_GLASS_HI,
    C_SEA, C_TEAL, C_FOAM, C_ROCK, C_ROCK_HI,
    C_HAT, C_HAT_HI, C_SKIN, C_BLUE, C_BLUE_HI,
    C_GOLD, C_CREAM, C_FLOWER_R, C_FLOWER_Y, C_UI_BG, C_UI_MINT,
    C_GLOW1, C_GLOW2, C_POST_OFF, C_HUD_LINE,
    C_COUNT
};

static const uint8_t base_pal[C_COUNT][3] = {
    { 3,  6,  9}, {18, 27, 13}, {23, 29, 14}, {14, 24, 12}, {10, 21, 12}, { 4, 11, 11},
    {31, 28, 20}, {29, 23, 14}, {31, 30, 24}, {17,  9,  8}, {27, 19, 11},
    {31, 29, 22}, {29, 11,  9}, {31, 19, 12}, {19,  6,  8}, { 7, 14, 18}, {17, 28, 25},
    { 4, 18, 23}, { 8, 26, 24}, {28, 31, 29}, { 9, 13, 17}, {18, 22, 22},
    {28,  9,  7}, {31, 22, 10}, {31, 27, 19}, { 6, 13, 21}, {12, 24, 25},
    {31, 24, 10}, {31, 30, 26}, {31, 13, 11}, {31, 26, 10}, { 2,  4,  6}, {17, 29, 25},
    {31, 27, 14}, {29, 18,  8}, {11, 13, 16}, { 6,  9, 12}
};

static uint32_t rng_state = 33712u;
static inline uint32_t rnd(uint32_t n) {
    rng_state = rng_state * 1664525u + 1013904223u;
    uint32_t v = rng_state >> 8;
    while (v >= (n << 16)) v -= (n << 16);
    while (v >= (n << 8)) v -= (n << 8);
    while (v >= (n << 4)) v -= (n << 4);
    while (v >= n) v -= n;
    return v;
}

static inline void px(uint8_t *buf, int x, int y, uint8_t c) {
    if ((unsigned)x < W && (unsigned)y < H) buf[y * W + x] = c;
}

static void fill_rect(uint8_t *buf, int x, int y, int w, int h, uint8_t c) {
    if (x < 0) { w += x; x = 0; }
    if (y < 0) { h += y; y = 0; }
    if (x + w > W) w = W - x;
    if (y + h > H) h = H - y;
    if (w <= 0 || h <= 0) return;
    for (int j = 0; j < h; j++) {
        uint8_t *row = buf + (y + j) * W + x;
        for (int i = 0; i < w; i++) row[i] = c;
    }
}

static void fill_circle(uint8_t *buf, int cx, int cy, int rx, int ry, uint8_t c) {
    for (int dy = -ry; dy <= ry; dy++) {
        int y = cy + dy;
        if ((unsigned)y >= H) continue;
        for (int dx = -rx; dx <= rx; dx++) {
            if (dx * dx * ry * ry + dy * dy * rx * rx <= rx * rx * ry * ry)
                px(buf, cx + dx, y, c);
        }
    }
}

/* Crisp 3x5 bitmap font */
static const uint16_t font3x5[41] = {
    /* 0-9 */
    0x7B6F, 0x2C97, 0x73E7, 0x73CF, 0x5BC9, 0x79CF, 0x79EF, 0x7249, 0x7BEF, 0x7BCF,
    /* A-Z */
    0x2BED, 0x6B56, 0x7927, 0x6B6E, 0x79E7, 0x79E4, 0x796F, 0x5BED, 0x7497, 0x124E,
    0x5BAD, 0x4927, 0x5FFD, 0x6B6D, 0x7B6F, 0x7BE4, 0x7B7B, 0x7BAD, 0x79CF, 0x7492,
    0x5B6F, 0x5B5A, 0x5BFE, 0x5AAD, 0x5A92, 0x72A7,
    /* / : ! - + */
    0x12A4, 0x0404, 0x2492, 0x01C0, 0x05D0
};

static int glyph_idx(char ch) {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'A' && ch <= 'Z') return 10 + (ch - 'A');
    if (ch >= 'a' && ch <= 'z') return 10 + (ch - 'a');
    if (ch == '/') return 36;
    if (ch == ':') return 37;
    if (ch == '!') return 38;
    if (ch == '-') return 39;
    if (ch == '+') return 40;
    return -1;
}

static void draw_text_s(uint8_t *buf, int x, int y, const char *s, uint8_t c, int scale) {
    while (*s) {
        int gi = glyph_idx(*s++);
        if (gi >= 0) {
            uint16_t bits = font3x5[gi];
            for (int row = 0; row < 5; row++) {
                for (int col = 0; col < 3; col++) {
                    if (bits & (1u << (14 - (row * 3 + col))))
                        fill_rect(buf, x + col * scale, y + row * scale, scale, scale, c);
                }
            }
        }
        x += 4 * scale;
    }
}

static void draw_text(uint8_t *buf, int x, int y, const char *s, uint8_t c) {
    draw_text_s(buf, x, y, s, c, 1);
}

/* Supports full 5-digit unsigned values (0..99999) without division */
static void draw_num_s(uint8_t *buf, int x, int y, uint32_t val, uint8_t c, int scale) {
    char tmp[8];
    int n = 0;
    if (val > 99999u) val = 99999u;
    if (val == 0) {
        tmp[n++] = '0';
    } else {
        static const uint32_t pow10[5] = {10000, 1000, 100, 10, 1};
        int started = 0;
        for (int p = 0; p < 5; p++) {
            int d = 0;
            while (val >= pow10[p]) { val -= pow10[p]; d++; }
            if (d || started || p == 4) { tmp[n++] = (char)('0' + d); started = 1; }
        }
    }
    tmp[n] = 0;
    draw_text_s(buf, x, y, tmp, c, scale);
}

static void draw_tree(uint8_t *buf, int x, int y) {
    fill_circle(buf, x, y + 1, 11, 3, C_GRASS_LO);
    fill_rect(buf, x - 3, y - 9, 7, 10, C_WOOD);
    fill_rect(buf, x - 2, y - 8, 2, 8, C_WOOD_HI);
    fill_circle(buf, x, y - 16, 12, 9, C_DEEP);
    fill_circle(buf, x - 5, y - 13, 8, 6, C_DEEP);
    fill_circle(buf, x + 5, y - 13, 8, 6, C_DEEP);
    fill_circle(buf, x, y - 17, 10, 7, C_LEAF);
    fill_circle(buf, x - 4, y - 15, 6, 5, C_LEAF);
    fill_circle(buf, x + 4, y - 15, 6, 5, C_LEAF);
    fill_circle(buf, x - 2, y - 20, 6, 4, C_GRASS);
    fill_rect(buf, x - 4, y - 22, 4, 2, C_GRASS_HI);
}

static void draw_fence(uint8_t *buf, int x, int y, int posts) {
    fill_rect(buf, x, y - 4, posts * 10 + 4, 5, C_WOOD);
    fill_rect(buf, x, y - 3, posts * 10 + 4, 2, C_WOOD_HI);
    for (int i = 0; i <= posts; i++) {
        int px0 = x + i * 10;
        fill_rect(buf, px0, y - 7, 4, 10, C_WOOD);
        fill_rect(buf, px0 + 1, y - 6, 2, 8, C_WOOD_HI);
        fill_rect(buf, px0 + 1, y - 6, 2, 1, C_LIGHT);
    }
}

static int river_bank_x(int y) {
    int wobble = ((y * 7) & 31) < 16 ? ((y * 7) & 15) : 16 - ((y * 7) & 15);
    int drift = y > 98 ? (y - 98) >> 2 : 0;
    return 172 + (wobble >> 2) - drift;
}

static void build_village_bg(void) {
    rng_state = 33712u;
    fill_rect(BG_CACHE, 0, 0, W, H, C_GRASS);
    for (int i = 0; i < 420; i++) {
        int x = (int)rnd(172), y = (int)rnd(H);
        px(BG_CACHE, x, y, (i & 3) == 0 ? C_GRASS_HI : C_GRASS_LO);
        if ((i & 7) == 0) px(BG_CACHE, x + 1, y + 1, C_LEAF);
    }
    for (int y = 66; y < 104; y++) {
        int cx = 64 + ((y > 76) ? ((y - 76) >> 2) : 0);
        fill_rect(BG_CACHE, cx - 10, y, 20, 1, C_SAND);
        px(BG_CACHE, cx - 11, y, C_DIRT);
        px(BG_CACHE, cx + 10, y, C_DIRT);
    }
    for (int x = 58; x < 174; x++) {
        fill_rect(BG_CACHE, x, 86, 1, 18, C_SAND);
        px(BG_CACHE, x, 85, C_DIRT);
        px(BG_CACHE, x, 104, C_DIRT);
    }
    for (int y = 96; y < 156; y++) {
        int cx = 112 - ((y - 96) >> 2);
        fill_rect(BG_CACHE, cx - 10, y, 20, 1, C_SAND);
        px(BG_CACHE, cx - 11, y, C_DIRT);
        px(BG_CACHE, cx + 10, y, C_DIRT);
    }
    fill_rect(BG_CACHE, 202, 74, 32, 66, C_GRASS);
    fill_rect(BG_CACHE, 206, 86, 24, 48, C_SAND);
    for (int i = 0; i < 160; i++) {
        int x = 50 + (int)rnd(120), y = 70 + (int)rnd(85);
        if (BG_CACHE[y * W + x] == C_SAND) px(BG_CACHE, x, y, (i & 1) ? C_LIGHT : C_DIRT);
    }
    for (int y = 0; y < H; y++) {
        int bx = river_bank_x(y);
        int rx = (y >= 72 && y <= 142) ? 204 : W;
        for (int x = bx - 2; x < rx; x++) {
            int d = x - bx;
            uint8_t c = d < 0 ? C_LEAF : d < 2 ? C_WOOD : d < 4 ? C_WOOD_HI :
                        d < 7 ? C_FOAM : d < 14 ? C_TEAL : C_SEA;
            px(BG_CACHE, x, y, c);
        }
        if (rx < W) {
            px(BG_CACHE, rx, y, C_WOOD_HI);
            px(BG_CACHE, rx + 1, y, C_WOOD);
            px(BG_CACHE, rx + 2, y, C_LEAF);
        }
    }
    fill_rect(BG_CACHE, 168, 0, 72, 26, C_ROCK);
    fill_rect(BG_CACHE, 168, 0, 72, 10, C_LEAF);
    fill_rect(BG_CACHE, 168, 0, 72, 6, C_GRASS);
    fill_rect(BG_CACHE, 184, 0, 32, 34, C_TEAL);
    fill_circle(BG_CACHE, 200, 35, 22, 5, C_FOAM);

    fill_rect(BG_CACHE, 166, 84, 44, 22, C_INK);
    fill_rect(BG_CACHE, 167, 86, 42, 18, C_WOOD_HI);
    for (int x = 168; x < 208; x += 6) {
        fill_rect(BG_CACHE, x, 86, 1, 18, C_WOOD);
        fill_rect(BG_CACHE, x + 1, 86, 1, 18, C_LIGHT);
    }
    fill_rect(BG_CACHE, 166, 84, 44, 3, C_WOOD);
    fill_rect(BG_CACHE, 166, 103, 44, 3, C_WOOD);

    /* Riverside Inn */
    fill_rect(BG_CACHE, 24, 34, 76, 39, C_INK);
    fill_rect(BG_CACHE, 26, 36, 72, 35, C_WALL);
    fill_rect(BG_CACHE, 26, 65, 72, 6, C_DIRT);
    fill_rect(BG_CACHE, 26, 46, 72, 3, C_WOOD);
    fill_rect(BG_CACHE, 26, 46, 4, 25, C_WOOD);
    fill_rect(BG_CACHE, 46, 46, 4, 25, C_WOOD);
    fill_rect(BG_CACHE, 74, 46, 4, 25, C_WOOD);
    fill_rect(BG_CACHE, 94, 46, 4, 25, C_WOOD);
    for (int wx = 32; wx <= 80; wx += 48) {
        fill_rect(BG_CACHE, wx, 52, 11, 11, C_WOOD);
        fill_rect(BG_CACHE, wx + 1, 53, 9, 9, C_GLASS);
        fill_rect(BG_CACHE, wx + 1, 57, 9, 5, C_GLASS_HI);
        fill_rect(BG_CACHE, wx + 5, 53, 1, 9, C_GOLD);
        fill_rect(BG_CACHE, wx + 1, 57, 9, 1, C_GOLD);
    }
    fill_rect(BG_CACHE, 54, 51, 16, 20, C_WOOD);
    fill_rect(BG_CACHE, 56, 53, 12, 18, C_GLASS);
    fill_rect(BG_CACHE, 58, 55, 8, 6, C_GLASS_HI);
    fill_rect(BG_CACHE, 65, 62, 2, 2, C_GOLD);
    for (int i = 0; i < 24; i++) {
        int s = 18 + ((23 - i) >> 1);
        int e = 106 - ((23 - i) >> 1);
        int y = 16 + i;
        fill_rect(BG_CACHE, s, y, e - s, 1, (i == 0 || i == 23) ? C_INK : (i % 5 == 0) ? C_ROOF_DK : (i % 5 == 1) ? C_ROOF_HI : C_ROOF);
    }
    fill_rect(BG_CACHE, 79, 10, 10, 14, C_WOOD);
    fill_rect(BG_CACHE, 78, 8, 12, 4, C_ROOF_HI);
    fill_circle(BG_CACHE, 62, 29, 7, 7, C_WOOD);
    fill_circle(BG_CACHE, 62, 29, 5, 5, C_GLASS_HI);
    fill_rect(BG_CACHE, 62, 24, 1, 11, C_GOLD);
    fill_rect(BG_CACHE, 57, 29, 11, 1, C_GOLD);

    draw_tree(BG_CACHE, 10, 26);
    draw_tree(BG_CACHE, 136, 30);
    draw_tree(BG_CACHE, 156, 46);
    draw_tree(BG_CACHE, 12, 74);
    draw_tree(BG_CACHE, 14, 124);
    draw_tree(BG_CACHE, 36, 148);
    draw_tree(BG_CACHE, 148, 148);
    draw_fence(BG_CACHE, 104, 48, 3);
    draw_fence(BG_CACHE, 114, 128, 3);
    draw_fence(BG_CACHE, 6, 98, 3);

    static const uint8_t fx[10] = {108, 116, 124, 34, 42, 48, 134, 142, 212, 224};
    static const uint8_t fy[10] = { 54,  58,  52, 108, 114, 106, 114, 118,  80, 126};
    for (int i = 0; i < 10; i++) {
        uint8_t petal = (i & 1) ? C_FLOWER_R : C_CREAM;
        px(BG_CACHE, fx[i], fy[i] - 1, petal);
        px(BG_CACHE, fx[i], fy[i] + 1, petal);
        px(BG_CACHE, fx[i] - 1, fy[i], petal);
        px(BG_CACHE, fx[i] + 1, fy[i], petal);
        px(BG_CACHE, fx[i], fy[i], C_FLOWER_Y);
    }

    fill_rect(BG_CACHE, 139, 71, 4, 12, C_WOOD);
    fill_rect(BG_CACHE, 132, 65, 18, 10, C_INK);
    fill_rect(BG_CACHE, 133, 66, 16, 8, C_WOOD_HI);
    fill_rect(BG_CACHE, 135, 69, 10, 2, C_WOOD);
}

/* Three rotating village lantern arrangements across rounds */
typedef struct { int16_t x, y; } Lantern;

static const Lantern layouts[3][5] = {
    /* Round 1, 4, 7... Classic village */
    { { 82, 78}, {122, 66}, {158, 80}, {220, 96}, { 76, 138} },
    /* Round 2, 5, 8... Riverside trail */
    { { 44, 86}, {114, 62}, {156, 124}, {218, 124}, { 96, 146} },
    /* Round 3, 6, 9... Beacon sequence (pulsing order bonus) */
    { { 62, 82}, {152, 68}, {218, 88}, {132, 114}, { 56, 136} }
};

typedef struct {
    uint32_t magic;
    int16_t px, py;
    uint8_t dir;
    uint8_t lit_mask;
    uint8_t round;
    uint8_t time_mode;
    uint32_t score;
    uint16_t checksum;
    uint16_t pad;
} SaveData;

static int16_t player_x = 112, player_y = 94;
static uint8_t player_dir = 0;
static uint8_t lit_mask = 0;
static uint8_t round_num = 1;
static uint8_t time_mode = 0;
static uint32_t score = 0;
static uint8_t show_hud = 1;
static uint16_t walk_ticks = 0;
static uint16_t frame_num = 0;
static uint8_t sparkle_timer = 0;
static uint8_t bonus_popup = 0;
static int16_t sparkle_x = 0, sparkle_y = 0;
static uint8_t celebrate_timer = 0;
static uint8_t intro_hint_timer = 180;
static uint8_t page_flip = 0;

static int layout_index(void) {
    int r = (round_num > 0 ? round_num - 1 : 0);
    while (r >= 3) r -= 3;
    return r;
}

/* In sequence rounds (layout 2), find the next lowest unlit lantern index */
static int next_target_lantern(void) {
    if (layout_index() != 2) return -1;
    for (int i = 0; i < 5; i++) {
        if (!(lit_mask & (1u << i))) return i;
    }
    return -1;
}

static uint16_t calc_sum(const SaveData *d) {
    uint32_t s = 0x5A3Cu;
    s += (uint32_t)(uint16_t)d->px * 3u + (uint32_t)(uint16_t)d->py * 7u;
    s += d->dir + ((uint32_t)d->lit_mask << 3) + ((uint32_t)d->round << 5) + ((uint32_t)d->time_mode << 9);
    s ^= d->score + (d->score >> 16);
    return (uint16_t)(s & 0xFFFFu);
}

static void save_sram(void) {
    SaveData d;
    d.magic = 0x32425652u; /* 'RVB2' */
    d.px = player_x;
    d.py = player_y;
    d.dir = player_dir;
    d.lit_mask = lit_mask;
    d.round = round_num;
    d.time_mode = time_mode;
    d.score = score;
    d.checksum = calc_sum(&d);
    d.pad = 0;
    const uint8_t *src = (const uint8_t *)&d;
    for (unsigned i = 0; i < sizeof(SaveData); i++) SRAM[i] = src[i];
}

static void load_sram(void) {
    SaveData d;
    uint8_t *dst = (uint8_t *)&d;
    for (unsigned i = 0; i < sizeof(SaveData); i++) dst[i] = SRAM[i];
    if (d.magic == 0x32425652u && d.checksum == calc_sum(&d) &&
        d.px >= 16 && d.px <= 228 && d.py >= 40 && d.py <= 152 &&
        d.time_mode < 3 && d.round >= 1) {
        player_x = d.px;
        player_y = d.py;
        player_dir = d.dir & 3;
        lit_mask = d.lit_mask & 31;
        round_num = d.round;
        time_mode = d.time_mode;
        score = d.score;
        /* Fix softlock: restore completed-round celebration cleanly on cold reload */
        celebrate_timer = (lit_mask == 31) ? 1 : 0;
        intro_hint_timer = 0;
    } else {
        save_sram();
    }
}

static void init_sound(void) {
    REG_SOUNDCNT_X = 0x0080;
    REG_SOUNDCNT_L = 0x1177;
    REG_SOUNDCNT_H = 0x0002;
}

static void play_chime(uint16_t rate) {
    REG_SOUND1CNT_L = 0x0000;
    REG_SOUND1CNT_H = 0xC280;
    REG_SOUND1CNT_X = (uint16_t)(0x8000u | (rate & 0x07FFu));
}

static void apply_palette(uint8_t mode) {
    for (int i = 0; i < C_COUNT; i++) {
        int r = base_pal[i][0], g = base_pal[i][1], b = base_pal[i][2];
        int keep = (i == C_GOLD || i == C_CREAM || i == C_UI_BG || i == C_UI_MINT ||
                    i == C_GLOW1 || i == C_GLOW2 || i == C_HUD_LINE);
        if (!keep) {
            if (mode == 1) { r += 3; g -= 1; b = (b * 3) >> 2; }
            else if (mode == 2) { r = (r * 9) >> 4; g = (g * 10) >> 4; b = ((b * 13) >> 4) + 3; }
        }
        PAL_RAM[i] = rgb15(r, g, b);
    }
}

static int blocked(int x, int y) {
    if (x < 16 || x > 228 || y < 44 || y > 152) return 1;
    if (x >= 20 && x <= 104 && y >= 28 && y <= 74) return 1;
    int bx = river_bank_x(y);
    if (x > bx - 2 && x < 205 && (y < 86 || y > 103)) return 1;
    if (x >= 205 && (y < 76 || y > 136)) return 1;
    return 0;
}

static void draw_lantern(int x, int y, int lit, int near, int beacon) {
    if (lit) {
        int pulse = (frame_num >> 3) & 1;
        fill_circle(FB, x, y - 9, 7 + pulse, 6 + pulse, C_GLOW2);
        fill_circle(FB, x, y - 9, 4 + pulse, 4, C_GLOW1);
    } else if (beacon) {
        int pulse = (frame_num >> 3) & 1;
        fill_circle(FB, x, y - 9, 6 + pulse, 5 + pulse, C_UI_MINT);
    }
    fill_rect(FB, x - 1, y - 8, 3, 10, C_WOOD);
    fill_rect(FB, x - 3, y - 12, 7, 6, C_INK);
    fill_rect(FB, x - 2, y - 11, 5, 4, lit ? C_GOLD : beacon ? C_CREAM : C_POST_OFF);
    if (lit) px(FB, x, y - 10, C_CREAM);
    fill_rect(FB, x - 4, y - 13, 9, 2, C_ROOF_DK);
    if (!lit && near) {
        int bob = ((frame_num >> 4) & 1) ? -1 : 0;
        /* Gamepad-neutral [A] button prompt */
        fill_rect(FB, x - 5, y - 24 + bob, 11, 9, C_UI_BG);
        fill_rect(FB, x - 4, y - 23 + bob, 9, 1, C_GOLD);
        draw_text(FB, x - 1, y - 21 + bob, "A", C_GOLD);
    }
}

static void draw_traveler(int x, int y, int bob) {
    fill_circle(FB, x, y + 1, 6, 2, C_DIRT);
    int yy = y - bob;
    fill_rect(FB, x - 4, yy - 2, 3, 3, C_WOOD);
    fill_rect(FB, x + 1, yy - 2, 3, 3, C_WOOD);
    fill_rect(FB, x - 5, yy - 9, 10, 7, C_BLUE);
    fill_rect(FB, x - 3, yy - 8, 6, 5, C_BLUE_HI);
    fill_rect(FB, x - 1, yy - 9, 2, 5, C_CREAM);
    fill_rect(FB, x - 4, yy - 10, 8, 2, C_HAT);
    fill_rect(FB, x - 4, yy - 15, 8, 5, C_SKIN);
    if (player_dir != 3) {
        int ex = (player_dir == 1) ? -1 : (player_dir == 2) ? 1 : 0;
        px(FB, x - 2 + ex, yy - 13, C_INK);
        px(FB, x + 1 + ex, yy - 13, C_INK);
    }
    fill_rect(FB, x - 7, yy - 16, 14, 2, C_HAT);
    fill_rect(FB, x - 5, yy - 20, 10, 4, C_HAT_HI);
    fill_rect(FB, x - 3, yy - 21, 6, 2, C_GOLD);
    fill_rect(FB, x - 5, yy - 17, 10, 1, C_ROOF_DK);
}

static void draw_water_anim(void) {
    for (int i = 0; i < 6; i++) {
        int wy = ((frame_num + i * 6) & 31);
        fill_rect(FB, 187 + i * 4, wy, 2, 4, C_FOAM);
    }
    for (int i = 0; i < 10; i++) {
        int y = 42 + i * 11;
        if (y >= 82 && y <= 106) continue;
        int shift = ((frame_num >> 3) + i * 3) & 7;
        int bx = river_bank_x(y) + 8 + shift;
        if (bx < 196) fill_rect(FB, bx, y, 5, 1, C_FOAM);
    }
}

static void draw_hud(int lit_count) {
    if (!show_hud && !celebrate_timer) return;
    fill_rect(FB, 0, 0, W, 14, C_UI_BG);
    fill_rect(FB, 0, 14, W, 1, C_HUD_LINE);
    /* 5 bold lantern pips for immediate legibility even in Blocks mode */
    for (int i = 0; i < 5; i++) {
        int lit = (lit_mask >> i) & 1;
        fill_rect(FB, 6 + i * 11, 3, 7, 8, lit ? C_GOLD : C_POST_OFF);
        if (lit) fill_rect(FB, 8 + i * 11, 5, 3, 4, C_CREAM);
    }
    draw_text(FB, 66, 5, "RD", C_CREAM);
    draw_num_s(FB, 77, 2, round_num, C_UI_MINT, 2);
    if (layout_index() == 2) draw_text(FB, 110, 5, "ORDER", C_UI_MINT);
    else draw_text(FB, 110, 5, time_mode == 0 ? "DAY" : time_mode == 1 ? "DUSK" : "NIGHT", C_CREAM);
    draw_text(FB, 152, 5, "PTS", C_CREAM);
    draw_num_s(FB, 168, 2, score, C_GOLD, 2);
    (void)lit_count;

    if (intro_hint_timer && !celebrate_timer) {
        fill_rect(FB, 36, 145, 168, 12, C_UI_BG);
        draw_text(FB, 44, 148, "MOVE + A LIGHT   B RUN   L/R SKY", C_CREAM);
    }
    if (celebrate_timer) {
        fill_rect(FB, 36, 56, 168, 42, C_UI_BG);
        fill_rect(FB, 37, 57, 166, 1, C_GOLD);
        fill_rect(FB, 37, 96, 166, 1, C_GOLD);
        draw_text_s(FB, 54, 62, "ROUND CLEAR", C_GOLD, 2);
        draw_text(FB, 60, 82, "PRESS A OR START FOR NEXT", C_CREAM);
    }
    if (bonus_popup) {
        draw_text(FB, sparkle_x - 8, sparkle_y - 12, "+40!", C_UI_MINT);
        bonus_popup--;
    }
}

static void wait_vblank(void) {
    while (REG_VCOUNT >= 160) {}
    while (REG_VCOUNT < 160) {}
}

static void flip_frame(void) {
    volatile uint32_t *dst = page_flip ? VRAM_P1 : VRAM_P0;
    REG_DMA3CNT = 0;
    REG_DMA3SAD = (uint32_t)FB;
    REG_DMA3DAD = (uint32_t)dst;
    REG_DMA3CNT = 0x84000000u | (W * H / 4);
    REG_DISPCNT = (uint16_t)(0x0404u | (page_flip ? 0x0010u : 0x0000u));
    page_flip ^= 1;
}

int main(void) {
    REG_WAITCNT = 0x4317; /* Standard GBA WS0 3/1 + ROM prefetch buffer */
    REG_DISPCNT = 0x0080;
    init_sound();
    build_village_bg();
    load_sram();
    apply_palette(time_mode);

    uint16_t prev_keys = 0;
    while (1) {
        uint16_t keys = (uint16_t)(~REG_KEYINPUT & 0x03FFu);
        uint16_t pressed = (uint16_t)(keys & ~prev_keys);
        prev_keys = keys;
        frame_num++;
        if (intro_hint_timer && (keys & (KEY_LEFT | KEY_RIGHT | KEY_UP | KEY_DOWN | KEY_A)))
            intro_hint_timer = intro_hint_timer > 40 ? 40 : intro_hint_timer;
        if (intro_hint_timer) intro_hint_timer--;

        if (pressed & KEY_R) {
            time_mode = (uint8_t)(time_mode == 2 ? 0 : time_mode + 1);
            apply_palette(time_mode);
            play_chime(1350);
            save_sram();
        } else if (pressed & KEY_L) {
            time_mode = (uint8_t)(time_mode == 0 ? 2 : time_mode - 1);
            apply_palette(time_mode);
            play_chime(1180);
            save_sram();
        }
        if (pressed & KEY_SELECT) {
            player_x = 112;
            player_y = 94;
            save_sram();
        }

        const Lantern *active_lanterns = layouts[layout_index()];
        int target_idx = next_target_lantern();

        if (celebrate_timer) {
            if (pressed & (KEY_A | KEY_START)) {
                celebrate_timer = 0;
                lit_mask = 0;
                if (round_num < 99) round_num++;
                time_mode = (uint8_t)(time_mode == 2 ? 0 : time_mode + 1);
                apply_palette(time_mode);
                play_chime(1520);
                save_sram();
            }
        } else {
            if (pressed & KEY_START) show_hud ^= 1;
            int spd = (keys & KEY_B) ? 2 : 1;
            int dx = 0, dy = 0;
            if (keys & KEY_LEFT)  { dx = -spd; player_dir = 1; }
            if (keys & KEY_RIGHT) { dx =  spd; player_dir = 2; }
            if (keys & KEY_UP)    { dy = -spd; player_dir = 3; }
            if (keys & KEY_DOWN)  { dy =  spd; player_dir = 0; }
            if (dx && !blocked(player_x + dx, player_y)) player_x = (int16_t)(player_x + dx);
            if (dy && !blocked(player_x, player_y + dy)) player_y = (int16_t)(player_y + dy);
            if (dx || dy) walk_ticks++;
            if ((frame_num & 63) == 0 && (dx || dy)) save_sram();

            if (pressed & KEY_A) {
                for (int i = 0; i < 5; i++) {
                    int lx = active_lanterns[i].x, ly = active_lanterns[i].y;
                    int adx = player_x > lx ? player_x - lx : lx - player_x;
                    int ady = player_y > ly ? player_y - ly : ly - player_y;
                    if (!(lit_mask & (1u << i)) && adx <= 18 && ady <= 18) {
                        lit_mask |= (uint8_t)(1u << i);
                        int bonus = (i == target_idx);
                        score += bonus ? 40u : 20u;
                        if (score > 99999u) score = 99999u;
                        sparkle_timer = 22;
                        sparkle_x = (int16_t)lx;
                        sparkle_y = (int16_t)(ly - 10);
                        if (bonus) bonus_popup = 36;
                        play_chime((uint16_t)(1400 + i * 95 + (bonus ? 120 : 0)));
                        if (lit_mask == 31) {
                            score += 50u;
                            if (score > 99999u) score = 99999u;
                            celebrate_timer = 1;
                            play_chime(1820);
                        }
                        save_sram();
                        break;
                    }
                }
            }
        }

        REG_DMA3CNT = 0;
        REG_DMA3SAD = (uint32_t)BG_CACHE;
        REG_DMA3DAD = (uint32_t)FB;
        REG_DMA3CNT = 0x84000000u | (W * H / 4);

        draw_water_anim();

        int lit_count = 0;
        for (int i = 0; i < 5; i++) {
            int lit = (lit_mask >> i) & 1;
            lit_count += lit;
            int adx = player_x > active_lanterns[i].x ? player_x - active_lanterns[i].x : active_lanterns[i].x - player_x;
            int ady = player_y > active_lanterns[i].y ? player_y - active_lanterns[i].y : active_lanterns[i].y - player_y;
            if (active_lanterns[i].y <= player_y)
                draw_lantern(active_lanterns[i].x, active_lanterns[i].y, lit, adx <= 18 && ady <= 18, i == target_idx);
        }

        int bob = (walk_ticks & 8) ? 1 : 0;
        draw_traveler(player_x, player_y, bob);

        for (int i = 0; i < 5; i++) {
            int lit = (lit_mask >> i) & 1;
            int adx = player_x > active_lanterns[i].x ? player_x - active_lanterns[i].x : active_lanterns[i].x - player_x;
            int ady = player_y > active_lanterns[i].y ? player_y - active_lanterns[i].y : active_lanterns[i].y - player_y;
            if (active_lanterns[i].y > player_y)
                draw_lantern(active_lanterns[i].x, active_lanterns[i].y, lit, adx <= 18 && ady <= 18, i == target_idx);
        }

        if (sparkle_timer) {
            int r = (24 - sparkle_timer) >> 1;
            px(FB, sparkle_x - r, sparkle_y - r, C_CREAM);
            px(FB, sparkle_x + r, sparkle_y - r, C_GOLD);
            px(FB, sparkle_x - r, sparkle_y + r, C_GOLD);
            px(FB, sparkle_x + r, sparkle_y + r, C_UI_MINT);
            sparkle_timer--;
        }

        draw_hud(lit_count);
        wait_vblank();
        flip_frame();
    }
}
