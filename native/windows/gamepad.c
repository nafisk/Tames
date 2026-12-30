// Controller-only, freestanding Windows x64 helper. No console reads.
#define _WIN32_WINNT 0x0a00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <tlhelp32.h>
#include <wtsapi32.h>
#include <xinput.h>

#define EXPORT __declspec(dllexport)
WINBASEAPI LONG WINAPI GetPackageFamilyName(HANDLE, UINT32 *, PWSTR);

typedef struct {
    DWORD generation;
    XINPUT_GAMEPAD pad;
} Sample;

_Static_assert(sizeof(void *) == 8 && sizeof(Sample) == 16, "gamepad ABI");

static HANDLE parents[3];
static DWORD session, terminal;
static BOOL checked;

EXPORT DWORD tames_gamepad_abi(void) { return 1; }

EXPORT void tames_gamepad_close(void) {
    for (unsigned i = 0; i < ARRAYSIZE(parents); ++i) {
        if (parents[i]) CloseHandle(parents[i]);
        parents[i] = NULL;
    }
    terminal = 0;
    checked = FALSE;
}

static BOOL userOf(HANDLE process, TOKEN_USER *user) {
    HANDLE token;
    DWORD bytes;
    if (!OpenProcessToken(process, TOKEN_QUERY, &token)) return FALSE;
    BOOL ok = GetTokenInformation(token, TokenUser, user, 256, &bytes);
    CloseHandle(token);
    return ok;
}

static DWORD parentOf(HANDLE processes, DWORD pid) {
    PROCESSENTRY32W row;
    row.dwSize = sizeof row;
    if (Process32FirstW(processes, &row)) do {
        if (row.th32ProcessID == pid) return row.th32ParentProcessID;
    } while (Process32NextW(processes, &row));
    return 0;
}

static BOOL same(const WCHAR *a, const WCHAR *b) {
    return CompareStringOrdinal(a, -1, b, -1, TRUE) == CSTR_EQUAL;
}

static BOOL approved(HANDLE process, unsigned depth) {
    WCHAR path[MAX_PATH], base[MAX_PATH];
    DWORD size = ARRAYSIZE(path);
    if (!QueryFullProcessImageNameW(process, 0, path, &size)) return FALSE;
    if (depth == 0) {
        // Only the launcher beside the verified private node.exe.
        UINT n = GetModuleFileNameW(NULL, base, ARRAYSIZE(base));
        if (n < ARRAYSIZE(L"node.exe") || n >= ARRAYSIZE(base)) return FALSE;
        UINT dir = n - (ARRAYSIZE(L"node.exe") - 1);
        return base[dir-1] == L'\\' && same(base+dir, L"node.exe") &&
            size > dir && same(path+dir, L"tames.exe") &&
            CompareStringOrdinal(base, dir, path, dir, TRUE) == CSTR_EQUAL;
    }
    if (depth == 1) {
        UINT n = GetSystemDirectoryW(base, ARRAYSIZE(base));
        if (!n || n >= ARRAYSIZE(base)) return FALSE;
        return (size > n && CompareStringOrdinal(base, n, path, n, TRUE) == CSTR_EQUAL &&
                same(path+n, L"\\WindowsPowerShell\\v1.0\\powershell.exe")) ||
            (path[0] == base[0] && same(path+1, L":\\Program Files\\PowerShell\\7\\pwsh.exe"));
    }
    UINT32 count = ARRAYSIZE(base);
    static const WCHAR name[] = L"\\WindowsTerminal.exe";
    return size >= ARRAYSIZE(name) && same(path+size-(ARRAYSIZE(name)-1), name) &&
        GetPackageFamilyName(process, &count, base) == ERROR_SUCCESS &&
        same(base, L"Microsoft.WindowsTerminal_8wekyb3d8bbwe");
}

// Pin each actual parent. A reused PID cannot stand in for an older parent.
static BOOL bindTerminal(HANDLE processes) {
    union { TOKEN_USER info; BYTE bytes[256]; } owner, user;
    DWORD pid = GetCurrentProcessId();
    FILETIME child, created, exit, kernel, cpu;
    if (!ProcessIdToSessionId(pid, &session) || !session ||
        !userOf(GetCurrentProcess(), &owner.info) ||
        !GetProcessTimes(GetCurrentProcess(), &child, &exit, &kernel, &cpu)) return FALSE;
    for (unsigned i = 0; i < ARRAYSIZE(parents); ++i) {
        DWORD id;
        pid = parentOf(processes, pid);
        HANDLE parent = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
        parents[i] = parent;
        if (!parent || !GetProcessTimes(parent, &created, &exit, &kernel, &cpu) ||
            CompareFileTime(&created, &child) > 0 ||
            !ProcessIdToSessionId(pid, &id) || id != session ||
            !userOf(parent, &user.info) || !EqualSid(owner.info.User.Sid, user.info.User.Sid) ||
            !approved(parent, i)) return FALSE;
        child = created;
    }
    terminal = pid;
    return TRUE;
}

static BOOL localSession(void) {
    if (WTSGetActiveConsoleSessionId() != session || GetSystemMetrics(SM_REMOTESESSION)) return FALSE;
    LPWSTR data;
    DWORD size;
    if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, session, WTSConnectState, &data, &size))
        return FALSE;
    BOOL active = size == sizeof(WTS_CONNECTSTATE_CLASS) && *(WTS_CONNECTSTATE_CLASS *)data == WTSActive;
    WTSFreeMemory(data);
    if (!active || !WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, session, WTSClientProtocolType,
                                                &data, &size)) return FALSE;
    BOOL physical = size == sizeof(USHORT) && *(USHORT *)data == 0;
    WTSFreeMemory(data);
    return physical;
}

static BOOL foreground(void) {
    DWORD pid;
    for (unsigned i = 0; i < ARRAYSIZE(parents); ++i)
        if (WaitForSingleObject(parents[i], 0) != WAIT_TIMEOUT) return FALSE;
    HWND window = GetForegroundWindow();
    return window && GetWindowThreadProcessId(window, &pid) && pid == terminal;
}

// A call is the sampling barrier. Never relabel a cached XInput packet.
// Bits 0..3 attest console I/O, ancestry, physical session and foreground.
// Bit 4 indicates that this call also obtained a connected slot-zero state.
EXPORT DWORD tames_gamepad_sample(DWORD generation, Sample *out) {
    DWORD mode, count;
    CONSOLE_SCREEN_BUFFER_INFO info;
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE), output = GetStdHandle(STD_OUTPUT_HANDLE);
    if (!generation || !out || !GetConsoleMode(input, &mode) || !GetConsoleMode(output, &mode) ||
        !GetNumberOfConsoleInputEvents(input, &count) || !GetConsoleScreenBufferInfo(output, &info)) return 0;
    if (!checked) {
        checked = TRUE;
        HANDLE processes = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (processes == INVALID_HANDLE_VALUE) return 1;
        if (!bindTerminal(processes)) {
            tames_gamepad_close();
            checked = TRUE;
        }
        CloseHandle(processes);
    }
    if (!terminal) return 1;
    if (!localSession()) return 3;
    if (!foreground()) return 7;
    XINPUT_STATE state;
    DWORD result = XInputGetState(0, &state);
    if (!foreground()) return 7;
    out->generation = generation;
    if (result == ERROR_DEVICE_NOT_CONNECTED) return 15;
    if (result != ERROR_SUCCESS) return 0;
    out->pad = state.Gamepad;
    return 31;
}
