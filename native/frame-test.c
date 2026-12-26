#include <assert.h>
#include "frame.h"

int main(void) {
    enum software_format format = RGB1555;
    uint32_t result[5] = {0, 0, 0, 0, 42};
    const uint32_t expected[] = {0xffff0000, 0xff00ff00, 0xff0000ff, 0xffffffff};
    const uint16_t five[] = {0xfc00, 0x03e0, 0x001f, 0xffff};
    const uint16_t six[] = {0xf800, 0x07e0, 0x001f, 0xffff};
    const uint32_t wide[] = {0x12ff0000, 0x0000ff00, 0x340000ff, 0x00ffffff};
    const void *sources[] = {five, wide, six};
    for (int i = 0; i < 3; ++i) {
        const uint8_t *src = sources[i];
        const size_t row = i == XRGB8888 ? 8 : 4;
        const size_t pitch = row + 3;
        uint8_t padded[24];
        memset(padded, 0xaa, sizeof padded);
        memcpy(padded + 1, src, row);
        memcpy(padded + 1 + pitch, src + row, row);
        assert(accept_format(&format, i));
        assert(!accept_format(&format, 77));
        assert((int)format == i);
        assert(copy_software_frame(result, 4, padded + 1, pitch + row, format, 2, 2, pitch));
        memset(padded, 0, sizeof padded);
        assert(!memcmp(result, expected, sizeof expected));
        assert(result[4] == 42);
        assert(!copy_software_frame(result, 4, padded, pitch + row - 1, format, 2, 2, pitch));
        assert(!copy_software_frame(result, 4, padded, sizeof padded, format, 2, 2, row - 1));
        assert(!copy_software_frame(result, 3, padded, sizeof padded, format, 2, 2, pitch));
        assert(!copy_software_frame(result, 4, padded, SIZE_MAX, format, 2, 2, SIZE_MAX));
        assert(!copy_software_frame(result, 4, padded, SIZE_MAX, format, SIZE_MAX, 1, pitch));
        assert(!copy_software_frame(result, 4, (void *)UINTPTR_MAX, SIZE_MAX, format, 2, 2, pitch));
        assert(!copy_software_frame(result, 4, (void *)(UINTPTR_MAX-2), SIZE_MAX, format, 2, 2, pitch));
        assert(!memcmp(result, expected, sizeof expected));
    }
    // Mid-level green exercises all six bits, not just the endpoints.
    const uint16_t mid = 32u << 5;
    assert(copy_software_frame(result, 1, &mid, sizeof mid, RGB565, 1, 1, 2));
    assert(result[0] == 0xff008200u);
    return 0;
}
