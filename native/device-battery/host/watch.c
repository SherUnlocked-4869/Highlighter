/* Watch mode: engine polling, snapshot publishing and stdin command handling.
 * Mirrors native/device-battery/Program.cs lifecycle while keeping Electron's
 * existing main/services/device-battery-service.js contract. */
#include "host.h"
#include "pipe_io.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct hdb_watch {
    hdb_output_queue_t queue;
    hdb_command_reader_t reader;
    HANDLE wake_event;
    HANDLE stop_event;
    HANDLE writer_thread;
    HANDLE worker_thread;
    HANDLE refresh_arm_event;
    HANDLE refresh_watchdog_thread;
    CRITICAL_SECTION snapshot_lock;
    char *cached_line;
    volatile LONG refresh_active_id;
    volatile LONG refresh_replied;
    volatile LONG stopping;
    volatile LONG fatal;
    octans_engine_t *engine;
    wchar_t state_dir[MAX_PATH];
    int synthetic;
} hdb_watch_t;

static int write_all(HANDLE handle, const char *data, size_t length) {
    size_t offset = 0;
    while (offset < length) {
        DWORD written = 0;
        DWORD request = (DWORD)((length - offset) > 65536u ? 65536u : (length - offset));
        if (!WriteFile(handle, data + offset, request, &written, NULL) || written == 0) {
            return 0;
        }
        offset += written;
    }
    return 1;
}

static void request_stop(hdb_watch_t *watch) {
    hdb_debug_log("watch: stop requested");
    InterlockedExchange(&watch->stopping, 1);
    if (watch->wake_event) SetEvent(watch->wake_event);
    if (watch->stop_event) SetEvent(watch->stop_event);
}

static DWORD WINAPI writer_proc(LPVOID parameter) {
    hdb_watch_t *watch = (hdb_watch_t *)parameter;
    HANDLE output = GetStdHandle(STD_OUTPUT_HANDLE);
    for (;;) {
        char *line = hdb_output_take(&watch->queue);
        if (!line) break;
        size_t length = strlen(line);
        int ok = write_all(output, line, length) && write_all(output, "\n", 1);
        free(line);
        if (!ok) {
            InterlockedExchange(&watch->fatal, 1);
            request_stop(watch);
            break;
        }
    }
    return 0;
}

static void publish_line(hdb_watch_t *watch, char *line, int is_reply) {
    if (!line) return;
    if (InterlockedCompareExchange(&watch->stopping, 0, 0) != 0) {
        free(line);
        return;
    }
    if (!hdb_output_offer(&watch->queue, line, is_reply)) free(line);
}

static void cache_snapshot(hdb_watch_t *watch, const char *line);

static void publish_snapshot(hdb_watch_t *watch,
                             const char *status,
                             const hdb_system_reading_t *system,
                             const octans_device_view_t *devices,
                             size_t device_count,
                             int refresh_id,
                             const char *refresh_status) {
    char *line = NULL;
    size_t length = 0;
    if (hdb_encode_snapshot(status, system, devices, device_count, refresh_id,
                            refresh_status, &line, &length) != 0) {
        return;
    }
    (void)length;
    if (refresh_id <= 0 && strcmp(status, "loading") != 0) {
        cache_snapshot(watch, line);
    }
    publish_line(watch, line, refresh_id > 0);
}

/* The last ordinary snapshot is replayed by the refresh watchdog when a hardware
 * poll overruns the eight-second reply budget. */
static void cache_snapshot(hdb_watch_t *watch, const char *line) {
    if (!watch || !line) return;
    char *copy = _strdup(line);
    if (!copy) return;
    EnterCriticalSection(&watch->snapshot_lock);
    free(watch->cached_line);
    watch->cached_line = copy;
    LeaveCriticalSection(&watch->snapshot_lock);
}

static char *cached_receipt_line(hdb_watch_t *watch, int refresh_id) {
    if (!watch || refresh_id <= 0) return NULL;
    char *result = NULL;
    EnterCriticalSection(&watch->snapshot_lock);
    if (watch->cached_line) {
        size_t length = strlen(watch->cached_line);
        if (length > 1 && watch->cached_line[length - 1] == '}') {
            size_t capacity = length + 80u;
            result = (char *)malloc(capacity);
            if (result) {
                snprintf(result, capacity,
                         "%.*s,\"refresh\":{\"id\":%d,\"status\":\"partial\"}}",
                         (int)(length - 1), watch->cached_line, refresh_id);
            }
        }
    }
    LeaveCriticalSection(&watch->snapshot_lock);
    return result;
}

static void refresh_begin(hdb_watch_t *watch, int refresh_id) {
    if (!watch || refresh_id <= 0) return;
    InterlockedExchange(&watch->refresh_replied, 0);
    InterlockedExchange(&watch->refresh_active_id, refresh_id);
    if (watch->refresh_arm_event) SetEvent(watch->refresh_arm_event);
}

/* Returns 1 when this poll may claim the refresh receipt. */
static int refresh_take_receipt(hdb_watch_t *watch, int refresh_id) {
    int claim = 0;
    if (!watch || refresh_id <= 0) return 0;
    if (InterlockedCompareExchange(&watch->refresh_active_id, 0, 0) == refresh_id) {
        if (InterlockedCompareExchange(&watch->refresh_replied, 1, 0) == 0) claim = 1;
        InterlockedExchange(&watch->refresh_active_id, 0);
    }
    return claim;
}

/* Called on the stdin thread as soon as a refresh command is parsed: arm the reply-budget
 * watchdog and wake the poll worker. The worker answers after its next poll (or the
 * watchdog answers from the cached snapshot first when the poll overruns the budget). */
static void watch_on_refresh(void *context, int refresh_id) {
    hdb_watch_t *watch = (hdb_watch_t *)context;
    if (!watch) return;
    refresh_begin(watch, refresh_id);
    hdb_debug_log("refresh %d: armed reply-budget watchdog", refresh_id);
}

static DWORD WINAPI refresh_watchdog_proc(LPVOID parameter) {
    hdb_watch_t *watch = (hdb_watch_t *)parameter;
    for (;;) {
        if (InterlockedCompareExchange(&watch->stopping, 0, 0) != 0) break;
        DWORD wait = WaitForSingleObject(watch->refresh_arm_event, 500);
        if (InterlockedCompareExchange(&watch->stopping, 0, 0) != 0) break;
        if (wait != WAIT_OBJECT_0) continue;
        int refresh_id = (int)InterlockedCompareExchange(&watch->refresh_active_id, 0, 0);
        if (refresh_id <= 0) continue;
        if (InterlockedCompareExchange(&watch->refresh_replied, 0, 0) != 0) continue;

        ULONGLONG started = GetTickCount64();
        int expired = 0;
        while (InterlockedCompareExchange(&watch->stopping, 0, 0) == 0) {
            Sleep(200);
            if (InterlockedCompareExchange(&watch->refresh_active_id, 0, 0) != refresh_id) break;
            if (InterlockedCompareExchange(&watch->refresh_replied, 0, 0) != 0) break;
            if (GetTickCount64() - started >= HDB_REFRESH_BUDGET_MS) {
                expired = 1;
                break;
            }
        }
        if (!expired) continue;
        char *line = cached_receipt_line(watch, refresh_id);
        if (!line) {
            /* No successful snapshot yet (for example a refresh clicked during the first
             * poll): let the worker answer as soon as the poll completes, matching the
             * old helper's "reply when the read round settles" behavior. */
            hdb_debug_log("refresh %d: budget expired before the first snapshot", refresh_id);
            continue;
        }
        if (InterlockedCompareExchange(&watch->refresh_replied, 1, 0) != 0) {
            free(line);
            continue;
        }
        hdb_debug_log("refresh %d: reply budget expired, partial receipt", refresh_id);
        publish_line(watch, line, 1);
    }
    return 0;
}

static hdb_system_reading_t synthetic_system(int percent, int ac_online, int charging) {
    hdb_system_reading_t reading;
    memset(&reading, 0, sizeof(reading));
    reading.state = "ready";
    reading.percent = percent;
    reading.ac_online = ac_online;
    reading.charging = charging;
    return reading;
}

/* The stdin reader marks itself stopped before the main thread observes stop_event, so
 * worker loops must check both to avoid starting one more poll during shutdown. */
static int watch_should_stop(hdb_watch_t *watch) {
    if (InterlockedCompareExchange(&watch->stopping, 0, 0) != 0) return 1;
    return hdb_command_stopped(&watch->reader);
}

static DWORD WINAPI real_worker_proc(LPVOID parameter) {
    hdb_watch_t *watch = (hdb_watch_t *)parameter;
    octans_config_t config;
    memset(&config, 0, sizeof(config));
    config.poll_interval_ms = HDB_POLL_INTERVAL_MS;
    config.passive_listen_ms = HDB_PASSIVE_LISTEN_MS;
    config.debug_log = 0;
    config.ui_notify = NULL;
    config.state_dir = watch->state_dir;

    watch->engine = octans_engine_create(&config);
    if (!watch->engine) {
        fprintf(stderr, "engine-init-failed\n");
        InterlockedExchange(&watch->fatal, 1);
        request_stop(watch);
        return 1;
    }

    int first = 1;
    for (;;) {
        if (watch_should_stop(watch)) break;

        hdb_debug_log("worker: poll start (force=%d)", first);
        int poll_rc = octans_engine_poll(watch->engine, first ? 1 : 0);
        hdb_debug_log("worker: poll done rc=%d", poll_rc);
        first = 0;

        octans_device_view_t views[OCTANS_MAX_DEVICES];
        size_t count = octans_engine_get_devices(watch->engine, views, OCTANS_MAX_DEVICES);
        const char *status = poll_rc == 0 ? "ready" : "partial";
        hdb_system_reading_t system = hdb_read_system_battery();
        int refresh_id = (int)InterlockedCompareExchange(&watch->refresh_active_id, 0, 0);

        if (refresh_id > 0 && refresh_take_receipt(watch, refresh_id)) {
            /* A refresh receipt may not claim complete when a source failed. */
            int complete = poll_rc == 0 && strcmp(system.state, "unavailable") != 0;
            publish_snapshot(watch, status, &system, views, count, refresh_id,
                             complete ? "complete" : "partial");
        } else {
            publish_snapshot(watch, status, &system, views, count, 0, NULL);
        }

        if (watch_should_stop(watch)) break;
        hdb_debug_log("worker: waiting");
        WaitForSingleObject(watch->wake_event, HDB_POLL_INTERVAL_MS);
        hdb_debug_log("worker: wake");
    }

    hdb_debug_log("worker: loop exit, destroying engine");
    octans_engine_destroy(watch->engine);
    watch->engine = NULL;
    hdb_debug_log("worker: engine destroyed");
    return 0;
}

static DWORD WINAPI synthetic_worker_proc(LPVOID parameter) {
    hdb_watch_t *watch = (hdb_watch_t *)parameter;
    hdb_system_reading_t ready = synthetic_system(72, 1, 0);
    publish_snapshot(watch, "ready", &ready, NULL, 0, 0, NULL);

    int receipts = 0;
    for (;;) {
        if (watch_should_stop(watch)) break;
        WaitForSingleObject(watch->wake_event, 3000);
        if (watch_should_stop(watch)) break;
        int refresh_id = hdb_command_take_refresh(&watch->reader);
        if (refresh_id <= 0) continue;

        int percent = receipts == 0 ? 73 : (receipts == 1 ? 73 : 74);
        hdb_system_reading_t reading = synthetic_system(percent, 1, 0);
        const char *receipt = receipts == 1 ? "partial" : "complete";
        publish_snapshot(watch, "ready", &reading, NULL, 0, refresh_id, receipt);
        receipts++;
        if (receipts == 3) {
            /* Late reading after the third receipt: ordinary snapshot, never a receipt. */
            Sleep(50);
            hdb_system_reading_t late = synthetic_system(74, 1, 0);
            publish_snapshot(watch, "ready", &late, NULL, 0, 0, NULL);
        }
    }
    return 0;
}

static void watch_destroy(hdb_watch_t *watch) {
    if (!watch) return;
    InterlockedExchange(&watch->stopping, 1);
    if (watch->wake_event) SetEvent(watch->wake_event);
    hdb_output_stop(&watch->queue);
    if (watch->refresh_watchdog_thread) {
        WaitForSingleObject(watch->refresh_watchdog_thread, 1500);
        CloseHandle(watch->refresh_watchdog_thread);
        watch->refresh_watchdog_thread = NULL;
    }
    if (watch->writer_thread) {
        WaitForSingleObject(watch->writer_thread, 1000);
        CloseHandle(watch->writer_thread);
        watch->writer_thread = NULL;
    }
    hdb_command_reader_finish(&watch->reader);
    if (watch->worker_thread) {
        CloseHandle(watch->worker_thread);
        watch->worker_thread = NULL;
    }
    free(watch->cached_line);
    watch->cached_line = NULL;
    DeleteCriticalSection(&watch->snapshot_lock);
    hdb_output_queue_free(&watch->queue);
    if (watch->refresh_arm_event) CloseHandle(watch->refresh_arm_event);
    if (watch->wake_event) CloseHandle(watch->wake_event);
    if (watch->stop_event) CloseHandle(watch->stop_event);
    free(watch);
}

static int watch_common(const wchar_t *state_dir, int synthetic) {
    if (!hdb_stdin_is_pipe()) {
        fprintf(stderr, "stdin-pipe-required\n");
        return HDB_EXIT_ARGUMENTS;
    }
    if (!hdb_stdout_is_redirected()) {
        fprintf(stderr, "stdout-pipe-required\n");
        return HDB_EXIT_ARGUMENTS;
    }

    hdb_watch_t *watch = (hdb_watch_t *)calloc(1, sizeof(hdb_watch_t));
    if (!watch) {
        fprintf(stderr, "watch-failed\n");
        return HDB_EXIT_WATCH;
    }
    InitializeCriticalSection(&watch->snapshot_lock);
    watch->synthetic = synthetic;
    if (state_dir) {
        wcsncpy(watch->state_dir, state_dir, MAX_PATH - 1);
        watch->state_dir[MAX_PATH - 1] = L'\0';
    }

    if (hdb_output_queue_init(&watch->queue) != 0) {
        free(watch);
        fprintf(stderr, "watch-failed\n");
        return HDB_EXIT_WATCH;
    }
    watch->wake_event = CreateEventW(NULL, FALSE, FALSE, NULL);
    watch->stop_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!watch->wake_event || !watch->stop_event) {
        watch_destroy(watch);
        fprintf(stderr, "watch-failed\n");
        return HDB_EXIT_WATCH;
    }
    watch->writer_thread = CreateThread(NULL, 0, writer_proc, watch, 0, NULL);
    if (!watch->writer_thread) {
        watch_destroy(watch);
        fprintf(stderr, "watch-failed\n");
        return HDB_EXIT_WATCH;
    }
    if (hdb_command_reader_start(&watch->reader, watch->wake_event, watch->stop_event,
                                 synthetic ? NULL : watch_on_refresh, watch) != 0) {
        watch_destroy(watch);
        fprintf(stderr, "watch-failed\n");
        return HDB_EXIT_WATCH;
    }

    WaitForSingleObject(watch->reader.ready_event, INFINITE);
    if (hdb_command_stopped(&watch->reader)) {
        /* Early EOF / buffered stop: never activate sources or publish snapshots. */
        watch_destroy(watch);
        return HDB_EXIT_OK;
    }
    /* Give an immediately closed stdin a deterministic chance to be noticed before
     * the loading line, so an early EOF run produces no stdout at all. */
    WaitForSingleObject(watch->stop_event, 30);
    if (hdb_command_stopped(&watch->reader)) {
        watch_destroy(watch);
        return HDB_EXIT_OK;
    }

    hdb_system_reading_t unavailable = hdb_decode_system_battery(255, 255, 255);
    publish_snapshot(watch, "loading", &unavailable, NULL, 0, 0, NULL);

    if (!synthetic) {
        watch->refresh_arm_event = CreateEventW(NULL, FALSE, FALSE, NULL);
        if (watch->refresh_arm_event) {
            watch->refresh_watchdog_thread = CreateThread(NULL, 0, refresh_watchdog_proc,
                                                          watch, 0, NULL);
        }
    }

    watch->worker_thread = CreateThread(NULL, 0,
                                        synthetic ? synthetic_worker_proc : real_worker_proc,
                                        watch, 0, NULL);
    if (!watch->worker_thread) {
        fprintf(stderr, "watch-failed\n");
        watch_destroy(watch);
        return HDB_EXIT_WATCH;
    }

    WaitForSingleObject(watch->stop_event, INFINITE);
    hdb_debug_log("watch: stop_event signaled");
    InterlockedExchange(&watch->stopping, 1);
    if (watch->wake_event) SetEvent(watch->wake_event);

    DWORD drained = WaitForSingleObject(watch->worker_thread, HDB_STOP_DRAIN_MS);
    hdb_debug_log("watch: worker drained=%lu", (unsigned long)drained);
    int fatal = InterlockedCompareExchange(&watch->fatal, 0, 0) != 0;
    if (drained != WAIT_OBJECT_0) {
        /* A hardware poll cannot be cancelled. The parent kills us at 2.8s; exit before it
         * and leak the watch state rather than freeing memory a live worker still reads. */
        fprintf(stderr, "drain-timeout\n");
        fflush(stderr);
        ExitProcess(HDB_EXIT_DRAIN);
    }
    if (fatal) {
        fprintf(stderr, "watch-failed\n");
        fflush(stderr);
        ExitProcess(HDB_EXIT_WATCH);
    }
    hdb_output_stop(&watch->queue);
    watch_destroy(watch);
    return HDB_EXIT_OK;
}

int hdb_watch_run(const wchar_t *state_dir) {
    return watch_common(state_dir, 0);
}

int hdb_watch_run_synthetic(void) {
    return watch_common(NULL, 1);
}
