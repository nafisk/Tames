// macOS migration preflight. Only report PIDs. Never send command lines,
// file arguments or environment strings to the player or its logs.
#define __STDC_WANT_LIB_EXT1__ 1
#include <sys/types.h>
#include <sys/sysctl.h>
#include <sys/proc.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

enum match { OTHER, PLAYER, UNKNOWN };

static int launcher(const char *path) {
    const char *slash = strrchr(path, '/');
    const char *name = slash ? slash + 1 : path;
    return !strcmp(name, "tames") || !strcmp(name, "termgba") ||
           !strcmp(name, "terminal.mjs");
}

// KERN_PROCARGS2 starts with argc, an executable path and NUL padding,
// followed by the argv strings. Stop at the script, before game arguments.
static enum match entry(const char *data, size_t size) {
    int argc;
    if (size <= sizeof(argc)) return UNKNOWN;
    memcpy(&argc, data, sizeof(argc));
    if (argc < 1) return UNKNOWN;
    const char *end = data + size;
    const char *p = memchr(data + sizeof(argc), 0, size - sizeof(argc));
    if (!p) return UNKNOWN;
    while (p < end && !*p) ++p;
    int skip = 0, literal = 0, optional_value = 0;
    for (int i = 0; i < argc; ++i) {
        const char *arg = p;
        const char *nul = memchr(arg, 0, (size_t)(end - arg));
        if (!nul) return UNKNOWN;
        p = nul + 1;
        if (i == 0) continue;
        if (skip) { skip = 0; continue; }
        if (literal || *arg != '-') {
            if (launcher(arg)) return PLAYER;
            if (!optional_value) return OTHER;
            // An unfamiliar option may take its value as a separate word.
            // Check the next possible script too, without reporting the value.
            optional_value = 0;
            continue;
        }
        optional_value = 0;
        if (!strcmp(arg, "--")) { literal = 1; continue; }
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

static enum match inspect(pid_t pid, char *data, size_t capacity) {
    int query[] = {CTL_KERN, KERN_PROCARGS2, pid};
    size_t size = capacity;
    if (sysctl(query, 3, data, &size, NULL, 0))
        return errno == ESRCH ? OTHER : unresolved(pid);
    enum match result = entry(data, size);
    memset_s(data, capacity, 0, size);
    return result == UNKNOWN ? unresolved(pid) : result;
}

int main(void) {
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
    for (size_t i = 0; i < size / sizeof(*all); ++i) {
        const struct extern_proc *proc = &all[i].kp_proc;
        if (proc->p_pid == caller || proc->p_stat == SZOMB) continue;
        const char *name = proc->p_comm;
        enum match result = OTHER;
        if (launcher(name)) result = PLAYER;
        else if (!strcmp(name, "node") || !strcmp(name, "nodejs"))
            result = inspect(proc->p_pid, data, (size_t)max);
        if (result == UNKNOWN) status = 2;
        if (result == PLAYER) {
            // One definite match is sufficient to refuse migration, even
            // if a different process could not be identified.
            status = printf("%d\n", proc->p_pid) < 0 || fflush(stdout) == EOF ? 2 : 0;
            break;
        }
    }
    free(data);
    free(all);
    return status;
}
