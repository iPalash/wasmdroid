// SPDX-License-Identifier: MIT
// Only loaded by the pinned LineageOS 24 cameraserver. Its virgl allocator
// supports planar YV12 but cannot allocate minigbm's default NV12 for
// flexible 4:2:0. Choose YV12 on the producer Surface while setting up
// the stream, after format negotiation and before the first dequeue.
// The external HAL writes via lockYCbCr and both consumers see their
// original Camera2 formats (preview and YUV_420_888).
#include <dlfcn.h>
#include <errno.h>

enum { NATIVE_WINDOW_FORMAT = 2, YCBCR_420_888 = 35, YV12 = 0x32315659 };

// android::Surface in this release's libgui.so.
extern int query(void *, int, int *) __asm__("_ZNK7android7Surface5queryEiPi");
extern int setFormat(void *, int) __asm__("_ZN7android7Surface16setBuffersFormatEi");
#define MAX_COUNT "_ZN7android7Surface25setMaxDequeuedBufferCountEi"
int setMaxCount(void *, int) __asm__(MAX_COUNT);

int setMaxCount(void *surface, int count) {
    int (*next)(void *, int) = dlsym(RTLD_NEXT, MAX_COUNT);
    if (!next) return -ENOSYS;
    int format;
    if (!query(surface, NATIVE_WINDOW_FORMAT, &format) && format == YCBCR_420_888) {
        int status = setFormat(surface, YV12);
        if (status) return status;
    }
    return next(surface, count);
}
