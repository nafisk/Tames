// A short-lived foreground probe. stdin and fd 3 identify the caller's
// terminal. Only /dev/tty receives queries. stdout is a private pipe.
#define _DARWIN_C_SOURCE
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/select.h>
#include <sys/stat.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

static int64_t millis(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static int foreground(int fd) {
    return tcgetpgrp(fd) == getpgrp();
}

int main(int argc, char **argv) {
    struct stat input, output;
    if (argc != 2 || strlen(argv[1]) > 512 ||
        fstat(0, &input) || fstat(3, &output) || input.st_rdev != output.st_rdev ||
        !foreground(0) || !foreground(3)) return 1;
    int fd = open("/dev/tty", O_RDWR | O_NONBLOCK | O_NOCTTY);
    struct termios saved, attr;
    if (fd < 0 || fd >= FD_SETSIZE || !foreground(fd) || tcgetattr(fd, &saved) ||
        !(saved.c_lflag & ICANON) || !(saved.c_lflag & ECHO)) return 1;

    // Do not let a catchable signal leave the terminal in noncanonical mode.
    sigset_t blocked;
    sigfillset(&blocked);
    if (sigprocmask(SIG_BLOCK, &blocked, NULL)) return 1;
    attr = saved;
    attr.c_lflag &= ~(ICANON | ECHO);
    attr.c_cc[VMIN] = 1;
    attr.c_cc[VTIME] = 0;
    if (!foreground(fd) || tcsetattr(fd, TCSANOW, &attr)) return 1;
    char bytes[4096];
    size_t count = 0, size = strlen(argv[1]);
    int pending;
    if (ioctl(fd, FIONREAD, &pending) == 0 && pending == 0 && foreground(fd) &&
        write(fd, argv[1], size) == (ssize_t)size) {
        int64_t end = millis() + 320, remaining;
        while (count < sizeof(bytes) && (remaining = end - millis()) > 0) {
            fd_set set;
            FD_ZERO(&set);
            FD_SET(fd, &set);
            struct timeval wait = {0, (int)remaining * 1000};
            if (select(fd + 1, &set, NULL, NULL, &wait) <= 0 || !foreground(fd)) break;
            ssize_t n = read(fd, bytes + count, sizeof(bytes) - count);
            if (n <= 0) break;
            count += (size_t)n;
        }
    }
    if (tcsetattr(fd, TCSANOW, &saved)) return 1;
    return fwrite(bytes, 1, count, stdout) == count ? 0 : 1;
}
