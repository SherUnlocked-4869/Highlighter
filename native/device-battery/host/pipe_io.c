/* Stdout queue and stdin command pump, mirroring native/device-battery/WatchOutput.cs
 * and Program.cs WatchCommands so Electron's existing service contract is preserved. */
#include "pipe_io.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int hdb_output_queue_init(hdb_output_queue_t *queue) {
    if (!queue) return -1;
    memset(queue, 0, sizeof(*queue));
    InitializeCriticalSection(&queue->lock);
    queue->available = CreateEventW(NULL, FALSE, FALSE, NULL);
    if (!queue->available) {
        DeleteCriticalSection(&queue->lock);
        return -1;
    }
    return 0;
}

void hdb_output_queue_free(hdb_output_queue_t *queue) {
    if (!queue) return;
    if (queue->available) {
        CloseHandle(queue->available);
        queue->available = NULL;
    }
    free(queue->latest);
    free(queue->reply);
    queue->latest = NULL;
    queue->reply = NULL;
    DeleteCriticalSection(&queue->lock);
}

int hdb_output_offer(hdb_output_queue_t *queue, char *line, int is_reply) {
    if (!queue || !line) return 0;
    int accepted = 0;
    EnterCriticalSection(&queue->lock);
    if (!queue->stopped) {
        if (is_reply) {
            if (!queue->reply) {
                queue->reply = line;
                free(queue->latest);
                queue->latest = NULL;
                accepted = 1;
            }
        } else {
            free(queue->latest);
            queue->latest = line;
            accepted = 1;
        }
    }
    LeaveCriticalSection(&queue->lock);
    if (accepted) SetEvent(queue->available);
    return accepted;
}

char *hdb_output_take(hdb_output_queue_t *queue) {
    if (!queue) return NULL;
    for (;;) {
        char *line = NULL;
        EnterCriticalSection(&queue->lock);
        if (queue->stopped) {
            LeaveCriticalSection(&queue->lock);
            return NULL;
        }
        if (queue->reply) {
            line = queue->reply;
            queue->reply = NULL;
        } else if (queue->latest) {
            line = queue->latest;
            queue->latest = NULL;
        }
        LeaveCriticalSection(&queue->lock);
        if (line) return line;
        WaitForSingleObject(queue->available, INFINITE);
    }
}

void hdb_output_stop(hdb_output_queue_t *queue) {
    if (!queue) return;
    EnterCriticalSection(&queue->lock);
    queue->stopped = 1;
    free(queue->latest);
    free(queue->reply);
    queue->latest = NULL;
    queue->reply = NULL;
    LeaveCriticalSection(&queue->lock);
    SetEvent(queue->available);
}

static int input_pipe_state(unsigned long *queued) {
    if (queued) *queued = 0;
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    if (input == NULL || input == INVALID_HANDLE_VALUE) return -1;
    if (GetFileType(input) != FILE_TYPE_PIPE) return -1;
    DWORD available = 0;
    if (PeekNamedPipe(input, NULL, 0, NULL, &available, NULL)) {
        if (queued) *queued = (unsigned long)available;
        return 1;
    }
    DWORD error = GetLastError();
    if (error == ERROR_BROKEN_PIPE || error == ERROR_NO_DATA ||
        (error == ERROR_PIPE_NOT_CONNECTED)) {
        return 0;
    }
    return -1;
}

int hdb_stdin_is_pipe(void) {
    unsigned long queued = 0;
    return input_pipe_state(&queued) >= 0 ? 1 : 0;
}

int hdb_stdout_is_redirected(void) {
    HANDLE output = GetStdHandle(STD_OUTPUT_HANDLE);
    if (output == NULL || output == INVALID_HANDLE_VALUE) return 0;
    return GetFileType(output) != FILE_TYPE_CHAR;
}

static int parse_refresh_id(const unsigned char *command, size_t length) {
    static const unsigned char prefix[] = {'r', 'e', 'f', 'r', 'e', 's', 'h', ' '};
    if (length <= sizeof(prefix)) return 0;
    if (memcmp(command, prefix, sizeof(prefix)) != 0) return 0;
    int id = 0;
    for (size_t i = sizeof(prefix); i < length; ++i) {
        int digit = (int)command[i] - (int)'0';
        if (digit < 0 || digit > 9) return 0;
        if (id > (2147483647 - digit) / 10) return 0;
        id = id * 10 + digit;
    }
    return id > 0 ? id : 0;
}

int hdb_parse_refresh_command(const char *command, size_t length) {
    if (!command) return 0;
    return parse_refresh_id((const unsigned char *)command, length);
}

static void stop_reader(hdb_command_reader_t *reader) {
    hdb_debug_log("stdin: stopping reader");
    InterlockedExchange(&reader->stopped, 1);
    if (reader->wake_event) SetEvent(reader->wake_event);
    if (reader->ready_event) SetEvent(reader->ready_event);
    if (reader->stop_event) SetEvent(reader->stop_event);
}

static DWORD WINAPI command_reader_proc(LPVOID parameter) {
    hdb_command_reader_t *reader = (hdb_command_reader_t *)parameter;
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    unsigned char chunk[256];
    unsigned char line[19]; /* "refresh " + 10 digits + CR */
    size_t line_length = 0;
    int ready_announced = 0;

    for (;;) {
        DWORD to_read = (DWORD)sizeof(chunk);
        if (!ready_announced) {
            unsigned long queued = 0;
            int state = input_pipe_state(&queued);
            if (state < 0) break;
            if (state == 0) break;
            if (queued == 0) {
                ready_announced = 1;
                if (reader->ready_event) SetEvent(reader->ready_event);
                hdb_debug_log("stdin: ready, blocking read");
            } else {
                to_read = (DWORD)(queued < sizeof(chunk) ? queued : sizeof(chunk));
            }
        }
        DWORD read = 0;
        if (!ReadFile(input, chunk, to_read, &read, NULL) || read == 0) {
            hdb_debug_log("stdin: read returned %lu (error %lu)", read, GetLastError());
            break;
        }
        for (DWORD i = 0; i < read; ++i) {
            unsigned char next = chunk[i];
            if (next != (unsigned char)'\n') {
                if (line_length < sizeof(line)) line[line_length] = next;
                if (line_length <= sizeof(line)) line_length++;
                continue;
            }
            if (line_length <= sizeof(line)) {
                size_t command_length = line_length;
                if (command_length > 0 && line[command_length - 1] == (unsigned char)'\r') {
                    command_length--;
                }
                if (command_length == 4 && memcmp(line, "stop", 4) == 0) {
                    line_length = 0;
                    stop_reader(reader);
                    return 0;
                }
                int id = parse_refresh_id(line, command_length);
                if (id > 0) {
                    InterlockedCompareExchange(&reader->refresh_id, id, 0);
                    hdb_debug_log("stdin: refresh %d pending", id);
                    if (reader->wake_event) SetEvent(reader->wake_event);
                    if (reader->on_refresh) reader->on_refresh(reader->on_refresh_context, id);
                }
            }
            line_length = 0;
        }
    }
    stop_reader(reader);
    return 0;
}

int hdb_command_reader_start(hdb_command_reader_t *reader, HANDLE wake_event, HANDLE stop_event,
                             hdb_refresh_callback on_refresh, void *on_refresh_context) {
    if (!reader) return -1;
    memset(reader, 0, sizeof(*reader));
    reader->ready_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!reader->ready_event) return -1;
    reader->wake_event = wake_event;
    reader->stop_event = stop_event;
    reader->on_refresh = on_refresh;
    reader->on_refresh_context = on_refresh_context;
    reader->thread = CreateThread(NULL, 0, command_reader_proc, reader, 0, NULL);
    if (!reader->thread) {
        CloseHandle(reader->ready_event);
        reader->ready_event = NULL;
        return -1;
    }
    return 0;
}

void hdb_command_reader_join(hdb_command_reader_t *reader) {
    if (!reader || !reader->thread) return;
    WaitForSingleObject(reader->thread, INFINITE);
}

int hdb_command_stopped(const hdb_command_reader_t *reader) {
    return reader && InterlockedCompareExchange((volatile LONG *)&reader->stopped, 0, 0) != 0;
}

int hdb_command_take_refresh(hdb_command_reader_t *reader) {
    if (!reader) return 0;
    return (int)InterlockedExchange(&reader->refresh_id, 0);
}

void hdb_command_reader_finish(hdb_command_reader_t *reader) {
    if (!reader) return;
    if (reader->thread) {
        CloseHandle(reader->thread);
        reader->thread = NULL;
    }
    if (reader->ready_event) {
        CloseHandle(reader->ready_event);
        reader->ready_event = NULL;
    }
}
