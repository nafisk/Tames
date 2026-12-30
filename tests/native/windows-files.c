// Private PC check. Run in a fresh, empty, owner-only local NTFS directory.
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winternl.h>
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>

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

// Model an ordinary readable folder without permission to inspect its ACL.
// No security descriptor on the test machine is changed.
static BOOL denyControl;
static BOOL denied(ACCESS_MASK access, POBJECT_ATTRIBUTES attrs) {
    UNICODE_STRING *name = attrs->ObjectName;
    return denyControl && (access & READ_CONTROL) && name->Length == 7*sizeof(WCHAR) &&
        CompareStringOrdinal(name->Buffer, 7, L"private", 7, TRUE) == CSTR_EQUAL;
}

static BOOL unsupported;
static int replacements, failFlush;
static BOOL WINAPI replaceForTest(HANDLE file, FILE_INFO_BY_HANDLE_CLASS kind, LPVOID data, DWORD size) {
    assert((int)kind == 22 && *(DWORD *)data == 3);
    ++replacements;
    if (!unsupported) return SetFileInformationByHandle(file, kind, data, size);
    SetLastError(ERROR_NOT_SUPPORTED);
    return FALSE;
}
static BOOL WINAPI flushForTest(HANDLE file) {
    if (failFlush && !--failFlush) {
        SetLastError(ERROR_WRITE_FAULT);
        return FALSE;
    }
    return FlushFileBuffers(file);
}

#define SetFileInformationByHandle replaceForTest
#define FlushFileBuffers flushForTest
#define NtCreateFile(handle, access, attrs, ...) \
    (denied((access), (attrs)) ? (NTSTATUS)0xc0000022 : NtCreateFile(handle, access, attrs, __VA_ARGS__))
#define QueryDosDeviceW deviceForTest
#define GetDriveTypeW typeForTest
#include "../../native/windows/files.c"

static DWORD attempt(WCHAR *path, DWORD mode, Result *out) {
    return tames_file_open(path, lstrlenW(path), mode, out);
}

static Result checked(WCHAR *path, DWORD mode) {
    Result result;
    DWORD error = attempt(path, mode, &result);
    if (error) fprintf(stderr, "Open mode %lu failed with %lu\n", mode, error);
    assert(!error);
    return result;
}

static void verifyBytes(File *file, const char *expected) {
    BYTE bytes[4];
    assert(!tames_file_read(file, 0, bytes, 4) && !memcmp(bytes, expected, 4));
}

static File *staged(WCHAR *path, const char *value) {
    File *file = checked(path, CREATE_FILE).file;
    assert(!tames_file_append(file, (const BYTE *)value, 4));
    assert(!tames_file_check(file, TRUE));
    tames_file_close(file);
    file = checked(path, STAGE_FILE).file;
    verifyBytes(file, value);
    return file;
}

static DWORD publish(File *stage, WCHAR *path, DWORD mode) {
    File *target = checked(path, mode).file;
    DWORD error = tames_file_publish(stage, target);
    tames_file_close(target);
    return error;
}

static void publication(WCHAR *dir) {
    WCHAR path[1100], temp[1100];
    lstrcpyW(path, dir);
    lstrcatW(path, L"\\session.lock");
    File *lock = checked(path, NEW_EXCLUSIVE_LOCK).file;
    Result out;
    assert(attempt(path, REPLACE_TARGET, &out) == ERROR_INVALID_NAME);
    lstrcpyW(path, dir);
    lstrcatW(path, L"\\index \x03a9.json");
    lstrcpyW(temp, dir);
    lstrcatW(temp, L"\\.stage");
    File *stage = staged(temp, "prev");
    assert(!publish(stage, path, NEW_TARGET));
    tames_file_close(stage);
    File *reader = checked(path, PRIVATE_READ).file;
    stage = staged(temp, "next");
    DWORD error = publish(stage, path, NEW_TARGET);
    assert(error == ERROR_FILE_EXISTS || error == ERROR_ALREADY_EXISTS);
    File *old = checked(path, REPLACE_TARGET).file;
    verifyBytes(old, "prev");
    HANDLE attributes = CreateFileW(path, FILE_WRITE_ATTRIBUTES, SHARE_ALL, NULL, OPEN_EXISTING, 0, NULL);
    FILETIME time = {0, 30000000};
    assert(attributes != INVALID_HANDLE_VALUE && SetFileTime(attributes, NULL, NULL, &time));
    CloseHandle(attributes);
    assert(tames_file_publish(stage, old) == STALE && !replacements);
    tames_file_close(old);
    unsupported = TRUE;
    assert(publish(stage, path, REPLACE_TARGET) == ERROR_NOT_SUPPORTED && replacements == 1);
    unsupported = FALSE;
    old = checked(path, REPLACE_TARGET).file;
    verifyBytes(old, "prev");
    assert(!publish(stage, path, REPLACE_TARGET) && replacements == 2);
    tames_file_close(stage);
    verifyBytes(reader, "prev");
    assert(tames_file_check(reader, FALSE) == STALE);
    tames_file_close(reader);
    stage = staged(temp, "last");
    assert(tames_file_publish(stage, old) == STALE && replacements == 2);
    tames_file_close(old);
    reader = checked(path, PRIVATE_READ).file;
    verifyBytes(reader, "next");
    failFlush = 1;
    assert(publish(stage, path, REPLACE_TARGET) == ERROR_WRITE_FAULT && replacements == 2);
    assert(!tames_file_check(reader, FALSE));
    failFlush = 2;
    assert(publish(stage, path, REPLACE_TARGET) == UNCONFIRMED && replacements == 3 && !failFlush);
    tames_file_close(stage);
    verifyBytes(reader, "next");
    tames_file_close(reader);
    reader = checked(path, PRIVATE_SYNC).file;
    verifyBytes(reader, "last");
    assert(!tames_file_check(reader, TRUE));
    tames_file_close(reader);
    assert(!tames_file_check(lock, FALSE));
    tames_file_close(lock);
    puts("No-clobber, stale target, unsupported replace, passive reads and uncertain flush passed.");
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
    publication(dir);
    lstrcpyW(path, dir);
    lstrcatW(path, L"\\game \x03a9.gba");
    out = checked(path, CREATE_FILE);
    assert(!tames_file_append(out.file, (const BYTE *)"test", 4));
    assert(!tames_file_check(out.file, TRUE));
    tames_file_close(out.file);
    DWORD collision = attempt(path, CREATE_FILE, &out);
    assert(collision == ERROR_FILE_EXISTS || collision == ERROR_ALREADY_EXISTS);
    lstrcpyW(link, path);
    lstrcpyW(link+length, L"\\PRIVATE\\GAME \x03a9.GBA");
    assert(attempt(link, PRIVATE_READ, &out) != ERROR_SUCCESS);
    denyControl = TRUE;
    assert(attempt(path, PRIVATE_READ, &out) == ERROR_ACCESS_DENIED);
    out = checked(link, SOURCE);
    assert(!wcscmp(link, path));
    BYTE bytes[4];
    assert(!tames_file_read(out.file, 0, bytes, 4) && !memcmp(bytes, "test", 4));
    assert(!tames_file_check(out.file, FALSE));
    tames_file_close(out.file);
    assert(attempt(dir, DIRECTORY, &out) == ERROR_ACCESS_DENIED);
    lstrcpyW(link+length, L"\\PRIVATE");
    out = checked(link, SOURCE_DIR);
    assert(!wcscmp(link, dir));
    lstrcatW(link, L"-moved");
    assert(!MoveFileW(dir, link));
    assert(!tames_file_check(out.file, FALSE));
    tames_file_close(out.file);
    denyControl = FALSE;
    out = checked(path, PRIVATE_READ);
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
