# WeChat runtime binary provenance

The two files in `macos-arm64/` are unmodified copies from
`Wxw-Gu/TraceMemo`, revision `8f47dcabe5e1881dac73c7eeea92ef3fd15f2b78`,
under `resources/macos/`. They are third-party binaries, not ChatsHub MIT
source files. Their presence does not imply an additional license grant.

| File | SHA-256 |
| --- | --- |
| `libWCDB.dylib` | `7291a600a802e3b3ffbcb0dce3eeeff6a0833e75c3c6d8680e881903147ec5a5` |
| `libwcdb_api.dylib` | `faeab540a24c82abf2bd218302d3333782ed4e04bca4ffd63641e0562a9b53ee` |

The build checks both hashes and probes the runtime without opening any
account data. The generated helpers and staging directory remain untracked.
