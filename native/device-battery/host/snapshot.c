/* System battery reading and Highlighter JSON snapshot encoding. */
#include "host.h"
#include "sha256.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

hdb_system_reading_t hdb_decode_system_battery(unsigned char ac_line_status,
                                               unsigned char battery_flags,
                                               unsigned char battery_percent) {
    hdb_system_reading_t reading;
    memset(&reading, 0, sizeof(reading));
    reading.percent = -1;
    reading.ac_online = -1;
    reading.charging = -1;
    reading.state = "unavailable";

    if (ac_line_status == 0) reading.ac_online = 0;
    else if (ac_line_status == 1) reading.ac_online = 1;

    /* Mirrors native/device-battery/Protocol.cs SystemReading.Decode. */
    if (battery_flags != 255 && (battery_flags & 128) != 0) {
        reading.state = "no-battery";
        return reading;
    }
    if (battery_flags == 255 && battery_percent > 100) {
        return reading;
    }
    reading.state = "ready";
    if (battery_percent <= 100) {
        reading.percent = (int)battery_percent;
    }
    if (battery_flags != 255) {
        reading.charging = (battery_flags & 8) != 0 ? 1 : 0;
    }
    return reading;
}

hdb_system_reading_t hdb_read_system_battery(void) {
    SYSTEM_POWER_STATUS status;
    memset(&status, 0, sizeof(status));
    if (GetSystemPowerStatus(&status)) {
        return hdb_decode_system_battery(status.ACLineStatus, status.BatteryFlag,
                                         status.BatteryLifePercent);
    }
    hdb_system_reading_t unavailable;
    memset(&unavailable, 0, sizeof(unavailable));
    unavailable.state = "unavailable";
    unavailable.percent = -1;
    unavailable.ac_online = -1;
    unavailable.charging = -1;
    return unavailable;
}

static int append_nullable_int(hdb_buffer_t *buf, int value) {
    if (value >= 0) return hdb_buffer_appendf(buf, "%d", value);
    return hdb_buffer_append_str(buf, "null");
}

static int append_nullable_bool(hdb_buffer_t *buf, int value) {
    if (value < 0) return hdb_buffer_append_str(buf, "null");
    return hdb_buffer_append_str(buf, value ? "true" : "false");
}

static int append_system(hdb_buffer_t *buf, const hdb_system_reading_t *system) {
    const char *state = system ? system->state : "unavailable";
    if (strcmp(state, "ready") != 0 && strcmp(state, "no-battery") != 0 &&
        strcmp(state, "unavailable") != 0) {
        state = "unavailable";
    }
    if (hdb_buffer_appendf(buf, "{\"state\":\"%s\",\"percent\":", state) != 0) return -1;
    if (append_nullable_int(buf, system ? system->percent : -1) != 0) return -1;
    if (hdb_buffer_append_str(buf, ",\"acOnline\":") != 0) return -1;
    if (append_nullable_bool(buf, system ? system->ac_online : -1) != 0) return -1;
    if (hdb_buffer_append_str(buf, ",\"charging\":") != 0) return -1;
    if (append_nullable_bool(buf, system ? system->charging : -1) != 0) return -1;
    return hdb_buffer_append_str(buf, "}");
}

static size_t utf8_char_count(const char *text) {
    size_t count = 0;
    for (const unsigned char *p = (const unsigned char *)text; *p; ++p) {
        if ((*p & 0xC0u) != 0x80u) ++count;
    }
    return count;
}

/* Copy at most max_chars Unicode code points; truncation never splits a UTF-8 sequence. */
static void copy_name_limited(const wchar_t *name, char *out, size_t out_cap) {
    out[0] = '\0';
    if (!name || !name[0] || out_cap < 2) return;
    char full[512];
    if (hdb_wide_to_utf8(name, full, sizeof(full)) < 0) return;
    size_t chars = utf8_char_count(full);
    if (chars <= HDB_MAX_NAME_CHARS) {
        strncpy(out, full, out_cap - 1);
        out[out_cap - 1] = '\0';
        return;
    }
    /* Walk until the character budget is exhausted, keeping whole code points. */
    size_t kept = 0;
    const char *p = full;
    while (*p && kept < HDB_MAX_NAME_CHARS) {
        unsigned char lead = (unsigned char)*p;
        size_t width = 1;
        if ((lead & 0xE0u) == 0xC0u) width = 2;
        else if ((lead & 0xF0u) == 0xE0u) width = 3;
        else if ((lead & 0xF8u) == 0xF0u) width = 4;
        if (kept + width >= out_cap) break;
        memcpy(out + kept, p, width);
        kept += width;
        p += width;
    }
    out[kept] = '\0';
}

static int append_device(hdb_buffer_t *buf, const octans_device_view_t *device) {
    char name[(HDB_MAX_NAME_CHARS + 1u) * 4u + 8u];
    char wire_id[65];
    const char *kind = hdb_map_kind(device->kind);
    const char *source = hdb_map_source(device);
    int percent = (device->battery_percent >= 0 && device->battery_percent <= 100)
                      ? (int)device->battery_percent
                      : -1;
    int charging = hdb_map_charging(device);
    int stale = hdb_map_stale(device);
    int estimated = device->is_estimated ? 1 : 0;

    copy_name_limited(device->name, name, sizeof(name));
    /* Raw Octans ids can contain MAC addresses, serials or device paths; hash them like
     * the previous sidecar did before anything crosses the pipe. */
    hdb_sha256_hex(device->id, wire_id);

    if (hdb_buffer_append_str(buf, "{\"id\":") != 0) return -1;
    if (hdb_buffer_append_json_string(buf, wire_id) != 0) return -1;
    if (hdb_buffer_append_str(buf, ",\"name\":") != 0) return -1;
    if (hdb_buffer_append_json_string(buf, name) != 0) return -1;
    if (hdb_buffer_appendf(buf, ",\"kind\":\"%s\",\"source\":\"%s\",\"percent\":", kind, source) != 0) return -1;
    if (append_nullable_int(buf, percent) != 0) return -1;
    if (hdb_buffer_append_str(buf, ",\"charging\":") != 0) return -1;
    if (append_nullable_bool(buf, charging) != 0) return -1;
    if (hdb_buffer_appendf(buf,
                           ",\"estimated\":%s,\"stale\":%s,\"parts\":[]}",
                           estimated ? "true" : "false",
                           stale ? "true" : "false") != 0) {
        return -1;
    }
    return 0;
}

int hdb_encode_snapshot(const char *status,
                        const hdb_system_reading_t *system,
                        const octans_device_view_t *devices,
                        size_t device_count,
                        int refresh_id,
                        const char *refresh_status,
                        char **out_line,
                        size_t *out_len) {
    if (!out_line || !out_len) return -1;
    *out_line = NULL;
    *out_len = 0;
    if (!status) status = "ready";
    if (strcmp(status, "loading") != 0 && strcmp(status, "ready") != 0 &&
        strcmp(status, "partial") != 0) {
        return -1;
    }
    if (refresh_id > 0 && strcmp(status, "loading") == 0) return -1;
    if (refresh_status && strcmp(refresh_status, "complete") != 0 &&
        strcmp(refresh_status, "partial") != 0) {
        return -1;
    }

    hdb_buffer_t buf;
    memset(&buf, 0, sizeof(buf));
    if (hdb_buffer_append_str(&buf, "{\"schemaVersion\":1,\"status\":\"") != 0) goto fail;
    if (hdb_buffer_append_str(&buf, status) != 0) goto fail;
    if (hdb_buffer_append_str(&buf, "\",\"system\":") != 0) goto fail;
    if (append_system(&buf, system) != 0) goto fail;
    if (hdb_buffer_append_str(&buf, ",\"devices\":[") != 0) goto fail;

    size_t limit = device_count;
    if (limit > HDB_MAX_DEVICES) limit = HDB_MAX_DEVICES;
    int first = 1;
    for (size_t i = 0; i < limit; ++i) {
        const octans_device_view_t *device = &devices[i];
        if (!device->id[0]) continue;
        if (!first && hdb_buffer_append_str(&buf, ",") != 0) goto fail;
        if (append_device(&buf, device) != 0) goto fail;
        first = 0;
    }
    if (hdb_buffer_append_str(&buf, "]") != 0) goto fail;

    if (refresh_id > 0) {
        if (hdb_buffer_appendf(&buf, ",\"refresh\":{\"id\":%d,\"status\":\"%s\"}",
                               refresh_id,
                               refresh_status ? refresh_status : "partial") != 0) {
            goto fail;
        }
    }
    if (hdb_buffer_append_str(&buf, "}") != 0) goto fail;
    if (buf.len + 1u > HDB_MAX_LINE_BYTES) goto fail;

    *out_line = buf.data;
    *out_len = buf.len;
    return 0;

fail:
    hdb_buffer_free(&buf);
    return -1;
}
