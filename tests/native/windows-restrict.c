// Link the reviewed implementation directly. Run once per mode in a new
// medium-integrity scratch directory, with the same stdio as the Node child.
#include "../../native/windows/restrict.c"

int main(int argc, char **argv) {
    if (argc != 2 || (argv[1][0] != '0' && argv[1][0] != '1') || argv[1][1]) return 1;
    int probe = argv[1][0] == '1';
    const WCHAR path[] = L"restriction-canary";
    HANDLE file = CreateFileW(path, GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
    if (file == INVALID_HANDLE_VALUE) return 2;
    if (tames_restrict(probe) || !CloseHandle(file)) return 3;
    if (tames_restrict(!probe) || tames_restrict_abi() != 1 || !tames_restrict(probe)) return 4;
    file = CreateFileW(path, GENERIC_WRITE, 0, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (file != INVALID_HANDLE_VALUE || GetLastError() != ERROR_ACCESS_DENIED) return 5;
    file = CreateFileW(L"restriction-new", GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
    return file == INVALID_HANDLE_VALUE && GetLastError() == ERROR_ACCESS_DENIED ? 0 : 6;
}
