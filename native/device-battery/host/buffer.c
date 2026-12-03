/* Bounded growable byte buffer and JSON helpers for the device battery sidecar. */
#include "host.h"

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int hdb_buffer_ensure(hdb_buffer_t *buf, size_t needed) {
    if (!buf) return -1;
    if (needed <= buf->cap) return 0;
    size_t cap = buf->cap ? buf->cap : 1024u;
    while (cap < needed) {
        if (cap > HDB_MAX_LINE_BYTES * 4u) return -1;
        cap *= 2u;
    }
    char *next = (char *)realloc(buf->data, cap);
    if (!next) return -1;
    buf->data = next;
    buf->cap = cap;
    return 0;
}

int hdb_buffer_reserve(hdb_buffer_t *buf, size_t extra) {
    if (!buf) return -1;
    if (extra > HDB_MAX_LINE_BYTES * 4u) return -1;
    return hdb_buffer_ensure(buf, buf->len + extra + 1u);
}

int hdb_buffer_append(hdb_buffer_t *buf, const char *text, size_t len) {
    if (!buf || (!text && len > 0)) return -1;
    if (hdb_buffer_reserve(buf, len) != 0) return -1;
    if (len > 0) memcpy(buf->data + buf->len, text, len);
    buf->len += len;
    buf->data[buf->len] = '\0';
    return 0;
}

int hdb_buffer_append_str(hdb_buffer_t *buf, const char *text) {
    return hdb_buffer_append(buf, text, text ? strlen(text) : 0);
}

int hdb_buffer_appendf(hdb_buffer_t *buf, const char *fmt, ...) {
    if (!buf || !fmt) return -1;
    va_list ap;
    va_start(ap, fmt);
    va_list probe;
    va_copy(probe, ap);
    int needed = vsnprintf(NULL, 0, fmt, probe);
    va_end(probe);
    if (needed < 0) { va_end(ap); return -1; }
    if (hdb_buffer_reserve(buf, (size_t)needed) != 0) { va_end(ap); return -1; }
    int written = vsnprintf(buf->data + buf->len, buf->cap - buf->len, fmt, ap);
    va_end(ap);
    if (written < 0 || (size_t)written >= buf->cap - buf->len) return -1;
    buf->len += (size_t)written;
    return 0;
}

void hdb_buffer_free(hdb_buffer_t *buf) {
    if (!buf) return;
    free(buf->data);
    buf->data = NULL;
    buf->len = 0;
    buf->cap = 0;
}

void hdb_debug_log(const char *format, ...) {
    static int enabled = -1;
    if (enabled < 0) {
        char value[8];
        enabled = GetEnvironmentVariableA("HIGHLIGHTER_DEVICE_BATTERY_DEBUG", value,
                                          sizeof(value)) > 0 &&
                  value[0] == '1';
    }
    if (!enabled) return;
    va_list ap;
    va_start(ap, format);
    vfprintf(stderr, format, ap);
    va_end(ap);
    fputc('\n', stderr);
    fflush(stderr);
}

static unsigned char *hdb_lower_ascii(const char *text, char *dst, size_t cap) {
    size_t i = 0;
    if (cap == 0) return NULL;
    for (; text && text[i] && i + 1 < cap; ++i) {
        char c = text[i];
        dst[i] = (c >= 'A' && c <= 'Z') ? (char)(c - 'A' + 'a') : c;
    }
    dst[i] = '\0';
    return (unsigned char *)dst;
}

int hdb_wide_to_utf8(const wchar_t *src, char *dst, size_t dst_cap) {
    if (!dst || dst_cap == 0) return -1;
    dst[0] = '\0';
    if (!src) return 0;
    int written = WideCharToMultiByte(CP_UTF8, 0, src, -1, dst, (int)dst_cap, NULL, NULL);
    if (written <= 0) {
        dst[0] = '\0';
        return -1;
    }
    return written - 1;
}

int hdb_buffer_append_json_string(hdb_buffer_t *buf, const char *utf8) {
    if (!buf) return -1;
    if (hdb_buffer_append_str(buf, "\"") != 0) return -1;
    if (utf8) {
        const unsigned char *p = (const unsigned char *)utf8;
        for (; *p; ++p) {
            unsigned char c = *p;
            if (c == '"' || c == '\\') {
                if (hdb_buffer_append(buf, "\\", 1) != 0) return -1;
                if (hdb_buffer_append(buf, (const char *)&c, 1) != 0) return -1;
            } else if (c == '\b') {
                if (hdb_buffer_append_str(buf, "\\b") != 0) return -1;
            } else if (c == '\f') {
                if (hdb_buffer_append_str(buf, "\\f") != 0) return -1;
            } else if (c == '\n') {
                if (hdb_buffer_append_str(buf, "\\n") != 0) return -1;
            } else if (c == '\r') {
                if (hdb_buffer_append_str(buf, "\\r") != 0) return -1;
            } else if (c == '\t') {
                if (hdb_buffer_append_str(buf, "\\t") != 0) return -1;
            } else if (c < 0x20u) {
                if (hdb_buffer_appendf(buf, "\\u%04x", (unsigned)c) != 0) return -1;
            } else {
                if (hdb_buffer_append(buf, (const char *)&c, 1) != 0) return -1;
            }
        }
    }
    return hdb_buffer_append_str(buf, "\"");
}

/* Kept local to this translation unit to avoid exporting a helper that is not needed. */
static const char *hdb_source_brand_lower(const octans_device_view_t *view,
                                          char *brand,
                                          size_t cap) {
    static const char *const kBrandSources[] = {
        "logitech", "razer", "steelseries", "hyperx", "sony", "apple"
    };
    static const char *const kBrandLabels[] = {
        "logitech", "razer", "steelseries", "hyperx", "sony", "apple"
    };
    char lower[96];
    hdb_wide_to_utf8(view ? view->brand : NULL, brand, cap);
    hdb_lower_ascii(brand, lower, sizeof(lower));
    for (size_t i = 0; i < sizeof(kBrandSources) / sizeof(kBrandSources[0]); ++i) {
        if (strstr(lower, kBrandSources[i]) != NULL) return kBrandLabels[i];
    }
    return NULL;
}

const char *hdb_map_kind(octans_device_kind_t kind) {
    switch (kind) {
    case OCTANS_DEV_MOUSE: return "mouse";
    case OCTANS_DEV_KEYBOARD: return "keyboard";
    case OCTANS_DEV_HEADSET: return "headphones";
    case OCTANS_DEV_EARBUDS: return "earbuds";
    case OCTANS_DEV_GAMEPAD: return "controller";
    case OCTANS_DEV_STYLUS: return "pen";
    case OCTANS_DEV_SPEAKER: return "speaker";
    case OCTANS_DEV_OTHER:
    default: return "other";
    }
}

const char *hdb_map_source(const octans_device_view_t *view) {
    if (!view) return "hid";
    char brand[96];
    const char *mapped = hdb_source_brand_lower(view, brand, sizeof(brand));
    if (mapped) return mapped;
    char lower[96];
    hdb_lower_ascii(brand, lower, sizeof(lower));
    if (strstr(lower, "xinput") != NULL || strstr(lower, "xbox") != NULL) return "gaming";
    if (strstr(lower, "bluetooth") != NULL) return "bluetooth";
    if (view->conn == OCTANS_CONN_BLUETOOTH) return "bluetooth";
    return "hid";
}

int hdb_map_stale(const octans_device_view_t *view) {
    if (!view) return 0;
    return view->power_state == OCTANS_PWR_SLEEPING || view->power_state == OCTANS_PWR_OFFLINE;
}

int hdb_map_charging(const octans_device_view_t *view) {
    if (!view || hdb_map_stale(view)) return -1;
    switch (view->power_state) {
    case OCTANS_PWR_CHARGING: return 1;
    case OCTANS_PWR_DISCHARGING: return 0;
    case OCTANS_PWR_FULL: return 0;
    default: return -1;
    }
}
