/* No-hardware self test for the device battery sidecar. */
#include "host.h"
#include "pipe_io.h"
#include "sha256.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int g_checked;
static int g_failed;

#define CHECK(condition)                                                        \
    do {                                                                        \
        ++g_checked;                                                            \
        if (!(condition)) {                                                     \
            ++g_failed;                                                         \
            fprintf(stderr, "smoke failed: %s (%s:%d)\n", #condition,           \
                    __FILE__, __LINE__);                                        \
        }                                                                       \
    } while (0)

#define CHECK_STR(actual, expected)                                             \
    do {                                                                        \
        ++g_checked;                                                            \
        const char *smoke_actual = (actual);                                    \
        const char *smoke_expected = (expected);                                \
        if (!smoke_actual || strcmp(smoke_actual, smoke_expected) != 0) {       \
            ++g_failed;                                                         \
            fprintf(stderr, "smoke failed: %s == %s (got %s) (%s:%d)\n",        \
                    #actual, #expected, smoke_actual ? smoke_actual : "(null)", \
                    __FILE__, __LINE__);                                        \
        }                                                                       \
    } while (0)

static int contains(const char *haystack, const char *needle) {
    return haystack && needle && strstr(haystack, needle) != NULL;
}

static void make_device(octans_device_view_t *device, const char *id, const wchar_t *name,
                        octans_device_kind_t kind, octans_conn_kind_t conn,
                        octans_power_state_t power, int percent) {
    memset(device, 0, sizeof(*device));
    if (id) strncpy(device->id, id, sizeof(device->id) - 1);
    if (name) {
        wcsncpy(device->name, name, 63);
        device->name[63] = L'\0';
    }
    device->kind = kind;
    device->conn = conn;
    device->power_state = power;
    device->battery_percent = (int8_t)percent;
}

static void test_sha256(void) {
    char hex[65];
    hdb_sha256_hex("abc", hex);
    CHECK_STR(hex, "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD");
    hdb_sha256_hex("", hex);
    CHECK_STR(hex, "E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855");
    hdb_sha256_hex("dev:3837:mchosea7v2ultra", hex);
    CHECK(strlen(hex) == 64);
}

static void test_system_decode(void) {
    hdb_system_reading_t reading = hdb_decode_system_battery(1, 255, 255);
    CHECK_STR(reading.state, "unavailable");
    CHECK(reading.percent == -1);
    CHECK(reading.ac_online == 1);
    CHECK(reading.charging == -1);

    reading = hdb_decode_system_battery(0, 255, 88);
    CHECK_STR(reading.state, "ready");
    CHECK(reading.percent == 88);
    CHECK(reading.ac_online == 0);
    CHECK(reading.charging == -1);

    reading = hdb_decode_system_battery(1, 8, 50);
    CHECK_STR(reading.state, "ready");
    CHECK(reading.percent == 50);
    CHECK(reading.ac_online == 1);
    CHECK(reading.charging == 1);

    reading = hdb_decode_system_battery(0, 0, 75);
    CHECK(reading.charging == 0);

    reading = hdb_decode_system_battery(1, 128, 0);
    CHECK_STR(reading.state, "no-battery");
    CHECK(reading.percent == -1);
    CHECK(reading.ac_online == 1);

    reading = hdb_decode_system_battery(2, 255, 60);
    CHECK(reading.ac_online == -1);
}

static void test_mapping(void) {
    octans_device_view_t device;
    make_device(&device, "dev:1", L"Demo", OCTANS_DEV_MOUSE, OCTANS_CONN_DONGLE_24G,
                OCTANS_PWR_DISCHARGING, 55);
    CHECK_STR(hdb_map_kind(device.kind), "mouse");
    CHECK_STR(hdb_map_source(&device), "hid");
    CHECK(hdb_map_stale(&device) == 0);
    CHECK(hdb_map_charging(&device) == 0);

    device.kind = OCTANS_DEV_KEYBOARD;
    CHECK_STR(hdb_map_kind(device.kind), "keyboard");
    device.kind = OCTANS_DEV_HEADSET;
    CHECK_STR(hdb_map_kind(device.kind), "headphones");
    device.kind = OCTANS_DEV_EARBUDS;
    CHECK_STR(hdb_map_kind(device.kind), "earbuds");
    device.kind = OCTANS_DEV_GAMEPAD;
    CHECK_STR(hdb_map_kind(device.kind), "controller");
    device.kind = OCTANS_DEV_STYLUS;
    CHECK_STR(hdb_map_kind(device.kind), "pen");
    device.kind = OCTANS_DEV_SPEAKER;
    CHECK_STR(hdb_map_kind(device.kind), "speaker");
    device.kind = OCTANS_DEV_UNKNOWN;
    CHECK_STR(hdb_map_kind(device.kind), "other");

    make_device(&device, "xinput:slot0", L"XInput Controller #1", OCTANS_DEV_GAMEPAD,
                OCTANS_CONN_DONGLE_24G, OCTANS_PWR_DISCHARGING, 100);
    wcscpy(device.brand, L"Xbox / XInput");
    CHECK_STR(hdb_map_source(&device), "gaming");

    make_device(&device, "hidpp:1a2b3c4d", L"MX Master", OCTANS_DEV_MOUSE,
                OCTANS_CONN_DONGLE_24G, OCTANS_PWR_DISCHARGING, 80);
    wcscpy(device.brand, L"Logitech");
    CHECK_STR(hdb_map_source(&device), "logitech");

    wcscpy(device.brand, L"Razer");
    CHECK_STR(hdb_map_source(&device), "razer");
    wcscpy(device.brand, L"SteelSeries");
    CHECK_STR(hdb_map_source(&device), "steelseries");
    wcscpy(device.brand, L"HyperX");
    CHECK_STR(hdb_map_source(&device), "hyperx");
    wcscpy(device.brand, L"Sony");
    CHECK_STR(hdb_map_source(&device), "sony");

    make_device(&device, "bt:AA:BB:CC:DD:EE:FF", L"WH-1000XM5", OCTANS_DEV_HEADSET,
                OCTANS_CONN_BLUETOOTH, OCTANS_PWR_DISCHARGING, 55);
    CHECK_STR(hdb_map_source(&device), "bluetooth");
    wcscpy(device.brand, L"Bluetooth");
    CHECK_STR(hdb_map_source(&device), "bluetooth");

    make_device(&device, "dev:1", L"Demo", OCTANS_DEV_MOUSE, OCTANS_CONN_DONGLE_24G,
                OCTANS_PWR_CHARGING, 55);
    CHECK(hdb_map_charging(&device) == 1);
    device.power_state = OCTANS_PWR_FULL;
    CHECK(hdb_map_charging(&device) == 0);
    device.power_state = OCTANS_PWR_SLEEPING;
    CHECK(hdb_map_stale(&device) == 1);
    CHECK(hdb_map_charging(&device) == -1);
    device.power_state = OCTANS_PWR_OFFLINE;
    CHECK(hdb_map_stale(&device) == 1);
    device.power_state = OCTANS_PWR_UNKNOWN;
    CHECK(hdb_map_stale(&device) == 0);
    CHECK(hdb_map_charging(&device) == -1);
}

static void test_refresh_parser(void) {
    CHECK(hdb_parse_refresh_command("refresh 1", 9) == 1);
    CHECK(hdb_parse_refresh_command("refresh 42", 10) == 42);
    CHECK(hdb_parse_refresh_command("refresh 2147483647", 18) == 2147483647);
    CHECK(hdb_parse_refresh_command("refresh 2147483648", 18) == 0);
    CHECK(hdb_parse_refresh_command("refresh 0", 9) == 0);
    CHECK(hdb_parse_refresh_command("refresh -1", 10) == 0);
    CHECK(hdb_parse_refresh_command("refresh x", 9) == 0);
    CHECK(hdb_parse_refresh_command("refresh ", 8) == 0);
    CHECK(hdb_parse_refresh_command("refresh", 7) == 0);
    CHECK(hdb_parse_refresh_command("stop", 4) == 0);
    CHECK(hdb_parse_refresh_command("refresh 1 ", 10) == 0);
    CHECK(hdb_parse_refresh_command("refresh 007", 11) == 7);
}

static void test_snapshot_encoding(void) {
    octans_device_view_t devices[2];
    make_device(&devices[0], "dev:1234:demo", L"Demo Mouse", OCTANS_DEV_MOUSE,
                OCTANS_CONN_DONGLE_24G, OCTANS_PWR_DISCHARGING, 55);
    devices[0].is_estimated = 0;
    hdb_system_reading_t system = hdb_decode_system_battery(1, 0, 72);

    char expected_id[65];
    hdb_sha256_hex("dev:1234:demo", expected_id);
    char expected[1024];
    snprintf(expected, sizeof(expected),
             "{\"schemaVersion\":1,\"status\":\"ready\",\"system\":"
             "{\"state\":\"ready\",\"percent\":72,\"acOnline\":true,\"charging\":false},"
             "\"devices\":[{\"id\":\"%s\",\"name\":\"Demo Mouse\",\"kind\":\"mouse\","
             "\"source\":\"hid\",\"percent\":55,\"charging\":false,\"estimated\":false,"
             "\"stale\":false,\"parts\":[]}]}",
             expected_id);
    char *line = NULL;
    size_t length = 0;
    CHECK(hdb_encode_snapshot("ready", &system, devices, 1, 0, NULL, &line, &length) == 0);
    CHECK(line != NULL);
    if (line) {
        CHECK_STR(line, expected);
        CHECK(length == strlen(expected));
        free(line);
        line = NULL;
    }

    /* Empty roster, no battery host. */
    system = hdb_decode_system_battery(0, 128, 0);
    CHECK(hdb_encode_snapshot("ready", &system, NULL, 0, 0, NULL, &line, &length) == 0);
    CHECK(line && contains(line, "\"system\":{\"state\":\"no-battery\",\"percent\":null,\"acOnline\":false,\"charging\":null}"));
    CHECK(line && contains(line, "\"devices\":[]"));
    free(line);
    line = NULL;

    /* Refresh receipt. */
    system = hdb_decode_system_battery(1, 0, 72);
    CHECK(hdb_encode_snapshot("ready", &system, devices, 1, 7, "complete", &line, &length) == 0);
    CHECK(line && contains(line, ",\"refresh\":{\"id\":7,\"status\":\"complete\"}}"));
    free(line);
    line = NULL;

    /* Loading snapshots must never carry a receipt; unknown status is rejected. */
    CHECK(hdb_encode_snapshot("loading", &system, NULL, 0, 3, "complete", &line, &length) != 0);
    CHECK(line == NULL);
    CHECK(hdb_encode_snapshot("bogus", &system, NULL, 0, 0, NULL, &line, &length) != 0);
    CHECK(hdb_encode_snapshot("ready", &system, NULL, 0, 0, "done", &line, &length) != 0);

    /* Percent clamping and unknown values. */
    make_device(&devices[0], "dev:2", L"Odd", OCTANS_DEV_MOUSE, OCTANS_CONN_DONGLE_24G,
                OCTANS_PWR_DISCHARGING, 101);
    make_device(&devices[1], "dev:3", L"Unknown", OCTANS_DEV_KEYBOARD,
                OCTANS_CONN_DONGLE_24G, OCTANS_PWR_DISCHARGING, -5);
    CHECK(hdb_encode_snapshot("ready", &system, devices, 2, 0, NULL, &line, &length) == 0);
    CHECK(line && contains(line, "\"percent\":null,\"charging\":false,\"estimated\":false,\"stale\":false"));
    CHECK(line && !contains(line, "\"percent\":101"));
    free(line);
    line = NULL;

    /* JSON string escaping must keep the line single-line and valid. */
    wcscpy(devices[0].name, L"Quote\" Back\\slash\nTab\tCJK\u4e2d\u6587");
    strncpy(devices[0].id, "dev:escape", sizeof(devices[0].id) - 1);
    CHECK(hdb_encode_snapshot("partial", &system, devices, 1, 0, NULL, &line, &length) == 0);
    CHECK(line && contains(line, "\\\" Back\\\\slash\\nTab\\tCJK"));
    CHECK(line && strchr(line, '\n') == NULL);
    free(line);
    line = NULL;

    /* Long names never exceed the wire's 128-character budget (the Octans view itself
     * caps names at 63 wide characters, so assert both bounds). */
    wchar_t long_name[220];
    for (int i = 0; i < 219; ++i) long_name[i] = L'A';
    long_name[219] = L'\0';
    make_device(&devices[0], "dev:long", long_name, OCTANS_DEV_MOUSE,
                OCTANS_CONN_DONGLE_24G, OCTANS_PWR_DISCHARGING, 50);
    CHECK(hdb_encode_snapshot("ready", &system, devices, 1, 0, NULL, &line, &length) == 0);
    if (line) {
        const char *marker = strstr(line, "\"name\":\"");
        CHECK(marker != NULL);
        if (marker) {
            marker += strlen("\"name\":\"");
            size_t name_chars = 0;
            const unsigned char *p = (const unsigned char *)marker;
            while (*p && *p != '"') {
                if ((*p & 0xC0u) != 0x80u) ++name_chars;
                ++p;
            }
            CHECK(name_chars == wcslen(devices[0].name));
            CHECK(name_chars <= HDB_MAX_NAME_CHARS);
        }
        free(line);
        line = NULL;
    }

    /* Empty ids never reach the wire. */
    make_device(&devices[0], "", L"", OCTANS_DEV_MOUSE, OCTANS_CONN_DONGLE_24G,
                OCTANS_PWR_DISCHARGING, 50);
    CHECK(hdb_encode_snapshot("ready", &system, devices, 1, 0, NULL, &line, &length) == 0);
    CHECK(line && contains(line, "\"devices\":[]"));
    free(line);
}

static void test_state_dir_validation(void) {
    wchar_t output[MAX_PATH];
    CHECK(hdb_validate_state_dir(L"C:\\HighlighterData\\device-battery", output) == 1);
    CHECK(hdb_validate_state_dir(L"C:\\", output) == 0);
    CHECK(hdb_validate_state_dir(L"C:relative", output) == 0);
    CHECK(hdb_validate_state_dir(L"relative\\dir", output) == 0);
    CHECK(hdb_validate_state_dir(L"\\\\server\\share\\dir", output) == 0);
    CHECK(hdb_validate_state_dir(L"\\\\?\\C:\\dir", output) == 0);
    CHECK(hdb_validate_state_dir(L"C:\\dir\\component.", output) == 0);
    CHECK(hdb_validate_state_dir(L"C:\\dir\\component ", output) == 0);
    CHECK(hdb_validate_state_dir(L"C:\\dir\\..\\other", output) == 0);
    wchar_t appdata[MAX_PATH];
    DWORD length = GetEnvironmentVariableW(L"APPDATA", appdata, MAX_PATH);
    if (length > 0 && length < MAX_PATH - 32) {
        wchar_t forbidden[MAX_PATH];
        _snwprintf(forbidden, MAX_PATH, L"%ls\\Octans\\x", appdata);
        forbidden[MAX_PATH - 1] = L'\0';
        CHECK(hdb_validate_state_dir(forbidden, output) == 0);
    }
}

int hdb_run_smoke(void) {
    g_checked = 0;
    g_failed = 0;
    test_sha256();
    test_system_decode();
    test_mapping();
    test_refresh_parser();
    test_snapshot_encoding();
    test_state_dir_validation();
    if (g_failed > 0) {
        fprintf(stderr, "HighlighterDeviceBattery smoke failed (%d/%d checks)\n",
                g_failed, g_checked);
        return 1;
    }
    printf("HighlighterDeviceBattery smoke OK (%d checks)\n", g_checked);
    return 0;
}
