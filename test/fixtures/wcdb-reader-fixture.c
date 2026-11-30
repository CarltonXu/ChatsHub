/* Synthetic WCDB ABI fixture: no WeChat data or runtime required. */
#include <stdint.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int opens, next, batch, last, cursor_opens, fixture_chat;
int32_t InitProtection(const char *path) { return path && *path ? 0 : -1; }
int32_t wcdb_init(void) { return 0; }
int32_t wcdb_shutdown(void) { return 0; }
int32_t wcdb_open_account(const char *path, const char *key, int64_t *handle) {
  if (!path || key[0] != 'a') return -1;
  *handle = ++opens;
  return 0;
}
void wcdb_free_string(void *value) { free(value); }
int32_t wcdb_get_sessions(int64_t handle, char **out) {
  char json[160];
  snprintf(json, sizeof(json), "[\n{\"username\":\"fixture@chatroom\",\"handle\":%lld,\"pid\":%d,\"cursors\":%d}\n]", (long long)handle, getpid(),cursor_opens);
  *out = strdup(json);
  return 0;
}
int32_t wcdb_open_message_cursor(int64_t handle, const char *id, int32_t page, int32_t order, int32_t begin, int32_t end, int64_t *cursor) {
  if (!strcmp(id, "crash")) _exit(67);
  if (!strcmp(id, "slow")) sleep(10);
  fixture_chat = !strcmp(id,"fixture@chatroom");
  if (handle < 1 || (!fixture_chat && strcmp(id, "line\nbreak")) || page < 1 || (order != 0 && order != 1) || begin < 0 || end < 0) return -1;
  next = begin ? begin - 1 : 0;
  last = end ? end : fixture_chat ? 130 : 8;
  batch = page;
  cursor_opens++;
  *cursor = 1;
  return 0;
}
int32_t wcdb_fetch_message_batch(int64_t handle, int64_t cursor, char **out, int32_t *more) {
  if (!handle || cursor != 1 || batch > 128) return -1;
  char json[20000]; strcpy(json, "[");
  for (int i = 0; i < batch && next < last; i++) {
    char row[160];
    next++;
    if (fixture_chat) snprintf(row,sizeof(row),"%s{\"local_id\":%d,\"create_time\":%d,\"local_type\":1,\"message_content\":\"fixture row\"}",i ? "," : "",next,next);
    else snprintf(row, sizeof(row), "%s{\"n\":%d}", i ? "," : "", next);
    strcat(json, row);
  }
  strcat(json, "]");
  *out = strdup(json);
  *more = next < last;
  return 0;
}
int32_t wcdb_close_message_cursor(int64_t handle, int64_t cursor) { return handle && cursor == 1 ? 0 : -1; }
int32_t wcdb_get_display_names(int64_t handle, const char *id, char **out) {
  if (!handle || strcmp(id, "[\"fixture\"]")) return -1;
  size_t n = 256 * 1024;
  *out = malloc(n + 32);
  strcpy(*out, "{\"fixture\":\"");
  memset(*out + 12, 'x', n);
  strcpy(*out + 12 + n, "\"}");
  return 0;
}

int32_t wcdb_exec_query(int64_t handle, const char *kind, const char *path, const char *sql, char **out) {
  if (!handle || strcmp(kind,"message") || !path || !*path || !sql) return -1;
  int is_fixture = strstr(sql,"ba660fae20382ad0159d1689572b27ee") != NULL;
  if (!is_fixture && !strstr(sql,"0123456789abcdef0123456789abcdef")) return -1;
  if (strstr(sql,"sqlite_master")) *out=strdup("[{\"found\":1}]");
  else if (strstr(sql,"count(*)")) *out=strdup(is_fixture ? "[{\"count\":130}]" : "[{\"count\":8}]");
  else return -1;
  return 0;
}

static int monitor_running;
int32_t wcdb_start_monitor_pipe(void) { monitor_running = 1; return 0; }
int32_t wcdb_get_monitor_pipe_name(char **out) {
  if (!monitor_running) return -1;
  *out = strdup("/tmp/chats-hub-synthetic-monitor.sock");
  return *out ? 0 : -1;
}
int32_t wcdb_stop_monitor_pipe(void) { monitor_running = 0; return 0; }
