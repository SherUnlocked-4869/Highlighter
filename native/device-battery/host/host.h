#ifndef HIGHLIGHTER_DEVICE_BATTERY_HOST_H
#define HIGHLIGHTER_DEVICE_BATTERY_HOST_H

/*
 * C11 host for the Highlighter device battery sidecar.
 *
 * The sidecar embeds the Octans core/engine (see vendor/octans/UPSTREAM.md) and keeps
 * the stdio contract that main/services/device-battery-service.js already speaks:
 *   --watch --state-dir <absolute dir>  spawn from Electron, JSON Lines on stdout
 *   --version                          exact version line for packaging probes
 *   --smoke                            no-hardware self test
 *   --smoke-pipe                       synthetic watch pipe test (no hardware)
 */

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif

#include <windows.h>
#include <stddef.h>
#include <stdint.h>

#include "octans_core.h"

/* Wire version string kept stable for scripts/verify-release.ps1 and packaging probes. */
#define HDB_VERSION_LINE "HighlighterDeviceBattery 1"

/* Mirrors main/services/device-battery-protocol.js. */
#define HDB_MAX_DEVICES 128
#define HDB_MAX_NAME_CHARS 128
#define HDB_MAX_LINE_BYTES (256u * 1024u)

#define HDB_EXIT_OK 0
#define HDB_EXIT_ARGUMENTS 2
#define HDB_EXIT_WATCH 3
#define HDB_EXIT_DRAIN 4

#define HDB_POLL_INTERVAL_MS 15000
#define HDB_PASSIVE_LISTEN_MS 250
#define HDB_STOP_DRAIN_MS 2000
#define HDB_REFRESH_BUDGET_MS 8000

typedef struct hdb_buffer {
    char *data;
    size_t len;
    size_t cap;
} hdb_buffer_t;

int hdb_buffer_reserve(hdb_buffer_t *buf, size_t extra);
int hdb_buffer_append(hdb_buffer_t *buf, const char *text, size_t len);
int hdb_buffer_append_str(hdb_buffer_t *buf, const char *text);
int hdb_buffer_appendf(hdb_buffer_t *buf, const char *fmt, ...);
int hdb_buffer_append_json_string(hdb_buffer_t *buf, const char *utf8);
void hdb_buffer_free(hdb_buffer_t *buf);

int hdb_wide_to_utf8(const wchar_t *src, char *dst, size_t dst_cap);

/* Optional stderr diagnostics; enabled with HIGHLIGHTER_DEVICE_BATTERY_DEBUG=1. */
void hdb_debug_log(const char *format, ...);

typedef struct hdb_system_reading {
    const char *state; /* "ready" | "no-battery" | "unavailable" */
    int percent;       /* -1 = null */
    int ac_online;     /* -1 = null, 0 = false, 1 = true */
    int charging;      /* -1 = null, 0 = false, 1 = true */
} hdb_system_reading_t;

hdb_system_reading_t hdb_decode_system_battery(unsigned char ac_line_status,
                                               unsigned char battery_flags,
                                               unsigned char battery_percent);
hdb_system_reading_t hdb_read_system_battery(void);

const char *hdb_map_kind(octans_device_kind_t kind);
const char *hdb_map_source(const octans_device_view_t *view);
int hdb_map_charging(const octans_device_view_t *view); /* -1 null, 0 false, 1 true */
int hdb_map_stale(const octans_device_view_t *view);

/* Returns a malloc'd single-line JSON snapshot without the trailing newline. */
int hdb_encode_snapshot(const char *status,
                        const hdb_system_reading_t *system,
                        const octans_device_view_t *devices,
                        size_t device_count,
                        int refresh_id,
                        const char *refresh_status,
                        char **out_line,
                        size_t *out_len);

/* State directory validation shared by --watch and --smoke. */
int hdb_validate_state_dir(const wchar_t *input, wchar_t out[MAX_PATH]);

int hdb_watch_run(const wchar_t *state_dir);
int hdb_watch_run_synthetic(void);
int hdb_run_smoke(void);

#endif /* HIGHLIGHTER_DEVICE_BATTERY_HOST_H */
