/*
 * Night Circuit — Original Tames GBA starter game.
 * Smooth 60 FPS synthwave 3-lane highway time trial with boost gates, overtakes,
 * countdown timer, SRAM high-score persistence and GBA PSG sound effects.
 * Controls: Left/Right Steer, A or Up Turbo, B or Down Brake,
 *           L/R Quick lane drift, Start Restart, Select Toggle SFX.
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

#define PAL_RAM   ((volatile uint16_t *)0x05000000)
#define VRAM_P0   ((volatile uint32_t *)0x06000000)
#define VRAM_P1   ((volatile uint32_t *)0x0600A000)
#define SRAM      ((volatile uint8_t  *)0x0E000000)
#define FB        ((uint8_t *)0x02000000)
#define SKY_CACHE ((uint8_t *)0x02010000)

#define W 240
#define H 160
#define HORIZON 82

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
    return (uint16_t)((r & 31) | ((g & 31) << 5) | ((b & 31) << 10));
}

enum {
    C_SKY0 = 0, C_SKY1, C_SKY2, C_SKY3, C_SKY4, C_SKY5, C_SKY6, C_SKY7,
    C_SUN0, C_SUN1, C_CITY_FAR, C_CITY_NEAR, C_WIN_PINK, C_WIN_CYAN, C_CITY_RIM,
    C_GROUND, C_GRID, C_ROAD, C_ROAD_ALT, C_CURB_R, C_CURB_W, C_LANE,
    C_CAR_GOLD, C_CAR_HI, C_CAR_DARK, C_TAIL, C_GLASS,
    C_RIVAL_C, C_RIVAL_M, C_GATE, C_TURBO,
    C_UI_BG, C_WHITE, C_RED, C_STAR,
    C_COUNT
};

static const uint8_t pal_data[C_COUNT][3] = {
    { 3,  3,  7}, { 5,  4, 11}, { 7,  5, 14}, {11,  7, 18},
    {18,  9, 20}, {25, 11, 18}, {30, 16, 17}, {31, 22, 14},
    {31, 23, 13}, {31, 28, 16}, { 9,  6, 14}, { 3,  3,  7},
    {29, 16, 18}, { 8, 28, 30}, {26, 12, 21}, { 3,  3,  6},
    {13, 12, 24}, { 7,  6, 11}, { 8,  7, 13}, {29,  9, 15},
    {31, 27, 24}, {31, 26, 19}, {31, 19,  8}, {31, 29, 21},
    { 2,  2,  5}, {31,  7, 11}, { 5,  8, 14}, {11, 25, 28},
    {27,  6, 14}, {14, 30, 25}, {12, 31, 31}, { 2,  3,  5},
    {31, 30, 27}, {31,  9,  9}, {28, 23, 30}
};

static uint32_t rng = 9003u;
static inline uint32_t rnd(uint32_t n) {
    rng = rng * 1664525u + 1013904223u;
    uint32_t v = rng >> 8;
    while (v >= (n << 16)) v -= (n << 16);
    while (v >= (n << 8)) v -= (n << 8);
    while (v >= (n << 4)) v -= (n << 4);
    while (v >= n) v -= n;
    return v;
}

static uint8_t page_flip = 0;

static uint8_t *active_vram(void) {
    return page_flip ? (uint8_t *)VRAM_P1 : (uint8_t *)VRAM_P0;
}

static inline void px(uint8_t *buf, int x, int y, uint8_t c) {
    if ((unsigned)x >= W || (unsigned)y >= H) return;
    volatile uint16_t *p = (volatile uint16_t *)buf + y * (W >> 1) + (x >> 1);
    uint16_t v = *p;
    if (x & 1) *p = (uint16_t)((v & 0x00FFu) | ((uint16_t)c << 8));
    else *p = (uint16_t)((v & 0xFF00u) | c);
}

/* Fast 16/32-bit VRAM-safe horizontal span fill (0-wait-state VRAM = locked 60 FPS!) */
static inline void fill_span(uint8_t *row, int x, int w, uint8_t c) {
    if (x < 0) { w += x; x = 0; }
    if (x + w > W) w = W - x;
    if (w <= 0) return;
    int x1 = x + w;
    if (x & 1) {
        volatile uint16_t *p = (volatile uint16_t *)row + (x >> 1);
        *p = (uint16_t)((*p & 0x00FFu) | ((uint16_t)c << 8));
        x++;
    }
    if (x < x1 && (x1 & 1)) {
        x1--;
        volatile uint16_t *p = (volatile uint16_t *)row + (x1 >> 1);
        *p = (uint16_t)((*p & 0xFF00u) | c);
    }
    int pairs = (x1 - x) >> 1;
    if (pairs <= 0) return;
    uint16_t *p16 = (uint16_t *)row + (x >> 1);
    uint16_t c2 = (uint16_t)(c | ((uint16_t)c << 8));
    if (pairs > 0 && ((uintptr_t)p16 & 2u)) { *p16++ = c2; pairs--; }
    uint32_t c4 = (uint32_t)c2 | ((uint32_t)c2 << 16);
    uint32_t *p32 = (uint32_t *)p16;
    while (pairs >= 8) { p32[0]=c4; p32[1]=c4; p32[2]=c4; p32[3]=c4; p32+=4; pairs-=8; }
    while (pairs >= 2) { *p32++ = c4; pairs -= 2; }
    p16 = (uint16_t *)p32;
    if (pairs) *p16 = c2;
}

static void fill_rect(uint8_t *buf, int x, int y, int w, int h, uint8_t c) {
    if (y < 0) { h += y; y = 0; }
    if (y + h > H) h = H - y;
    if (h <= 0 || w <= 0) return;
    for (int j = 0; j < h; j++) fill_span(buf + (y + j) * W, x, w, c);
}

static const uint16_t font3x5[41] = {
    0x7B6F, 0x2C97, 0x73E7, 0x73CF, 0x5BC9, 0x79CF, 0x79EF, 0x7249, 0x7BEF, 0x7BCF,
    0x2BED, 0x6B56, 0x7927, 0x6B6E, 0x79E7, 0x79E4, 0x796F, 0x5BED, 0x7497, 0x124E,
    0x5BAD, 0x4927, 0x5FFD, 0x6B6D, 0x7B6F, 0x7BE4, 0x7B7B, 0x7BAD, 0x79CF, 0x7492,
    0x5B6F, 0x5B5A, 0x5BFE, 0x5AAD, 0x5A92, 0x72A7,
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
            if (scale == 1) {
                for (int r = 0; r < 5; r++)
                    for (int k = 0; k < 3; k++)
                        if (bits & (1u << (14 - (r * 3 + k))))
                            px(buf, x + k, y + r, c);
            } else {
                for (int r = 0; r < 5; r++)
                    for (int k = 0; k < 3; k++)
                        if (bits & (1u << (14 - (r * 3 + k))))
                            fill_rect(buf, x + k * scale, y + r * scale, scale, scale, c);
            }
        }
        x += 4 * scale;
    }
}

static void draw_text(uint8_t *buf, int x, int y, const char *s, uint8_t c) {
    draw_text_s(buf, x, y, s, c, 1);
}

static void draw_num_s(uint8_t *buf, int x, int y, uint32_t val, uint8_t c, int scale) {
    char tmp[10];
    int n = 0;
    if (val > 999999u) val = 999999u;
    if (val == 0) { tmp[n++] = '0'; }
    else {
        static const uint32_t pow10[6] = {100000, 10000, 1000, 100, 10, 1};
        int started = 0;
        for (int p = 0; p < 6; p++) {
            int d = 0;
            while (val >= pow10[p]) { val -= pow10[p]; d++; }
            if (d || started || p == 5) { tmp[n++] = (char)('0' + d); started = 1; }
        }
    }
    tmp[n] = 0;
    draw_text_s(buf, x, y, tmp, c, scale);
}

/* Precomputed road tables so draw_road runs well within 1 VBlank (true 60 FPS) */
static uint16_t inv_z[80];
static int16_t half_w_tbl[80];
static int16_t curve_k[80];
static uint32_t ground_fill_word = 0;

static void build_tables_and_sky(void) {
    ground_fill_word = (uint32_t)C_GROUND * 0x01010101u;
    for (int r = 0; r < 80; r++) {
        uint32_t num = 512, den = (uint32_t)(r + 6), q = 0;
        while (num >= den) { num -= den; q++; }
        inv_z[r] = (uint16_t)q;
        half_w_tbl[r] = (int16_t)(16 + ((r * 19) >> 4));
        int d = 78 - r;
        curve_k[r] = (int16_t)((d * d) >> 6);
    }

    rng = 9003u;
    for (int y = 0; y < HORIZON; y++) {
        uint8_t c = (uint8_t)((y * 23) >> 8);
        if (c > C_SKY7) c = C_SKY7;
        fill_span(SKY_CACHE + y * W, 0, W, c);
    }
    for (int i = 0; i < 60; i++) px(SKY_CACHE, (int)rnd(W), 14 + (int)rnd(42), C_STAR);
    int scx = 148, scy = 52;
    for (int dy = -26; dy <= 26; dy++) {
        int y = scy + dy;
        if (y < 14 || y >= HORIZON) continue;
        if (dy > 4 && ((dy % 5) == 0 || (dy > 14 && (dy % 5) == 1))) continue;
        for (int dx = -26; dx <= 26; dx++) {
            if (dx * dx + dy * dy <= 26 * 26)
                px(SKY_CACHE, scx + dx, y, dy < 0 ? C_SUN1 : C_SUN0);
        }
    }
    for (int layer = 0; layer < 2; layer++) {
        for (int x = 0; x < W; ) {
            int bw = 8 + (int)rnd(14);
            int dist = x > 120 ? x - 120 : 120 - x;
            int bh = 12 + (int)rnd(18) + (dist >> 2) + layer * 4;
            int top = HORIZON - bh;
            if (top < 24) top = 24;
            fill_rect(SKY_CACHE, x, top, bw, HORIZON - top, layer ? C_CITY_NEAR : C_CITY_FAR);
            if (layer) fill_rect(SKY_CACHE, x, top, bw, 1, C_CITY_RIM);
            for (int wy = top + 4; wy < HORIZON - 3; wy += 4) {
                for (int wx = x + 2; wx < x + bw - 2; wx += 4) {
                    if (rnd(3)) fill_rect(SKY_CACHE, wx, wy, 2, 1, rnd(2) ? C_WIN_CYAN : C_WIN_PINK);
                }
            }
            x += bw + 1;
        }
    }
}

typedef struct {
    int8_t lane;   /* -1 left, 0 center, +1 right */
    uint8_t kind;  /* 0 empty, 1 cyan car, 2 magenta car, 3 boost gate */
    int16_t z;     /* 0 horizon -> 256 player */
} Entity;

typedef struct {
    uint32_t magic;
    uint32_t best_score;
    uint32_t best_dist;
    uint16_t runs;
    uint8_t sfx;
    uint8_t pad;
    uint32_t checksum;
} SaveData;

static Entity entities[6];
static int32_t player_x = 0;     /* Clamped -68..+68: aligns strictly with 3 lanes */
static int32_t speed = 72;       /* 36..140 */
static uint32_t dist_acc = 0;
static uint32_t dist_score_rem = 0;
static uint32_t score = 0;
static uint32_t best_score = 0;
static uint32_t best_dist = 0;
static uint16_t runs = 0;
static uint8_t sfx_on = 1;
static uint8_t shields = 3;
static uint8_t turbo_fuel = 100;
static uint8_t invuln = 0;
static uint8_t shake = 0;
static uint8_t game_over = 0;
static uint8_t time_up = 0;
static uint8_t new_best = 0;
static uint16_t time_frames = 45 * 60; /* 45s arcade time trial (+6s per boost gate!) */
static uint16_t frame_num = 0;
static uint8_t spawn_cd = 22;
static uint8_t popup_timer = 0;
static uint8_t popup_kind = 0;   /* 1: +100 GATE, 2: +50 PASS */
static uint8_t intro_hint = 160;

static uint32_t calc_sum(const SaveData *d) {
    return (d->best_score * 3u) ^ (d->best_dist * 7u) ^ ((uint32_t)d->runs << 5) ^ (d->sfx + 0x9E37u);
}

static void save_sram(void) {
    SaveData d;
    d.magic = 0x3252434Eu; /* 'NCR2' */
    d.best_score = best_score;
    d.best_dist = best_dist;
    d.runs = runs;
    d.sfx = sfx_on;
    d.pad = 0;
    d.checksum = calc_sum(&d);
    const uint8_t *src = (const uint8_t *)&d;
    for (unsigned i = 0; i < sizeof(SaveData); i++) SRAM[i] = src[i];
}

static void load_sram(void) {
    SaveData d;
    uint8_t *dst = (uint8_t *)&d;
    for (unsigned i = 0; i < sizeof(SaveData); i++) dst[i] = SRAM[i];
    if (d.magic == 0x3252434Eu && d.checksum == calc_sum(&d) && d.best_score < 999999u) {
        best_score = d.best_score;
        best_dist = d.best_dist;
        runs = d.runs;
        sfx_on = d.sfx & 1;
    }
}

static void init_sound(void) {
    REG_SOUNDCNT_X = 0x0080;
    REG_SOUNDCNT_L = 0x1177;
    REG_SOUNDCNT_H = 0x0002;
}

static void play_tone(uint16_t rate, uint16_t env) {
    if (!sfx_on) return;
    REG_SOUND1CNT_L = 0x0000;
    REG_SOUND1CNT_H = env;
    REG_SOUND1CNT_X = (uint16_t)(0x8000u | (rate & 0x07FFu));
}

static void start_run(void) {
    for (int i = 0; i < 6; i++) entities[i].kind = 0;
    entities[0].lane = -1; entities[0].kind = 1; entities[0].z = 72;
    entities[1].lane =  1; entities[1].kind = 3; entities[1].z = 110;
    entities[2].lane =  0; entities[2].kind = 2; entities[2].z = 26;
    player_x = 0;
    speed = 76;
    dist_acc = 0;
    dist_score_rem = 0;
    score = 0;
    shields = 3;
    turbo_fuel = 100;
    invuln = 0;
    shake = 0;
    game_over = 0;
    time_up = 0;
    new_best = 0;
    time_frames = 45 * 60;
    spawn_cd = 24;
    popup_timer = 0;
    if (runs < 9999) runs++;
    save_sram();
}

static inline int road_wave(void) {
    int phase = (int)((dist_acc >> 6) & 127);
    return phase < 64 ? phase - 32 : 96 - phase;
}

static inline int road_center_at(int r, int wave) {
    return 120 + ((curve_k[r] * wave) >> 8) - (player_x >> 3);
}

static void draw_road(uint8_t *dst) {
    /* Clear entire lower half directly in VRAM with one DMA3 fixed-source fill */
    REG_DMA3CNT = 0;
    REG_DMA3SAD = (uint32_t)&ground_fill_word;
    REG_DMA3DAD = (uint32_t)(dst + HORIZON * W);
    REG_DMA3CNT = 0x85000000u | (W * (H - HORIZON) / 4);

    int wave = road_wave();
    uint32_t scroll = dist_acc >> 3;
    for (int r = 0; r < H - HORIZON; r++) {
        uint8_t *row = dst + (HORIZON + r) * W;
        int half_w = half_w_tbl[r];
        int cx = road_center_at(r, wave);
        int stripe = ((scroll + inv_z[r]) & 7) < 4;

        if ((r & 7) == 3) {
            fill_span(row, cx - half_w - 28, 22, C_GRID);
            fill_span(row, cx + half_w + 6, 22, C_GRID);
        }
        int curb = 2 + (r >> 4);
        fill_span(row, cx - half_w - curb, curb, stripe ? C_CURB_W : C_CURB_R);
        fill_span(row, cx + half_w, curb, stripe ? C_CURB_W : C_CURB_R);
        fill_span(row, cx - half_w, half_w * 2, stripe ? C_ROAD : C_ROAD_ALT);
        if (stripe) {
            int lane_off = (half_w * 5) >> 4;
            int lw = 1 + (r >> 5);
            fill_span(row, cx - lane_off, lw, C_LANE);
            fill_span(row, cx + lane_off, lw, C_LANE);
        }
    }
}

static void draw_car(uint8_t *dst, int cx, int cy, int w, int h, uint8_t body, int boost) {
    int x = cx - (w >> 1);
    int y = cy - h;
    fill_rect(dst, x - 1, cy - 2, w + 2, 3, C_CAR_DARK);
    fill_rect(dst, x + 1, cy - (h >> 1), w >> 2, h >> 1, C_CAR_DARK);
    fill_rect(dst, x + w - (w >> 2) - 1, cy - (h >> 1), w >> 2, h >> 1, C_CAR_DARK);
    int cw = (w * 3) >> 2;
    fill_rect(dst, cx - (cw >> 1), y, cw, (h >> 1) + 1, body);
    fill_rect(dst, cx - (cw >> 1) + 2, y + 2, cw - 4, (h >> 2) + 1, C_GLASS);
    fill_rect(dst, x, y + (h >> 1), w, h - (h >> 1) - 1, body);
    fill_rect(dst, x + 1, y + (h >> 1), w - 2, 1, C_CAR_HI);
    int tl = w > 18 ? 6 : 3;
    fill_rect(dst, x + 2, y + (h >> 1) + 2, tl, 2, C_TAIL);
    fill_rect(dst, x + w - tl - 2, y + (h >> 1) + 2, tl, 2, C_TAIL);
    if (boost) {
        int fl = 3 + (frame_num & 3);
        fill_rect(dst, cx - 5, cy, 3, fl, C_TURBO);
        fill_rect(dst, cx + 2, cy, 3, fl, C_TURBO);
    }
}

static void draw_entities(uint8_t *dst) {
    int wave = road_wave();
    for (int pass = 0; pass < 4; pass++) {
        int zmin = pass * 64, zmax = zmin + 64;
        for (int i = 0; i < 6; i++) {
            Entity *e = &entities[i];
            if (!e->kind || e->z < zmin || e->z >= zmax) continue;
            int r = (e->z * (H - HORIZON - 8)) >> 8;
            int y = HORIZON + r;
            int half_w = half_w_tbl[r];
            int cx = road_center_at(r, wave) + ((e->lane * half_w * 21) >> 5);
            if (e->kind == 3) {
                int gw = 8 + (r >> 2);
                int gh = 6 + (r >> 2);
                fill_rect(dst, cx - gw, y - gh, 2, gh, C_GATE);
                fill_rect(dst, cx + gw - 2, y - gh, 2, gh, C_GATE);
                fill_rect(dst, cx - gw, y - gh, gw * 2, 2, C_TURBO);
            } else {
                int cw = 10 + ((r * 11) >> 5);
                int ch = 6 + ((r * 6) >> 5);
                draw_car(dst, cx, y, cw, ch, e->kind == 1 ? C_RIVAL_C : C_RIVAL_M, 0);
            }
        }
    }
}

static void draw_hud(uint8_t *dst) {
    fill_rect(dst, 0, 0, W, 14, C_UI_BG);
    /* Crisp 2x numerals for score & countdown timer (readable even in 80x24 Blocks!) */
    draw_num_s(dst, 6, 2, score, C_WHITE, 2);

    /* Countdown seconds */
    uint32_t secs = 0, rem = time_frames;
    while (rem >= 60u) { rem -= 60u; secs++; }
    draw_num_s(dst, 108, 2, secs, secs <= 10 ? C_RED : C_SUN1, 2);

    /* Turbo gauge */
    fill_rect(dst, 146, 4, 38, 6, C_CAR_DARK);
    int bw = (turbo_fuel * 39) >> 7;
    if (bw > 38) bw = 38;
    fill_rect(dst, 146, 4, bw, 6, C_TURBO);

    /* Shield pips */
    for (int i = 0; i < 3; i++) {
        fill_rect(dst, 196 + i * 13, 3, 9, 8, i < shields ? C_GATE : C_CAR_DARK);
    }

    if (popup_timer) {
        if (popup_kind == 1) {
            fill_rect(dst, 64, 22, 112, 14, C_UI_BG);
            draw_text_s(dst, 70, 24, "+100 +6S", C_TURBO, 2);
        } else {
            draw_text_s(dst, 96, 24, "+50", C_SUN1, 2);
        }
        popup_timer--;
    }

    if (intro_hint && !game_over) {
        fill_rect(dst, 44, 146, 152, 11, C_UI_BG);
        draw_text(dst, 50, 149, "STEER   A BOOST   L/R DRIFT", C_CAR_HI);
    }

    if (game_over) {
        fill_rect(dst, 38, 48, 164, 58, C_UI_BG);
        fill_rect(dst, 39, 49, 162, 1, C_CURB_R);
        fill_rect(dst, 39, 104, 162, 1, C_CURB_R);
        draw_text_s(dst, time_up ? 86 : 64, 54, time_up ? "TIME UP!" : "RUN COMPLETE", C_CAR_GOLD, 2);
        draw_text(dst, 56, 72, "SCORE", C_WHITE);
        draw_num_s(dst, 84, 69, score, C_TURBO, 2);
        draw_text(dst, 56, 84, "BEST", C_CAR_HI);
        draw_num_s(dst, 84, 83, best_score, C_SUN1, 1);
        if (new_best) draw_text(dst, 134, 83, "NEW BEST!", C_SUN1);
        draw_text(dst, 58, 95, "PRESS A OR START TO RACE", C_CAR_HI);
    }
}

static void wait_vblank(void) {
    while (REG_VCOUNT >= 160) {}
    while (REG_VCOUNT < 160) {}
}

static void flip_frame(void) {
    REG_DISPCNT = (uint16_t)(0x0404u | (page_flip ? 0x0010u : 0x0000u));
    page_flip ^= 1;
}

int main(void) {
    REG_WAITCNT = 0x4317; /* Standard GBA WS0 3/1 + ROM prefetch buffer for locked 60 FPS */
    REG_DISPCNT = 0x0080;
    for (int i = 0; i < C_COUNT; i++)
        PAL_RAM[i] = rgb15(pal_data[i][0], pal_data[i][1], pal_data[i][2]);
    init_sound();
    build_tables_and_sky();
    load_sram();
    start_run();

    uint16_t prev_keys = 0;
    while (1) {
        uint16_t keys = (uint16_t)(~REG_KEYINPUT & 0x03FFu);
        uint16_t pressed = (uint16_t)(keys & ~prev_keys);
        prev_keys = keys;
        frame_num++;
        if (intro_hint && (keys & (KEY_LEFT | KEY_RIGHT | KEY_A | KEY_L | KEY_R)))
            intro_hint = intro_hint > 30 ? 30 : intro_hint;
        if (intro_hint) intro_hint--;

        if (pressed & KEY_SELECT) {
            sfx_on ^= 1;
            save_sram();
        }

        int boosting = 0;
        if (game_over) {
            if (pressed & (KEY_START | KEY_A)) {
                play_tone(1420, 0xC280);
                start_run();
            }
        } else {
            if (pressed & KEY_START) start_run();

            /* Responsive 60 FPS steering strictly clamped to the 3 lanes (-68..+68) */
            if (pressed & KEY_L) { player_x -= 68; play_tone(960, 0x9180); }
            if (pressed & KEY_R) { player_x += 68; play_tone(1060, 0x9180); }
            if (keys & KEY_LEFT)  player_x -= 3;
            if (keys & KEY_RIGHT) player_x += 3;
            if (player_x < -68) player_x = -68;
            if (player_x >  68) player_x =  68;

            if ((keys & (KEY_A | KEY_UP)) && turbo_fuel > 0) {
                boosting = 1;
                if (speed < 144) speed += 2;
                if ((frame_num & 1) && turbo_fuel > 0) turbo_fuel--;
            } else if (keys & (KEY_B | KEY_DOWN)) {
                if (speed > 36) speed -= 2;
            } else {
                if (speed < 78) speed += 1;
                else if (speed > 78) speed -= 1;
                if ((frame_num & 3) == 0 && turbo_fuel < 100) turbo_fuel++;
            }

            /* Distance-based scoring (faster speed & boost earn more; braking barely ticks) */
            uint32_t step = (uint32_t)(speed >> 4);
            dist_acc += step;
            dist_score_rem += boosting ? step * 2u : step;
            while (dist_score_rem >= 20u) {
                dist_score_rem -= 20u;
                score++;
                if (score > best_score) { best_score = score; new_best = 1; }
            }

            if (time_frames > 0) time_frames--;
            if (time_frames == 0) {
                game_over = 1;
                time_up = 1;
                if (dist_acc > best_dist) best_dist = dist_acc;
                save_sram();
            }
            if ((frame_num & 127) == 0) {
                if (dist_acc > best_dist) best_dist = dist_acc;
                save_sram();
            }

            if (spawn_cd) spawn_cd--;
            else {
                for (int i = 0; i < 6; i++) {
                    if (!entities[i].kind) {
                        entities[i].lane = (int8_t)((int)rnd(3) - 1);
                        entities[i].kind = (uint8_t)(rnd(4) == 0 ? 3 : 1 + (rnd(2)));
                        entities[i].z = 4;
                        spawn_cd = (uint8_t)(28 + rnd(20));
                        break;
                    }
                }
            }

            for (int i = 0; i < 6; i++) {
                Entity *e = &entities[i];
                if (!e->kind) continue;
                int dz = (speed >> 5) + (e->z >> 6) + 1;
                e->z = (int16_t)(e->z + dz);
                if (e->z >= 220 && e->z <= 248) {
                    int target_x = e->lane * 68;
                    int diff = player_x > target_x ? player_x - target_x : target_x - player_x;
                    /* Zero gap between lanes: lane spacing is 68, hit radius is 38 (38*2 = 76 > 68) */
                    if (diff < 38) {
                        if (e->kind == 3) {
                            score += 100;
                            if (score > best_score) { best_score = score; new_best = 1; }
                            turbo_fuel = (uint8_t)(turbo_fuel > 65 ? 100 : turbo_fuel + 35);
                            time_frames = (uint16_t)(time_frames + 6 * 60);
                            if (time_frames > 99 * 60) time_frames = 99 * 60;
                            popup_timer = 40;
                            popup_kind = 1;
                            play_tone(1680, 0xC280);
                            e->kind = 0;
                            save_sram();
                        } else if (!invuln) {
                            invuln = 60;
                            shake = 12;
                            speed = 42;
                            play_tone(420, 0xD380);
                            e->kind = 0;
                            if (shields > 1) shields--;
                            else {
                                shields = 0;
                                game_over = 1;
                                if (dist_acc > best_dist) best_dist = dist_acc;
                                save_sram();
                            }
                        }
                    }
                }
                if (e->z >= 256) {
                    /* Reward clean overtake of a rival car */
                    if (e->kind == 1 || e->kind == 2) {
                        score += 50;
                        if (score > best_score) { best_score = score; new_best = 1; }
                        if (!popup_timer) { popup_timer = 24; popup_kind = 2; }
                        play_tone(1320, 0x8180);
                    }
                    e->kind = 0;
                }
            }
            if (invuln) invuln--;
            if (shake) shake--;
        }

        uint8_t *dst = active_vram();
        REG_DMA3CNT = 0;
        REG_DMA3SAD = (uint32_t)(SKY_CACHE + 14 * W);
        REG_DMA3DAD = (uint32_t)(dst + 14 * W);
        REG_DMA3CNT = 0x84000000u | (W * (HORIZON - 14) / 4);

        draw_road(dst);
        draw_entities(dst);

        if (!(invuln && ((invuln >> 2) & 1))) {
            int sx = (shake && (shake & 1)) ? 3 : (shake ? -3 : 0);
            /* Visual car matches rendered 3-lane width cleanly */
            int px_screen = 120 + ((player_x * 3) >> 2) + sx;
            draw_car(dst, px_screen, 148, 42, 22, C_CAR_GOLD, boosting);
        }

        draw_hud(dst);
        wait_vblank();
        flip_frame();
    }
}
