#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/openat2.h>
#include <stdio.h>
#include <sys/file.h>
#include <sys/syscall.h>
#include <unistd.h>

// Return the actual descriptor so the caller's close also releases its lock.
// Never fall back to following parent links when the kernel lacks openat2.
int tames_open(const char *path, unsigned flags, unsigned mode, unsigned lock) {
    struct open_how how = {
        .flags = flags | O_CLOEXEC,
        .mode = flags & O_CREAT ? mode : 0,
        .resolve = RESOLVE_NO_SYMLINKS
    };
    int fd = syscall(SYS_openat2, AT_FDCWD, path, &how, sizeof how);
    if (fd < 0) return -errno;
    if (lock && flock(fd, lock | LOCK_NB)) {
        int error = errno;
        close(fd);
        return -error;
    }
    return fd;
}

int tames_rename(const char *from, const char *to) {
    return renameat2(AT_FDCWD, from, AT_FDCWD, to, RENAME_NOREPLACE);
}
