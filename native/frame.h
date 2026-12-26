#ifndef TAMES_FRAME_H
#define TAMES_FRAME_H
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include <string.h>

// The bridge checks these constants against the pinned libretro header.
enum software_format { RGB1555 = 0, XRGB8888 = 1, RGB565 = 2 };

static bool accept_format(enum software_format *current, int requested) {
    if (requested != RGB1555 && requested != RGB565 && requested != XRGB8888) return false;
    *current = (enum software_format)requested;
    return true;
}

static unsigned expand5(unsigned n) { return (n << 3) | (n >> 2); }

// Input pitch and available bytes include padding. Never read padding,
// assume alignment, or partially update the previous frame on validation errors.
static bool copy_software_frame(uint32_t *out, size_t capacity, const void *data,
                                size_t bytes, enum software_format format,
                                size_t width, size_t height, size_t pitch) {
    if (!out || !data || data == (void *)UINTPTR_MAX ||
        (format != RGB1555 && format != RGB565 && format != XRGB8888) ||
        !width || !height || width > 4096 || height > 4096 ||
        width > capacity / height) return false;
    const size_t row_bytes = width * (format == XRGB8888 ? 4u : 2u);
    if (pitch < row_bytes || pitch > (1u << 20) || row_bytes > bytes ||
        height - 1 > (bytes - row_bytes) / pitch ||
        (uintptr_t)data > UINTPTR_MAX - (height - 1) * pitch - row_bytes) return false;

    for (size_t y = 0; y < height; ++y) {
        const uint8_t *src = (const uint8_t *)data + y * pitch;
        for (size_t x = 0; x < width; ++x) {
            uint32_t rgb;
            if (format == XRGB8888) {
                memcpy(&rgb, src + 4 * x, sizeof rgb);
            } else {
                uint16_t p;
                memcpy(&p, src + 2 * x, sizeof p);
                const bool six = format == RGB565;
                unsigned r = (p >> (six ? 11 : 10)) & 31;
                unsigned g = (p >> 5) & (six ? 63 : 31);
                unsigned b = p & 31;
                g = six ? ((g << 2) | (g >> 4)) : expand5(g);
                rgb = (expand5(r) << 16) | (g << 8) | expand5(b);
            }
            out[y * width + x] = 0xff000000u | rgb;
        }
    }
    return true;
}
#endif
