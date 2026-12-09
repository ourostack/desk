---
name: product-cloner
description: Use when cloning or matching the look, feel, and behavior of an existing desktop, Electron, or web app by reading its shipped artifacts as ground truth instead of guessing.
---

Clone a product by **reading its shipped source of truth**, not by guessing values against screenshots. Shipped apps carry exact tokens, DOM structure, default settings, keyboard maps, and UI strings in readable local or public bundles; extract facts into a complete spec first, then reimplement originally and verify against the reference.

## Hard rules

1. **Locate the source of truth before implementing.** Spend your first moves finding shipped CSS/JS/HTML/config rather than approximating.
2. **Pin the user's active variant.** Match the exact theme and config the user sees (`defaults read`, config dirs, or settings export).
3. **When the user asks you to inspect or decompile the source, do it immediately and thoroughly.**
4. **Write a source-grounded spec across all four lenses before coding.**
5. **Extract factual values and reimplement originally.** Values like `#f8f8f8`, `2.25em`, class names, or default booleans are facts; re-author CSS and code cleanly, and bundle only permissively licensed components with attribution.

## Locate the source of truth

- **macOS app bundle:** `/Applications/<App>.app/Contents/Resources/` — list plaintext CSS/JS/HTML/themes/fonts (`find /Applications/<App>.app -iname '*.css' -o -iname '*.js' -o -iname 'index.html'`).
- **Electron apps:** unpack `app.asar` (`npx asar extract app.asar out/`) or inspect `Resources/<app>/`. Read `index.html` whole for the full DOM skeleton; beautify minified JS (`npx --yes js-beautify big.min.js -o /tmp/dec/big.js`) and grep for defaults and logic.
- **Active config / variant:** macOS `defaults read <bundle-id>` and `~/Library/Application Support/<app>/`.
- **Native apps:** `Assets.car` (`acextract`/`assetutil`), `.nib`/`.storyboard`, `Info.plist`, `.strings`, plus observation where logic is compiled.
- **Web & open-source targets:** DevTools computed styles/DOM, shipped CSS/JS bundles, or the open-source repo pinned to the user's exact theme and version.

## Extract a four-lens spec

1. **Visual tokens (CSS):** exact root vars, font stack and bundled fonts, sizes, line heights, colors, content widths/breakpoints, heading scale, spacing, tables, code blocks, blockquotes, borders, and selection.
2. **Structure & feature inventory (DOM + strings):** every panel and chrome element (`id=`/`class=`), plus string literals and localization labels as a complete feature map.
3. **Behavior & defaults (JS):** default-settings keys/values, editor modes, auto-pair/smart punctuation, list continuation, paste, file watching, search, sort/group rules, and caps.
4. **Keyboard map & chrome:** shortcut-to-command pairs and native window chrome (frame, titlebar, traffic lights, vibrancy, min size).

Write all four lenses into one spec mapping target values to your app.

## Implement & verify

- Implement exact extracted values rather than re-approximating; keep layout/typography separate from color theme unless tightly coupled.
- Keep an attribution `NOTICE` for any bundled permissively licensed third-party asset or font.
- Verify element by element against the target's active variant (ideally headless render diffing against a reference capture); trace every miss back to the source value rather than guessing.

## Worked example (Typora → native clone)

Locate `/Applications/Typora.app/Contents/Resources/TypeMark/` (`style/base.css`, `themes/github.css`, `index.html`, `appsrc/main.js`, `appsrc/finder-worker.js`) and `defaults read abnerworks.Typora` → `Github`.

- **Visual:** bundled Open Sans (Apache-2.0) 16px/1.6 `#333`, links `#4183c4`, `#write` max-width 860→1024→1200, headings 2.25/1.75/1.5/1.25/1/1em, tables `#dfe2e5` border + `#f8f8f8` header/even-row, CodeMirror `cm-s-inner` palette.
- **Structure:** Files/Outline/Search sidebar tabs, `#ty-sidebar-footer` mounted folder + new-file + list/tree toggle, `#md-searchpanel`, ripgrep search.
- **Behavior:** `DEFAULT_OPTIONS` (`enableAutoSave:false`, `enableInlineMath:true`, `smartQuote/smartDash:false`, `codeIndentSize:4`, `useTreeStyle:false`, sidebar min 160 / hide < 100, file-list cap 400).
- **Keys:** ⌘F/⌘H/⌘//⌘B/I/U, heading ⌘1–6, F8/F9.
