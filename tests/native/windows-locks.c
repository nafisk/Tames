// Private PC check. Start in a fresh owner-only local NTFS directory.
#include "../../native/windows/files.c"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

static WCHAR root[1024];

static DWORD attempt(const WCHAR *name, DWORD mode, Result *out) {
    WCHAR path[1100];
    lstrcpyW(path, root);
    lstrcatW(path, name);
    return tames_file_open(path, lstrlenW(path), mode, out);
}

static File *checked(const WCHAR *name, DWORD mode) {
    Result out;
    DWORD error = attempt(name, mode, &out);
    if (error) fprintf(stderr, "Open mode %lu failed with %lu\n", mode, error);
    assert(!error);
    DWORD flags;
    assert(GetHandleInformation(out.file->file, &flags) && !(flags & HANDLE_FLAG_INHERIT));
    for (DWORD i = 0; i < out.file->depth; ++i)
        assert(GetHandleInformation(out.file->parents[i], &flags) && !(flags & HANDLE_FLAG_INHERIT));
    return out.file;
}

static void busy(const WCHAR *name, DWORD mode) {
    Result out;
    ULONGLONG start = GetTickCount64();
    assert(attempt(name, mode, &out) == ERROR_LOCK_VIOLATION);
    assert(GetTickCount64() - start < 2000);
}

static const WCHAR game[] = L"game\\session.lock";
static const WCHAR upgrade[] = L"windows-upgrade.lock";
static const WCHAR catalog[] = L"catalog.lock";
static const WCHAR settings[] = L"settings.lock";

int main(int argc, char **argv) {
    DWORD length = GetCurrentDirectoryW(COUNT(root), root);
    assert(length && length < 950);
    lstrcatW(root, L"\\private\\");
    if (argc == 3 && !strcmp(argv[1], "owner")) {
        checked(upgrade, SHARED_LOCK);
        File *session = checked(game, NEW_EXCLUSIVE_LOCK);
        assert(!tames_lock_mark(session, (const BYTE *)"4294967295\n", 11));
        checked(settings, EXCLUSIVE_LOCK);
        File *guard = checked(catalog, EXCLUSIVE_LOCK);
        assert(!tames_lock_mark(guard, (const BYTE *)"1", 1));
        HANDLE ready = (HANDLE)(uintptr_t)strtoull(argv[2], NULL, 10);
        assert(SetEvent(ready));
        Sleep(15000);
        return 1;
    }
    root[lstrlenW(root)-1] = 0;
    tames_file_close(checked(L"", CREATE_DIR));
    lstrcatW(root, L"\\");
    File *reader = checked(upgrade, NEW_SHARED_LOCK);
    assert(tames_lock_mark(reader, (const BYTE *)"1", 1) == ERROR_INVALID_PARAMETER);
    tames_file_close(checked(settings, NEW_EXCLUSIVE_LOCK));
    tames_file_close(checked(catalog, NEW_EXCLUSIVE_LOCK));
    tames_file_close(checked(L"game", CREATE_DIR));

    SECURITY_ATTRIBUTES sa = {sizeof(sa), NULL, TRUE};
    HANDLE ready = CreateEventW(&sa, TRUE, FALSE, NULL);
    WCHAR exe[1024], command[96];
    length = GetModuleFileNameW(NULL, exe, COUNT(exe));
    assert(ready && length && length < COUNT(exe));
    assert(swprintf(command, COUNT(command), L"locks.exe owner %llu", (unsigned long long)(uintptr_t)ready) > 0);
    STARTUPINFOW startup = {.cb = sizeof(startup)};
    PROCESS_INFORMATION child;
    assert(CreateProcessW(exe, command, NULL, NULL, TRUE, 0, NULL, NULL, &startup, &child));
    HANDLE wait[] = {ready, child.hProcess};
    assert(WaitForMultipleObjects(2, wait, FALSE, 5000) == WAIT_OBJECT_0);
    CloseHandle(ready);
    CloseHandle(child.hThread);
    tames_file_close(checked(upgrade, SHARED_LOCK));
    busy(upgrade, EXCLUSIVE_LOCK);
    busy(settings, EXCLUSIVE_LOCK);
    busy(catalog, EXCLUSIVE_LOCK);
    busy(game, SHARED_LOCK);
    busy(game, NEW_EXCLUSIVE_LOCK);
    File *pid = checked(game, PRIVATE_READ);
    BYTE bytes[11];
    assert(!tames_file_read(pid, 0, bytes, 11) && !memcmp(bytes, "4294967295\n", 11));
    tames_file_close(pid);
    WCHAR path[1100];
    lstrcpyW(path, root);
    lstrcatW(path, game);
    assert(!DeleteFileW(path) && GetLastError() == ERROR_SHARING_VIOLATION);
    busy(game, EXCLUSIVE_LOCK);
    assert(TerminateProcess(child.hProcess, 7));
    assert(WaitForSingleObject(child.hProcess, 5000) == WAIT_OBJECT_0);
    CloseHandle(child.hProcess);
    busy(upgrade, EXCLUSIVE_LOCK);
    tames_file_close(reader);
    tames_file_close(checked(upgrade, EXCLUSIVE_LOCK));
    tames_file_close(checked(settings, EXCLUSIVE_LOCK));
    File *guard = checked(catalog, EXCLUSIVE_LOCK);
    assert(!tames_file_read(guard, 0, bytes, 1) && bytes[0] == '1');
    tames_file_close(guard);
    File *session = checked(game, EXCLUSIVE_LOCK);
    assert(!tames_lock_mark(session, (const BYTE *)"1\n", 2));
    assert(!tames_file_check(session, FALSE) && session->stamp.size.QuadPart == 2);
    busy(game, SHARED_LOCK);
    tames_file_close(session);
    assert(DeleteFileW(path));
    tames_file_close(checked(L"game\\save", CREATE_FILE));
    Result out;
    assert(attempt(game, NEW_EXCLUSIVE_LOCK, &out) == ERROR_FILE_NOT_FOUND);
    assert(GetFileAttributesW(path) == INVALID_FILE_ATTRIBUTES && GetLastError() == ERROR_FILE_NOT_FOUND);
    puts("Shared leases, busy probes, marker access, deletion denial, exit and missing lock checks passed.");
    return 0;
}
