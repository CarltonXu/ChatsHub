/* Windows WeChat 4.x DB key helper wrapping TraceMemo's wx_key.dll. */
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <tlhelp32.h>
#include <io.h>
#include <fcntl.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>
#include <wctype.h>

#ifdef _MSC_VER
#pragma comment(lib, "user32.lib")
#endif

typedef bool (*wx_init_hook_fn)(uint32_t targetPid);
typedef bool (*wx_poll_key_fn)(char *keyBuffer, int bufferSize);
typedef bool (*wx_status_msg_fn)(char *msgBuffer, int bufferSize, int *outLevel);
typedef bool (*wx_cleanup_hook_fn)(void);
typedef const char *(*wx_last_error_fn)(void);

static int is_hex64(const char *s) {
  if (!s || strlen(s) != 64) return 0;
  for (int i = 0; i < 64; i++) {
    char c = s[i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return 0;
  }
  return 1;
}

static void write_json_str(FILE *out, const char *s) {
  fputc('"', out);
  if (s) {
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
      if (*p == '"' || *p == '\\') { fputc('\\', out); fputc((int)*p, out); }
      else if (*p == '\n') fputs("\\n", out);
      else if (*p == '\r') fputs("\\r", out);
      else if (*p == '\t') fputs("\\t", out);
      else if (*p < 32) fprintf(out, "\\u%04x", *p);
      else fputc((int)*p, out);
    }
  }
  fputc('"', out);
}

static void emit_status(FILE *out, const char *phase, uint32_t pid, const char *message, int level) {
  fprintf(out, "{\"type\":\"status\",\"phase\":");
  write_json_str(out, phase ? phase : "");
  fprintf(out, ",\"pid\":%u,\"message\":", (unsigned int)pid);
  write_json_str(out, message ? message : "");
  fprintf(out, ",\"level\":%d}\n", level);
  fflush(out);
}

static void emit_result(FILE *out, int ok, const char *key, const char *code, const char *detail) {
  if (ok) {
    fprintf(out, "{\"type\":\"result\",\"ok\":true,\"key\":");
    write_json_str(out, key);
    fputs("}\n", out);
  } else {
    fprintf(out, "{\"type\":\"result\",\"ok\":false,\"code\":");
    write_json_str(out, code ? code : "timeout");
    fprintf(out, ",\"detail\":");
    write_json_str(out, detail ? detail : "");
    fputs("}\n", out);
  }
  fflush(out);
}

static int cancel_requested(void) {
  HANDLE hIn = GetStdHandle(STD_INPUT_HANDLE);
  if (!hIn || hIn == INVALID_HANDLE_VALUE) return 0;
  DWORD avail = 0;
  if (!PeekNamedPipe(hIn, NULL, 0, NULL, &avail, NULL)) {
    return GetLastError() == ERROR_BROKEN_PIPE;
  }
  if (avail > 0) {
    char buf[64];
    DWORD read = 0;
    if (ReadFile(hIn, buf, sizeof(buf), &read, NULL) && read > 0) return 1;
  }
  return 0;
}

static uint32_t find_pid_by_process_list(void) {
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return 0;
  PROCESSENTRY32W entry;
  entry.dwSize = sizeof(entry);
  uint32_t fallback = 0;
  if (Process32FirstW(snap, &entry)) {
    do {
      if (_wcsicmp(entry.szExeFile, L"Weixin.exe") == 0) {
        CloseHandle(snap);
        return (uint32_t)entry.th32ProcessID;
      }
      if (!fallback && _wcsicmp(entry.szExeFile, L"WeChat.exe") == 0) {
        fallback = (uint32_t)entry.th32ProcessID;
      }
    } while (Process32NextW(snap, &entry));
  }
  CloseHandle(snap);
  return fallback;
}

static int pid_exists_in_list(uint32_t pid) {
  if (!pid) return 0;
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return 0;
  PROCESSENTRY32W entry;
  entry.dwSize = sizeof(entry);
  int found = 0;
  if (Process32FirstW(snap, &entry)) {
    do {
      if ((uint32_t)entry.th32ProcessID == pid &&
          (_wcsicmp(entry.szExeFile, L"Weixin.exe") == 0 || _wcsicmp(entry.szExeFile, L"WeChat.exe") == 0)) {
        found = 1;
        break;
      }
    } while (Process32NextW(snap, &entry));
  }
  CloseHandle(snap);
  return found;
}

static int is_wechat_window_title(const wchar_t *title) {
  if (!title) return 0;
  while (*title && iswspace(*title)) title++;
  size_t len = wcslen(title);
  while (len > 0 && iswspace(title[len - 1])) len--;
  if (len == 0) return 0;
  if (len == 2 && wcsncmp(title, L"\u5fae\u4fe1", 2) == 0) return 1;
  if (len == 6 && _wcsnicmp(title, L"wechat", 6) == 0) return 1;
  if (len == 6 && _wcsnicmp(title, L"weixin", 6) == 0) return 1;
  return 0;
}

static void trim_compact_lower_wide(const wchar_t *src, wchar_t *dst, size_t cap) {
  size_t out = 0;
  for (size_t i = 0; src && src[i] && out + 1 < cap; i++) {
    if (!iswspace(src[i])) dst[out++] = (wchar_t)towlower(src[i]);
  }
  dst[out] = L'\0';
}

static int is_login_related_wide(const wchar_t *raw) {
  if (!raw || !*raw) return 0;
  wchar_t norm[512];
  trim_compact_lower_wide(raw, norm, sizeof(norm) / sizeof(norm[0]));
  if (!norm[0]) return 0;
  const wchar_t *markers[] = {
    L"\u767b\u5f55", /* 登录 */
    L"\u626b\u7801", /* 扫码 */
    L"\u4e8c\u7ef4\u7801", /* 二维码 */
    L"\u8bf7\u5728\u624b\u673a\u4e0a\u786e\u8ba4", /* 请在手机上确认 */
    L"\u624b\u673a\u786e\u8ba4", /* 手机确认 */
    L"\u5207\u6362\u8d26\u53f7", /* 切换账号 */
    L"wechatlogin",
    L"qrcode",
    L"scan"
  };
  for (size_t i = 0; i < sizeof(markers) / sizeof(markers[0]); i++) {
    if (wcsstr(norm, markers[i]) != NULL) return 1;
  }
  return 0;
}

static int is_login_related_utf8(const char *utf8) {
  if (!utf8 || !*utf8) return 0;
  wchar_t wide[512];
  if (MultiByteToWideChar(CP_UTF8, 0, utf8, -1, wide, (int)(sizeof(wide) / sizeof(wide[0]))) <= 0) return 0;
  return is_login_related_wide(wide);
}

typedef struct {
  uint32_t pid;
  int found_ready;
  int found_login;
  int child_count;
  int title_match_count;
  int class_match_count;
  int has_valid_class;
} win_probe_state;

static BOOL CALLBACK enum_find_window_pid_cb(HWND hwnd, LPARAM lparam) {
  if (!IsWindowVisible(hwnd)) return TRUE;
  wchar_t title[256] = {0};
  if (GetWindowTextW(hwnd, title, 255) <= 0) return TRUE;
  if (!is_wechat_window_title(title)) return TRUE;
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  if (pid) {
    *(uint32_t *)lparam = (uint32_t)pid;
    return FALSE;
  }
  return TRUE;
}

static uint32_t find_pid_by_window_once(void) {
  uint32_t pid = 0;
  EnumWindows(enum_find_window_pid_cb, (LPARAM)&pid);
  return pid;
}

static BOOL CALLBACK enum_child_probe_cb(HWND child, LPARAM lparam) {
  win_probe_state *st = (win_probe_state *)lparam;
  st->child_count++;
  wchar_t title[256] = {0};
  wchar_t cls[256] = {0};
  GetWindowTextW(child, title, 255);
  GetClassNameW(child, cls, 255);

  if (is_login_related_wide(title) || is_login_related_wide(cls)) st->found_login = 1;

  wchar_t compact[256];
  trim_compact_lower_wide(title, compact, 256);
  if (compact[0]) {
    const wchar_t *ready_texts[] = { L"\u804a\u5929", L"\u767b\u5f55", L"\u8d26\u53f7" };
    for (size_t i = 0; i < sizeof(ready_texts) / sizeof(ready_texts[0]); i++) {
      if (wcsstr(compact, ready_texts[i]) != NULL) { st->found_ready = 1; break; }
    }
    st->title_match_count++;
  }
  if (cls[0]) {
    const wchar_t *ready_classes[] = {
      L"WeChat", L"Weixin", L"TXGuiFoundation", L"Qt5",
      L"ChatList", L"MainWnd", L"BrowserWnd", L"ListView"
    };
    for (size_t i = 0; i < sizeof(ready_classes) / sizeof(ready_classes[0]); i++) {
      if (wcsstr(cls, ready_classes[i]) != NULL) { st->found_ready = 1; break; }
    }
    if (wcslen(cls) > 5) {
      st->class_match_count++;
      st->has_valid_class = 1;
    }
  }
  return TRUE;
}

static BOOL CALLBACK enum_top_probe_cb(HWND hwnd, LPARAM lparam) {
  win_probe_state *st = (win_probe_state *)lparam;
  if (!IsWindowVisible(hwnd)) return TRUE;
  wchar_t title[256] = {0};
  if (GetWindowTextW(hwnd, title, 255) <= 0) return TRUE;
  if (!is_wechat_window_title(title)) return TRUE;
  DWORD wpid = 0;
  GetWindowThreadProcessId(hwnd, &wpid);
  if ((uint32_t)wpid != st->pid) return TRUE;
  if (is_login_related_wide(title)) st->found_login = 1;
  st->child_count = 0;
  st->title_match_count = 0;
  st->class_match_count = 0;
  st->has_valid_class = 0;
  EnumChildWindows(hwnd, enum_child_probe_cb, lparam);
  if (st->class_match_count >= 3 || st->title_match_count >= 2 ||
      st->child_count >= 14 || (st->has_valid_class && st->child_count >= 5)) {
    st->found_ready = 1;
  }
  return (st->found_ready && st->found_login) ? FALSE : TRUE;
}

static int window_components_ready(uint32_t pid) {
  win_probe_state st = { pid, 0, 0, 0, 0, 0, 0 };
  EnumWindows(enum_top_probe_cb, (LPARAM)&st);
  return st.found_ready;
}

static int detect_login_required_window(uint32_t pid) {
  if (!pid) return 0;
  win_probe_state st = { pid, 0, 0, 0, 0, 0, 0 };
  EnumWindows(enum_top_probe_cb, (LPARAM)&st);
  return st.found_login;
}

static int is_wechat_pid_active(uint32_t pid) {
  if (pid_exists_in_list(pid)) return 1;
  uint64_t deadline = GetTickCount64() + 250;
  while (GetTickCount64() < deadline) {
    if (find_pid_by_window_once() == pid) return 1;
    Sleep(50);
  }
  return 0;
}

static uint32_t find_wechat_pid_with_wait(uint64_t timeout_ms) {
  uint64_t deadline = GetTickCount64() + timeout_ms;
  while (1) {
    uint32_t pid = find_pid_by_process_list();
    if (pid) return pid;
    pid = find_pid_by_window_once();
    if (pid) return pid;
    if (GetTickCount64() >= deadline || cancel_requested()) return 0;
    Sleep(250);
  }
}

static uint32_t wait_for_process_restart(FILE *out, uint64_t deadline) {
  if (GetTickCount64() + 1000 >= deadline) return 0;
  emit_status(out, "waiting_restart", 0, "", 0);
  Sleep(500);
  while (GetTickCount64() < deadline && !cancel_requested()) {
    emit_status(out, "searching", 0, "", 0);
    uint64_t now = GetTickCount64();
    uint64_t slice = deadline > now ? deadline - now : 0;
    if (slice > 30000) slice = 30000;
    uint32_t pid = find_wechat_pid_with_wait(slice);
    if (pid) return pid;
  }
  return 0;
}

static void preload_sibling_msvc_crt(const wchar_t *dll_path) {
  const wchar_t *deps[] = { L"vcruntime140.dll", L"vcruntime140_1.dll", L"msvcp140.dll", L"msvcp140_1.dll" };
  const wchar_t *slash = wcsrchr(dll_path, L'\\');
  const wchar_t *fslash = wcsrchr(dll_path, L'/');
  const wchar_t *sep = (!slash || (fslash && fslash > slash)) ? fslash : slash;
  if (!sep || sep <= dll_path) return;
  size_t dir_len = (size_t)(sep - dll_path + 1);
  for (size_t i = 0; i < sizeof(deps) / sizeof(deps[0]); i++) {
    size_t n = wcslen(deps[i]);
    wchar_t *p = malloc((dir_len + n + 1) * sizeof(wchar_t));
    if (!p) continue;
    memcpy(p, dll_path, dir_len * sizeof(wchar_t));
    memcpy(p + dir_len, deps[i], (n + 1) * sizeof(wchar_t));
    LoadLibraryExW(p, NULL, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
    free(p);
  }
}

static int is_access_denied_error(const char *err) {
  if (!err || !*err) return 0;
  if (strstr(err, "0xC0000022") || strstr(err, "0xc0000022") || strstr(err, "ACCESS_DENIED")) return 1;
  wchar_t wide[512];
  if (MultiByteToWideChar(CP_UTF8, 0, err, -1, wide, 512) > 0) {
    if (wcsstr(wide, L"\u6253\u5f00\u76ee\u6807\u8fdb\u7a0b\u5931\u8d25")) return 1;
  }
  return 0;
}

int wmain(int argc, wchar_t **argv) {
  if (argc < 2) return 64;
  int probe = (argc >= 3 && wcscmp(argv[2], L"probe") == 0);
  uint64_t timeout_ms = 60000;
  if (!probe && argc >= 3) {
    long long parsed = _wtoi64(argv[2]);
    if (parsed >= 5000 && parsed <= 180000) timeout_ms = (uint64_t)parsed;
  }

  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
  FILE *output = _fdopen(_dup(1), "wb");
  int quiet = _open("NUL", _O_WRONLY);
  if (!output || quiet < 0 || _dup2(quiet, 1) < 0 || _dup2(quiet, 2) < 0) return 65;
  _close(quiet);

  preload_sibling_msvc_crt(argv[1]);
  HMODULE lib = LoadLibraryExW(argv[1], NULL, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
  if (!lib) {
    if (!probe) emit_result(output, 0, NULL, "library_load", "");
    fclose(output);
    return 68;
  }

  wx_init_hook_fn init_hook = (wx_init_hook_fn)(void *)GetProcAddress(lib, "InitializeHook");
  wx_poll_key_fn poll_key = (wx_poll_key_fn)(void *)GetProcAddress(lib, "PollKeyData");
  wx_status_msg_fn get_status = (wx_status_msg_fn)(void *)GetProcAddress(lib, "GetStatusMessage");
  wx_cleanup_hook_fn cleanup_hook = (wx_cleanup_hook_fn)(void *)GetProcAddress(lib, "CleanupHook");
  wx_last_error_fn get_last_error = (wx_last_error_fn)(void *)GetProcAddress(lib, "GetLastErrorMsg");
  if (!init_hook || !poll_key || !get_status || !cleanup_hook || !get_last_error) {
    FreeLibrary(lib);
    if (!probe) emit_result(output, 0, NULL, "library_abi", "");
    fclose(output);
    return 69;
  }

  if (probe) {
    FreeLibrary(lib);
    fclose(output);
    return 0;
  }

  uint64_t deadline = GetTickCount64() + timeout_ms;
  emit_status(output, "searching", 0, "", 0);
  uint32_t pid = find_wechat_pid_with_wait(5000);
  if (!pid) {
    emit_result(output, 0, NULL, cancel_requested() ? "cancelled" : "not_found", "");
    FreeLibrary(lib);
    fclose(output);
    return 0;
  }

  int last_login_detected = 0;
  while (pid && GetTickCount64() < deadline && !cancel_requested()) {
    emit_status(output, "preparing", pid, "", 0);
    uint64_t now = GetTickCount64();
    uint64_t comp_wait = deadline > now ? deadline - now : 0;
    if (comp_wait > 15000) comp_wait = 15000;
    uint64_t comp_deadline = now + comp_wait;
    while (GetTickCount64() < comp_deadline && !cancel_requested()) {
      if (window_components_ready(pid)) break;
      Sleep(500);
    }
    if (cancel_requested()) break;

    if (!is_wechat_pid_active(pid)) {
      pid = wait_for_process_restart(output, deadline);
      continue;
    }

    if (!init_hook(pid)) {
      if (!is_wechat_pid_active(pid)) {
        cleanup_hook();
        pid = wait_for_process_restart(output, deadline);
        continue;
      }
      const char *err = get_last_error();
      char status_buf[256] = {0};
      int level = 0;
      if ((!err || !*err) && get_status(status_buf, (int)sizeof(status_buf), &level)) err = status_buf;
      cleanup_hook();
      emit_result(output, 0, NULL, is_access_denied_error(err) ? "access_denied" : "init_failed", err ? err : "");
      FreeLibrary(lib);
      fclose(output);
      return 0;
    }

    emit_status(output, "waiting_login", pid, "", 0);
    int login_detected = 0;
    int process_ended = 0;
    uint64_t next_proc_check = 0;
    char key_buf[128];

    while (GetTickCount64() < deadline && !cancel_requested()) {
      uint64_t tick = GetTickCount64();
      if (tick >= next_proc_check) {
        next_proc_check = tick + 1000;
        if (!is_wechat_pid_active(pid)) {
          process_ended = 1;
          break;
        }
      }

      memset(key_buf, 0, sizeof(key_buf));
      if (poll_key(key_buf, (int)sizeof(key_buf))) {
        key_buf[sizeof(key_buf) - 1] = '\0';
        size_t klen = strlen(key_buf);
        while (klen > 0 && (key_buf[klen - 1] == '\r' || key_buf[klen - 1] == '\n' || key_buf[klen - 1] == ' ')) {
          key_buf[--klen] = '\0';
        }
        if (is_hex64(key_buf)) {
          cleanup_hook();
          emit_status(output, "success", pid, "", 1);
          emit_result(output, 1, key_buf, NULL, NULL);
          for (volatile char *p = key_buf; p < key_buf + sizeof(key_buf); p++) *p = 0;
          FreeLibrary(lib);
          fclose(output);
          return 0;
        }
      }

      for (int i = 0; i < 5; i++) {
        char msg_buf[256];
        int level = 0;
        memset(msg_buf, 0, sizeof(msg_buf));
        if (!get_status(msg_buf, (int)sizeof(msg_buf), &level)) break;
        msg_buf[sizeof(msg_buf) - 1] = '\0';
        if (msg_buf[0]) {
          if (is_login_related_utf8(msg_buf)) login_detected = 1;
          emit_status(output, "hook", pid, msg_buf, level);
        }
      }
      Sleep(120);
    }

    cleanup_hook();
    if (cancel_requested()) break;
    last_login_detected = login_detected;
    if (process_ended) {
      last_login_detected = 0;
      pid = wait_for_process_restart(output, deadline);
      continue;
    }
    break;
  }

  if (cancel_requested()) {
    emit_result(output, 0, NULL, "cancelled", "");
  } else {
    int login_required = last_login_detected || (pid && is_wechat_pid_active(pid) && detect_login_required_window(pid));
    emit_result(output, 0, NULL, login_required ? "login_required" : "timeout", "");
  }
  FreeLibrary(lib);
  fclose(output);
  return 0;
}
#else
int main(void) { return 65; }
#endif
