# Opaque PDF Exporter

[English](README.md) · 简体中文 · [在 Figma 社区打开](https://www.figma.com/community/plugin/1662393222139571393) · [下载已构建的插件](https://github.com/JasonSean/opaque-pdf-exporter/releases/latest)

Opaque PDF Exporter 可以将选中的画框（Frame）、切片（Slice）和区域（Section）一键导出为清晰、适合交付和演示的 PDF 文件，避免 PDF 阅读器中出现背景透明、模糊效果穿透等问题，并压缩 PDF 大小。

Opaque PDF Exporter 会优先保留普通文字和矢量图形，确保 PDF 放大后依然清晰。对于背景模糊、玻璃、纹理和特殊混合模式等复杂效果，插件会自动进行高分辨率局部固化。导出时自动压缩 PDF，支持轻微、中等、超级三档压缩质量，默认选中“中等”。

<img src="docs/ui-refined-zh.png" width="408" alt="中文版插件面板，默认选择中等压缩">

## 主要功能

1. 支持导出 Frame、Slice 和 Section
2. 导出时自动压缩 PDF，支持轻微、中等、超级三档压缩质量
3. 支持自定义 PDF 不透明背景颜色
4. 优先保留普通文字和矢量图形，放大后依然清晰
5. 自动处理模糊、玻璃、纹理和混合模式
6. 按区域处理复杂效果，自动调整超大区域的快照分辨率
7. 支持同时导出多个选择范围
8. 每个选择范围生成独立 PDF
9. 不修改原始 Figma 设计稿
10. 所有导出处理均在本地完成，不上传设计文件

## 导出设计稿

1. 在 [Figma 社区](https://www.figma.com/community/plugin/1662393222139571393) 打开插件，选中一个或多个画框、切片或区域。
2. 选择 PDF 背景色。默认是黑色 `#000000`，需要白底时输入 `#FFFFFF`。
3. 选择压缩档位，点击「导出 PDF」。每个选区会单独下载为一个 PDF 文件。

画框导出自身及子图层。切片按范围捕获相交的可见图层。区域保留可见子图层和自定义填充，忽略 Figma 默认的淡紫色分区底色。

## 选择压缩档位

| 档位 | 适用场景 | 图片处理 |
| --- | --- | --- |
| 轻微 | 查看细节、印刷校对 | 无损优化，保留图片分辨率 |
| 中等（默认） | 日常分享 | 可处理的位图最长边 2400 px，最多 400 万像素 |
| 超级 | 缩小附件 | 可处理的位图最长边 1600 px，最多 180 万像素，放大后细节可能变软 |

这些限制只针对符合条件的位图，PDF 页面尺寸不变。如果压缩结果未通过检查，或体积没有减小，插件会保留压缩前的混合 PDF。

## 导出原理与隐私

插件在临时副本上处理内容，导出后清理副本。普通内容沿用 Figma 原生 PDF 输出，模糊、玻璃、噪点和纹理等复杂效果会局部转为位图。固化范围内的文字可能变成像素，其他文字能否搜索和复制也取决于字体嵌入方式。

PDF 合成和压缩均在本地完成。[插件清单](manifest.json) 已禁用插件网络访问。

## 构建与测试

已使用 Node.js 24 和 pnpm 11 验证。

```sh
git clone https://github.com/JasonSean/opaque-pdf-exporter.git
cd opaque-pdf-exporter
pnpm install --frozen-lockfile
pnpm test
```

`pnpm test` 会先构建插件，再运行导出、PDF 合成和压缩测试。在 Figma 桌面版选择 **Plugins → Development → Import plugin from manifest…**，导入根目录的 `manifest.json`。如果下载的是发布页提供的插件安装包，解压后即可直接导入。

修改根目录源码后运行 `pnpm run build`。Figma 实际加载 `dist/code.js` 和 `dist/ui.html`。如只需预览界面，运行 `node preview/server.mjs`，然后打开[本地预览](http://127.0.0.1:54500/)。

可选浏览器测试需要 Playwright 和 Chromium。外部安装的 Playwright 可通过 `PLAYWRIGHT_MODULE` 指定模块路径，使用本机 Chrome 时可通过 `BROWSER_EXECUTABLE` 指定可执行文件。构建后分别运行 `node test/ui-layout.browser.cjs` 和 `node test/ui-runtime.browser.cjs`。

## 参与贡献

反馈显示问题时，请附上插件版本、选区类型、效果设置和压缩档位，并使用已脱敏的最小示例。提交拉取请求前请运行 `pnpm test`。

[MIT 许可证](LICENSE) · [第三方许可声明](THIRD_PARTY_NOTICES.md)
