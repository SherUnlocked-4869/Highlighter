#ifndef HIGHLIGHTER_DEVICE_BATTERY_PIPE_IO_H
#define HIGHLIGHTER_DEVICE_BATTERY_PIPE_IO_H

#include "host.h"

/* Bounded stdout queue: a refresh reply must not be overwritten by an ordinary snapshot. */
typedef struct hdb_output_queue {
    CRITICAL_SECTION lock;
    HANDLE available;
    char *latest;
    char *reply;
    int stopped;
} hdb_output_queue_t;

int hdb_output_queue_init(hdb_output_queue_t *queue);
void hdb_output_queue_free(hdb_output_queue_t *queue);
/* Takes ownership of `line` on success. `is_reply` keeps the line until taken. */
int hdb_output_offer(hdb_output_queue_t *queue, char *line, int is_reply);
/* Blocks until a line is available; returns NULL once stopped. Caller frees. */
char *hdb_output_take(hdb_output_queue_t *queue);
void hdb_output_stop(hdb_output_queue_t *queue);

typedef void (*hdb_refresh_callback)(void *context, int refresh_id);

/* stdin command pump: "refresh <id>" and "stop"/EOF. */
typedef struct hdb_command_reader {
    HANDLE thread;
    HANDLE ready_event;
    HANDLE wake_event;
    HANDLE stop_event;
    hdb_refresh_callback on_refresh;
    void *on_refresh_context;
    volatile LONG refresh_id;
    volatile LONG stopped;
} hdb_command_reader_t;

/* Requires stdin to be a live pipe; returns 1 when a pipe is present. */
int hdb_stdin_is_pipe(void);
/* Returns 1 when stdout is redirected (pipe or file) rather than a console. */
int hdb_stdout_is_redirected(void);

int hdb_command_reader_start(hdb_command_reader_t *reader, HANDLE wake_event, HANDLE stop_event,
                             hdb_refresh_callback on_refresh, void *on_refresh_context);
void hdb_command_reader_join(hdb_command_reader_t *reader);
void hdb_command_reader_finish(hdb_command_reader_t *reader);
int hdb_command_take_refresh(hdb_command_reader_t *reader); /* 0 when none pending */
int hdb_command_stopped(const hdb_command_reader_t *reader);
/* Parses "refresh <positive int32>"; returns 0 for anything else. Exposed for --smoke. */
int hdb_parse_refresh_command(const char *command, size_t length);

#endif /* HIGHLIGHTER_DEVICE_BATTERY_PIPE_IO_H */
