/* Windows WeChat 4.x DB key helper wrapping TraceMemo's wx_key.dll. */
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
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
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "advapi32.lib")
#endif

static wchar_t g_cancel_file[MAX_PATH] = {0};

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

static int is_process_elevated(void) {
  HANDLE token = NULL;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return 0;
  TOKEN_ELEVATION elev;
  DWORD len = 0;
  int elevated = 0;
  if (GetTokenInformation(token, TokenElevation, &elev, sizeof(elev), &len)) {
    elevated = elev.TokenIsElevated ? 1 : 0;
  }
  CloseHandle(token);
  return elevated;
}

static void emit_result_ex(FILE *out, int ok, const char *key, const char *code, const char *detail, int include_elevated) {
  if (ok) {
    fprintf(out, "{\"type\":\"result\",\"ok\":true,\"key\":");
    write_json_str(out, key);
    fputs("}\n", out);
  } else {
    fprintf(out, "{\"type\":\"result\",\"ok\":false,\"code\":");
    write_json_str(out, code ? code : "timeout");
    fprintf(out, ",\"detail\":");
    write_json_str(out, detail ? detail : "");
    if (include_elevated) fprintf(out, ",\"elevated\":%s", is_process_elevated() ? "true" : "false");
    fputs("}\n", out);
  }
  fflush(out);
}

static int cancel_requested(void) {
  if (g_cancel_file[0] && GetFileAttributesW(g_cancel_file) != INVALID_FILE_ATTRIBUTES) {
    return 1;
  }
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
  if (pid && pid_exists_in_list((uint32_t)pid)) {
    *(uint32_t *)lparam = (uint32_t)pid;
    return FALSE;
  }
  return TRUE;
}

typedef struct {
  uint32_t *pids;
  size_t count;
  size_t max_pids;
} pid_list_state;

static void append_unique_pid(pid_list_state *list, uint32_t pid) {
  if (!pid || list->count >= list->max_pids) return;
  for (size_t i = 0; i < list->count; i++) {
    if (list->pids[i] == pid) return;
  }
  list->pids[list->count++] = pid;
}

static BOOL CALLBACK enum_collect_window_pids_cb(HWND hwnd, LPARAM lparam) {
  pid_list_state *list = (pid_list_state *)lparam;
  if (!IsWindowVisible(hwnd)) return TRUE;
  wchar_t title[256] = {0};
  if (GetWindowTextW(hwnd, title, 255) <= 0) return TRUE;
  if (!is_wechat_window_title(title)) return TRUE;
  DWORD pid = 0;
  GetWindowThreadProcessId(hwnd, &pid);
  if (pid && pid_exists_in_list((uint32_t)pid)) {
    append_unique_pid(list, (uint32_t)pid);
  }
  return TRUE;
}

static size_t collect_wechat_candidate_pids(uint32_t *out_pids, size_t max_pids) {
  if (!out_pids || max_pids == 0) return 0;
  pid_list_state list = { out_pids, 0, max_pids };
  /* 1. Prioritize PIDs that own a visible verified WeChat window. */
  EnumWindows(enum_collect_window_pids_cb, (LPARAM)&list);
  /* 2. Fall back to Weixin.exe (4.x), then WeChat.exe (3.x) process entries. */
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap != INVALID_HANDLE_VALUE) {
    PROCESSENTRY32W entry;
    entry.dwSize = sizeof(entry);
    if (Process32FirstW(snap, &entry)) {
      do {
        if (_wcsicmp(entry.szExeFile, L"Weixin.exe") == 0) {
          append_unique_pid(&list, (uint32_t)entry.th32ProcessID);
        }
      } while (Process32NextW(snap, &entry));
    }
    entry.dwSize = sizeof(entry);
    if (Process32FirstW(snap, &entry)) {
      do {
        if (_wcsicmp(entry.szExeFile, L"WeChat.exe") == 0) {
          append_unique_pid(&list, (uint32_t)entry.th32ProcessID);
        }
      } while (Process32NextW(snap, &entry));
    }
    CloseHandle(snap);
  }
  return list.count;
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
    uint32_t pid = find_pid_by_window_once();
    if (pid) return pid;
    pid = find_pid_by_process_list();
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

static const uint8_t AES_SBOX[256] = {
  0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16
};

static const uint8_t AES_RSBOX[256] = {
  0x52,0x09,0x6a,0xd5,0x30,0x36,0xa5,0x38,0xbf,0x40,0xa3,0x9e,0x81,0xf3,0xd7,0xfb,
  0x7c,0xe3,0x39,0x82,0x9b,0x2f,0xff,0x87,0x34,0x8e,0x43,0x44,0xc4,0xde,0xe9,0xcb,
  0x54,0x7b,0x94,0x32,0xa6,0xc2,0x23,0x3d,0xee,0x4c,0x95,0x0b,0x42,0xfa,0xc3,0x4e,
  0x08,0x2e,0xa1,0x66,0x28,0xd9,0x24,0xb2,0x76,0x5b,0xa2,0x49,0x6d,0x8b,0xd1,0x25,
  0x72,0xf8,0xf6,0x64,0x86,0x68,0x98,0x16,0xd4,0xa4,0x5c,0xcc,0x5d,0x65,0xb6,0x92,
  0x6c,0x70,0x48,0x50,0xfd,0xed,0xb9,0xda,0x5e,0x15,0x46,0x57,0xa7,0x8d,0x9d,0x84,
  0x90,0xd8,0xab,0x00,0x8c,0xbc,0xd3,0x0a,0xf7,0xe4,0x58,0x05,0xb8,0xb3,0x45,0x06,
  0xd0,0x2c,0x1e,0x8f,0xca,0x3f,0x0f,0x02,0xc1,0xaf,0xbd,0x03,0x01,0x13,0x8a,0x6b,
  0x3a,0x91,0x11,0x41,0x4f,0x67,0xdc,0xea,0x97,0xf2,0xcf,0xce,0xf0,0xb4,0xe6,0x73,
  0x96,0xac,0x74,0x22,0xe7,0xad,0x35,0x85,0xe2,0xf9,0x37,0xe8,0x1c,0x75,0xdf,0x6e,
  0x47,0xf1,0x1a,0x71,0x1d,0x29,0xc5,0x89,0x6f,0xb7,0x62,0x0e,0xaa,0x18,0xbe,0x1b,
  0xfc,0x56,0x3e,0x4b,0xc6,0xd2,0x79,0x20,0x9a,0xdb,0xc0,0xfe,0x78,0xcd,0x5a,0xf4,
  0x1f,0xdd,0xa8,0x33,0x88,0x07,0xc7,0x31,0xb1,0x12,0x10,0x59,0x27,0x80,0xec,0x5f,
  0x60,0x51,0x7f,0xa9,0x19,0xb5,0x4a,0x0d,0x2d,0xe5,0x7a,0x9f,0x93,0xc9,0x9c,0xef,
  0xa0,0xe0,0x3b,0x4d,0xae,0x2a,0xf5,0xb0,0xc8,0xeb,0xbb,0x3c,0x83,0x53,0x99,0x61,
  0x17,0x2b,0x04,0x7e,0xba,0x77,0xd6,0x26,0xe1,0x69,0x14,0x63,0x55,0x21,0x0c,0x7d
};

static const uint8_t AES_RCON[11] = {
  0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36
};

static uint8_t gf_mul(uint8_t a, uint8_t b) {
  uint8_t p = 0;
  for (int i = 0; i < 8; i++) {
    if (b & 1) p ^= a;
    uint8_t hi = (uint8_t)(a & 0x80);
    a <<= 1;
    if (hi) a ^= 0x1b;
    b >>= 1;
  }
  return p;
}

static void aes128_expand_key(const uint8_t key[16], uint8_t rk[176]) {
  memcpy(rk, key, 16);
  for (int i = 4; i < 44; i++) {
    uint8_t tmp[4];
    memcpy(tmp, rk + (i - 1) * 4, 4);
    if (i % 4 == 0) {
      uint8_t t = tmp[0];
      tmp[0] = AES_SBOX[tmp[1]] ^ AES_RCON[i / 4];
      tmp[1] = AES_SBOX[tmp[2]];
      tmp[2] = AES_SBOX[tmp[3]];
      tmp[3] = AES_SBOX[t];
    }
    for (int j = 0; j < 4; j++) {
      rk[i * 4 + j] = rk[(i - 4) * 4 + j] ^ tmp[j];
    }
  }
}

static void aes128_decrypt_block(const uint8_t rk[176], const uint8_t in[16], uint8_t out[16]) {
  uint8_t st[16];
  for (int i = 0; i < 16; i++) st[i] = in[i] ^ rk[160 + i];
  for (int round = 9; round >= 0; round--) {
    uint8_t t = st[13]; st[13] = st[9]; st[9] = st[5]; st[5] = st[1]; st[1] = t;
    t = st[2]; st[2] = st[10]; st[10] = t; t = st[6]; st[6] = st[14]; st[14] = t;
    t = st[3]; st[3] = st[7]; st[7] = st[11]; st[11] = st[15]; st[15] = t;
    for (int i = 0; i < 16; i++) st[i] = AES_RSBOX[st[i]] ^ rk[round * 16 + i];
    if (round > 0) {
      for (int c = 0; c < 4; c++) {
        uint8_t *col = st + c * 4;
        uint8_t a0 = col[0], a1 = col[1], a2 = col[2], a3 = col[3];
        col[0] = gf_mul(a0, 0x0e) ^ gf_mul(a1, 0x0b) ^ gf_mul(a2, 0x0d) ^ gf_mul(a3, 0x09);
        col[1] = gf_mul(a0, 0x09) ^ gf_mul(a1, 0x0e) ^ gf_mul(a2, 0x0b) ^ gf_mul(a3, 0x0d);
        col[2] = gf_mul(a0, 0x0d) ^ gf_mul(a1, 0x09) ^ gf_mul(a2, 0x0e) ^ gf_mul(a3, 0x0b);
        col[3] = gf_mul(a0, 0x0b) ^ gf_mul(a1, 0x0d) ^ gf_mul(a2, 0x09) ^ gf_mul(a3, 0x0e);
      }
    }
  }
  memcpy(out, st, 16);
}

static int is_alnum_ascii(uint8_t b) {
  return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9');
}

static int hex_nibble(wchar_t c) {
  if (c >= L'0' && c <= L'9') return c - L'0';
  if (c >= L'a' && c <= L'f') return c - L'a' + 10;
  if (c >= L'A' && c <= L'F') return c - L'A' + 10;
  return -1;
}

static int parse_hex16(const wchar_t *s, uint8_t out[16]) {
  if (!s || wcslen(s) != 32) return 0;
  for (int i = 0; i < 16; i++) {
    int hi = hex_nibble(s[i * 2]);
    int lo = hex_nibble(s[i * 2 + 1]);
    if (hi < 0 || lo < 0) return 0;
    out[i] = (uint8_t)((hi << 4) | lo);
  }
  return 1;
}

static int verify_image_aes_key(const uint8_t key16[16], const uint8_t ciphertext[16]) {
  uint8_t rk[176];
  uint8_t dec[16];
  aes128_expand_key(key16, rk);
  aes128_decrypt_block(rk, ciphertext, dec);
  memset(rk, 0, sizeof(rk));
  int ok = (dec[0] == 0xff && dec[1] == 0xd8 && dec[2] == 0xff)
    || (dec[0] == 0x89 && dec[1] == 0x50 && dec[2] == 0x4e && dec[3] == 0x47)
    || (dec[0] == 0x52 && dec[1] == 0x49 && dec[2] == 0x46 && dec[3] == 0x46 && dec[8] == 0x57 && dec[9] == 0x45 && dec[10] == 0x42 && dec[11] == 0x50)
    || (dec[0] == 0x47 && dec[1] == 0x49 && dec[2] == 0x46 && dec[3] == 0x38 && (dec[4] == 0x37 || dec[4] == 0x39) && dec[5] == 0x61)
    || (dec[0] == 0x77 && dec[1] == 0x78 && dec[2] == 0x67 && dec[3] == 0x66);
  memset(dec, 0, sizeof(dec));
  return ok;
}

static int scan_buffer_for_image_aes(const uint8_t *data, size_t len, const uint8_t ciphertext[16], char out_aes[17]) {
  if (len >= 32) {
    for (size_t i = 0; i + 32 <= len; i++) {
      if (i > 0 && is_alnum_ascii(data[i - 1])) continue;
      int valid = 1;
      for (size_t j = 0; j < 32; j++) {
        if (!is_alnum_ascii(data[i + j])) { valid = 0; break; }
      }
      if (!valid || (i + 32 < len && is_alnum_ascii(data[i + 32]))) continue;
      if (verify_image_aes_key(data + i, ciphertext)) {
        memcpy(out_aes, data + i, 16);
        out_aes[16] = '\0';
        return 1;
      }
    }
  }
  if (len >= 65) {
    for (size_t i = 0; i + 64 <= len; i++) {
      int valid = 1;
      for (size_t j = 0; j < 32; j++) {
        if (data[i + j * 2 + 1] != 0x00 || !is_alnum_ascii(data[i + j * 2])) { valid = 0; break; }
      }
      if (!valid) continue;
      uint8_t cand[16];
      for (size_t j = 0; j < 16; j++) cand[j] = data[i + j * 2];
      if (verify_image_aes_key(cand, ciphertext)) {
        memcpy(out_aes, cand, 16);
        out_aes[16] = '\0';
        memset(cand, 0, sizeof(cand));
        return 1;
      }
      memset(cand, 0, sizeof(cand));
    }
  }
  return 0;
}

static int scan_process_for_image_aes(uint32_t pid, const uint8_t ciphertext[16], char out_aes[17], int *access_denied) {
  HANDLE proc = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, FALSE, pid);
  if (!proc) {
    if (GetLastError() == ERROR_ACCESS_DENIED && access_denied) *access_denied = 1;
    return 0;
  }
  const size_t chunk_cap = 4 * 1024 * 1024;
  const size_t overlap_cap = 65;
  uint8_t *buf = (uint8_t *)malloc(overlap_cap + chunk_cap);
  if (!buf) {
    CloseHandle(proc);
    return 0;
  }
  int found = 0;
  uintptr_t addr = 0;
  const uintptr_t max_addr = (uintptr_t)0x7fffffffffffULL;
  const DWORD rw_flags = PAGE_READWRITE | PAGE_WRITECOPY | PAGE_EXECUTE_READWRITE | PAGE_EXECUTE_WRITECOPY;
  MEMORY_BASIC_INFORMATION mbi;
  while (addr < max_addr && !cancel_requested()) {
    if (VirtualQueryEx(proc, (LPCVOID)addr, &mbi, sizeof(mbi)) == 0) break;
    uintptr_t base = (uintptr_t)mbi.BaseAddress;
    size_t region_size = (size_t)mbi.RegionSize;
    if (mbi.State == MEM_COMMIT && mbi.Protect != PAGE_NOACCESS && (mbi.Protect & PAGE_GUARD) == 0 &&
        (mbi.Protect & rw_flags) != 0 && region_size > 0 && region_size <= 50 * 1024 * 1024) {
      size_t offset = 0;
      size_t carry = 0;
      while (offset < region_size && !cancel_requested()) {
        size_t to_read = region_size - offset;
        if (to_read > chunk_cap) to_read = chunk_cap;
        SIZE_T nread = 0;
        if (ReadProcessMemory(proc, (LPCVOID)(base + offset), buf + carry, to_read, &nread) && nread > 0) {
          size_t total = carry + (size_t)nread;
          if (scan_buffer_for_image_aes(buf, total, ciphertext, out_aes)) {
            found = 1;
            break;
          }
          carry = total >= overlap_cap ? overlap_cap : total;
          memmove(buf, buf + total - carry, carry);
        } else {
          carry = 0;
        }
        offset += to_read;
      }
      if (found) break;
    }
    uintptr_t next = base + region_size;
    if (next <= addr) break;
    addr = next;
  }
  memset(buf, 0, overlap_cap + chunk_cap);
  free(buf);
  CloseHandle(proc);
  return found;
}

static void emit_image_result(FILE *out, int ok, const char *aes, const char *code, const char *detail) {
  if (ok) {
    fprintf(out, "{\"type\":\"result\",\"ok\":true,\"aes\":");
    write_json_str(out, aes);
    fputs("}\n", out);
  } else {
    emit_result_ex(out, 0, NULL, code, detail, 1);
  }
  fflush(out);
}

static int run_image_scan(FILE *output, const wchar_t *ct_hex, uint64_t timeout_ms) {
  uint8_t ciphertext[16];
  if (!parse_hex16(ct_hex, ciphertext)) {
    emit_image_result(output, 0, NULL, "invalid_template", "");
    return 0;
  }
  uint64_t deadline = GetTickCount64() + timeout_ms;
  emit_status(output, "searching", 0, "", 0);
  uint32_t pid = find_wechat_pid_with_wait(3000);
  if (!pid) {
    emit_image_result(output, 0, NULL, cancel_requested() ? "cancelled" : "not_found", "");
    return 0;
  }
  int pass = 0;
  char aes[17];
  while (GetTickCount64() < deadline && !cancel_requested()) {
    uint32_t cands[32];
    size_t cand_count = collect_wechat_candidate_pids(cands, 32);
    if (cand_count == 0) {
      uint32_t next_pid = find_wechat_pid_with_wait(2000);
      if (!next_pid) {
        emit_image_result(output, 0, NULL, cancel_requested() ? "cancelled" : "not_found", "");
        return 0;
      }
      cands[0] = next_pid;
      cand_count = 1;
    }
    pass++;
    int access_denied = 0;
    int scanned_any = 0;
    for (size_t i = 0; i < cand_count && GetTickCount64() < deadline && !cancel_requested(); i++) {
      uint32_t target_pid = cands[i];
      emit_status(output, "scanning_image", target_pid, "", pass);
      memset(aes, 0, sizeof(aes));
      int denied_this = 0;
      if (scan_process_for_image_aes(target_pid, ciphertext, aes, &denied_this)) {
        emit_status(output, "success", target_pid, "", 1);
        emit_image_result(output, 1, aes, NULL, NULL);
        memset(aes, 0, sizeof(aes));
        return 0;
      }
      if (denied_this) access_denied = 1;
      else scanned_any = 1;
    }
    if (access_denied && !scanned_any) {
      emit_image_result(output, 0, NULL, "access_denied", "");
      return 0;
    }
    for (int i = 0; i < 25 && GetTickCount64() < deadline && !cancel_requested(); i++) {
      Sleep(200);
    }
  }
  emit_image_result(output, 0, NULL, cancel_requested() ? "cancelled" : "timeout", "");
  return 0;
}

static void append_quoted_warg(wchar_t *dst, size_t cap, size_t *pos, const wchar_t *arg) {
  if (!dst || !pos || !arg) return;
  if (*pos > 0 && *pos + 1 < cap) dst[(*pos)++] = L' ';
  if (*pos + 1 < cap) dst[(*pos)++] = L'"';
  for (size_t i = 0; arg[i] && *pos + 2 < cap; i++) {
    if (arg[i] == L'"') {
      dst[(*pos)++] = L'\\';
      dst[(*pos)++] = L'"';
    } else {
      dst[(*pos)++] = arg[i];
    }
  }
  if (*pos + 1 < cap) dst[(*pos)++] = L'"';
  dst[*pos] = L'\0';
}

static void wipe_and_delete_wfile(const wchar_t *path) {
  if (!path || !*path) return;
  HANDLE h = CreateFileW(path, GENERIC_READ | GENERIC_WRITE, 0, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (h != INVALID_HANDLE_VALUE) {
    LARGE_INTEGER size;
    if (GetFileSizeEx(h, &size) && size.QuadPart > 0 && size.QuadPart < 4 * 1024 * 1024) {
      size_t n = (size_t)size.QuadPart;
      char *zeros = (char *)calloc(1, n);
      if (zeros) {
        SetFilePointer(h, 0, NULL, FILE_BEGIN);
        DWORD written = 0;
        WriteFile(h, zeros, (DWORD)n, &written, NULL);
        FlushFileBuffers(h);
        free(zeros);
      }
    }
    CloseHandle(h);
  }
  DeleteFileW(path);
}

static void stream_new_lines(const wchar_t *path, FILE *output, ULONGLONG *offset, char *carry, size_t carry_cap, size_t *carry_len) {
  HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (h == INVALID_HANDLE_VALUE) return;
  LARGE_INTEGER li;
  li.QuadPart = (LONGLONG)*offset;
  if (!SetFilePointerEx(h, li, NULL, FILE_BEGIN)) {
    CloseHandle(h);
    return;
  }
  char chunk[4096];
  DWORD nread = 0;
  while (ReadFile(h, chunk, sizeof(chunk), &nread, NULL) && nread > 0) {
    *offset += nread;
    for (DWORD i = 0; i < nread; i++) {
      char c = chunk[i];
      if (c == '\n') {
        fwrite(carry, 1, *carry_len, output);
        fputc('\n', output);
        fflush(output);
        *carry_len = 0;
      } else if (*carry_len + 1 < carry_cap) {
        carry[(*carry_len)++] = c;
      }
    }
  }
  CloseHandle(h);
}

static int run_elevated_broker(FILE *output, int argc, wchar_t **argv, int start_idx) {
  wchar_t self_path[MAX_PATH] = {0};
  DWORD self_len = GetModuleFileNameW(NULL, self_path, MAX_PATH);
  if (self_len == 0 || self_len >= MAX_PATH) {
    emit_result_ex(output, 0, NULL, "init_failed", "cannot_resolve_helper_path", 1);
    return 0;
  }
  wchar_t temp_root[MAX_PATH] = {0};
  if (GetTempPathW(MAX_PATH, temp_root) == 0) {
    emit_result_ex(output, 0, NULL, "init_failed", "cannot_resolve_temp_dir", 1);
    return 0;
  }
  wchar_t work_dir[MAX_PATH] = {0};
  _snwprintf(work_dir, MAX_PATH - 1, L"%swkey_%u_%llu", temp_root, (unsigned int)GetCurrentProcessId(), (unsigned long long)GetTickCount64());
  if (!CreateDirectoryW(work_dir, NULL)) {
    emit_result_ex(output, 0, NULL, "init_failed", "cannot_create_temp_dir", 1);
    return 0;
  }
  wchar_t out_file[MAX_PATH] = {0};
  wchar_t cancel_file[MAX_PATH] = {0};
  _snwprintf(out_file, MAX_PATH - 1, L"%s\\out.jsonl", work_dir);
  _snwprintf(cancel_file, MAX_PATH - 1, L"%s\\cancel.flag", work_dir);

  HANDLE hOutInit = CreateFileW(out_file, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  if (hOutInit != INVALID_HANDLE_VALUE) CloseHandle(hOutInit);

  wchar_t *params = (wchar_t *)calloc(8192, sizeof(wchar_t));
  if (!params) {
    DeleteFileW(out_file);
    RemoveDirectoryW(work_dir);
    emit_result_ex(output, 0, NULL, "init_failed", "out_of_memory", 1);
    return 0;
  }
  size_t pos = 0;
  append_quoted_warg(params, 8192, &pos, L"--worker");
  append_quoted_warg(params, 8192, &pos, out_file);
  append_quoted_warg(params, 8192, &pos, cancel_file);
  for (int i = start_idx; i < argc; i++) {
    append_quoted_warg(params, 8192, &pos, argv[i]);
  }

  SHELLEXECUTEINFOW sei;
  memset(&sei, 0, sizeof(sei));
  sei.cbSize = sizeof(sei);
  sei.fMask = SEE_MASK_NOCLOSEPROCESS;
  sei.lpVerb = L"runas";
  sei.lpFile = self_path;
  sei.lpParameters = params;
  sei.nShow = SW_HIDE;

  if (!ShellExecuteExW(&sei)) {
    DWORD err = GetLastError();
    free(params);
    wipe_and_delete_wfile(out_file);
    RemoveDirectoryW(work_dir);
    emit_result_ex(output, 0, NULL, err == ERROR_CANCELLED ? "uac_cancelled" : "access_denied", "", 1);
    return 0;
  }
  free(params);

  emit_status(output, "searching", 0, "\xe5\xb7\xb2\xe8\x8e\xb7\xe5\xbe\x97\xe7\xae\xa1\xe7\x90\x86\xe5\x91\x98\xe6\x8e\x88\xe6\x9d\x83\xef\xbc\x8c\xe6\xad\xa3\xe5\x9c\xa8\xe8\xbf\x9e\xe6\x8e\xa5\xe5\xbe\xae\xe4\xbf\xa1\xe8\xbf\x9b\xe7\xa8\x8b\xe2\x80\xa6", 0);

  ULONGLONG read_offset = 0;
  char carry[16384];
  size_t carry_len = 0;
  int cancel_sent = 0;

  while (sei.hProcess) {
    DWORD wait_rc = WaitForSingleObject(sei.hProcess, 80);
    stream_new_lines(out_file, output, &read_offset, carry, sizeof(carry), &carry_len);
    if (!cancel_sent && cancel_requested()) {
      cancel_sent = 1;
      HANDLE hc = CreateFileW(cancel_file, GENERIC_WRITE, FILE_SHARE_READ, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
      if (hc != INVALID_HANDLE_VALUE) CloseHandle(hc);
    }
    if (wait_rc != WAIT_TIMEOUT) break;
  }
  stream_new_lines(out_file, output, &read_offset, carry, sizeof(carry), &carry_len);
  if (carry_len > 0) {
    fwrite(carry, 1, carry_len, output);
    fputc('\n', output);
    fflush(output);
  }
  memset(carry, 0, sizeof(carry));

  DWORD exit_code = 0;
  if (sei.hProcess) {
    GetExitCodeProcess(sei.hProcess, &exit_code);
    CloseHandle(sei.hProcess);
  }
  wipe_and_delete_wfile(out_file);
  DeleteFileW(cancel_file);
  RemoveDirectoryW(work_dir);
  return (int)exit_code;
}

int wmain(int argc, wchar_t **argv) {
  int arg_idx = 1;
  int elevated_req = 0;
  const wchar_t *worker_out = NULL;
  if (arg_idx < argc && wcscmp(argv[arg_idx], L"--elevated") == 0) {
    elevated_req = 1;
    arg_idx++;
  } else if (arg_idx + 2 < argc && wcscmp(argv[arg_idx], L"--worker") == 0) {
    worker_out = argv[arg_idx + 1];
    wcsncpy(g_cancel_file, argv[arg_idx + 2], MAX_PATH - 1);
    g_cancel_file[MAX_PATH - 1] = L'\0';
    arg_idx += 3;
  }
  int rem_argc = argc - arg_idx;
  if (rem_argc < 1) return 64;

  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
  FILE *output = worker_out ? _wfopen(worker_out, L"ab") : _fdopen(_dup(1), "wb");
  int quiet = _open("NUL", _O_WRONLY);
  if (!output || quiet < 0 || _dup2(quiet, 1) < 0 || _dup2(quiet, 2) < 0) return 65;
  _close(quiet);

  if (elevated_req && !is_process_elevated()) {
    int rc = run_elevated_broker(output, argc, argv, arg_idx);
    fclose(output);
    return rc;
  }

  wchar_t **args = argv + arg_idx;
  if (wcscmp(args[0], L"scan-image") == 0) {
    if (rem_argc < 2) { fclose(output); return 64; }
    uint64_t scan_timeout = 60000;
    if (rem_argc >= 3) {
      long long parsed = _wtoi64(args[2]);
      if (parsed >= 5000 && parsed <= 180000) scan_timeout = (uint64_t)parsed;
    }
    int rc = run_image_scan(output, args[1], scan_timeout);
    fclose(output);
    return rc;
  }

  int probe = (rem_argc >= 2 && wcscmp(args[1], L"probe") == 0);
  uint64_t timeout_ms = 60000;
  if (!probe && rem_argc >= 2) {
    long long parsed = _wtoi64(args[1]);
    if (parsed >= 5000 && parsed <= 180000) timeout_ms = (uint64_t)parsed;
  }

  preload_sibling_msvc_crt(args[0]);
  HMODULE lib = LoadLibraryExW(args[0], NULL, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
  if (!lib) {
    if (!probe) emit_result_ex(output, 0, NULL, "library_load", "", 1);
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
    if (!probe) emit_result_ex(output, 0, NULL, "library_abi", "", 1);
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
    emit_result_ex(output, 0, NULL, cancel_requested() ? "cancelled" : "not_found", "", 1);
    FreeLibrary(lib);
    fclose(output);
    return 0;
  }

  int last_login_detected = 0;
  uint32_t tried_pids[32];
  size_t tried_count = 0;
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
      tried_count = 0;
      pid = wait_for_process_restart(output, deadline);
      continue;
    }

    if (tried_count < 32) tried_pids[tried_count++] = pid;

    if (!init_hook(pid)) {
      if (!is_wechat_pid_active(pid)) {
        cleanup_hook();
        tried_count = 0;
        pid = wait_for_process_restart(output, deadline);
        continue;
      }
      const char *err = get_last_error();
      char status_buf[256] = {0};
      int level = 0;
      if ((!err || !*err) && get_status(status_buf, (int)sizeof(status_buf), &level)) err = status_buf;
      int denied = is_access_denied_error(err);
      char saved_err[512] = {0};
      if (err && *err) {
        strncpy(saved_err, err, sizeof(saved_err) - 1);
      }
      cleanup_hook();

      /* Multi-process WeChat 4.x resilience: try any untried Weixin.exe/WeChat.exe candidate PID. */
      uint32_t cands[32];
      size_t cand_count = collect_wechat_candidate_pids(cands, 32);
      uint32_t next_candidate = 0;
      for (size_t i = 0; i < cand_count; i++) {
        int already = 0;
        for (size_t j = 0; j < tried_count; j++) {
          if (tried_pids[j] == cands[i]) { already = 1; break; }
        }
        if (!already && is_wechat_pid_active(cands[i])) {
          next_candidate = cands[i];
          break;
        }
      }
      if (next_candidate) {
        pid = next_candidate;
        continue;
      }

      emit_result_ex(output, 0, NULL, denied ? "access_denied" : "init_failed", saved_err, 1);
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
          emit_result_ex(output, 1, key_buf, NULL, NULL, 1);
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
      tried_count = 0;
      pid = wait_for_process_restart(output, deadline);
      continue;
    }
    break;
  }

  if (cancel_requested()) {
    emit_result_ex(output, 0, NULL, "cancelled", "", 1);
  } else {
    int login_required = last_login_detected || (pid && is_wechat_pid_active(pid) && detect_login_required_window(pid));
    emit_result_ex(output, 0, NULL, login_required ? "login_required" : "timeout", "", 1);
  }
  FreeLibrary(lib);
  fclose(output);
  return 0;
}
#else
int main(void) { return 65; }
#endif
