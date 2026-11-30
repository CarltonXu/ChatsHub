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
Public and private CI both build the full package. CI verifies the ZIP, DMG,
and the bytes of both runtime libraries in the ZIP before uploading artifacts.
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
