/* Narrow WCDB adapter. Key enters on stdin; never use argv or environment for secrets. */
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <psapi.h>
#include <io.h>
#include <fcntl.h>
#define dlsym(lib, sym) ((void *)GetProcAddress((HMODULE)(lib), (sym)))
#define dup _dup
#define dup2 _dup2
#define fdopen _fdopen
#define open _open
#define close _close
#define STDOUT_FILENO 1
#define STDERR_FILENO 2
#ifndef PATH_MAX
#define PATH_MAX 4096
#endif
#else
#include <dlfcn.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/resource.h>
#endif
#include <limits.h>
#include <stdint.h>
#include <inttypes.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#define strdup _strdup
static int readable_path(const char *path) {
  int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, NULL, 0);
  if (size <= 0) return 0;
  wchar_t *wide = malloc((size_t)size * sizeof(wchar_t));
  if (!wide) return 0;
  int ok = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, wide, size) && _waccess(wide, 4) == 0;
  free(wide);
  return ok;
}
static int win_asprintf(char **out, const char *fmt, const char *arg) {
  int n = _scprintf(fmt, arg);
  if (n < 0) return -1;
  *out = malloc((size_t)n + 1);
  if (!*out) return -1;
  return snprintf(*out, (size_t)n + 1, fmt, arg);
}
#define asprintf win_asprintf
#endif

#ifndef _WIN32
static int readable_path(const char *path) { return access(path, R_OK) == 0; }
#endif
static int absolute_shard_path(const char *path) {
#ifdef _WIN32
  if ((path[0] == '\\' && path[1] == '\\') || (path[0] == '/' && path[1] == '/')) return 1;
  return ((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z')) &&
    path[1] == ':' && (path[2] == '\\' || path[2] == '/');
#else
  return path[0] == '/';
#endif
}

typedef int32_t (*lifecycle)(void);
typedef int32_t (*monitor_name)(char **);
static int monitor_started;

static void stop_monitor(void *lib) {
  lifecycle stop = (lifecycle)dlsym(lib, "wcdb_stop_monitor_pipe");
  if (monitor_started && stop) stop();
  monitor_started = 0;
}

typedef int32_t (*initialize_resources)(const char *);
typedef int32_t (*set_account)(int64_t, const char *);
typedef int32_t (*open_account)(const char *, const char *, int64_t *);
typedef int32_t (*sessions)(int64_t, char **);
typedef int32_t (*names)(int64_t, const char *, char **);
typedef int32_t (*messages)(int64_t, const char *, int32_t, int32_t, char **);
typedef int32_t (*open_message_cursor)(int64_t, const char *, int32_t, int32_t, int32_t, int32_t, int64_t *);
typedef int32_t (*fetch_message_batch)(int64_t, int64_t, char **, int32_t *);
typedef int32_t (*close_message_cursor)(int64_t, int64_t);
typedef int32_t (*emoticon_cdn_url)(int64_t, const char *, const char *, char **);
typedef int32_t (*image_path)(int64_t, const char *, const char *, char **);
typedef void (*release_string)(void *);
typedef int32_t (*exec_read_query)(int64_t, const char *, const char *, const char *, char **);
typedef int32_t (*voice_data)(int64_t, const char *, int32_t, int32_t, int64_t, const char *, char **);

static int append_text(char **buffer, size_t *length, size_t *capacity, const char *text, size_t count) {
  if (*length + count + 1 > 16 * 1024 * 1024) return 0;
  if (*length + count + 1 > *capacity) {
    size_t next = *capacity ? *capacity : 4096;
    while (next < *length + count + 1) next *= 2;
    if (next > 16 * 1024 * 1024) next = 16 * 1024 * 1024;
    char *grown = realloc(*buffer, next);
    if (!grown) return 0;
    *buffer = grown;
    *capacity = next;
  }
  memcpy(*buffer + *length, text, count);
  *length += count;
  (*buffer)[*length] = '\0';
  return 1;
}

static int parse_int32_str(const char *s, int32_t *out, const char **end_out) {
  if (!s || !*s) return 0;
  errno = 0;
  char *end = NULL;
  long long v = strtoll(s, &end, 10);
  if (errno || end == s || v < INT32_MIN || v > INT32_MAX) return 0;
  *out = (int32_t)v;
  if (end_out) *end_out = end;
  return 1;
}

static int parse_pair(const char *s, int32_t *a, int32_t *b) {
  const char *next = NULL;
  if (!parse_int32_str(s, a, &next) || *next != ':') return 0;
  if (!parse_int32_str(next + 1, b, &next) || *next != '\0') return 0;
  return *a >= 0 && *b >= 0;
}

static int append_cursor_rows(const char *json, int32_t skip, int32_t take, int64_t *seen, char **output, size_t *length, size_t *capacity) {
  if (!json || json[0] != '[') return 0;
  const char *cursor = json + 1;
  while (*cursor && *cursor != ']') {
    while (*cursor == ',' || *cursor == ' ' || *cursor == '\n' || *cursor == '\r' || *cursor == '\t') cursor++;
    if (!*cursor || *cursor == ']') break;
    const char *start = cursor;
    int depth = 0, in_string = 0, escaped = 0;
    for (; *cursor; cursor++) {
      const char ch = *cursor;
      if (in_string) {
        if (escaped) escaped = 0;
        else if (ch == '\\') escaped = 1;
        else if (ch == '"') in_string = 0;
        continue;
      }
      if (ch == '"') in_string = 1;
      else if (ch == '{' || ch == '[') depth++;
      else if (ch == '}' || ch == ']') {
        if (--depth == 0) { cursor++; break; }
      }
    }
    if (cursor <= start || *seen >= (int64_t)skip + take) return 1;
    if (*seen >= skip) {
      if (*length > 1 && !append_text(output, length, capacity, ",", 1)) return 0;
      if (!append_text(output, length, capacity, start, (size_t)(cursor - start))) return 0;
    }
    (*seen)++;
  }
  return 1;
}

static int read_messages_with_cursor(int64_t handle, const char *session, int32_t limit, int32_t offset, int32_t begin, int32_t end, int32_t ascending,
                                     open_message_cursor open_cursor, fetch_message_batch fetch_batch,
                                     close_message_cursor close_cursor, release_string release, char **out) {
  if (limit <= 0 || offset < 0) return 0;
  int64_t cursor = 0;
  if (open_cursor(handle, session, limit, ascending, begin, end, &cursor) != 0 || cursor <= 0) return 0;
  char *result = NULL;
  size_t result_length = 0, result_capacity = 0;
  int64_t seen = 0, target_seen = (int64_t)offset + limit;
  int32_t has_more = 0, ok = append_text(&result, &result_length, &result_capacity, "[", 1);
  while (ok && seen < target_seen) {
    char *batch = NULL;
    has_more = 0;
    if (fetch_batch(handle, cursor, &batch, &has_more) != 0 || !batch) { ok = 0; if (batch) release(batch); break; }
    int64_t previous = seen;
    ok = append_cursor_rows(batch, offset, limit, &seen, &result, &result_length, &result_capacity);
    if (has_more && seen == previous) ok = 0;
    release(batch);
    if (!ok || !has_more) break;
  }
  if (close_cursor(handle, cursor) != 0) ok = 0;
  if (ok) ok = append_text(&result, &result_length, &result_capacity, "]", 1);
  if (!ok) { free(result); return 0; }
  *out = result;
  return 1;
}

static char *json_string(const char *value) {
  size_t size = 3;
  for (const unsigned char *p = (const unsigned char *)value; *p; p++) size += (*p == '"' || *p == '\\') ? 2 : (*p < 32 ? 6 : 1);
  char *result = malloc(size);
  if (!result) return NULL;
  char *out = result;
  *out++ = '"';
  for (const unsigned char *p = (const unsigned char *)value; *p; p++) {
    if (*p == '"' || *p == '\\') { *out++ = '\\'; *out++ = (char)*p; }
    else if (*p < 32) { snprintf(out, 7, "\\u%04x", *p); out += 6; }
    else *out++ = (char)*p;
  }
  *out++ = '"'; *out = '\0';
  return result;
}

static int safe_sql_ident(const char *s) {
  if (!s || !*s || strlen(s) > 64) return 0;
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    if (!((*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') || (*p >= '0' && *p <= '9') || *p == '_')) return 0;
  }
  return 1;
}

static size_t extract_json_field_values(const char *json, const char *key, char out[][65], size_t max_items) {
  if (!json || !key || !max_items) return 0;
  char needle[80];
  snprintf(needle, sizeof(needle), "\"%s\":\"", key);
  size_t count = 0, nlen = strlen(needle);
  const char *p = json;
  while (count < max_items && (p = strstr(p, needle)) != NULL) {
    p += nlen;
    const char *end = strchr(p, '"');
    if (!end) break;
    size_t len = (size_t)(end - p);
    if (len > 0 && len <= 64) {
      char buf[65];
      memcpy(buf, p, len);
      buf[len] = '\0';
      if (safe_sql_ident(buf)) {
        memcpy(out[count], buf, len + 1);
        count++;
      }
    }
    p = end + 1;
  }
  return count;
}

static const char *pick_ident(char cols[][65], size_t n, const char *const *candidates, size_t ccount) {
  for (size_t c = 0; c < ccount; c++) {
    for (size_t i = 0; i < n; i++) {
      if (!strcmp(cols[i], candidates[c])) return cols[i];
    }
  }
  return NULL;
}

static int query_voice_shard(exec_read_query query, release_string release, int64_t handle,
                             const char *db_path, const char *chat_hex,
                             int32_t create_time, int32_t local_id, int64_t server_id,
                             int window, char **json_out) {
  char match[160], sql[1800];
  if (server_id) snprintf(match, sizeof(match), "v.svr_id=%" PRId64, server_id);
  else if (window && local_id > 0 && create_time > 0) {
    int32_t lo = create_time > 2 ? create_time - 2 : 1;
    int32_t hi = create_time <= INT32_MAX - 2 ? create_time + 2 : INT32_MAX;
    snprintf(match, sizeof(match), "v.local_id=%d AND v.create_time BETWEEN %d AND %d", local_id, lo, hi);
  } else snprintf(match, sizeof(match), "v.local_id=%d AND v.create_time=%d", local_id, create_time);
  snprintf(sql, sizeof(sql),
           "SELECT hex(v.voice_data) AS hex FROM VoiceInfo v JOIN Name2Id n ON n.rowid=v.chat_name_id "
           "WHERE n.user_name=CAST(X'%s' AS TEXT) AND %s AND length(v.voice_data) BETWEEN 1 AND 1048576 LIMIT 2",
           chat_hex, match);
  int rc = query(handle, "message", db_path, sql, json_out);
  if (rc == 0) return 0;
  if (*json_out) { release(*json_out); *json_out = NULL; }

  char *tables_json = NULL;
  if (query(handle, "message", db_path,
            "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'VoiceInfo%' OR name LIKE 'Name2Id%') ORDER BY name DESC LIMIT 16",
            &tables_json) != 0 || !tables_json) {
    if (tables_json) release(tables_json);
    return -1;
  }
  char tables[16][65];
  size_t tcount = extract_json_field_values(tables_json, "name", tables, 16);
  release(tables_json);

  const char *voice_tbl = NULL, *name_tbl = NULL;
  for (size_t i = 0; i < tcount; i++) {
    if (!voice_tbl && !strncmp(tables[i], "VoiceInfo", 9)) voice_tbl = tables[i];
    if (!name_tbl && !strncmp(tables[i], "Name2Id", 7)) name_tbl = tables[i];
  }
  if (!voice_tbl) return -1;

  char pragma_sql[128], *cols_json = NULL;
  snprintf(pragma_sql, sizeof(pragma_sql), "PRAGMA table_info(\"%s\")", voice_tbl);
  if (query(handle, "message", db_path, pragma_sql, &cols_json) != 0 || !cols_json) {
    if (cols_json) release(cols_json);
    return -1;
  }
  char vcols[32][65];
  size_t vcount = extract_json_field_values(cols_json, "name", vcols, 32);
  release(cols_json);

  static const char *const kVoiceCols[] = { "voice_data", "voicebuffer", "voice_buf", "voice", "data", "buffer" };
  static const char *const kChatIdCols[] = { "chat_name_id", "chatname_id", "chat_nameid", "talker_id" };
  static const char *const kChatTextCols[] = { "session_id", "username", "talker", "chat_name" };
  static const char *const kSvrCols[] = { "svr_id", "server_id", "msg_svr_id", "svrid" };
  static const char *const kLocalCols[] = { "local_id", "localId", "message_local_id", "msg_local_id" };
  static const char *const kTimeCols[] = { "create_time", "createTime", "msg_time", "time" };

  const char *v_data = pick_ident(vcols, vcount, kVoiceCols, sizeof(kVoiceCols) / sizeof(kVoiceCols[0]));
  const char *v_chat_id = pick_ident(vcols, vcount, kChatIdCols, sizeof(kChatIdCols) / sizeof(kChatIdCols[0]));
  const char *v_chat_text = pick_ident(vcols, vcount, kChatTextCols, sizeof(kChatTextCols) / sizeof(kChatTextCols[0]));
  const char *v_svr = pick_ident(vcols, vcount, kSvrCols, sizeof(kSvrCols) / sizeof(kSvrCols[0]));
  const char *v_local = pick_ident(vcols, vcount, kLocalCols, sizeof(kLocalCols) / sizeof(kLocalCols[0]));
  const char *v_time = pick_ident(vcols, vcount, kTimeCols, sizeof(kTimeCols) / sizeof(kTimeCols[0]));
  if (!v_data) return -1;

  if (server_id) {
    if (!v_svr) { *json_out = NULL; return -1; }
    snprintf(match, sizeof(match), "v.\"%s\"=%" PRId64, v_svr, server_id);
  } else {
    if (!v_local || !v_time || local_id <= 0 || create_time <= 0) return -1;
    if (window) {
      int32_t lo = create_time > 2 ? create_time - 2 : 1;
      int32_t hi = create_time <= INT32_MAX - 2 ? create_time + 2 : INT32_MAX;
      snprintf(match, sizeof(match), "v.\"%s\"=%d AND v.\"%s\" BETWEEN %d AND %d", v_local, local_id, v_time, lo, hi);
    } else {
      snprintf(match, sizeof(match), "v.\"%s\"=%d AND v.\"%s\"=%d", v_local, local_id, v_time, create_time);
    }
  }

  if (v_chat_id && name_tbl) {
    snprintf(sql, sizeof(sql),
             "SELECT hex(v.\"%s\") AS hex FROM \"%s\" v JOIN \"%s\" n ON n.rowid=v.\"%s\" "
             "WHERE n.user_name=CAST(X'%s' AS TEXT) AND %s AND length(v.\"%s\") BETWEEN 1 AND 1048576 LIMIT 2",
             v_data, voice_tbl, name_tbl, v_chat_id, chat_hex, match, v_data);
  } else if (v_chat_text) {
    snprintf(sql, sizeof(sql),
             "SELECT hex(v.\"%s\") AS hex FROM \"%s\" v "
             "WHERE v.\"%s\"=CAST(X'%s' AS TEXT) AND %s AND length(v.\"%s\") BETWEEN 1 AND 1048576 LIMIT 2",
             v_data, voice_tbl, v_chat_text, chat_hex, match, v_data);
  } else {
    return -1;
  }
  return query(handle, "message", db_path, sql, json_out);
}

static int dispatch(void *lib, int64_t handle, sessions list, messages read,
                    open_message_cursor open_cursor, fetch_message_batch fetch_batch,
                    close_message_cursor close_cursor, release_string release,
                    const char *action, const char *id, int32_t limit, int32_t offset,
                    const char *extra, FILE *output, int framed, int64_t *archive_cursor) {
  int rc;
  char *json = NULL;
  int json_owned = 0;
  if (framed && !strcmp(action, "monitor-start")) {
    lifecycle start = (lifecycle)dlsym(lib, "wcdb_start_monitor_pipe");
    lifecycle stop = (lifecycle)dlsym(lib, "wcdb_stop_monitor_pipe");
    monitor_name get_name = (monitor_name)dlsym(lib, "wcdb_get_monitor_pipe_name");
    char *name = NULL;
    rc = -1;
    if (!monitor_started && start && stop && get_name && start() == 0) {
      monitor_started = 1;
      if (get_name(&name) == 0 && name && *name && strlen(name) < 104) {
        char *encoded = json_string(name);
        if (encoded && asprintf(&json, "{\"socket\":%s}", encoded) >= 0) { rc = 0; json_owned = 1; }
        free(encoded);
      }
      if (name) release(name);
      if (rc != 0) stop_monitor(lib);
    }
  } else if (!strcmp(action, "archive-open") || !strcmp(action, "search-open")) {
    int32_t begin = 0, end = 0;
    if (archive_cursor && !*archive_cursor && open_cursor && fetch_batch && close_cursor && limit >= 1 && limit <= 500 &&
        parse_pair(extra, &begin, &end) &&
        open_cursor(handle, id, limit, !strcmp(action,"archive-open"), begin, end, archive_cursor) == 0 && *archive_cursor > 0) {
      rc = 0; json = strdup("[]"); json_owned = 1;
    } else rc = -1;
  } else if (!strcmp(action, "archive-next")) {
    int32_t more = 0;
    char *batch = NULL;
    if (archive_cursor && *archive_cursor && fetch_batch(handle, *archive_cursor, &batch, &more) == 0 && batch) {
      const char *start = more ? "{\"more\":true,\"rows\":" : "{\"more\":false,\"rows\":";
      size_t length = strlen(batch), prefix = strlen(start);
      int valid = length && prefix + length + 1 <= 16 * 1024 * 1024;
      int ok = fprintf(output, "%zu\n", valid ? prefix + length + 1 : 0) > 0;
      if (ok && valid) ok = fputs(start,output) != EOF && fwrite(batch,1,length,output) == length && fputc('}',output) != EOF;
      release(batch);
      if (!valid) { close_cursor(handle, *archive_cursor); *archive_cursor = 0; }
      return valid && ok && fflush(output) == 0;
    }
    if (batch) release(batch);
    if (archive_cursor && *archive_cursor) { close_cursor(handle, *archive_cursor); *archive_cursor = 0; }
    rc = -1;
  } else if (!strcmp(action, "archive-close")) {
    rc = archive_cursor && *archive_cursor ? close_cursor(handle,*archive_cursor) : -1;
    if (archive_cursor) *archive_cursor = 0;
    if (rc == 0) { json = strdup("[]"); json_owned = 1; }
  } else if (!strcmp(action, "archive-metrics")) {
    char data[128];
#ifdef _WIN32
    PROCESS_MEMORY_COUNTERS pmc;
    FILETIME ftCreate, ftExit, ftKernel, ftUser;
    HANDLE self = GetCurrentProcess();
    if (K32GetProcessMemoryInfo(self, &pmc, sizeof(pmc)) && GetProcessTimes(self, &ftCreate, &ftExit, &ftKernel, &ftUser)) {
      ULARGE_INTEGER k, u;
      k.LowPart = ftKernel.dwLowDateTime; k.HighPart = ftKernel.dwHighDateTime;
      u.LowPart = ftUser.dwLowDateTime; u.HighPart = ftUser.dwHighDateTime;
      long long cpu_ms = (long long)((k.QuadPart + u.QuadPart) / 10000ULL);
      snprintf(data, sizeof(data), "[{\"readerPeakRssBytes\":%llu,\"readerCpuMs\":%lld}]",
               (unsigned long long)pmc.PeakWorkingSetSize, cpu_ms);
      rc = 0; json = strdup(data); json_owned = 1;
    } else { rc = -1; }
#else
    struct rusage usage;
    rc = getrusage(RUSAGE_SELF,&usage);
    if (rc == 0) {
      long long rss = (long long)usage.ru_maxrss;
#ifndef __APPLE__
      rss *= 1024;
#endif
      snprintf(data,sizeof(data),"[{\"readerPeakRssBytes\":%lld,\"readerCpuMs\":%lld}]",rss,
               (long long)(usage.ru_utime.tv_sec + usage.ru_stime.tv_sec)*1000 +
               (usage.ru_utime.tv_usec + usage.ru_stime.tv_usec)/1000);
      json = strdup(data); json_owned = 1;
    }
#endif
  } else if (!strcmp(action, "archive-has-table") || !strcmp(action, "archive-count")) {
    // This protocol accepts a hex digest and validated numeric bounds only,
    // never SQL supplied by the renderer or the caller.
    char digest[33], sql[320];
    int32_t begin = 0, end = 0;
    int count = !strcmp(action, "archive-count");
    int valid_id = strlen(id) > 34 && id[32] == ':' && strspn(id, "0123456789abcdef") >= 32;
    if (valid_id) memcpy(digest, id, 32), digest[32] = '\0';
    exec_read_query query = (exec_read_query)dlsym(lib, "wcdb_exec_query");
    rc = -1;
    if (query && extra && *extra && valid_id && parse_pair(id + 33, &begin, &end)) {
      if (count) {
        if (begin && end) snprintf(sql,sizeof(sql),"SELECT count(*) AS count FROM \"Msg_%s\" WHERE create_time >= %d AND create_time <= %d",digest,begin,end);
        else if (begin) snprintf(sql,sizeof(sql),"SELECT count(*) AS count FROM \"Msg_%s\" WHERE create_time >= %d",digest,begin);
        else if (end) snprintf(sql,sizeof(sql),"SELECT count(*) AS count FROM \"Msg_%s\" WHERE create_time <= %d",digest,end);
        else snprintf(sql,sizeof(sql),"SELECT count(*) AS count FROM \"Msg_%s\"",digest);
      }
      else snprintf(sql,sizeof(sql),"SELECT 1 AS found FROM sqlite_master WHERE type='table' AND lower(name)='msg_%s'",digest);
      rc = query(handle,"message",extra,sql,&json);
    }
  } else if (!strcmp(action, "sessions")) rc = list(handle, &json);
  else if (!strcmp(action, "messages") || !strcmp(action, "messages-range") || !strcmp(action,"messages-forward")) {
    int forward = !strcmp(action,"messages-forward");
    int ranged = strcmp(action, "messages") != 0;
    int32_t begin = 0, end = 0;
    if (ranged && !parse_pair(extra, &begin, &end)) return 0;
    if (open_cursor && fetch_batch && close_cursor && read_messages_with_cursor(handle, id, limit, offset, begin, end, forward, open_cursor, fetch_batch, close_cursor, release, &json)) { rc = 0; json_owned = 1; }
    else rc = !ranged && read ? read(handle, id, limit, offset, &json) : -1;
  }
  else if ((!strcmp(action,"voice") || !strcmp(action,"voice-shard") || !strcmp(action,"voice-shard-window")) && extra && *extra) {
    errno=0;
    char *end=NULL;
    int64_t server=strtoll(extra,&end,10);
    rc=-1;
    if (!errno && end>extra && limit>0 && offset>=0 && strlen(id)>0 && strlen(id)<=512 && (server || offset)) {
      if (!strcmp(action,"voice") && !*end) {
        voice_data voice=(voice_data)dlsym(lib,"wcdb_get_voice_data");
        char *hex=NULL;
        if (voice && voice(handle,id,limit,offset,server,"[]",&hex)==0 && hex) {
          size_t len=strnlen(hex,2*1024*1024+1);
          if (len && len<=2*1024*1024 && len%2==0 && strspn(hex,"0123456789abcdefABCDEF")==len) {
            json=malloc(len+14);
            if(json){snprintf(json,len+14,"[{\"hex\":\"%s\"}]",hex);json_owned=1;rc=0;}
          }
        }
        if(hex)release(hex);
      } else if ((!strcmp(action,"voice-shard") || !strcmp(action,"voice-shard-window")) && *end==':' && absolute_shard_path(end+1)) {
        exec_read_query query=(exec_read_query)dlsym(lib,"wcdb_exec_query");
        char chat[1025];
        for(size_t i=0;i<strlen(id);i++)snprintf(chat+2*i,3,"%02x",(unsigned char)id[i]);
        int win=!strcmp(action,"voice-shard-window");
        if(query)rc=query_voice_shard(query,release,handle,end+1,chat,limit,offset,server,win,&json);
      }
    }
  }
  else if (!strcmp(action, "folder-gh-contacts") && extra && *extra && absolute_shard_path(extra)) {
    exec_read_query query = (exec_read_query)dlsym(lib, "wcdb_exec_query");
    rc = -1;
    if (query) {
      rc = query(handle, "contact", extra,
                 "SELECT username, nick_name, remark, verify_flag, local_type FROM contact WHERE username LIKE 'gh\\_%' ESCAPE '\\' LIMIT 5000",
                 &json);
      if (rc != 0) {
        if (json) { release(json); json = NULL; }
        rc = query(handle, "contact", extra,
                   "SELECT username, nick_name, remark FROM contact WHERE username LIKE 'gh\\_%' ESCAPE '\\' LIMIT 5000",
                   &json);
      }
    }
  }
  else if (!strcmp(action, "folder-message-names") && extra && *extra && absolute_shard_path(extra)) {
    exec_read_query query = (exec_read_query)dlsym(lib, "wcdb_exec_query");
    rc = -1;
    if (query) {
      rc = query(handle, "message", extra,
                 "SELECT user_name FROM Name2Id WHERE user_name LIKE 'gh\\_%' ESCAPE '\\' OR user_name LIKE '%@chatroom' OR user_name LIKE '%notif%' OR user_name LIKE '%brand%' LIMIT 5000",
                 &json);
    }
  }
  else if (!strcmp(action, "folder-gh-latest") && id && *id && extra && *extra && absolute_shard_path(extra)) {
    exec_read_query query = (exec_read_query)dlsym(lib, "wcdb_exec_query");
    rc = -1;
    if (query) {
      char *tables_json = NULL;
      if (query(handle, "message", extra,
                "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg\\_%' ESCAPE '\\' LIMIT 5000",
                &tables_json) == 0 && tables_json) {
        char *sql = NULL;
        size_t sql_len = 0, sql_cap = 0, added = 0;
        const char *p = id;
        while (*p && added < 60) {
          while (*p == ',') p++;
          if (!*p) break;
          const char *comma = strchr(p, ',');
          size_t len = comma ? (size_t)(comma - p) : strlen(p);
          if (len == 32) {
            int hex_ok = 1;
            char tbl[40];
            memcpy(tbl, "\"Msg_", 5);
            for (size_t i = 0; i < 32; i++) {
              char c = p[i];
              if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) { hex_ok = 0; break; }
              tbl[5 + i] = c;
            }
            if (hex_ok) {
              tbl[37] = '"'; tbl[38] = '\0';
              char needle[42];
              snprintf(needle, sizeof(needle), "\"Msg_%.32s\"", p);
              if (strstr(tables_json, needle)) {
                char clause[160];
                int n = snprintf(clause, sizeof(clause),
                                 "%sSELECT '%.32s' AS h, COALESCE(MAX(create_time),0) AS ts FROM %s",
                                 added ? " UNION ALL " : "", p, tbl);
                if (n > 0 && append_text(&sql, &sql_len, &sql_cap, clause, (size_t)n)) added++;
              }
            }
          }
          p += len;
        }
        release(tables_json);
        if (added && sql) rc = query(handle, "message", extra, sql, &json);
        else { json = strdup("[]"); if (json) { json_owned = 1; rc = 0; } }
        free(sql);
      } else if (tables_json) {
        release(tables_json);
      }
    }
  }
  else if (!strcmp(action, "sticker-url") && extra && *extra) {
    emoticon_cdn_url resolve = (emoticon_cdn_url)dlsym(lib, "wcdb_get_emoticon_cdn_url");
    char db_path[PATH_MAX];
    const char *folders[] = { "emoticon", "emotion" };
    char *url = NULL;
    rc = -1;
    for (size_t i = 0; resolve && i < sizeof(folders) / sizeof(folders[0]); i++) {
      if (snprintf(db_path, sizeof(db_path), "%s/db_storage/%s/emoticon.db", extra, folders[i]) >= (int)sizeof(db_path)) continue;
      if (readable_path(db_path) && resolve(handle, db_path, id, &url) == 0 && url) { rc = 0; break; }
    }
    if (rc == 0) {
      char *encoded = json_string(url);
      size_t length = encoded ? strlen(encoded) + 9 : 0;
      json = encoded ? malloc(length) : NULL;
      if (json) { snprintf(json, length, "{\"url\":%s}", encoded); json_owned = 1; }
      else rc = -1;
      free(encoded);
    }
    if (url) release(url);
  }
  else if (!strcmp(action, "names") || !strcmp(action, "avatars") || !strcmp(action, "group-names") || !strcmp(action, "group-members")) {
    const char *symbol = !strcmp(action, "names") ? "wcdb_get_display_names" : !strcmp(action, "avatars") ? "wcdb_get_head_image_buffers" : !strcmp(action, "group-members") ? "wcdb_get_group_members" : "wcdb_get_group_nicknames";
    names read_names = (names)dlsym(lib, symbol);
    rc = read_names ? read_names(handle, id, &json) : -1;
  } else if (extra && *extra && (!strcmp(action, "image-path") || !strcmp(action, "video-path"))) {
    image_path resolve_image = (image_path)dlsym(lib, !strcmp(action, "image-path") ? "wcdb_resolve_image_hardlink" : "wcdb_resolve_video_hardlink_md5");
    rc = resolve_image ? resolve_image(handle, id, extra, &json) : -1;
  } else rc = -1;
  size_t length = rc == 0 && json ? strlen(json) : 0;
  int valid = length > 0 && length <= 16 * 1024 * 1024;
  int ok = !framed || fprintf(output, "%zu\n", valid ? length : 0) > 0;
  if (valid && ok) ok = fwrite(json, 1, length, output) == length;
  if (json_owned) free(json);
  else if (json) release(json);
  return ok && (framed ? fflush(output) == 0 : valid);
}

/* NUL-delimited request fields preserve IDs and paths containing newlines. */
static int field(char *out, size_t cap) {
  for (size_t i = 0; i < cap; i++) {
    int ch = fgetc(stdin);
    if (ch == EOF) return 0;
    out[i] = (char)ch;
    if (ch == 0) return 1;
  }
  return 0;
}

#ifdef _WIN32
static int reader_main(int argc, char **argv, const wchar_t *library_path) {
#else
int main(int argc, char **argv) {
#endif
  if (argc != 9 && argc != 10) return 64;
#ifdef _WIN32
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
  FILE *output = fdopen(dup(STDOUT_FILENO), "wb");
  FILE *diag = fdopen(dup(STDERR_FILENO), "w");
  int quiet = open("NUL", _O_WRONLY);
#else
  FILE *output = fdopen(dup(STDOUT_FILENO), "w");
  FILE *diag = fdopen(dup(STDERR_FILENO), "w");
  int quiet = open("/dev/null", O_WRONLY);
#endif
  if (!output || quiet < 0 || dup2(quiet, STDOUT_FILENO) < 0 || dup2(quiet, STDERR_FILENO) < 0) { if (diag) fclose(diag); return 65; }
  close(quiet);
#ifdef _WIN32
  // Preload sibling runtime DLLs and restrict DLL search to the runtime directory and System32.
  {
    const wchar_t *deps[] = { L"SDL2.dll", L"WCDB.dll" };
    const wchar_t *slash = wcsrchr(library_path, L'\\');
    const wchar_t *fslash = wcsrchr(library_path, L'/');
    const wchar_t *sep = (!slash || (fslash && fslash > slash)) ? fslash : slash;
    if (sep && sep > library_path) {
      size_t dir_len = (size_t)(sep - library_path + 1);
      for (size_t i = 0; i < sizeof(deps) / sizeof(deps[0]); i++) {
        size_t name_len = wcslen(deps[i]);
        wchar_t *dep_path = malloc((dir_len + name_len + 1) * sizeof(wchar_t));
        if (dep_path) {
          memcpy(dep_path, library_path, dir_len * sizeof(wchar_t));
          memcpy(dep_path + dir_len, deps[i], (name_len + 1) * sizeof(wchar_t));
          LoadLibraryExW(dep_path, NULL, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
          free(dep_path);
        }
      }
    }
  }
  void *lib = (void *)LoadLibraryExW(library_path, NULL,
      LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
#else
  void *lib = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
#endif
  if (!lib) { if (diag) fclose(diag); return 68; }
  lifecycle init = (lifecycle)dlsym(lib, "wcdb_init");
  lifecycle shutdown = (lifecycle)dlsym(lib, "wcdb_shutdown");
  open_account open_db = (open_account)dlsym(lib, "wcdb_open_account");
  sessions list = (sessions)dlsym(lib, "wcdb_get_sessions");
  messages read = (messages)dlsym(lib, "wcdb_get_messages");
  open_message_cursor open_cursor = (open_message_cursor)dlsym(lib, "wcdb_open_message_cursor");
  fetch_message_batch fetch_batch = (fetch_message_batch)dlsym(lib, "wcdb_fetch_message_batch");
  close_message_cursor close_cursor = (close_message_cursor)dlsym(lib, "wcdb_close_message_cursor");
  release_string release = (release_string)dlsym(lib, "wcdb_free_string");
  initialize_resources prepare = (initialize_resources)dlsym(lib, "InitProtection");
  if (!prepare || !init || !shutdown || !open_db || !list || (!read && !(open_cursor && fetch_batch && close_cursor)) || !release) { if (diag) fclose(diag); return 69; }
  int32_t prep_rc = prepare(argv[7]);
  if (prep_rc == -2003) {
    if (diag) { fprintf(diag, "init_protection rc=%d\n", (int)prep_rc); fflush(diag); fclose(diag); }
    return 70;
  }
  if (prep_rc != 0) {
#ifdef _WIN32
    if (diag) { fprintf(diag, "init_protection_warn rc=%d\n", (int)prep_rc); fflush(diag); }
#else
    if (diag) { fprintf(diag, "init_protection rc=%d\n", (int)prep_rc); fflush(diag); fclose(diag); }
    return 70;
#endif
  }
  int32_t init_rc = init();
  if (init_rc != 0) {
#ifdef _WIN32
    if (diag) { fprintf(diag, "wcdb_init_warn rc=%d\n", (int)init_rc); fflush(diag); }
#else
    if (diag) { fprintf(diag, "wcdb_init rc=%d\n", (int)init_rc); fflush(diag); fclose(diag); }
    return 70;
#endif
  }
  int worker = !strcmp(argv[3], "worker");
  if (!strcmp(argv[3], "probe")) { shutdown(); fclose(output); if (diag) fclose(diag); return 0; }
  char key[66];
  if (!fgets(key, sizeof(key), stdin)) { shutdown(); if (diag) fclose(diag); return 64; }
  key[strcspn(key, "\r\n")] = '\0';
  if (strlen(key) != 64 || strspn(key, "0123456789abcdefABCDEF") != 64) { shutdown(); if (diag) fclose(diag); return 64; }
  int64_t handle = 0;
  int rc = open_db(argv[2], key, &handle);
  for (volatile char *p = key; p < key + sizeof(key); p++) *p = 0;
  if (rc != 0 || handle <= 0) {
    if (diag) { fprintf(diag, "open_failed rc=%d\n", (int)rc); fflush(diag); fclose(diag); }
    shutdown();
    return rc == -2003 ? 70 : 66;
  }
  if (diag) { fclose(diag); diag = NULL; }
  set_account set_self = (set_account)dlsym(lib, "wcdb_set_my_wxid");
  if (set_self && *argv[8]) set_self(handle, argv[8]);
  int ok = 1;
  int64_t archive_cursor = 0;
  if (worker) {
    char action[32], limit[16], offset[16], extra[PATH_MAX];
    char *id = malloc(512 * 1024);
    if (!id) { shutdown(); return 67; }
    while (field(action, sizeof(action)) && field(id, 512 * 1024) &&
           field(limit, sizeof(limit)) && field(offset, sizeof(offset)) && field(extra, sizeof(extra))) {
      int32_t lim = 0, off = 0;
      if (!parse_int32_str(limit, &lim, NULL) || !parse_int32_str(offset, &off, NULL) ||
          !dispatch(lib, handle, list, read, open_cursor, fetch_batch, close_cursor, release,
                    action, id, lim, off, extra, output, 1, &archive_cursor)) { ok = 0; break; }
    }
    free(id);
  } else {
    ok = dispatch(lib, handle, list, read, open_cursor, fetch_batch, close_cursor, release,
                  argv[3], argv[4], atoi(argv[5]), atoi(argv[6]), argc == 10 ? argv[9] : NULL, output, 0, NULL);
  }
  stop_monitor(lib);
  if (archive_cursor && close_cursor) close_cursor(handle, archive_cursor);
  shutdown();
  if (fclose(output) != 0) ok = 0;
  return ok ? 0 : 67;
}

#ifdef _WIN32
// The WCDB string ABI takes UTF-8; Windows supplies command-line arguments as UTF-16.
int wmain(int argc, wchar_t **wide_argv) {
  if (argc != 9 && argc != 10) return 64;
  char *argv[11] = {0};
  int result = 65;
  for (int i = 0; i < argc; i++) {
    int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide_argv[i], -1, NULL, 0, NULL, NULL);
    if (!size) goto cleanup;
    argv[i] = malloc((size_t)size);
    if (!argv[i] || !WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide_argv[i], -1, argv[i], size, NULL, NULL)) goto cleanup;
  }
  result = reader_main(argc, argv, wide_argv[1]);
cleanup:
  for (int i = 0; i < argc; i++) free(argv[i]);
  return result;
}
#endif
