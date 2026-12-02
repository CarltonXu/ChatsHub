# Contributing to ChatsHub

## Development setup

ChatsHub requires Node.js 18 or newer. Node.js 22 is used by the release workflow.

```bash
npm ci
npm test
```

The macOS package is built with:

```bash
npm run dist
```

The full build uses the pinned files in `vendor/wechat-runtime/macos-arm64/`.
`WECHAT_NATIVE_DIR` can override the directory with the same verified binaries.
Public and private CI both build the full package. The local build verifies
the pinned input library checksums, then ad-hoc signs the packaged app. CI
also verifies the ZIP, DMG and extracted app signature, confirms the archive
contains the signed runtime, and probes it without reading account data.
Pushing a matching version tag creates a release draft, not a public release.
See the runtime notice before distributing a package.

## Pull requests

- Keep changes focused and explain user-visible behavior.
- Add or update tests for behavior changes.
- Run `git diff --check` and the relevant test files before opening a pull request.
- Do not commit user data, WhatsApp session directories, API tokens, database
  keys, generated archives, or generated runtime staging files.

## Data handling

ChatsHub reads local chat data. Changes that handle message content, media,
credentials, or local API access need a short note describing the data boundary
and the relevant failure behavior.

### Rebuilding the macOS app icon

On macOS, run `python3 scripts/rebuild-app-icon.py` with Pillow installed to regenerate `build/ChatsHub.icns`. The script uses the full-size artwork from `build/icon.png`, custom small representations, and the macOS `iconutil` compiler. Pillow is only needed to regenerate the icon, not to build the app.

### Developer ID 签名（正式分发）

默认构建仍是 ad-hoc，适合本机和无签名凭据的 CI。若要在版本间保持 macOS 授权识别身份，正式包使用 `CHATSHUB_DEVELOPER_ID=1` 并通过 electron-builder 提供同一团队的 `Developer ID Application` 证书（本机钥匙串，或 `CSC_LINK` 和 `CSC_KEY_PASSWORD`）。同时配置 `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` 进行 Apple 公证。保持 `com.muse.chatshub` 不变，不要混发 ad-hoc 与 Developer ID 包：更新器会拒绝不同签名身份的包。没有证书的公开构建无法保证系统授权延续。

GitHub Actions：在仓库设置添加变量 `CHATSHUB_DEVELOPER_ID=1`，并将 `CSC_LINK`（证书的 Base64 归档）、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD` 和 `APPLE_TEAM_ID` 保存为 Actions Secrets。仅正式标签构建读取这些凭据，并校验团队和公证票据；配置不全会停止构建，不会悄悄回退为自签名包。
