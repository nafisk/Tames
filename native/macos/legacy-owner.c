#ifdef __linux__
#define _GNU_SOURCE
#endif
// Local migration preflight. Only report PIDs. Never send command lines,
// file arguments or environment strings to the player or its logs.
#define __STDC_WANT_LIB_EXT1__ 1
#include <sys/types.h>
#ifdef __linux__
#include <dirent.h>
#include <fcntl.h>
#else
#include <sys/sysctl.h>
#include <sys/proc.h>
#endif
#include <sys/stat.h>
#include <limits.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

enum match { OTHER, PLAYER, POSSIBLE, UNKNOWN };

static int launcher(const char *path) {
    const char *slash = strrchr(path, '/');
    const char *name = slash ? slash + 1 : path;
    return !strcmp(name, "tames") || !strcmp(name, "termgba") ||
           !strcmp(name, "terminal.mjs");
}

// Match whole components in live argv. Resolving the script itself would
// lose a running writer when a checkout moves to the new layout.
static const char *suffix(const char *path, const char *relative) {
    size_t length = strlen(path), n = strlen(relative);
    if (length < n) return NULL;
    const char *start = path + length - n;
    return (start == path || start[-1] == '/') && !strcmp(start, relative) ? start : NULL;
}

// Check only fixed installation markers. Never open another process's files.
static int marker(const char *script, size_t prefix, const char *name) {
    char path[PATH_MAX];
    if (prefix + strlen(name) >= sizeof(path)) return -1;
    memcpy(path, script, prefix);
    memcpy(path + prefix, name, strlen(name) + 1);
    struct stat st;
    if (lstat(path, &st)) return errno == ENOENT ? 0 : -1;
    return S_ISREG(st.st_mode) ? 1 : -1;
}

static enum match writer(const char *script, const char *next, int ffi) {
    // P012 keeps these roles in argv through the last three-slot build.
    if (suffix(script, "src/app/v1-entry.mjs")) {
        if (next && (!strcmp(next, "controller") || !strcmp(next, "runner") ||
                     !strcmp(next, "recovery") || !strcmp(next, "reconcile"))) return PLAYER;
        return POSSIBLE;
    }
    const char *root_entry = suffix(script, "app.mjs");
    int controller = root_entry != NULL;
    if (!root_entry) root_entry = suffix(script, "host/child.mjs");
    if (!root_entry) root_entry = suffix(script, "host/recovery.mjs");
    if (!root_entry) root_entry = suffix(script, "host/reconcile.mjs");
    if (!root_entry) root_entry = suffix(script, "ui/view.mjs");
    if (!root_entry) return OTHER;

    // The archived launcher execs an absolute app.mjs followed by its
    // original launcher path. A Home import has exactly the same argv.
    int launched = controller && next && launcher(next);
    if (*script != '/') {
        if (suffix(script, "src/app/app.mjs")) return OTHER;
        return launched || (ffi && !controller) ? POSSIBLE : OTHER;
    }
    size_t prefix = (size_t)(root_entry - script);
    int terminal = marker(script, prefix, "terminal.mjs");
    if (terminal < 0) return POSSIBLE;
    if (terminal && launched) return PLAYER;
    const char *markers[] = {"storage/legacy-owner.c", "native/macos/legacy-owner.c",
                             ".native/legacy-owner"};
    for (size_t i = 0; i < sizeof(markers) / sizeof(*markers); ++i) {
        int found = marker(script, prefix, markers[i]);
        if (found < 0) return POSSIBLE;
        if (found) return terminal ? PLAYER : POSSIBLE;
    }
    if (terminal) return POSSIBLE;
    if (suffix(script, "src/app/app.mjs")) return OTHER;
    // A new file at the old path cannot disprove a live execve signature.
    // Without that signature, an ordinary existing app.mjs is unrelated.
    struct stat st;
    int signature = ffi && launched && *next == '/';
    if (lstat(script, &st) == 0) return signature ? POSSIBLE : OTHER;
    if (errno != ENOENT) return POSSIBLE;
    if (signature) return PLAYER;
    return ffi || launched ? POSSIBLE : OTHER;
}

// Only the immediate role or launcher can qualify a script.
static enum match entry(const char *data, size_t size, int upgrade) {
#ifdef __linux__
    const char *p = data, *end = data + size;
    int argc = 0;
    for (size_t i = 0; i < size; ++i) argc += data[i] == 0;
    if (!argc || end[-1]) return UNKNOWN;
#else
    int argc;
    if (size <= sizeof(argc)) return UNKNOWN;
    memcpy(&argc, data, sizeof(argc));
    if (argc < 1) return UNKNOWN;
    const char *end = data + size;
    const char *p = memchr(data + sizeof(argc), 0, size - sizeof(argc));
    if (!p) return UNKNOWN;
    while (p < end && !*p) ++p;
#endif
    int skip = 0, literal = 0, optional_value = 0, ffi = 0;
    for (int i = 0; i < argc; ++i) {
        const char *arg = p;
        const char *nul = memchr(arg, 0, (size_t)(end - arg));
        if (!nul) return UNKNOWN;
        p = nul + 1;
        if (i == 0) continue;
        if (skip) { skip = 0; continue; }
        if (literal || *arg != '-') {
            if (launcher(arg)) return PLAYER;
            if (upgrade) {
                const char *next = i + 1 < argc ? p : NULL;
                if (next && !memchr(next, 0, (size_t)(end - next))) return UNKNOWN;
                enum match found = writer(arg, next, ffi);
                if (found != OTHER) return optional_value ? POSSIBLE : found;
            }
            if (!optional_value) return OTHER;
            // An unfamiliar option may take its value as a separate word.
            // Check the next possible script too, without reporting the value.
            optional_value = 0;
            continue;
        }
        optional_value = 0;
        if (!strcmp(arg, "--")) { literal = 1; continue; }
        if (!strcmp(arg, "--experimental-ffi")) ffi = 1;
        if (upgrade && (!strncmp(arg, "--eval=", 7) || !strncmp(arg, "--print=", 8) ||
                        !strcmp(arg, "--check") || !strcmp(arg, "-c"))) return OTHER;
        if (upgrade && (!strcmp(arg, "--trace-warnings") || !strcmp(arg, "--trace-uncaught")))
            continue;
        if (!strcmp(arg, "-e") || !strcmp(arg, "--eval") ||
            !strcmp(arg, "-p") || !strcmp(arg, "--print") || !strcmp(arg, "-"))
            return OTHER;
        if (!strcmp(arg, "-r") || !strcmp(arg, "--require") ||
            !strcmp(arg, "--import") || !strcmp(arg, "--loader") ||
            !strcmp(arg, "--experimental-loader") || !strcmp(arg, "--conditions") ||
            !strcmp(arg, "-C") || !strcmp(arg, "--env-file")) skip = 1;
        else if (!strchr(arg, '=') && strcmp(arg, "--experimental-ffi") &&
                 strcmp(arg, "--no-warnings") && strcmp(arg, "--enable-source-maps") &&
                 strcmp(arg, "--test")) optional_value = 1;
    }
    return OTHER;
}

#ifdef __linux__
// Only inspect Node processes owned by this account. An open /proc/<pid>
// directory pins the lookup to the original process if the PID is reused.
static enum match inspect(int dir, int upgrade) {
    struct stat st;
    if (fstat(dir, &st)) return UNKNOWN;
    if (st.st_uid != geteuid()) return OTHER;
    int fd = openat(dir, "comm", O_RDONLY);
    if (fd < 0) return errno == ENOENT || errno == ESRCH ? OTHER : UNKNOWN;
    char name[64];
    ssize_t n = read(fd, name, sizeof name - 1);
    close(fd);
    if (n < 1) return UNKNOWN;
    name[n-1] = 0;
    if (launcher(name)) return PLAYER;
    if (strcmp(name, "node") && strcmp(name, "nodejs")) return OTHER;
    fd = openat(dir, "cmdline", O_RDONLY);
    if (fd < 0) return errno == ENOENT || errno == ESRCH ? OTHER : UNKNOWN;
    char data[131072];
    size_t size = 0;
    while (size < sizeof data && (n = read(fd, data + size, sizeof data - size)) > 0)
        size += (size_t)n;
    close(fd);
    if (n < 0 || size == sizeof data) return UNKNOWN;
    return size ? entry(data, size, upgrade) : OTHER;
}

int main(int argc, char **argv) {
    int upgrade = argc == 2 && !strcmp(argv[1], "--upgrade");
    if (argc != 1 && !upgrade) return 2;
    DIR *proc = opendir("/proc");
    if (!proc) return 2;
    int status = 0, seen = 0;
    for (;;) {
        errno = 0;
        struct dirent *d = readdir(proc);
        if (!d) {
            if (errno || !seen) status = 2;
            break;
        }
        if (d->d_name[0] < '0' || d->d_name[0] > '9') continue;
        pid_t pid = atoi(d->d_name);
        if (pid == getppid()) { seen = 1; continue; }
        int dir = openat(dirfd(proc), d->d_name, O_DIRECTORY | O_RDONLY);
        if (dir < 0) {
            if (errno != ENOENT && errno != ESRCH) status = 2;
            continue;
        }
        enum match m = inspect(dir, upgrade);
        close(dir);
        if (m == UNKNOWN) status = 2;
        if (m == PLAYER || m == POSSIBLE) {
            closedir(proc);
            if (printf("%d\n", pid) < 0 || fflush(stdout) == EOF) return 2;
            return m == PLAYER ? 0 : 3;
        }
    }
    closedir(proc);
    if (upgrade && !status && puts("clear") == EOF) return 2;
    return status;
}
#else
// A process can exit between the two sysctls. Only discard it after the
// kernel confirms it cannot be writing. Access denial remains uncertain.
static enum match unresolved(pid_t pid) {
    struct kinfo_proc info;
    size_t size = sizeof(info);
    int query[] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
    if (sysctl(query, 4, &info, &size, NULL, 0)) return UNKNOWN;
    if (!size || (size == sizeof(info) && info.kp_proc.p_stat == SZOMB)) return OTHER;
    return UNKNOWN;
}

static enum match inspect(pid_t pid, char *data, size_t capacity, int upgrade) {
    int query[] = {CTL_KERN, KERN_PROCARGS2, pid};
    size_t size = capacity;
    if (sysctl(query, 3, data, &size, NULL, 0))
        return errno == ESRCH ? OTHER : unresolved(pid);
    enum match result = entry(data, size, upgrade);
    memset_s(data, capacity, 0, size);
    return result == UNKNOWN ? unresolved(pid) : result;
}

int main(int argc, char **argv) {
    // The installed three-slot player must still check only flat writers.
    int upgrade = argc == 2 && !strcmp(argv[1], "--upgrade");
    if (argc != 1 && !upgrade) return 2;
    const pid_t caller = getppid();
    int query[] = {CTL_KERN, KERN_PROC, KERN_PROC_UID, (int)geteuid()};
    size_t size = 0;
    if (sysctl(query, 4, NULL, &size, NULL, 0) || !size) return 2;
    size += 32 * sizeof(struct kinfo_proc);
    struct kinfo_proc *all = malloc(size);
    if (!all || sysctl(query, 4, all, &size, NULL, 0) ||
        !size || size % sizeof(*all)) return 2;

    int max = 0, limit[] = {CTL_KERN, KERN_ARGMAX};
    size_t len = sizeof(max);
    if (sysctl(limit, 2, &max, &len, NULL, 0) || max <= 0) return 2;
    char *data = malloc((size_t)max);
    if (!data) return 2;
    int status = 0;
    pid_t owner = 0;
    for (size_t i = 0; i < size / sizeof(*all); ++i) {
        const struct extern_proc *proc = &all[i].kp_proc;
        if (proc->p_pid == caller || proc->p_stat == SZOMB) continue;
        const char *name = proc->p_comm;
        enum match result = OTHER;
        if (launcher(name)) result = PLAYER;
        else if (!strcmp(name, "node") || !strcmp(name, "nodejs"))
            result = inspect(proc->p_pid, data, (size_t)max, upgrade);
        if (result == UNKNOWN && !owner) status = 2;
        if (result == POSSIBLE) {
            status = 3;
            owner = proc->p_pid;
        }
        if (result == PLAYER) {
            // One definite match is sufficient to refuse migration, even
            // if a different process could not be identified.
            owner = proc->p_pid;
            status = 0;
            break;
        }
    }
    free(data);
    free(all);
    if (owner) {
        if (printf("%d\n", owner) < 0 || fflush(stdout) == EOF) return 2;
    } else if (upgrade && !status) {
        // A pre-upgrade probe ignores arguments and returns empty stdout.
        if (puts("clear") == EOF || fflush(stdout) == EOF) return 2;
    }
    return status;
}
#endif
