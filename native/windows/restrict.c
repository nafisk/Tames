#define _WIN32_WINNT 0x0a00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winioctl.h>
#include <winternl.h>

// ProcessHandleInformation (51), Windows x64. A full snapshot is required.
// An inherited handle retains its granted access after a token downgrade.
typedef struct {
    HANDLE handle;
    ULONG_PTR references, objects;
    ULONG access, type, attributes, reserved;
} HandleEntry;
static struct {
    ULONG_PTR count, reserved;
    HandleEntry entries[4096];
} handles;

static BOOL privateHandles(int probe) {
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    ULONG size, fileType = 0;
    if (GetFileType(input) != FILE_TYPE_CHAR ||
        GetFileType(GetStdHandle(STD_ERROR_HANDLE)) != FILE_TYPE_CHAR ||
        GetFileType(GetStdHandle(STD_OUTPUT_HANDLE)) != (probe ? FILE_TYPE_PIPE : FILE_TYPE_CHAR) ||
        NtQueryInformationProcess(GetCurrentProcess(), (PROCESSINFOCLASS)51, &handles,
            sizeof handles, &size) != 0 || handles.count > ARRAYSIZE(handles.entries) ||
        size < 2 * sizeof(ULONG_PTR) + handles.count * sizeof(HandleEntry)) return FALSE;

    // The ignored input (NUL) gives us the kernel's File type index.
    for (ULONG_PTR i = 0; i < handles.count; ++i)
        if (handles.entries[i].handle == input) fileType = handles.entries[i].type;
    if (!fileType) return FALSE;
    const ULONG writes = FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES |
        FILE_DELETE_CHILD | DELETE | WRITE_DAC | WRITE_OWNER | GENERIC_WRITE | GENERIC_ALL;
    for (ULONG_PTR i = 0; i < handles.count; ++i) {
        const HandleEntry *entry = &handles.entries[i];
        if (entry->type != fileType || !(entry->access & writes)) continue;
        SetLastError(ERROR_SUCCESS);
        DWORD type = GetFileType(entry->handle);
        if (type == FILE_TYPE_PIPE || type == FILE_TYPE_CHAR) continue;
        if (type != FILE_TYPE_UNKNOWN || GetLastError() != ERROR_SUCCESS) return FALSE;

        // Node's KSEC handle has write bits but is a security device.
        // Require a complete synchronous identification before accepting it.
        IO_STATUS_BLOCK io = {0};
        io.Status = -1;
        struct { ULONG DeviceType, Characteristics; } device = {0};
        if (NtQueryVolumeInformationFile(entry->handle, &io, &device, sizeof device,
                FileFsDeviceInformation) != 0 || io.Status != 0 || io.Information != sizeof device ||
            device.DeviceType != FILE_DEVICE_KSEC) return FALSE;
    }
    return TRUE;
}

__declspec(dllexport) int tames_restrict_abi(void) { return 1; }

// Called once per disposable child, before mapping any emulator image.
__declspec(dllexport) int tames_restrict(int probe) {
    HANDLE token;
    if (probe != 0 && probe != 1) return 0;
    if (OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &token)) {
        CloseHandle(token);
        return 0;
    }
    if (GetLastError() != ERROR_NO_TOKEN || !privateHandles(probe) ||
        !OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_ADJUST_DEFAULT, &token)) return 0;
    TOKEN_MANDATORY_POLICY policy;
    struct {
        TOKEN_MANDATORY_LABEL label;
        BYTE sid[SECURITY_MAX_SID_SIZE];
    } low, actual;
    low.label.Label.Sid = low.sid;
    low.label.Label.Attributes = SE_GROUP_INTEGRITY;
    DWORD size = sizeof low.sid;
    BOOL ok = CreateWellKnownSid(WinLowLabelSid, NULL, low.sid, &size) &&
        SetTokenInformation(token, TokenIntegrityLevel, &low, sizeof low.label + size) &&
        GetTokenInformation(token, TokenIntegrityLevel, &actual, sizeof actual, &size) &&
        EqualSid(actual.label.Label.Sid, low.sid) &&
        GetTokenInformation(token, TokenMandatoryPolicy, &policy, sizeof policy, &size) &&
        (policy.Policy & TOKEN_MANDATORY_POLICY_NO_WRITE_UP);
    return CloseHandle(token) && ok;
}
