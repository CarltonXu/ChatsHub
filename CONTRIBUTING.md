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

The full WeChat build requires a separately supplied, license-compatible
`WECHAT_NATIVE_DIR` containing the native runtime files expected by
`scripts/prepare-wechat-runtime.js`. The runtime is intentionally excluded from
the repository. A review build without that runtime can use
`SKIP_WECHAT_RUNTIME=1`.

## Pull requests

- Keep changes focused and explain user-visible behavior.
- Add or update tests for behavior changes.
- Run `git diff --check` and the relevant test files before opening a pull request.
- Do not commit user data, WhatsApp session directories, API tokens, database
  keys, generated archives, or native runtime binaries.

## Data handling

ChatsHub reads local chat data. Changes that handle message content, media,
credentials, or local API access need a short note describing the data boundary
and the relevant failure behavior.
