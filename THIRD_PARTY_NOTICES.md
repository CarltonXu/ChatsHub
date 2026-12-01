# Third-party notices

The root MIT license applies to the original ChatsHub source. Third-party
software and assets retain their own terms:

- fzstd — [MIT notice](vendor/fzstd/LICENSE).
- silk-wasm — [MIT notice](vendor/silk-wasm/LICENSE).
- UI design guidance: [unslop](https://heydamir.design/unslop) by Damir
  Sokolovsky, CC BY 4.0; see the attribution in `renderer/styles.css`.
- WeChat and WhatsApp names and marks identify the supported data sources.
  ChatsHub is not affiliated with their owners.
- The WeChat native runtime is sourced from TraceMemo; see
  [binary provenance](vendor/wechat-runtime/README.md). These binaries are not
  covered by the ChatsHub MIT license. Full macOS packages include them.

- Reader diagram: Codex, Claude, Gemini, DeepSeek, Grok and OpenClaw SVGs
  from [Lobe Icons](https://github.com/lobehub/lobe-icons/tree/5034719d101444e1e5931831bdc1a858c9111f8a)
  ([MIT notice](renderer/reader-brands/LICENSE.lobe-icons)). Muse, WeChat and WhatsApp
  raster icons are resized from the corresponding macOS app icons. All product
  marks identify third-party clients or data sources and retain their owners’ rights.

- WeChat video lookup behavior was reviewed against TraceMemo `8f47dca`
  (`src/main/video-asset-service.ts` and `VideoBubble.tsx`). ChatsHub implements
  the lookup in its own source and retains its account-scoped media handling.

- WeChat rich-message presentation follows the data-to-view approach in TraceMemo
  `8f47dca` (`message-parser.ts` and `RichMessageBubble.tsx`), implemented in
  ChatsHub’s own message parser and renderer.
