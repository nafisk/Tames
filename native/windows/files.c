// Windows x64. Only a verified device root is absolute. Every subsequent open
// names one component relative to its pinned, non-delete-sharing parent.
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <winternl.h>
#include <aclapi.h>
#include <sddl.h>
#include <stdint.h>

#define EXPORT __declspec(dllexport)
#define COUNT(a) (sizeof(a) / sizeof((a)[0]))
#ifndef OBJ_DONT_REPARSE
#define OBJ_DONT_REPARSE 0x00001000
#endif

enum Mode { SOURCE, PRIVATE_READ, PRIVATE_SYNC, CREATE_FILE, RESUME_FILE, DIRECTORY, CREATE_DIR,
            SHARED_LOCK, EXCLUSIVE_LOCK, NEW_SHARED_LOCK, NEW_EXCLUSIVE_LOCK,
            STAGE_FILE, STAGE_DIR, NEW_TARGET, REPLACE_TARGET, SOURCE_DIR };

static BOOL isSource(DWORD mode) { return mode == SOURCE || mode == SOURCE_DIR; }
static BOOL isDirectory(DWORD mode) {
    return mode == DIRECTORY || mode == CREATE_DIR || mode == STAGE_DIR || mode == SOURCE_DIR;
}
static BOOL isLock(DWORD mode) { return mode >= SHARED_LOCK && mode <= NEW_EXCLUSIVE_LOCK; }
typedef struct {
    FILE_ID_INFO id;
    LARGE_INTEGER size, written, changed;
} Stamp;

typedef struct {
    DWORD mode, depth;
    HANDLE parents[256], file;
    WCHAR drive, *name, *leaf, *canonical;
    BYTE token[256];
    PSID user, installer;
    Stamp stamp;
} File;

typedef struct {
    File *file;
    Stamp stamp;
    WCHAR owner[192];
} Result;

_Static_assert(sizeof(void *) == 8 && sizeof(Stamp) == 48 && sizeof(Result) == 440, "files ABI");

EXPORT DWORD tames_files_abi(void) { return 1; }

EXPORT void tames_file_close(File *f) {
    if (f->file) CloseHandle(f->file);
    while (f->depth) CloseHandle(f->parents[--f->depth]);
    if (f->installer) LocalFree(f->installer);
    HeapFree(GetProcessHeap(), 0, f);
}

// QueryDosDevice only inspects the DOS device namespace. Never ask a redirector
// for drive type, volume information, attributes or a file.
static BOOL localDevice(const WCHAR *device) {
    static const WCHAR prefix[] = L"\\Device\\HarddiskVolume";
    for (unsigned i = 0; i < COUNT(prefix)-1; ++i)
        if (device[i] != prefix[i]) return FALSE;
    device += COUNT(prefix)-1;
    if (!*device) return FALSE;
    while (*device >= L'0' && *device <= L'9') ++device;
    return !*device;
}

static BOOL fixedDrive(const WCHAR *path, WCHAR *device) {
    WCHAR drive[] = {path[0], L':', 0, 0};
    if (!QueryDosDeviceW(drive, device, 128) || !localDevice(device)) return FALSE;
    drive[2] = L'\\';
    return GetDriveTypeW(drive) == DRIVE_FIXED;
}

static BOOL validPath(const WCHAR *path, DWORD length) {
    if (length < 4 || length > 32000 || path[length] || path[0] < L'A' || path[0] > L'Z' ||
        path[1] != L':' || path[2] != L'\\') return FALSE;
    DWORD start = 3;
    for (DWORD i = start; i <= length; ++i) {
        WCHAR c = path[i];
        if (i != length && c != L'\\') {
            if (c < 32 || c == L'/' || c == L':' || c == L'*' || c == L'?' ||
                c == L'"' || c == L'<' || c == L'>' || c == L'|') return FALSE;
            continue;
        }
        if (i == start || i-start > 255 || path[i-1] == L'.' || path[i-1] == L' ') return FALSE;
        // NT relative opens do not interpret DOS devices. Refuse those spellings too.
        DWORD n = 0;
        while (start+n < i && path[start+n] != L'.') ++n;
        while (n && path[start+n-1] == L' ') --n;
        const WCHAR *s = path+start;
        if ((n == 3 && (CompareStringOrdinal(s,3,L"CON",3,TRUE) == CSTR_EQUAL ||
             CompareStringOrdinal(s,3,L"AUX",3,TRUE) == CSTR_EQUAL ||
             CompareStringOrdinal(s,3,L"NUL",3,TRUE) == CSTR_EQUAL ||
             CompareStringOrdinal(s,3,L"PRN",3,TRUE) == CSTR_EQUAL)) ||
            (n == 4 && (CompareStringOrdinal(s,3,L"COM",3,TRUE) == CSTR_EQUAL ||
                        CompareStringOrdinal(s,3,L"LPT",3,TRUE) == CSTR_EQUAL) &&
             ((s[3] >= L'0' && s[3] <= L'9') || s[3] == 0xb9 || s[3] == 0xb2 || s[3] == 0xb3)) ||
            (n == 6 && (CompareStringOrdinal(s,6,L"CONIN$",6,TRUE) == CSTR_EQUAL ||
                        CompareStringOrdinal(s,6,L"CLOCK$",6,TRUE) == CSTR_EQUAL)) ||
            (n == 7 && CompareStringOrdinal(s,7,L"CONOUT$",7,TRUE) == CSTR_EQUAL)) return FALSE;
        start = i+1;
    }
    return TRUE;
}

static BOOL trusted(File *f, PSID sid) {
    return EqualSid(sid, f->user) || IsWellKnownSid(sid, WinLocalSystemSid) ||
        IsWellKnownSid(sid, WinBuiltinAdministratorsSid);
}

static BOOL safeAcl(File *f, PACL acl, BOOL privateObject, BOOL root) {
    if (!acl || !IsValidAcl(acl)) return FALSE;
    BOOL user = FALSE;
    for (DWORD i = 0; i < acl->AceCount; ++i) {
        ACCESS_ALLOWED_ACE *ace;
        if (!GetAce(acl, i, (void **)&ace)) return FALSE;
        if (!privateObject && (ace->Header.AceFlags & INHERIT_ONLY_ACE)) continue;
        if (ace->Header.AceType == ACCESS_DENIED_ACE_TYPE) continue;
        if (ace->Header.AceType != ACCESS_ALLOWED_ACE_TYPE) return FALSE;
        PSID sid = &ace->SidStart;
        if (EqualSid(sid, f->user) && !(ace->Header.AceFlags & INHERIT_ONLY_ACE)) user = TRUE;
        if (trusted(f, sid)) continue;
        if (privateObject) return FALSE;
        // Standard system volumes allow creating unrelated top-level folders.
        // That does not allow altering or replacing an existing directory.
        if (!EqualSid(sid, f->installer) && (ace->Mask & (GENERIC_ALL | GENERIC_WRITE |
            WRITE_DAC | WRITE_OWNER | DELETE | FILE_DELETE_CHILD | FILE_WRITE_EA |
            FILE_WRITE_ATTRIBUTES | (root ? 0 : FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY)))) return FALSE;
    }
    return !privateObject || user;
}

static BOOL medium(PACL labels) {
    // Unlabelled Windows objects have implicit medium integrity.
    if (!labels || !labels->AceCount) return TRUE;
    SYSTEM_MANDATORY_LABEL_ACE *ace;
    if (labels->AceCount != 1 || !GetAce(labels, 0, (void **)&ace) ||
        ace->Header.AceType != SYSTEM_MANDATORY_LABEL_ACE_TYPE ||
        (ace->Header.AceFlags & INHERIT_ONLY_ACE) || !(ace->Mask & SYSTEM_MANDATORY_LABEL_NO_WRITE_UP))
        return FALSE;
    PSID sid = &ace->SidStart;
    SID_IDENTIFIER_AUTHORITY authority = SECURITY_MANDATORY_LABEL_AUTHORITY;
    if (!IsValidSid(sid) || *GetSidSubAuthorityCount(sid) != 1) return FALSE;
    for (unsigned i = 0; i < COUNT(authority.Value); ++i)
        if (GetSidIdentifierAuthority(sid)->Value[i] != authority.Value[i]) return FALSE;
    return *GetSidSubAuthority(sid, 0) >= SECURITY_MANDATORY_MEDIUM_RID;
}

static BOOL protectedObject(File *f, HANDLE handle, BOOL privateObject, BOOL root) {
    PSID owner;
    PACL acl, labels;
    PSECURITY_DESCRIPTOR sd;
    if (GetSecurityInfo(handle, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION |
        DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
        &owner, NULL, &acl, &labels, &sd) != ERROR_SUCCESS) return FALSE;
    BOOL ok = owner && (privateObject ? EqualSid(owner, f->user) :
        trusted(f, owner) || EqualSid(owner, f->installer)) &&
        safeAcl(f, acl, privateObject, root) && (!privateObject || medium(labels));
    LocalFree(sd);
    return ok;
}

static PSECURITY_DESCRIPTOR creation(const WCHAR *sid) {
    WCHAR text[512];
    lstrcpyW(text, L"O:");
    lstrcatW(text, sid);
    lstrcatW(text, L"D:P(A;OICI;FA;;;");
    lstrcatW(text, sid);
    lstrcatW(text, L")S:(ML;OICI;NW;;;ME)");
    PSECURITY_DESCRIPTOR sd = NULL;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(text, SDDL_REVISION_1, &sd, NULL))
        return NULL;
    return sd;
}

static DWORD openAt(HANDLE parent, WCHAR *name, DWORD length, BOOL directory,
                    BOOL ignoreCase, DWORD access, DWORD share, PSECURITY_DESCRIPTOR sd, HANDLE *out) {
    UNICODE_STRING component = {(USHORT)(length*2), (USHORT)(length*2), name};
    OBJECT_ATTRIBUTES attrs;
    InitializeObjectAttributes(&attrs, &component,
        OBJ_DONT_REPARSE | (ignoreCase ? OBJ_CASE_INSENSITIVE : 0), parent, sd);
    IO_STATUS_BLOCK io;
    DWORD options = FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT |
        (directory ? FILE_DIRECTORY_FILE : FILE_NON_DIRECTORY_FILE);
    if (access & FILE_WRITE_DATA) options |= FILE_WRITE_THROUGH;
    HANDLE handle;
    if (directory) access |= FILE_LIST_DIRECTORY;
    NTSTATUS status = NtCreateFile(&handle, access | SYNCHRONIZE | FILE_READ_ATTRIBUTES, &attrs,
        &io, NULL, FILE_ATTRIBUTE_NORMAL, share, sd ? FILE_CREATE : FILE_OPEN, options, NULL, 0);
    if (status < 0) return RtlNtStatusToDosError(status);
    *out = handle;
    return ERROR_SUCCESS;
}

static BOOL canonical(File *f, HANDLE h, DWORD length, BOOL directory, BOOL resolveCase) {
    FILE_ATTRIBUTE_TAG_INFO tag;
    if (GetFileType(h) != FILE_TYPE_DISK ||
        !GetFileInformationByHandleEx(h, FileAttributeTagInfo, &tag, sizeof(tag)) ||
        (tag.FileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) !=
            (directory ? FILE_ATTRIBUTE_DIRECTORY : 0)) return FALSE;
    if (GetFinalPathNameByHandleW(h, f->canonical, length+1, VOLUME_NAME_NT) != length) return FALSE;
    if (CompareStringOrdinal(f->canonical, length, f->name, length, FALSE) == CSTR_EQUAL) return TRUE;
    // Only the initial source lookup may resolve casing, one component at a
    // time. The already pinned prefix, private paths and reopens stay exact.
    DWORD start = (DWORD)(f->leaf - f->name);
    if (!resolveCase || !start ||
        CompareStringOrdinal(f->canonical, start, f->name, start, FALSE) != CSTR_EQUAL ||
        CompareStringOrdinal(f->canonical+start, length-start, f->leaf, length-start, TRUE) != CSTR_EQUAL)
        return FALSE;
    for (DWORD i = start; i < length; ++i) f->name[i] = f->canonical[i];
    return TRUE;
}

// FileCaseSensitiveInfo (23). Check every source namespace, including
// the directory whose entries Find games will offer for selection.
static BOOL caseInsensitive(HANDLE h) {
    DWORD flags;
    return GetFileInformationByHandleEx(h, (FILE_INFO_BY_HANDLE_CLASS)23, &flags, sizeof(flags)) && !flags;
}

static BOOL snapshot(File *f, HANDLE h, Stamp *stamp, BOOL resolveCase) {
    FILE_STANDARD_INFO standard;
    FILE_BASIC_INFO basic;
    BOOL dir = isDirectory(f->mode);
    if (!canonical(f, h, lstrlenW(f->name), dir, resolveCase) ||
        (f->mode == SOURCE_DIR && !caseInsensitive(h)) ||
        !GetFileInformationByHandleEx(h, FileIdInfo, &stamp->id, sizeof(stamp->id)) ||
        !GetFileInformationByHandleEx(h, FileStandardInfo, &standard, sizeof(standard)) ||
        !GetFileInformationByHandleEx(h, FileBasicInfo, &basic, sizeof(basic)) ||
        standard.DeletePending || (!isSource(f->mode) && ((!dir && standard.NumberOfLinks != 1) ||
        !protectedObject(f, h, TRUE, FALSE)))) return FALSE;
    stamp->size = standard.EndOfFile;
    stamp->written = basic.LastWriteTime;
    stamp->changed = basic.ChangeTime;
    return TRUE;
}

static BOOL same(const Stamp *a, const Stamp *b) {
    for (unsigned i = 0; i < sizeof(*a); ++i)
        if (((const BYTE *)a)[i] != ((const BYTE *)b)[i]) return FALSE;
    return TRUE;
}

#define SHARE_ALL (FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
#define STALE ERROR_FILE_INVALID

// A PID can be stale or change under a live lease. Only its file identity
// matters. Keep full stamp checks for catalog markers and ordinary files.
static BOOL matches(File *f, Stamp current) {
    if (isLock(f->mode) && lstrcmpW(f->leaf, L"catalog.lock")) {
        current.size = f->stamp.size;
        current.written = f->stamp.written;
        current.changed = f->stamp.changed;
    }
    return same(&current, &f->stamp);
}

static BOOL sameDevice(File *f) {
    WCHAR device[128];
    if (!fixedDrive(&f->drive, device)) return FALSE;
    int length = lstrlenW(device);
    return CompareStringOrdinal(device, length, f->name, length, FALSE) == CSTR_EQUAL &&
        f->name[length] == L'\\';
}

EXPORT DWORD tames_file_check(File *f, DWORD flush) {
    Stamp current;
    if (!f->file || !sameDevice(f)) return STALE;
    if (flush && !FlushFileBuffers(f->file)) return ERROR_WRITE_FAULT;
    if (!snapshot(f, f->file, &current, FALSE) || !matches(f, current)) return STALE;
    HANDLE reopened;
    DWORD error = openAt(f->parents[f->depth-1], f->leaf, lstrlenW(f->leaf), isDirectory(f->mode),
        FALSE, isSource(f->mode) ? 0 : READ_CONTROL, SHARE_ALL, NULL, &reopened);
    if (error) return STALE;
    BOOL ok = snapshot(f, reopened, &current, FALSE) && matches(f, current);
    CloseHandle(reopened);
    return ok ? ERROR_SUCCESS : STALE;
}

#include "locks.c"

static DWORD walk(File *f, DWORD root, const WCHAR *sid) {
    DWORD mode = f->mode;
    BOOL source = isSource(mode);
    DWORD end = root;
    for (;;) {
        if (f->depth == COUNT(f->parents)) return ERROR_FILENAME_EXCED_RANGE;
        HANDLE parent = f->depth ? f->parents[f->depth-1] : NULL;
        HANDLE *h = &f->parents[f->depth];
        DWORD error = openAt(parent, f->leaf, (DWORD)(f->name + end - f->leaf), TRUE,
            source && parent, source ? 0 : READ_CONTROL, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, h);
        if (error) return error;
        ++f->depth;
        if (!canonical(f, *h, end, TRUE, source)) return ERROR_CANT_ACCESS_FILE;
        if (!parent) {
            WCHAR fs[32];
            if (!GetVolumeInformationByHandleW(*h, NULL, 0, NULL, NULL, NULL, fs, COUNT(fs)) ||
                lstrcmpW(fs, L"NTFS")) return ERROR_NOT_SUPPORTED;
        }
        f->leaf = f->name + end + (parent ? 1 : 0);
        end = (DWORD)(f->leaf - f->name);
        while (f->name[end] && f->name[end] != L'\\') ++end;
        BOOL last = !f->name[end];
        BOOL store = last && !source && !isDirectory(mode);
        if (source) {
            if (!caseInsensitive(*h)) return ERROR_NOT_SUPPORTED;
        } else if (!protectedObject(f, *h, store, !parent)) return ERROR_ACCESS_DENIED;
        if (last) break;
    }
    if (isLock(mode)) return openLock(f, sid);
    if (mode >= STAGE_FILE && mode <= REPLACE_TARGET) {
        int length = lstrlenW(f->leaf);
        if (length >= 5 && CompareStringOrdinal(f->leaf+length-5, 5, L".lock", 5, TRUE) == CSTR_EQUAL)
            return ERROR_INVALID_NAME;
        // The destination does not exist yet. Keep its entire parent chain
        // pinned and let the no-replace move decide any name collision.
        if (mode == NEW_TARGET) return ERROR_SUCCESS;
    }
    BOOL directory = isDirectory(mode);
    BOOL writable = mode == CREATE_FILE || mode == RESUME_FILE;
    BOOL create = mode == CREATE_FILE || mode == CREATE_DIR;
    DWORD access = source ? 0 : READ_CONTROL;
    if (!directory) access |= FILE_READ_DATA;
    if (writable || mode == PRIVATE_SYNC) access |= FILE_WRITE_DATA;
    DWORD share = directory ? FILE_SHARE_READ | FILE_SHARE_WRITE : writable ? FILE_SHARE_READ : SHARE_ALL;
    if (mode == STAGE_FILE) access |= FILE_WRITE_DATA | DELETE;
    if (mode == STAGE_FILE || mode == STAGE_DIR || mode == REPLACE_TARGET)
        share = FILE_SHARE_READ | FILE_SHARE_DELETE;
    PSECURITY_DESCRIPTOR sd = create ? creation(sid) : NULL;
    if (create && !sd) return ERROR_ACCESS_DENIED;
    DWORD error = openAt(f->parents[f->depth-1], f->leaf, lstrlenW(f->leaf), directory, source,
        access, share, sd, &f->file);
    if (sd) LocalFree(sd);
    if (error) return error;
    if (!snapshot(f, f->file, &f->stamp, source)) return ERROR_ACCESS_DENIED;
    return tames_file_check(f, FALSE);
}

// On success return the verified spelling in the caller's same-length buffer.
EXPORT DWORD tames_file_open(WCHAR *path, DWORD length, DWORD mode, Result *out) {
    if (mode > SOURCE_DIR || !validPath(path, length)) return ERROR_INVALID_NAME;
    WCHAR device[128];
    if (!fixedDrive(path, device)) return ERROR_BAD_NETPATH;
    DWORD prefix = lstrlenW(device), capacity = prefix + length + 1;
    File *f = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof(*f) + 2*capacity*sizeof(WCHAR));
    if (!f) return ERROR_NOT_ENOUGH_MEMORY;
    f->mode = mode;
    f->drive = path[0];
    f->leaf = f->name = (WCHAR *)(f+1);
    f->canonical = f->name + capacity;
    lstrcpyW(f->name, device);
    lstrcatW(f->name, path+2);
    DWORD bytes, error = ERROR_ACCESS_DENIED;
    LPWSTR sid = NULL;
    if (!isSource(mode)) {
        if (!GetTokenInformation((HANDLE)(intptr_t)-4, TokenUser, f->token, sizeof(f->token), &bytes))
            goto done;
        f->user = ((TOKEN_USER *)f->token)->User.Sid;
        if (!ConvertStringSidToSidW(L"S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
                &f->installer) || !ConvertSidToStringSidW(f->user, &sid) ||
                (unsigned)lstrlenW(sid) >= COUNT(out->owner)) goto done;
    }
    error = walk(f, prefix+1, sid);
    if (!error) {
        out->file = f;
        out->stamp = f->stamp;
        if (sid) lstrcpyW(out->owner, sid);
        else lstrcpyW(path+2, f->name+prefix);
    }
done:
    if (sid) LocalFree(sid);
    if (error) tames_file_close(f);
    return error;
}

EXPORT DWORD tames_file_read(File *f, uint64_t at, BYTE *buffer, DWORD size) {
    LARGE_INTEGER position;
    position.QuadPart = at;
    if (isDirectory(f->mode) || position.QuadPart < 0 || position.QuadPart > f->stamp.size.QuadPart ||
        size > f->stamp.size.QuadPart - position.QuadPart) return ERROR_INVALID_PARAMETER;
    if (!SetFilePointerEx(f->file, position, NULL, FILE_BEGIN)) return ERROR_READ_FAULT;
    while (size) {
        DWORD n;
        if (!ReadFile(f->file, buffer, size, &n, NULL) || !n) return STALE;
        buffer += n;
        size -= n;
    }
    return ERROR_SUCCESS;
}

EXPORT DWORD tames_file_append(File *f, const BYTE *buffer, DWORD size) {
    if ((f->mode != CREATE_FILE && f->mode != RESUME_FILE) || tames_file_check(f, FALSE))
        return STALE;
    LARGE_INTEGER start = f->stamp.size;
    if (!SetFilePointerEx(f->file, start, NULL, FILE_BEGIN)) return ERROR_WRITE_FAULT;
    DWORD n;
    if (!WriteFile(f->file, buffer, size, &n, NULL) || n != size) return ERROR_WRITE_FAULT;
    Stamp after;
    if (!snapshot(f, f->file, &after, FALSE) || after.size.QuadPart != start.QuadPart + size) return STALE;
    f->stamp.size = after.size;
    f->stamp.written = after.written;
    f->stamp.changed = after.changed;
    return same(&after, &f->stamp) ? ERROR_SUCCESS : STALE;
}

// These APIs take Win32 names. Use the admitted device, never a fresh DOS
// drive lookup. Every ancestor of both names stays pinned through confirmation.
static const WCHAR globalRoot[] = L"\\\\?\\GLOBALROOT";
#define UNCONFIRMED 0xe0000001u
#ifndef FILE_RENAME_FLAG_REPLACE_IF_EXISTS
#define FILE_RENAME_FLAG_REPLACE_IF_EXISTS 1
#endif
#ifndef FILE_RENAME_FLAG_POSIX_SEMANTICS
#define FILE_RENAME_FLAG_POSIX_SEMANTICS 2
#endif

static DWORD moveStage(File *stage, File *target) {
    DWORD chars = COUNT(globalRoot) + lstrlenW(target->name);
    // Older SDKs expose only ReplaceIfExists in the Flags union.
    union Rename { DWORD flags; FILE_RENAME_INFO info; };
    DWORD bytes = sizeof(union Rename) + chars*sizeof(WCHAR);
    union Rename *rename = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY,
        bytes + (COUNT(globalRoot) + lstrlenW(stage->name))*sizeof(WCHAR));
    if (!rename) return ERROR_NOT_ENOUGH_MEMORY;
    lstrcpyW(rename->info.FileName, globalRoot);
    lstrcatW(rename->info.FileName, target->name);
    BOOL moved;
    if (target->mode == NEW_TARGET) {
        WCHAR *source = (WCHAR *)((BYTE *)rename + bytes);
        lstrcpyW(source, globalRoot);
        lstrcatW(source, stage->name);
        moved = MoveFileExW(source, rename->info.FileName, MOVEFILE_WRITE_THROUGH);
    } else {
        // FileRenameInfoEx (22). Unsupported filesystems must fail closed.
        rename->flags = FILE_RENAME_FLAG_REPLACE_IF_EXISTS | FILE_RENAME_FLAG_POSIX_SEMANTICS;
        rename->info.FileNameLength = (chars-1)*sizeof(WCHAR);
        moved = SetFileInformationByHandle(stage->file, (FILE_INFO_BY_HANDLE_CLASS)22, rename, bytes);
    }
    DWORD error = moved ? ERROR_SUCCESS : GetLastError();
    HeapFree(GetProcessHeap(), 0, rename);
    return error;
}

// Caller holds the writer lease and has compared the exact bytes on these
// handles. A replacement can only consume the same checked target revision.
EXPORT DWORD tames_file_publish(File *stage, File *target) {
    BOOL directory = stage->mode == STAGE_DIR;
    BOOL replace = target->mode == REPLACE_TARGET;
    if ((!directory && stage->mode != STAGE_FILE) || (replace && directory) ||
        (!replace && target->mode != NEW_TARGET) ||
        !lstrcmpiW(stage->name, target->name)) return ERROR_INVALID_PARAMETER;
    HANDLE parent = target->parents[target->depth-1];
    FILE_ID_INFO volume;
    if (!GetFileInformationByHandleEx(parent, FileIdInfo, &volume, sizeof(volume)) ||
        volume.VolumeSerialNumber != stage->stamp.id.VolumeSerialNumber) return ERROR_NOT_SAME_DEVICE;
    DWORD error = tames_file_check(stage, !directory);
    if (error) return error;
    if (!sameDevice(target) || !protectedObject(target, parent, TRUE, FALSE) ||
        (replace && tames_file_check(target, FALSE))) return STALE;
    error = moveStage(stage, target);
    if (error) return tames_file_check(stage, FALSE) ? UNCONFIRMED : error;

    // Release the stage's write exclusion for the writable reopen. Neither
    // handle may be used to publish again, even when confirmation fails.
    CloseHandle(stage->file);
    stage->file = NULL;
    if (target->file) CloseHandle(target->file);
    target->file = NULL;
    target->mode = directory ? DIRECTORY : PRIVATE_SYNC;
    if (openAt(parent, target->leaf, lstrlenW(target->leaf), directory, FALSE,
            READ_CONTROL | (directory ? 0 : FILE_READ_DATA | FILE_WRITE_DATA),
            FILE_SHARE_READ | FILE_SHARE_DELETE, NULL, &target->file) ||
        !snapshot(target, target->file, &target->stamp, FALSE)) return UNCONFIRMED;
    // A rename can change timestamps, but never the volume, file ID or size.
    Stamp wanted = stage->stamp;
    wanted.written = target->stamp.written;
    wanted.changed = target->stamp.changed;
    if (!same(&wanted, &target->stamp) || tames_file_check(target, !directory)) return UNCONFIRMED;
    return ERROR_SUCCESS;
}
