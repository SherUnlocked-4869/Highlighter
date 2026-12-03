/* Entry point for the Highlighter device battery sidecar. */
#include "host.h"

#include <shellapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#include <winternl.h>

static int windows_version_supported(void) {
    typedef LONG(WINAPI * rtl_get_version_fn)(PRTL_OSVERSIONINFOW);
    HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    if (!ntdll) return 1;
    rtl_get_version_fn get_version = (rtl_get_version_fn)(void *)GetProcAddress(ntdll, "RtlGetVersion");
    if (!get_version) return 1;
    RTL_OSVERSIONINFOW info;
    memset(&info, 0, sizeof(info));
    info.dwOSVersionInfoSize = sizeof(info);
    if (get_version(&info) != 0) return 1;
    if (info.dwMajorVersion > 10) return 1;
    if (info.dwMajorVersion < 10) return 0;
    return info.dwBuildNumber >= 19041;
}

static int process_is_supported(void) {
#if defined(_WIN64)
    return windows_version_supported();
#else
    return 0; /* The sidecar only ships as x64; the parent never spawns this build. */
#endif
}

static int drive_root_fixed(const wchar_t *path) {
    wchar_t root[4] = {path[0], L':', L'\\', L'\0'};
    return GetDriveTypeW(root) == DRIVE_FIXED;
}

static void lowercase_wide(wchar_t *text) {
    for (; text && *text; ++text) {
        if (*text >= L'A' && *text <= L'Z') *text = (wchar_t)(*text - L'A' + L'a');
    }
}

static int starts_with_wide_nocase(const wchar_t *text, const wchar_t *prefix) {
    size_t length = wcslen(prefix);
    if (_wcsnicmp(text, prefix, length) != 0) return 0;
    return text[length] == L'\0' || text[length] == L'\\';
}

static int components_are_plain(const wchar_t *components) {
    while (*components) {
        const wchar_t *separator = wcschr(components, L'\\');
        size_t length = separator ? (size_t)(separator - components) : wcslen(components);
        if (length == 0) return 0;
        if (length == 1 && components[0] == L'.') return 0;
        if (length == 2 && components[0] == L'.' && components[1] == L'.') return 0;
        wchar_t last = components[length - 1];
        if (last == L'.' || last == L' ') return 0;
        if (!separator) break;
        components = separator + 1;
    }
    return 1;
}

int hdb_validate_state_dir(const wchar_t *input, wchar_t out[MAX_PATH]) {
    if (!input || !input[0] || !out) return 0;
    size_t input_length = wcslen(input);
    /* Only fully qualified local drive paths: X:\... (never UNC, device or C:relative). */
    if (input_length < 4 || input_length >= MAX_PATH) return 0;
    if (!((input[1] == L':') && (input[2] == L'\\'))) return 0;
    if ((input[0] >= L'a' && input[0] <= L'z') || (input[0] >= L'A' && input[0] <= L'Z')) {
        /* drive letter */
    } else {
        return 0;
    }
    if (!components_are_plain(input + 3)) return 0;

    wchar_t resolved[MAX_PATH];
    DWORD written = GetFullPathNameW(input, MAX_PATH, resolved, NULL);
    if (written == 0 || written >= MAX_PATH) return 0;
    if (!((resolved[1] == L':') && (resolved[2] == L'\\'))) return 0;
    if (wcslen(resolved) <= 3) return 0;
    for (size_t i = 2; resolved[i]; ++i) {
        if (resolved[i] == L':') return 0;
    }
    if (!components_are_plain(resolved + 3)) return 0;

    wchar_t appdata[MAX_PATH];
    DWORD appdata_length = GetEnvironmentVariableW(L"APPDATA", appdata, MAX_PATH);
    if (appdata_length > 0 && appdata_length < MAX_PATH - 32) {
        wchar_t forbidden[MAX_PATH];
        int count = _snwprintf(forbidden, MAX_PATH, L"%ls\\Octans", appdata);
        if (count > 0 && (size_t)count < MAX_PATH) {
            forbidden[MAX_PATH - 1] = L'\0';
            lowercase_wide(forbidden);
            wchar_t lowered[MAX_PATH];
            wcsncpy(lowered, resolved, MAX_PATH - 1);
            lowered[MAX_PATH - 1] = L'\0';
            lowercase_wide(lowered);
            if (starts_with_wide_nocase(lowered, forbidden)) return 0;
        }
    }

    if (!drive_root_fixed(resolved)) return 0;

    wcsncpy(out, resolved, MAX_PATH - 1);
    out[MAX_PATH - 1] = L'\0';
    return 1;
}

static void diag(const char *code) {
    fprintf(stderr, "%s\n", code);
    fflush(stderr);
}

static int fail(const char *code, int exit_code) {
    diag(code);
    return exit_code;
}

int main(void) {
    int argc = 0;
    LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv) return fail("invalid-arguments", HDB_EXIT_ARGUMENTS);

    int result;
    if (argc == 2 && wcscmp(argv[1], L"--version") == 0) {
        fputs(HDB_VERSION_LINE "\n", stdout);
        fflush(stdout);
        result = HDB_EXIT_OK;
    } else if (argc == 2 && wcscmp(argv[1], L"--smoke") == 0) {
        result = hdb_run_smoke();
    } else if (argc == 2 && wcscmp(argv[1], L"--smoke-pipe") == 0) {
        if (!process_is_supported()) {
            result = fail("unsupported-platform", HDB_EXIT_WATCH);
        } else {
            result = hdb_watch_run_synthetic();
        }
    } else if (argc == 4 && wcscmp(argv[1], L"--watch") == 0 &&
               wcscmp(argv[2], L"--state-dir") == 0) {
        if (!process_is_supported()) {
            result = fail("unsupported-platform", HDB_EXIT_WATCH);
        } else {
            wchar_t state_dir[MAX_PATH];
            if (!hdb_validate_state_dir(argv[3], state_dir)) {
                result = fail("invalid-state-dir", HDB_EXIT_ARGUMENTS);
            } else if (CreateDirectoryW(state_dir, NULL) == 0 &&
                       GetLastError() != ERROR_ALREADY_EXISTS) {
                result = fail("state-dir-unavailable", HDB_EXIT_WATCH);
            } else {
                result = hdb_watch_run(state_dir);
            }
        }
    } else {
        result = fail("invalid-arguments", HDB_EXIT_ARGUMENTS);
    }

    LocalFree(argv);
    return result;
}
