// Included by files.c so locks use the same private handles and parent pins.
// Bytes [0, 4096) hold advisory data. The lease never overlaps a marker.
#define LEASE_BYTE 4096

static const WCHAR upgradeLock[] = L"windows-upgrade.lock";

static BOOL guardName(const WCHAR *name, DWORD length) {
    static const WCHAR *const guards[] = {upgradeLock, L"migration.lock", L"settings.lock", L"catalog.lock"};
    for (unsigned i = 0; i < COUNT(guards); ++i)
        if (CompareStringOrdinal(name, length, guards[i], -1, FALSE) == CSTR_EQUAL) return TRUE;
    return FALSE;
}

// Enumerate the pinned directory only when a new lock is needed. A game
// or upgrade starts empty. Root guards can be installed alongside each other.
static DWORD allowNewLock(HANDLE parent, const WCHAR *leaf) {
    BOOL guards = lstrcmpW(leaf, L"session.lock") && lstrcmpW(leaf, upgradeLock);
    union { FILE_FULL_DIR_INFO entry; BYTE bytes[1024]; } buffer;
    FILE_INFO_BY_HANDLE_CLASS query = FileFullDirectoryRestartInfo;
    for (;;) {
        if (!GetFileInformationByHandleEx(parent, query, &buffer, sizeof(buffer))) {
            DWORD error = GetLastError();
            return error == ERROR_NO_MORE_FILES ? ERROR_SUCCESS : error;
        }
        query = FileFullDirectoryInfo;
        FILE_FULL_DIR_INFO *entry = &buffer.entry;
        for (;;) {
            const WCHAR *name = entry->FileName;
            DWORD n = entry->FileNameLength / sizeof(WCHAR);
            if (!(n == 1 && name[0] == L'.') && !(n == 2 && name[0] == L'.' && name[1] == L'.') &&
                !(guards && !(entry->FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) &&
                  guardName(name, n))) return ERROR_FILE_NOT_FOUND;
            if (!entry->NextEntryOffset) break;
            entry = (FILE_FULL_DIR_INFO *)((BYTE *)entry + entry->NextEntryOffset);
        }
    }
}

static DWORD openLock(File *f, const WCHAR *sid) {
    HANDLE parent = f->parents[f->depth-1];
    DWORD length = lstrlenW(f->leaf);
    if (!guardName(f->leaf, length) && lstrcmpW(f->leaf, L"session.lock")) return ERROR_INVALID_NAME;
    BOOL shared = f->mode == SHARED_LOCK || f->mode == NEW_SHARED_LOCK;
    DWORD access = READ_CONTROL | FILE_READ_DATA | (shared ? 0 : FILE_WRITE_DATA);
    DWORD share = FILE_SHARE_READ | FILE_SHARE_WRITE;
    DWORD error = openAt(parent, f->leaf, length, FALSE, FALSE, access, share, NULL, &f->file);
    if (error == ERROR_FILE_NOT_FOUND && f->mode >= NEW_SHARED_LOCK) {
        error = allowNewLock(parent, f->leaf);
        if (!error) {
            PSECURITY_DESCRIPTOR sd = creation(sid);
            if (!sd) return ERROR_ACCESS_DENIED;
            error = openAt(parent, f->leaf, length, FALSE, FALSE, access, share, sd, &f->file);
            LocalFree(sd);
        }
        // A concurrent first opener can win before or during enumeration.
        if (error == ERROR_FILE_NOT_FOUND || error == ERROR_FILE_EXISTS || error == ERROR_ALREADY_EXISTS)
            error = openAt(parent, f->leaf, length, FALSE, FALSE, access, share, NULL, &f->file);
    }
    if (error) return error;
    DWORD flags;
    if (!GetHandleInformation(f->file, &flags) || (flags & HANDLE_FLAG_INHERIT)) return ERROR_ACCESS_DENIED;
    OVERLAPPED range = {.Offset = LEASE_BYTE};
    flags = LOCKFILE_FAIL_IMMEDIATELY | (shared ? 0 : LOCKFILE_EXCLUSIVE_LOCK);
    if (!LockFileEx(f->file, flags, 0, 1, 0, &range)) return GetLastError();
    // CloseHandle releases the range on every failure, normal close or exit.
    if (!snapshot(f, f->file, &f->stamp, FALSE)) return ERROR_ACCESS_DENIED;
    return tames_file_check(f, FALSE);
}

EXPORT DWORD tames_lock_mark(File *f, const BYTE *bytes, DWORD size) {
    if ((f->mode != EXCLUSIVE_LOCK && f->mode != NEW_EXCLUSIVE_LOCK) ||
        !size || size > 11 || tames_file_check(f, FALSE)) return ERROR_INVALID_PARAMETER;
    LARGE_INTEGER start = {0};
    DWORD n;
    if (!SetFilePointerEx(f->file, start, NULL, FILE_BEGIN) ||
        !WriteFile(f->file, bytes, size, &n, NULL) || n != size || !SetEndOfFile(f->file))
        return ERROR_WRITE_FAULT;
    Stamp after;
    if (!snapshot(f, f->file, &after, FALSE) || after.size.QuadPart != size) return STALE;
    f->stamp.size = after.size;
    f->stamp.written = after.written;
    f->stamp.changed = after.changed;
    return same(&after, &f->stamp) ? tames_file_check(f, TRUE) : STALE;
}
