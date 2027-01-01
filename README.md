# Opaque PDF Exporter

English · [简体中文](README.zh-CN.md) · [Open in Figma Community](https://www.figma.com/community/plugin/1662393222139571393) · [Download the built plugin](https://github.com/JasonSean/opaque-pdf-exporter/releases/latest)

Opaque PDF Exporter turns selected Figma frames, slices and sections into clear, compressed PDFs for handoff and presentations in one click. A solid background helps prevent unwanted transparency and bleed-through in blurred areas when you open the file in a PDF reader.

The plugin preserves native text and vector shapes wherever possible so they stay sharp as you zoom in. It renders complex effects such as background blur, glass, textures and special blend modes as high-resolution images in the affected areas. Automatic PDF compression offers three levels — Mild, Medium and Super — with **Medium** selected by default.

<img src="docs/ui-refined-en.png" width="406" alt="English plugin panel with Medium compression selected">

## Key features

1. Export Figma frames, slices and sections.
2. Compress PDFs automatically with Mild, Medium or Super compression.
3. Choose a custom opaque background color.
4. Keep ordinary text and vector shapes sharp at high zoom wherever possible.
5. Handle blur, glass, textures and blend modes automatically.
6. Render effects by region and adjust snapshot resolution for oversized areas.
7. Export multiple selections in one run.
8. Save each selection as a separate PDF.
9. Leave the original Figma design unchanged.
10. Process exports locally without uploading design files.

## Export a design

1. Open [Opaque PDF Export](https://www.figma.com/community/plugin/1662393222139571393) in Figma and select one or more frames, slices or sections.
2. Choose a background color. The default is black (`#000000`). For a white page, enter `#FFFFFF`.
3. Select a compression level and click **Export PDF**. Each selection downloads as a separate PDF.

A frame exports its own contents. A slice captures visible layers intersecting its bounds. A section includes its visible children and custom fill, skipping Figma’s default lavender section color.

## Choose compression

| Mode | Best for | Image handling |
| --- | --- | --- |
| Mild | Fine detail or print review | Lossless optimization without resampling images |
| Medium (default) | Everyday sharing | Eligible images up to 2400 px on the long edge and 4 MP |
| Super | Smaller attachments | Eligible images up to 1600 px and 1.8 MP. Fine detail can soften |

These limits apply to eligible bitmaps. Page dimensions stay unchanged. If compression fails validation or does not reduce file size, the plugin keeps the original hybrid PDF.

## Rendering and privacy

The plugin works on temporary copies and cleans them up after export. Figma renders ordinary content as native PDF. Complex effects such as blur, glass, noise and texture are baked into local bitmap regions to prevent background bleed-through. Text inside these regions may become pixels. Search and copy also depend on font embedding.

PDF assembly and compression run locally. The [manifest](manifest.json) disables plugin network access.

## Build and test

Tested with Node.js 24 and pnpm 11.

```sh
git clone https://github.com/JasonSean/opaque-pdf-exporter.git
cd opaque-pdf-exporter
pnpm install --frozen-lockfile
pnpm test
```

`pnpm test` builds the plugin and runs the export, PDF composition and compression suites. In Figma Desktop, choose **Plugins → Development → Import plugin from manifest…** and select the root `manifest.json`. The release ZIP already includes the build. Extract it before importing.

After edits, run `pnpm run build`. Figma loads `dist/code.js` and `dist/ui.html`. Edit the source files at the repository root. For a UI-only preview, run `node preview/server.mjs` and open [localhost](http://127.0.0.1:54500/).

Optional browser tests require Playwright and Chromium. Set `PLAYWRIGHT_MODULE` to the module path if installed outside this project and `BROWSER_EXECUTABLE` to use a local Chrome binary. Run `node test/ui-layout.browser.cjs` and `node test/ui-runtime.browser.cjs` after building.

## Contributing

For rendering bugs, include the plugin version, selection type, effect settings and compression mode. Use a small, non-confidential example. Run `pnpm test` before opening a pull request.

[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
