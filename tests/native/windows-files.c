// Private PC check. Run in a fresh, empty, owner-only local NTFS directory.
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <assert.h>
#include <stdio.h>
#include <string.h>

static int fake = 1, classifications;
static DWORD WINAPI deviceForTest(LPCWSTR drive, LPWSTR device, DWORD size) {
    if (!fake) return QueryDosDeviceW(drive, device, size);
    lstrcpyW(device, fake == 1 ? L"\\Device\\Mup\\fake" : L"\\Device\\HarddiskVolume1");
    return lstrlenW(device)+1;
}
static UINT WINAPI typeForTest(LPCWSTR drive) {
    ++classifications;
    return fake ? DRIVE_REMOTE : GetDriveTypeW(drive);
}

#define QueryDosDeviceW deviceForTest
#define GetDriveTypeW typeForTest
#include "../../native/windows/files.c"

static DWORD attempt(const WCHAR *path, DWORD mode, Result *out) {
    return tames_file_open(path, lstrlenW(path), mode, out);
}

static Result checked(const WCHAR *path, DWORD mode) {
    Result result;
    DWORD error = attempt(path, mode, &result);
    if (error) fprintf(stderr, "Open mode %lu failed with %lu\n", mode, error);
    assert(!error);
    return result;
}

int main(int argc, char **argv) {
    Result out;
    assert(tames_files_abi() == 1);
    assert(attempt(L"X:\\fake.gba", SOURCE, &out) == ERROR_BAD_NETPATH && !classifications);
    fake = 2;
    assert(attempt(L"X:\\fake.gba", CREATE_FILE, &out) == ERROR_BAD_NETPATH && classifications == 1);
    assert(attempt(L"X:\\game:stream", SOURCE, &out) == ERROR_INVALID_NAME);
    assert(attempt(L"X:\\NUL.gba", SOURCE, &out) == ERROR_INVALID_NAME);
    fake = 0;

    WCHAR dir[1024], path[1100], link[1100];
    DWORD length = GetCurrentDirectoryW(COUNT(dir), dir);
    assert(length && length < 950);
    if (argc == 2 && !strcmp(argv[1], "junction")) {
        lstrcatW(dir, L"\\junction\\game \x03a9.gba");
        assert(attempt(dir, SOURCE, &out) != ERROR_SUCCESS);
        assert(attempt(dir, PRIVATE_READ, &out) != ERROR_SUCCESS);
        puts("Junction refused.");
        return 0;
    }
    lstrcatW(dir, L"\\private");
    out = checked(dir, CREATE_DIR);
    tames_file_close(out.file);
    lstrcpyW(path, dir);
    lstrcatW(path, L"\\game \x03a9.gba");
    out = checked(path, CREATE_FILE);
    assert(!tames_file_append(out.file, (const BYTE *)"test", 4));
    assert(!tames_file_check(out.file, TRUE));
    tames_file_close(out.file);
    DWORD collision = attempt(path, CREATE_FILE, &out);
    assert(collision == ERROR_FILE_EXISTS || collision == ERROR_ALREADY_EXISTS);
    out = checked(path, PRIVATE_READ);
    BYTE bytes[4];
    assert(!tames_file_read(out.file, 1, bytes, 3));
    assert(bytes[0] == 'e' && bytes[1] == 's' && bytes[2] == 't');
    assert(tames_file_read(out.file, 2, bytes, 3) == ERROR_INVALID_PARAMETER);
    lstrcpyW(link, dir);
    lstrcatW(link, L"-moved");
    assert(!MoveFileW(dir, link));
    lstrcpyW(link, dir);
    lstrcatW(link, L"\\second");
    assert(CreateHardLinkW(link, path, NULL));
    assert(tames_file_check(out.file, FALSE) == STALE);
    tames_file_close(out.file);
    assert(attempt(path, PRIVATE_READ, &out) == ERROR_ACCESS_DENIED);
    out = checked(path, SOURCE);
    assert(!tames_file_read(out.file, 0, bytes, 4) && bytes[0] == 't');
    tames_file_close(out.file);
    assert(DeleteFileW(link));
    puts("Private creation, source, ranges, pins, mapping and link checks passed.");
    return 0;
}
