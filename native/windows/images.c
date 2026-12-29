// Freestanding x64 PE reader. No entry point, CRT, imports or loader calls.
// Only file-backed, unambiguous ranges may contribute dependency names.
#include <stdint.h>

#ifdef _WIN32
#define EXPORT __declspec(dllexport)
#else
#define EXPORT
#endif

typedef const uint8_t *Bytes;
typedef struct {
    Bytes data, sections;
    uint32_t size, count;
} Image;

static uint32_t word(Bytes p) {
    return p[0] | ((uint32_t)p[1] << 8);
}

static uint32_t dword(Bytes p) {
    return word(p) | (word(p + 2) << 16);
}

static Bytes range(const Image *image, uint32_t rva, uint32_t size) {
    Bytes found = 0;
    for (uint32_t i = 0; i < image->count; ++i) {
        Bytes s = image->sections + 40 * i;
        uint32_t base = dword(s + 12), raw = dword(s + 16), offset = dword(s + 20);
        uint32_t span = dword(s + 8) > raw ? dword(s + 8) : raw;
        if ((uint64_t)rva + size <= base || (uint64_t)base + span <= rva) continue;
        if (found || rva < base || (uint64_t)rva + size > (uint64_t)base + raw ||
            (uint64_t)offset + raw > image->size) return 0;
        found = image->data + offset + (rva - base);
    }
    return found;
}

static int imports(const Image *image, Bytes dir, uint32_t stride, char *names, int *count) {
    uint32_t rva = dword(dir), size = dword(dir + 4);
    if (!rva && !size) return 1;
    if (!rva || size < stride || size > 1048576) return 0;
    Bytes row = range(image, rva, size);
    if (!row) return 0;
    for (; size >= stride; row += stride, size -= stride) {
        uint32_t i = 0;
        while (i < stride && !row[i]) ++i;
        if (i == stride) return 1;
        if (*count >= 64 || (stride == 32 && dword(row) != 1)) return 0;
        uint32_t name = dword(row + (stride == 32 ? 4 : 12));
        if (!name || name > UINT32_MAX - 128) return 0;
        for (i = 0; i < 128; ++i) {
            Bytes ch = range(image, name + i, 1);
            if (!ch || *ch >= 128) return 0;
            names[*count * 128 + i] = (char)*ch;
            if (!*ch) break;
        }
        if (!i || i == 128) return 0;
        ++*count;
    }
    return 0;
}

EXPORT int tames_images_abi(void) { return 1; }

EXPORT int tames_image_imports(Bytes data, uint32_t size, char *names, uint32_t capacity) {
    if (!data || !names || capacity < 64 * 128 || size < 64 || word(data) != 0x5a4d) return -1;
    uint32_t pe = dword(data + 60);
    if (pe < 64 || (uint64_t)pe + 264 > size) return -1;
    Bytes nt = data + pe;
    uint32_t count = word(nt + 6);
    if (dword(nt) != 0x4550 || word(nt + 4) != 0x8664 || !count || count > 96 ||
        word(nt + 20) != 240 || (word(nt + 22) & 0x2002) != 0x2002 ||
        word(nt + 24) != 0x20b || dword(nt + 132) != 16 ||
        (uint64_t)pe + 264 + 40 * count > size) return -1;
    Image image = {data, nt + 264, size, count};
    Bytes dirs = nt + 136;
    int n = 0;
    if (dword(dirs + 11 * 8) || dword(dirs + 11 * 8 + 4) ||
        !imports(&image, dirs + 8, 20, names, &n) ||
        !imports(&image, dirs + 13 * 8, 32, names, &n)) return -1;
    return n;
}
