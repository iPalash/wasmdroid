// SPDX-License-Identifier: MIT
// V4L2 capture for Android 17's external camera provider. Only this provider
// loads the adapter. /dev/video0 is a private tmpfs file with mmap slots.
// The provider asks for a frame on stdout, then reads its length and JPEG
// from stdin. An idle camera never has a backlog of frames.
#include <errno.h>
#include <stdatomic.h>
#include <stdint.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
#include <linux/videodev2.h>

enum { WIDTH = 640, HEIGHT = 480, FPS = 15, SLOT = 512 * 1024, SLOTS = 4 };
static _Atomic unsigned queued;
static uint8_t jpeg[SLOT];

// Bionic exports __errno rather than musl's __errno_location.
extern int *__errno(void);
static int fail(int error) {
    *__errno() = error;
    return -1;
}

static int receive(void *dest, size_t size) {
    while (size) {
        ssize_t n = read(STDIN_FILENO, dest, size);
        if (n < 0 && *__errno() == EINTR) continue;
        if (n <= 0) return -1;
        dest = (uint8_t *)dest + n;
        size -= n;
    }
    return 0;
}

static int dequeue(int fd, struct v4l2_buffer *b) {
    // The HAL serializes capture requests, but may return an older slot
    // on a different thread while this one waits for the browser.
    unsigned available = atomic_load(&queued);
    if (!available) return fail(EAGAIN);
    unsigned index = __builtin_ctz(available);
    atomic_fetch_and(&queued, ~(1u << index));
    uint32_t size;
    if (write(STDOUT_FILENO, "F", 1) != 1 || receive(&size, sizeof(size)) ||
        !size || size > SLOT || receive(jpeg, size) ||
        pwrite(fd, jpeg, size, index * SLOT) != size) return fail(EIO);

    b->index = index;
    b->bytesused = size;
    b->length = SLOT;
    b->m.offset = index * SLOT;
    b->flags = 0; // HAL timestamps receipt on the guest monotonic clock.
    return 0;
}

// The Linux arm64 ioctl ABI passes the argument in x2. All non-video
// requests (notably Binder and graphics) go directly to the kernel.
int ioctl(int fd, int request, void *arg) {
    unsigned long cmd = (unsigned)request;
    if (_IOC_TYPE(cmd) != 'V') return syscall(SYS_ioctl, fd, cmd, arg);
    switch (cmd) {
    case VIDIOC_QUERYCAP: {
        struct v4l2_capability *cap = arg;
        memset(cap, 0, sizeof(*cap));
        strcpy((char *)cap->driver, "wasmdroid");
        strcpy((char *)cap->card, "Browser camera");
        cap->device_caps = V4L2_CAP_VIDEO_CAPTURE | V4L2_CAP_STREAMING;
        cap->capabilities = cap->device_caps | V4L2_CAP_DEVICE_CAPS;
        return 0;
    }
    case VIDIOC_ENUM_FMT: {
        struct v4l2_fmtdesc *f = arg;
        if (f->index) return fail(EINVAL);
        f->pixelformat = V4L2_PIX_FMT_MJPEG;
        f->flags = V4L2_FMT_FLAG_COMPRESSED;
        return 0;
    }
    case VIDIOC_ENUM_FRAMESIZES: {
        struct v4l2_frmsizeenum *s = arg;
        if (s->index) return fail(EINVAL);
        s->type = V4L2_FRMSIZE_TYPE_DISCRETE;
        s->discrete = (struct v4l2_frmsize_discrete){WIDTH, HEIGHT};
        return 0;
    }
    case VIDIOC_ENUM_FRAMEINTERVALS: {
        struct v4l2_frmivalenum *i = arg;
        if (i->index) return fail(EINVAL);
        i->type = V4L2_FRMIVAL_TYPE_DISCRETE;
        i->discrete = (struct v4l2_fract){1, FPS};
        return 0;
    }
    case VIDIOC_S_FMT:
        ((struct v4l2_format *)arg)->fmt.pix.sizeimage = SLOT;
        return 0;
    case VIDIOC_G_PARM:
    case VIDIOC_S_PARM: {
        struct v4l2_captureparm *p = &((struct v4l2_streamparm *)arg)->parm.capture;
        p->capability = V4L2_CAP_TIMEPERFRAME;
        p->timeperframe = (struct v4l2_fract){1, FPS};
        return 0;
    }
    case VIDIOC_REQBUFS: {
        unsigned count = ((struct v4l2_requestbuffers *)arg)->count;
        if (count > SLOTS) return fail(EINVAL);
        atomic_store(&queued, 0);
        return ftruncate(fd, count * SLOT);
    }
    case VIDIOC_QUERYBUF: {
        struct v4l2_buffer *b = arg;
        if (b->index >= SLOTS) return fail(EINVAL);
        b->length = SLOT;
        b->m.offset = b->index * SLOT;
        return 0;
    }
    case VIDIOC_QBUF: {
        unsigned index = ((struct v4l2_buffer *)arg)->index;
        if (index >= SLOTS) return fail(EINVAL);
        atomic_fetch_or(&queued, 1u << index);
        return 0;
    }
    case VIDIOC_DQBUF:
        return dequeue(fd, arg);
    case VIDIOC_STREAMON:
    case VIDIOC_STREAMOFF:
        return 0;
    default:
        return fail(EINVAL);
    }
}
