import {
  PDFDocument,
  PDFName,
  ParseSpeeds,
  clip,
  endPath,
  popGraphicsState,
  pushGraphicsState,
  rectangle
} from "pdf-lib";

const PDF_OBJECTS_PER_TICK = 1000;
function intersects(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x &&
    a.y < b.y + b.height && a.y + a.height > b.y;
}
function imageKey(bytes) {
  let hash = 2166136261;
  for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i], 16777619);
  return bytes.length + ":" + (hash >>> 0);
}
function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function subtractRegion(source, cut) {
  if (!intersects(source, cut)) return [source];
  const left = Math.max(source.x, cut.x);
  const top = Math.max(source.y, cut.y);
  const right = Math.min(source.x + source.width, cut.x + cut.width);
  const bottom = Math.min(source.y + source.height, cut.y + cut.height);
  return [
    { x: source.x, y: source.y, width: source.width, height: top - source.y },
    { x: source.x, y: bottom, width: source.width, height: source.y + source.height - bottom },
    { x: source.x, y: top, width: left - source.x, height: bottom - top },
    { x: right, y: top, width: source.x + source.width - right, height: bottom - top }
  ].filter((region) => region.width > 0 && region.height > 0);
}

function pdfRegionPath(regions, pageSize, xScale, yScale) {
  // Non-zero winding forms a UNION, even when patches overlap. Even-odd would
  // accidentally punch holes into their intersections.
  return (regions.length ? regions : [{ x: 0, y: 0, width: 0, height: 0 }]).map((region) =>
    rectangle(region.x * xScale, pageSize.height - (region.y + region.height) * yScale,
      region.width * xScale, region.height * yScale));
}

async function composeHybridPdf(nativePdfBytes, stabilizedEffects, foregroundPdfBytes, wrapper, onProgress = () => {}, yieldControl = async () => {}) {
  if (stabilizedEffects.snapshots.length === 0) {
    return nativePdfBytes;
  }

  onProgress({ stage: "pdf-parse", completed: 0, total: stabilizedEffects.snapshots.length });
  await yieldControl();
  const parseStarted = Date.now();
  const pdf = await PDFDocument.load(nativePdfBytes, {
    parseSpeed: ParseSpeeds.Fastest,
    updateMetadata: false
  });
  const pages = pdf.getPages();
  if (pages.length !== 1) {
    throw new Error(`原生 PDF 页数异常：期望 1 页，实际 ${pages.length} 页`);
  }
  onProgress({ stage: "pdf-images", completed: 0, total: stabilizedEffects.snapshots.length,
    parseMs: Date.now() - parseStarted });

  const page = pages[0];
  const pageSize = page.getSize();
  const xScale = pageSize.width / Math.max(1, wrapper.width);
  const yScale = pageSize.height / Math.max(1, wrapper.height);
  const regions = stabilizedEffects.snapshots.flatMap((snapshot) => snapshot.clips || [snapshot.region]);
  let nativeRegions = [{ x: 0, y: 0, width: wrapper.width, height: wrapper.height }];
  regions.forEach((region) => {
    nativeRegions = nativeRegions.reduce((parts, part) => parts.concat(subtractRegion(part, region)), []);
  });
  // Exclude the already-composited pixels in PDF space. This prevents a PDF
  // reader from recompositing hidden original transparency beneath each patch.
  if (!page.node.Contents()) page.pushOperators(pushGraphicsState(), popGraphicsState());
  page.node.normalize();
  const before = pdf.context.register(pdf.context.contentStream([
    pushGraphicsState(), ...pdfRegionPath(nativeRegions, pageSize, xScale, yScale), clip(), endPath()
  ]));
  const after = pdf.context.register(pdf.context.contentStream([popGraphicsState()]));
  if (!page.node.wrapContentStreams(before, after)) throw new Error("无法隔离 PDF 原生内容与固化区域。");

  const imagesByHash = new Map();
  for (let index = 0; index < stabilizedEffects.snapshots.length; index += 1) {
    const snapshot = stabilizedEffects.snapshots[index];
    const region = snapshot.region;
    const clipX = region.x * xScale;
    const clipY = pageSize.height - (region.y + region.height) * yScale;
    const clipWidth = region.width * xScale;
    const clipHeight = region.height * yScale;
    // Hash narrows the lookup; byte equality is mandatory, even on collisions.
    const key = imageKey(snapshot.pngBytes);
    const bucket = imagesByHash.get(key) || [];
    const cached = bucket.find((entry) => equalBytes(entry.bytes, snapshot.pngBytes));
    let sceneImage = cached && cached.image;
    let decodeMs = 0;
    let encodeMs = 0;
    if (!sceneImage) {
      const decodeStarted = Date.now();
      sceneImage = await pdf.embedPng(snapshot.pngBytes);
      decodeMs = Date.now() - decodeStarted;
      const encodeStarted = Date.now();
      await sceneImage.embed();
      encodeMs = Date.now() - encodeStarted;
      if (pdf.context.lookup(sceneImage.ref).dict.has(PDFName.of("SMask"))) {
        throw new Error("局部固化图片仍含透明像素，已停止导出以避免背景穿透。");
      }
      bucket.push({ bytes: snapshot.pngBytes, image: sceneImage });
      imagesByHash.set(key, bucket);
    }

    page.pushOperators(
      pushGraphicsState(),
      ...pdfRegionPath(snapshot.clips || [region], pageSize, xScale, yScale),
      clip(),
      endPath()
    );
    page.drawImage(sceneImage, {
      x: clipX,
      y: clipY,
      width: clipWidth,
      height: clipHeight
    });
    page.pushOperators(popGraphicsState());
    onProgress({ stage: "pdf-images", completed: index + 1, total: stabilizedEffects.snapshots.length,
      decodeMs, encodeMs, reused: !!cached, width: sceneImage.width, height: sceneImage.height,
      uniqueImages: Array.from(imagesByHash.values()).reduce((n, bucket) => n + bucket.length, 0) });
    await yieldControl();
  }

  if (foregroundPdfBytes) {
    onProgress({ stage: "pdf-foreground" });
    await yieldControl();
    const embeddedPages = await pdf.embedPdf(foregroundPdfBytes, [0]);
    page.pushOperators(pushGraphicsState(),
      ...pdfRegionPath(regions, pageSize, xScale, yScale), clip(), endPath());
    page.drawPage(embeddedPages[0], {
      x: 0,
      y: 0,
      width: pageSize.width,
      height: pageSize.height
    });
    page.pushOperators(popGraphicsState());
  }

  onProgress({ stage: "pdf-save" });
  await yieldControl();
  return pdf.save({
    useObjectStreams: true,
    addDefaultPage: false,
    objectsPerTick: PDF_OBJECTS_PER_TICK,
    updateFieldAppearances: false
  });
}


export { composeHybridPdf, subtractRegion, pdfRegionPath };
