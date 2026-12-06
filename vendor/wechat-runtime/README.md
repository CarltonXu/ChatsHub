# WeChat runtime binary provenance

The two files in `macos-arm64/` are unmodified copies from
`Wxw-Gu/TraceMemo`, revision `8f47dcabe5e1881dac73c7eeea92ef3fd15f2b78`,
under `resources/macos/`. They are third-party binaries, not ChatsHub MIT
source files. Their presence does not imply an additional license grant.

| File | SHA-256 |
| --- | --- |
| `libWCDB.dylib` | `7291a600a802e3b3ffbcb0dce3eeeff6a0833e75c3c6d8680e881903147ec5a5` |
| `libwcdb_api.dylib` | `faeab540a24c82abf2bd218302d3333782ed4e04bca4ffd63641e0562a9b53ee` |

The universal (`x86_64` + `arm64`) macOS key helpers in `macos-arm64/` and the
Intel macOS key helper in `macos-x64/` are unmodified copies from
`Wxw-Gu/TraceMemo`, revision `151756e6c4f84fb78636685da6f486e25cdab44b`,
under `resources/` and `resources/macos-key-tool/`.

| File | SHA-256 |
| --- | --- |
| `macos-arm64/xkey_helper` | `20abbda52eda95766f23ee5f11458e9e5a903958790bedc8155dd1d8d0da5077` |
| `macos-arm64/xkey_helper_4_1_13` | `a35d3fa67387e049cc30bc073f9e65b077aa1db9c5c2b183125dec695fa013b9` |
| `macos-x64/intel_mac_key_helper` | `ff1cdd691e305f9bc78e0d260ced77d18544dd5cd049cbdf73fd0119f79a8d71` |

The Windows WCDB binaries (`WCDB.dll`, `wcdb_api.dll`) in `win32-x64/` are
unmodified copies from `Wxw-Gu/TraceMemo`, revision
`49e3fcfb20eed4f94cd8f6a03f6352166a02609f`, under `resources/wcdb/win32/x64/`,
and the remaining six files (`SDL2.dll`, MSVC CRT redistributables, and
`wx_key.dll`) are unmodified copies from `Wxw-Gu/TraceMemo`, revision
`151756e6c4f84fb78636685da6f486e25cdab44b`, under `resources/wcdb/win32/x64/`,
`resources/runtime/win32/`, and `resources/key/win32/x64/`.

| File | SHA-256 |
| --- | --- |
| `WCDB.dll` | `1d5c7e92add00d986b98823340b4d5dd06dfb3a8c400dcae3caab4e447c9e3dc` |
| `wcdb_api.dll` | `98c7c5e984aaf0317cbc974e212f3395a4c4f29248e46b9b54d92e59955e352e` |
| `SDL2.dll` | `de23db1694a3c7a4a735e7ecd3d214b2023cc2267922c6c35d30c7fc7370d677` |
| `msvcp140.dll` | `def46aa6a8f72f27bafac0c43334419486a4d1dcdb6c479a8ef7034b3e1fa4cb` |
| `msvcp140_1.dll` | `2dd670f874562fbdca5b022df1943d70a57ba91fde559280e3a1daebe4db2380` |
| `vcruntime140.dll` | `184146852727a9db4eea06178716bec3cdbb1015c911f6b0f915b184ad7775b2` |
| `vcruntime140_1.dll` | `e6bfb3662ab4b1969a73441dbe35c96d51441b6bff8cf1fe7430bd5b246ca605` |
| `wx_key.dll` | `9a2f2c6a09a3219afa4748a5e7e513d99c607173c3112c5afcc888996b98248c` |

`win32-x64/sqlite3.exe` is extracted from the official SQLite precompiled
Windows x64 tools (`sqlite-tools-win-x64-3540100.zip`, public domain):

| File | SHA-256 |
| --- | --- |
| `sqlite3.exe` | `3627c4ce2632949ee6d795c92e0a33f68fb30235f0a55a7719f0636414d8e1d3` |

The build checks all hashes and probes the runtime without opening any
account data. The generated helpers and staging directory remain untracked.
