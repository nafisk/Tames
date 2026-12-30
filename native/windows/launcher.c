#define _WIN32_WINNT 0x0a00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <wincrypt.h>
#include <stdio.h>
#include <wchar.h>

#ifndef PROC_THREAD_ATTRIBUTE_JOB_LIST
#define PROC_THREAD_ATTRIBUTE_JOB_LIST ProcThreadAttributeValue(13, FALSE, TRUE, FALSE)
#endif

static const struct {
    const WCHAR *name;
    const char *digest;
    unsigned children;
} bootstrap[] = {
#include "bootstrap.h"
};

static WCHAR root[MAX_PATH], node[MAX_PATH], command[32768], environment[32768];
static HANDLE cancel, closing, finished, input, output;
static DWORD inMode, outMode;
static BOOL hasInput, hasOutput, emergency, empty;
static CONSOLE_CURSOR_INFO cursor;

static BOOL privateOwner(HANDLE file, PSID user, BOOL stage) {
    static DWORD descriptor[16384];
    DWORD size, revision;
    SECURITY_DESCRIPTOR_CONTROL flags;
    PSID owner;
    PACL acl;
    BOOL present, inherited;
    void *first;
    if (!GetKernelObjectSecurity(file, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            descriptor, sizeof descriptor, &size) ||
        !GetSecurityDescriptorControl(descriptor, &flags, &revision) || (stage && !(flags & SE_DACL_PROTECTED)) ||
        !GetSecurityDescriptorOwner(descriptor, &owner, &inherited) || !owner || !EqualSid(owner, user) ||
        !GetSecurityDescriptorDacl(descriptor, &present, &acl, &inherited) || !present || !acl ||
        acl->AceCount != 1 || !GetAce(acl, 0, &first)) return FALSE;
    ACCESS_ALLOWED_ACE *ace = first;
    return ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE && !(ace->Header.AceFlags & INHERIT_ONLY_ACE) &&
        ace->Mask == FILE_ALL_ACCESS && EqualSid(&ace->SidStart, user);
}

// Hold every checked path through job drain. Neither the pins nor the job
// are inheritable. Ancestors above the protected stage may be shared.
static HANDLE pin(const WCHAR *path, BOOL directory, PSID user) {
    HANDLE file = CreateFileW(path, directory ? FILE_READ_ATTRIBUTES | (user ? READ_CONTROL : 0) : GENERIC_READ,
        directory ? FILE_SHARE_READ | FILE_SHARE_WRITE : FILE_SHARE_READ, NULL, OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, NULL);
    BY_HANDLE_FILE_INFORMATION info;
    WCHAR final[MAX_PATH + 4];
    DWORD n = GetFinalPathNameByHandleW(file, final, ARRAYSIZE(final), 0);
    if (!n || n >= ARRAYSIZE(final) || wcsncmp(final, L"\\\\?\\", 4) || wcscmp(final + 4, path) ||
        !GetFileInformationByHandle(file, &info) ||
        (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) !=
            (directory ? FILE_ATTRIBUTE_DIRECTORY : 0) ||
        (!directory && (info.nNumberOfLinks != 1 || info.nFileSizeHigh || info.nFileSizeLow > (256u << 20))) ||
        (user && !privateOwner(file, user, !wcscmp(path, root)))) return NULL;
    return file;
}

static BOOL digestMatches(HCRYPTPROV provider, HANDLE file, const char *expected) {
    HCRYPTHASH hash;
    BYTE block[65536], digest[32];
    DWORD count, size = sizeof digest;
    if (!file || !CryptCreateHash(provider, CALG_SHA_256, 0, 0, &hash)) return FALSE;
    do {
        if (!ReadFile(file, block, sizeof block, &count, NULL) ||
            (count && !CryptHashData(hash, block, count, 0))) return FALSE;
    } while (count);
    if (!CryptGetHashParam(hash, HP_HASHVAL, digest, &size, 0) || size != sizeof digest) return FALSE;
    CryptDestroyHash(hash);
    const char hex[] = "0123456789abcdef";
    for (unsigned i = 0; i < size; ++i)
        if (hex[digest[i] >> 4] != expected[2*i] || hex[digest[i] & 15] != expected[2*i+1]) return FALSE;
    return TRUE;
}

// All expected children are pinned separately. Reject extra package
// manifests, shadow node_modules trees and adjacent DLLs as well.
static BOOL countChildren(const WCHAR *path, unsigned expected) {
    WIN32_FIND_DATAW data;
    WCHAR pattern[MAX_PATH];
    if (swprintf(pattern, MAX_PATH, L"%ls\\*", path) < 0) return FALSE;
    HANDLE search = FindFirstFileW(pattern, &data);
    if (search == INVALID_HANDLE_VALUE) return FALSE;
    unsigned count = 0;
    do {
        if (wcscmp(data.cFileName, L".") && wcscmp(data.cFileName, L"..")) ++count;
    } while (FindNextFileW(search, &data));
    DWORD error = GetLastError();
    FindClose(search);
    return error == ERROR_NO_MORE_FILES && count == expected;
}

static BOOL verify(void) {
    DWORD n = GetModuleFileNameW(NULL, root, MAX_PATH);
    if (n < 4 || n >= MAX_PATH || root[1] != L':' || root[2] != L'\\') return FALSE;
    WCHAR *end = wcsrchr(root, L'\\');
    if (end <= root + 2 || wcscmp(end, L"\\tames.exe")) return FALSE;
    WCHAR drive[] = {root[0], L':', L'\\', 0}, fs[32];
    HANDLE token;
    union { TOKEN_USER info; BYTE bytes[256]; } owner;
    HCRYPTPROV provider;
    if (GetDriveTypeW(drive) != DRIVE_FIXED ||
        !GetVolumeInformationW(drive, NULL, 0, NULL, NULL, NULL, fs, ARRAYSIZE(fs)) || wcscmp(fs, L"NTFS") ||
        !OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token) ||
        !GetTokenInformation(token, TokenUser, &owner, sizeof owner, &n) ||
        !CryptAcquireContextW(&provider, NULL, MS_ENH_RSA_AES_PROV_W, PROV_RSA_AES, CRYPT_VERIFYCONTEXT))
        return FALSE;
    CloseHandle(token);
    *end = 0;
    for (WCHAR *p = root + 3; (p = wcschr(p, L'\\')) != NULL; ++p) {
        *p = 0;
        if (!pin(root, TRUE, NULL)) return FALSE;
        *p = L'\\';
    }
    for (size_t i = 0; i < ARRAYSIZE(bootstrap); ++i) {
        WCHAR path[MAX_PATH];
        if (swprintf(path, MAX_PATH, L"%ls%ls", root, bootstrap[i].name) < 0) return FALSE;
        HANDLE file = pin(path, !bootstrap[i].digest, owner.info.User.Sid);
        if (file && bootstrap[i].children == MAXDWORD) continue;
        if (!file || (bootstrap[i].digest ? !digestMatches(provider, file, bootstrap[i].digest) :
            !countChildren(path, bootstrap[i].children))) return FALSE;
    }
    CryptReleaseContext(provider, 0);
    return swprintf(node, MAX_PATH, L"%ls\\node.exe", root) > 0;
}

// Resolve FOLDERID_LocalAppData for this token. KF_FLAG_DONT_VERIFY keeps
// this lookup passive, even for a redirected or missing folder.
static BOOL controllerEnvironment(void) {
    static const GUID local = {0xf1b32785,0x6fba,0x4fcf,{0x9d,0x55,0x7b,0x8e,0x7f,0x15,0x70,0x91}};
    WCHAR system[MAX_PATH], windows[MAX_PATH], *path = NULL;
    UINT a = GetSystemDirectoryW(system, MAX_PATH), b = GetSystemWindowsDirectoryW(windows, MAX_PATH);
    if (!a || a >= MAX_PATH || !b || b >= MAX_PATH) return FALSE;
    HMODULE shell = LoadLibraryExW(L"shell32.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    HMODULE ole = LoadLibraryExW(L"ole32.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!shell || !ole) return FALSE;
    union { FARPROC proc; HRESULT (WINAPI *get)(const GUID *, DWORD, HANDLE, WCHAR **); }
        folder = {.proc = GetProcAddress(shell, "SHGetKnownFolderPath")};
    union { FARPROC proc; void (WINAPI *release)(void *); }
        memory = {.proc = GetProcAddress(ole, "CoTaskMemFree")};
    if (!folder.proc || !memory.proc) return FALSE;
    HRESULT result = folder.get(&local, 0x4000, NULL, &path);
    int n = SUCCEEDED(result) && path && *path ?
        swprintf(environment, 32000, L"LOCALAPPDATA=%ls", path) : -1;
    memory.release(path);
    if (n <= 0 || n >= 32000) return FALSE;
    // The final zero in this static buffer terminates the entire block.
    WCHAR *next = environment + n + 1;
    n = swprintf(next, MAX_PATH + 8, L"PATH=%ls", system);
    return n > 0 && swprintf(next + n + 1, MAX_PATH + 16, L"SystemRoot=%ls", windows) > 0;
}

// Quote each UTF-16 argv element for the Windows CRT. Backslashes double
// only before a quote, including the closing quote. Never invoke a shell.
static BOOL arguments(int argc, WCHAR **argv) {
    int offset = swprintf(command, ARRAYSIZE(command),
        L"\"%ls\" --experimental-ffi --no-global-search-paths \"%ls\\terminal.mjs\"", node, root);
    if (offset < 0) return FALSE;
    WCHAR *out = command + offset;
    for (int i = 1; i < argc; ++i) {
        const WCHAR *arg = argv[i];
        if (2 * wcslen(arg) + 4 > ARRAYSIZE(command) - (size_t)(out - command)) return FALSE;
        *out++ = L' ';
        *out++ = L'"';
        for (;;) {
            size_t slashes = wcsspn(arg, L"\\");
            arg += slashes;
            if (!*arg || *arg == L'"') slashes *= 2;
            while (slashes--) *out++ = L'\\';
            if (!*arg) break;
            if (*arg == L'"') *out++ = L'\\';
            *out++ = *arg++;
        }
        *out++ = L'"';
    }
    *out = 0;
    return controllerEnvironment();
}

static BOOL start(HANDLE job, PROCESS_INFORMATION *child) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof limits)) return FALSE;
    STARTUPINFOEXW info = {0};
    info.StartupInfo.cb = sizeof info;
    info.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    HANDLE self = GetCurrentProcess(), stdio[] = {input, output, GetStdHandle(STD_ERROR_HANDLE)};
    for (size_t i = 0; i < ARRAYSIZE(stdio); ++i)
        if (!DuplicateHandle(self, stdio[i], self, &stdio[i], 0, TRUE, DUPLICATE_SAME_ACCESS)) return FALSE;
    info.StartupInfo.hStdInput = stdio[0];
    info.StartupInfo.hStdOutput = stdio[1];
    info.StartupInfo.hStdError = stdio[2];
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(NULL, 2, 0, &size);
    info.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, size);
    if (!info.lpAttributeList || !InitializeProcThreadAttributeList(info.lpAttributeList, 2, 0, &size) ||
        !UpdateProcThreadAttribute(info.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
            stdio, sizeof stdio, NULL, NULL) ||
        !UpdateProcThreadAttribute(info.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
            &job, sizeof job, NULL, NULL)) return FALSE;
    BOOL ok = CreateProcessW(node, command, NULL, NULL, TRUE,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT, environment, root, &info.StartupInfo, child);
    DeleteProcThreadAttributeList(info.lpAttributeList);
    HeapFree(GetProcessHeap(), 0, info.lpAttributeList);
    for (size_t i = 0; i < ARRAYSIZE(stdio); ++i) CloseHandle(stdio[i]);
    return ok;
}

// Ctrl+C already reaches the controller's SIGINT listener on this console.
// Never generate a broadcast. Keep a close handler alive during bounded drain.
static BOOL WINAPI control(DWORD event) {
    if (event == CTRL_C_EVENT || event == CTRL_BREAK_EVENT) SetEvent(cancel);
    else {
        SetEvent(closing);
        WaitForSingleObject(finished, 4500);
    }
    return TRUE;
}

static BOOL drain(HANDLE job) {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
    ULONGLONG until = GetTickCount64() + 1500;
    if (!TerminateJobObject(job, 130)) return FALSE;
    do {
        if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &info, sizeof info, NULL))
            return FALSE;
        if (!info.ActiveProcesses) return TRUE;
        Sleep(10);
    } while (GetTickCount64() < until);
    return FALSE;
}

static DWORD WINAPI restore(void *unused) {
    (void)unused;
    // Status 1 can be a passive usage error or an interrupted controller.
    // Recover a changed console even when the exit code alone is ambiguous.
    DWORD mode;
    CONSOLE_CURSOR_INFO current;
    BOOL changed = hasInput && GetConsoleMode(input, &mode) && mode != inMode;
    BOOL ok = !hasInput || SetConsoleMode(input, inMode);
    if (hasOutput) {
        if (empty && hasInput && (emergency || changed ||
            (GetConsoleMode(output, &mode) && mode != outMode) ||
            (cursor.dwSize && GetConsoleCursorInfo(output, &current) && current.bVisible != cursor.bVisible))) {
            static const WCHAR reset[] = L"\x1b[?2026l\x1b[?2004l\x1b[?1004l\x1b[0m\x1b[?1049l\x1b[?25h";
            DWORD written;
            if (!SetConsoleMode(output, outMode | ENABLE_PROCESSED_OUTPUT | ENABLE_VIRTUAL_TERMINAL_PROCESSING) ||
                !WriteConsoleW(output, reset, ARRAYSIZE(reset)-1, &written, NULL) ||
                written != ARRAYSIZE(reset)-1) ok = FALSE;
        }
        if (!SetConsoleMode(output, outMode)) ok = FALSE;
        if (cursor.dwSize && !SetConsoleCursorInfo(output, &cursor)) ok = FALSE;
    }
    return ok ? 0 : 1;
}

int wmain(int argc, WCHAR **argv) {
    if (!SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32) || !verify() || !arguments(argc, argv)) {
        fputs("tames: Windows bootstrap verification failed.\n", stderr);
        return 125;
    }
    input = GetStdHandle(STD_INPUT_HANDLE);
    output = GetStdHandle(STD_OUTPUT_HANDLE);
    hasInput = GetConsoleMode(input, &inMode);
    hasOutput = GetConsoleMode(output, &outMode);
    if (hasOutput) GetConsoleCursorInfo(output, &cursor);
    cancel = CreateEventW(NULL, TRUE, FALSE, NULL);
    closing = CreateEventW(NULL, TRUE, FALSE, NULL);
    finished = CreateEventW(NULL, TRUE, FALSE, NULL);
    HANDLE job = CreateJobObjectW(NULL, NULL);
    PROCESS_INFORMATION child;
    if (!cancel || !closing || !finished || !job || !SetConsoleCtrlHandler(NULL, FALSE) ||
        !SetConsoleCtrlHandler(control, TRUE) || !start(job, &child)) {
        fputs("tames: Could not start a contained Windows controller.\n", stderr);
        return 125;
    }
    CloseHandle(child.hThread);
    HANDLE events[] = {child.hProcess, closing, cancel};
    DWORD wait = WaitForMultipleObjects(3, events, FALSE, INFINITE), code = 130;
    if (wait == WAIT_OBJECT_0 + 2) wait = WaitForMultipleObjects(2, events, FALSE, 10000);
    if (wait == WAIT_OBJECT_0 + 1) wait = WaitForSingleObject(child.hProcess, 1800);
    if (wait == WAIT_OBJECT_0 && !GetExitCodeProcess(child.hProcess, &code)) code = 125;
    emergency = code > 1;
    empty = drain(job);
    CloseHandle(job);
    CloseHandle(child.hProcess);
    // A stalled console must not hold the shell indefinitely. Never write a
    // reset while another writer may still be running.
    HANDLE worker = CreateThread(NULL, 0, restore, NULL, 0, NULL);
    DWORD result;
    if (!worker || WaitForSingleObject(worker, 600) != WAIT_OBJECT_0 ||
        !GetExitCodeThread(worker, &result) || result || !empty) code = 125;
    SetEvent(finished);
    return (int)code;
}
