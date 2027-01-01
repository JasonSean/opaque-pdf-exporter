
figma.showUI(__html__, { width: 360, height: 585, themeColors: true });

const SUPPORTED_TYPES = ["FRAME", "SLICE", "SECTION"];
const TEMP_OFFSET = 100000;
const DEFAULT_SECTION_COLOR = { r: 222 / 255, g: 173 / 255, b: 238 / 255 };
const COLOR_EPSILON = 0.5 / 255;
const MAX_RASTER_DIMENSION = 4000;
const MAX_RASTER_SCALE = 2;
const MAX_RASTER_PIXELS_PER_REGION = 2000000;
const MAX_RASTER_BATCH_PIXELS = 6000000;
const MAX_RASTER_MERGE_WASTE_PIXELS = 1500000;
const MAX_RASTER_MERGE_WASTE_RATIO = 0.75;
const MAX_PARALLEL_RASTER_EXPORTS = 4;
const MAX_PARALLEL_RASTER_PIXELS = 12000000;
const EFFECT_MASK_PADDING = 2;
const RASTER_SCALE_EPSILON = 0.000001;
const RISKY_EFFECT_TYPES = ["BACKGROUND_BLUR", "LAYER_BLUR", "GLASS", "NOISE", "TEXTURE"];

let exportRunning = false;
let activeJob = null;
let pendingComposition = null;
let requestCounter = 0;

function reportStage(stage, detail = {}) {
  if (!activeJob) return;
  figma.ui.postMessage({ type: "export-progress", jobId: activeJob.jobId,
    requestId: activeJob.requestId, index: activeJob.index, total: activeJob.total,
    stage, ...detail });
}

async function timedStage(stage, operation) {
  const start = Date.now();
  reportStage(stage);
  try { return await operation(); }
  finally {
    if (activeJob) activeJob.timings.push({ stage, ms: Date.now() - start });
  }
}

function recordWarning(stage, error) {
  if (!activeJob) return;
  const warning = { stage, message: String(error && error.message || error) };
  activeJob.warnings.push(warning);
  reportStage("fallback", { reason: stage });
}

function finishInUI(payload) {
  return new Promise((resolve, reject) => {
    const jobId = activeJob.jobId;
    const timeout = setTimeout(() => {
      if (pendingComposition && pendingComposition.jobId === jobId) {
        pendingComposition = null;
        reject(new Error("界面侧 PDF 合成未响应，请关闭并重新打开插件后重试。"));
      }
    }, 180000);
    pendingComposition = { jobId, resolve, reject, timeout };
    try {
      figma.ui.postMessage({ type: "export-prepared", ...activeJob, payload });
    } catch (error) {
      clearTimeout(timeout);
      pendingComposition = null;
      reject(error);
    }
  });
}

function selectionSummary() {
  const supported = figma.currentPage.selection.filter((node) => SUPPORTED_TYPES.indexOf(node.type) !== -1);
  return {
    type: "selection-change",
    total: figma.currentPage.selection.length,
    supported: supported.map((node) => ({
      id: node.id,
      name: node.name,
      nodeType: node.type,
      width: Math.max(1, Math.round(node.width)),
      height: Math.max(1, Math.round(node.height))
    }))
  };
}

function sendSelection() {
  figma.ui.postMessage(selectionSummary());
}

function parseHexColor(value) {
  const normalized = typeof value === "string" ? value.trim() : "";
  const match = /^#([0-9a-f]{6})$/i.exec(normalized);
  const hex = match ? match[1] : "000000";
  return {
    r: parseInt(hex.slice(0, 2), 16) / 255,
    g: parseInt(hex.slice(2, 4), 16) / 255,
    b: parseInt(hex.slice(4, 6), 16) / 255
  };
}

function createExportFrame(width, height, color, name) {
  const frame = figma.createFrame();
  frame.name = `_PDF Export - ${name}`;
  frame.resize(Math.max(1, width), Math.max(1, height));
  frame.x = figma.viewport.center.x + TEMP_OFFSET;
  frame.y = figma.viewport.center.y + TEMP_OFFSET;
  frame.clipsContent = true;
  frame.fills = [{ type: "SOLID", color, opacity: 1, blendMode: "NORMAL" }];
  frame.strokes = [];
  return frame;
}

function transformWithinBounds(transform, bounds) {
  return [
    [transform[0][0], transform[0][1], transform[0][2] - bounds.x],
    [transform[1][0], transform[1][1], transform[1][2] - bounds.y]
  ];
}

async function setFills(node, fills) {
  const paints = Array.isArray(fills) ? fills : [];
  const containsPattern = paints.some((paint) => paint.type === "PATTERN");
  if (containsPattern && typeof node.setFillsAsync === "function") {
    await node.setFillsAsync(paints);
    return;
  }
  node.fills = paints;
}

function isDefaultSectionBackground(section, paints) {
  if (paints.length !== 1) return false;
  if (
    "fillStyleId" in section &&
    typeof section.fillStyleId === "string" &&
    section.fillStyleId.length > 0
  ) {
    return false;
  }

  const paint = paints[0];
  if (paint.type !== "SOLID") return false;
  if (paint.opacity !== undefined && paint.opacity < 0.999) return false;
  if (paint.blendMode !== undefined && paint.blendMode !== "NORMAL") return false;
  if (paint.boundVariables && Object.keys(paint.boundVariables).length > 0) return false;

  return (
    Math.abs(paint.color.r - DEFAULT_SECTION_COLOR.r) <= COLOR_EPSILON &&
    Math.abs(paint.color.g - DEFAULT_SECTION_COLOR.g) <= COLOR_EPSILON &&
    Math.abs(paint.color.b - DEFAULT_SECTION_COLOR.b) <= COLOR_EPSILON
  );
}

async function appendSectionVisual(section, wrapper, bounds, createdNodes) {
  let fills = Array.isArray(section.fills)
    ? section.fills.filter((paint) => paint.visible !== false)
    : [];
  if (isDefaultSectionBackground(section, fills)) fills = [];

  if (fills.length > 0) {
    const background = figma.createRectangle();
    createdNodes.push(background);
    background.name = `${section.name} - Section Background`;
    background.resize(section.width, section.height);
    wrapper.appendChild(background);
    background.relativeTransform = transformWithinBounds(section.absoluteTransform, bounds);
    background.strokes = [];
    await setFills(background, fills);
  }

  if (section.sectionContentsHidden) return;

  const children = section.children;
  for (let index = 0; index < children.length; index += 1) {
    const source = children[index];
    if (source.visible === false || source.type === "SLICE" ||
        ("opacity" in source && source.opacity === 0)) continue;

    if (source.type === "SECTION") {
      await appendSectionVisual(source, wrapper, bounds, createdNodes);
      continue;
    }

    const clone = source.clone();
    createdNodes.push(clone);
    wrapper.appendChild(clone);
    clone.relativeTransform = transformWithinBounds(source.absoluteTransform, bounds);
  }
}

function intersects(a, b) {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

function renderBoundsOrBoundingBox(node) {
  if ("absoluteRenderBounds" in node) {
    return node.absoluteRenderBounds || node.absoluteBoundingBox;
  }
  return node.absoluteBoundingBox;
}

function transformedBounds(node) {
  const transform = node.absoluteTransform;
  const points = [
    [0, 0],
    [node.width, 0],
    [0, node.height],
    [node.width, node.height]
  ].map((point) => ({
    x: transform[0][0] * point[0] + transform[0][1] * point[1] + transform[0][2],
    y: transform[1][0] * point[0] + transform[1][1] * point[1] + transform[1][2]
  }));
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  return {
    x: Math.min.apply(null, xs),
    y: Math.min.apply(null, ys),
    width: Math.max.apply(null, xs) - Math.min.apply(null, xs),
    height: Math.max.apply(null, ys) - Math.min.apply(null, ys)
  };
}

function riskyEffects(node) {
  if (!("effects" in node)) return [];
  const effects = node.effects;
  if (!Array.isArray(effects)) return [];
  const shadows = effects.filter((effect) => effect.visible !== false &&
    (effect.type === "DROP_SHADOW" || effect.type === "INNER_SHADOW"));
  return effects.filter(
    (effect) => effect.visible !== false && (RISKY_EFFECT_TYPES.indexOf(effect.type) !== -1 ||
      (shadows.indexOf(effect) !== -1 && (shadows.length > 1 || effect.spread ||
        (effect.blendMode && effect.blendMode !== "NORMAL"))))
  );
}

function hasBackdropBlend(node) {
  const special = (mode) => mode && mode !== "NORMAL" && mode !== "PASS_THROUGH";
  return ("blendMode" in node && special(node.blendMode)) ||
    ["fills", "strokes"].some((key) => {
      const paints = key in node ? node[key] : null;
      return Array.isArray(paints) &&
        paints.some((paint) => paint.visible !== false && special(paint.blendMode));
    });
}

function isDescendantEntry(entry, ancestor) {
  return entry.path.length > ancestor.path.length &&
    ancestor.path.every((part, index) => entry.path[index] === part);
}

function expandedBounds(bounds, amount) {
  return {
    x: bounds.x - amount,
    y: bounds.y - amount,
    width: bounds.width + amount * 2,
    height: bounds.height + amount * 2
  };
}

function effectBounds(hit, wrapperBounds) {
  const rendered = renderBoundsOrBoundingBox(hit.node);
  if (rendered && intersects(rendered, wrapperBounds)) {
    return expandedBounds(rendered, EFFECT_MASK_PADDING);
  }

  const radius = hit.effects.reduce((largest, effect) => {
    return Math.max(largest, typeof effect.radius === "number" ? effect.radius : 0);
  }, 0);
  return expandedBounds(transformedBounds(hit.node), radius + EFFECT_MASK_PADDING);
}

function nodeBoundsInWrapper(node, wrapperBounds) {
  const rendered = renderBoundsOrBoundingBox(node);
  if (rendered && intersects(rendered, wrapperBounds)) return rendered;
  return transformedBounds(node);
}

function analyzeEffectLayers(wrapper) {
  const wrapperBounds = wrapper.absoluteBoundingBox;
  if (!wrapperBounds) throw new Error("无法读取临时导出范围。");
  const entries = [];
  const entryByNode = new Map();
  const subtreeContainsRisk = new Map();
  const visit = (node, path, parentEntry) => {
    if (node.type === "SLICE" || node.visible === false || ("opacity" in node && node.opacity === 0)) return;
    const effects = "effects" in node ? node.effects : [];
    const children = "children" in node ? node.children : [];
    const strokes = "strokes" in node ? node.strokes : [];
    const specialBlend = hasBackdropBlend(node);
    const masks = children.filter((child) => child.visible !== false && "isMask" in child && child.isMask);
    const entry = {
      node, path, parentEntry, children: [], sourceChildren: children,
      paintIndex: entries.length,
      visualBounds: nodeBoundsInWrapper(node, wrapperBounds),
      effects: riskyEffects({ effects }),
      safeAncestry: !parentEntry || (parentEntry.safeAncestry && !parentEntry.blocksForeground),
      blocksForeground: ("opacity" in node && node.opacity < 1) || specialBlend ||
        effects.some((effect) => effect.visible !== false &&
          effect.type !== "BACKGROUND_BLUR" && effect.type !== "GLASS") ||
        (Array.isArray(strokes) && strokes.some((paint) => paint.visible !== false && paint.opacity !== 0)) ||
        masks.length > 0
    };
    entries.push(entry);
    entryByNode.set(node, entry);
    let containsRisk = entry.effects.length > 0 || specialBlend;
    const indices = children.map((child, index) => index);
    if ("itemReverseZIndex" in node && node.itemReverseZIndex) indices.reverse();
    for (const index of indices) {
      const childEntry = visit(children[index], path.concat(index), entry);
      if (childEntry) {
        entry.children.push(childEntry);
        containsRisk = subtreeContainsRisk.get(childEntry.node) || containsRisk;
      }
    }
    entry.compositeBoundary = specialBlend || masks.length > 1 ||
      (containsRisk && (masks.length > 0 || ("opacity" in node && node.opacity < 1)));
    containsRisk = containsRisk || entry.compositeBoundary;
    entry.endIndex = entries.length - 1;
    subtreeContainsRisk.set(node, containsRisk);
    return entry;
  };
  const rootEntries = [];
  const children = wrapper.children;
  for (let index = 0; index < children.length; index++) {
    const entry = visit(children[index], [index], null);
    if (entry) rootEntries.push(entry);
  }
  const hits = entries.filter((entry) => entry.effects.length > 0 || entry.compositeBoundary)
    .map((entry) => {
      const bounds = effectBounds(entry, wrapperBounds);
      const backdropOnly = !entry.compositeBoundary && entry.effects.every((effect) =>
        effect.type === "BACKGROUND_BLUR" || effect.type === "GLASS");
      const radius = entry.effects.reduce((max, effect) => Math.max(max, effect.radius || 0), 0);
      return { ...entry, bounds, backdropOnly, dependencyBounds: expandedBounds(bounds, radius * 2) };
    });
  return { wrapper, wrapperBounds, entries, rootEntries, entryByNode, hits, subtreeContainsRisk };
}

function foregroundCandidatesForRegions(analysis, regions) {
  if (regions.length === 0) return [];

  const absoluteRegions = regions.map((region) => ({
    x: analysis.wrapperBounds.x + region.x,
    y: analysis.wrapperBounds.y + region.y,
    width: region.width,
    height: region.height
  }));
  const candidates = [];
  const collectForeground = (entry) => {
    const bounds = entry.visualBounds;
    const coveredBySnapshot = absoluteRegions.some((region) => intersects(bounds, region));
    if (!coveredBySnapshot) return;

    const intersectingHits = analysis.hits.filter((hit) => intersects(bounds, hit.dependencyBounds));
    const canDrawAboveSnapshot =
      intersectingHits.every((hit) => entry.paintIndex > hit.paintIndex &&
        (!isDescendantEntry(entry, hit) || hit.backdropOnly));
    const safeAncestry = entry.safeAncestry;

    if (
      !entry.node.isMask && safeAncestry &&
      !analysis.subtreeContainsRisk.get(entry.node) && canDrawAboveSnapshot
    ) {
      candidates.push(entry);
      return;
    }

    entry.children.forEach(collectForeground);
  };

  analysis.rootEntries.forEach(collectForeground);
  // Removing a foreground changes the raster backdrop. If anything left in the
  // snapshot paints above it, keep it in the snapshot too (transitive closure).
  let safe = candidates;
  while (true) {
    const promoted = new Uint8Array(analysis.entries.length);
    for (const root of safe) promoted.fill(1, root.paintIndex, root.endIndex + 1);
    const next = safe.filter((candidate) => {
      for (let i = candidate.endIndex + 1; i < analysis.entries.length; i++) {
        if (!promoted[i] && intersects(candidate.visualBounds, analysis.entries[i].visualBounds)) return false;
      }
      return true;
    });
    if (next.length === safe.length) return next;
    safe = next;
  }
}

function filterWritableForegroundCandidates(candidates) {
  return candidates.filter((candidate) => {
    const originalOpacity = candidate.node.opacity;
    if (typeof originalOpacity !== "number" || originalOpacity <= 0) return false;
    try {
      candidate.node.opacity = 0;
      const writable = candidate.node.opacity === 0;
      candidate.node.opacity = originalOpacity;
      return writable;
    } catch (error) {
      try {
        candidate.node.opacity = originalOpacity;
      } catch (restoreError) {
        // The temporary wrapper is discarded after export.
      }
      return false;
    }
  });
}

function setForegroundOpacity(candidates, opacity) {
  for (let index = 0; index < candidates.length; index += 1) {
    candidates[index].node.opacity = opacity;
  }
}

function captureForegroundOpacity(candidates) {
  return candidates.map((candidate) => ({
    node: candidate.node,
    opacity: candidate.node.opacity
  }));
}

function restoreForegroundOpacity(states) {
  for (let index = 0; index < states.length; index += 1) {
    const state = states[index];
    if (!state.node.removed) state.node.opacity = state.opacity;
  }
}

async function createForegroundOverlay(wrapper, candidates, createdNodes) {
  if (candidates.length === 0) return null;

  const wrapperBounds = wrapper.absoluteBoundingBox;
  if (!wrapperBounds) return null;

  const overlay = wrapper.clone();
  createdNodes.push(overlay);
  overlay.name = `_PDF Foreground - ${wrapper.name}`;
  // Slice renders the canvas, not just the wrapper. Never render this overlay
  // at the snapshot location, even while both exports are running concurrently.
  overlay.x = wrapperBounds.x + wrapper.width + TEMP_OFFSET;
  overlay.y = wrapperBounds.y;
  overlay.clipsContent = true;
  overlay.fills = [];
  overlay.strokes = [];
  overlay.visible = false;

  try {
    const roots = new Set(candidates.map((candidate) => candidate.path.join("/")));
    const clonedRoots = new Map();
    const ancestors = new Set();
    candidates.forEach((candidate) => {
      for (let length = 1; length < candidate.path.length; length += 1) {
        ancestors.add(candidate.path.slice(0, length).join("/"));
      }
    });
    const prune = async (node, path) => {
      const key = path.join("/");
      if (roots.has(key)) {
        clonedRoots.set(key, node);
        return;
      }
      if (!ancestors.has(key)) {
        // Opacity preserves auto-layout geometry, unlike removal/visible=false.
        if ("opacity" in node) node.opacity = 0;
        return;
      }
      if ("fills" in node) await setFills(node, []);
      if ("strokes" in node) node.strokes = [];
      if ("effects" in node) node.effects = [];
      const children = node.children;
      for (let index = 0; index < children.length; index += 1) {
        await prune(children[index], path.concat(index));
      }
    };
    const children = overlay.children;
    for (let index = 0; index < children.length; index += 1) {
      await prune(children[index], [index]);
    }
    // Paint removal can alter stroke-inclusive auto-layout. If Figma reflows
    // any foreground, keep it in the raster instead of exporting shifted text.
    const overlayBounds = overlay.absoluteBoundingBox;
    for (const candidate of candidates) {
      const clone = clonedRoots.get(candidate.path.join("/"));
      const originalTransform = transformWithinBounds(candidate.node.absoluteTransform, wrapperBounds);
      const clonedTransform = transformWithinBounds(clone.absoluteTransform, overlayBounds);
      if (Math.abs(clone.width - candidate.node.width) > 0.01 ||
          Math.abs(clone.height - candidate.node.height) > 0.01 ||
          // Figma stores canvas positions at float32 precision. At our off-
          // canvas export coordinates the quantization step can be 1/64 px.
          originalTransform.some((row, r) => row.some((value, c) => Math.abs(value - clonedTransform[r][c]) > (c === 2 ? 0.0625 : 0.00001)))) {
        throw new Error("前景层布局发生变化，回退到完整局部合成。");
      }
    }
    overlay.visible = false;
    return overlay;
  } catch (error) {
    if (!overlay.removed) overlay.remove();
    recordWarning("foreground-layout", error);
    return null;
  }
}

async function exportForegroundPdf(overlay) {
  overlay.visible = true;
  try {
    return await overlay.exportAsync({
      format: "PDF",
      contentsOnly: true,
      useAbsoluteBounds: false,
      colorProfile: "DOCUMENT"
    });
  } finally {
    if (!overlay.removed) overlay.visible = false;
  }
}

function localClippedRegion(bounds, wrapperBounds) {
  const x1 = Math.max(wrapperBounds.x, bounds.x);
  const y1 = Math.max(wrapperBounds.y, bounds.y);
  const x2 = Math.min(wrapperBounds.x + wrapperBounds.width, bounds.x + bounds.width);
  const y2 = Math.min(wrapperBounds.y + wrapperBounds.height, bounds.y + bounds.height);
  if (x2 - x1 <= 0.1 || y2 - y1 <= 0.1) return null;
  return {
    x: x1 - wrapperBounds.x,
    y: y1 - wrapperBounds.y,
    width: x2 - x1,
    height: y2 - y1
  };
}

function dimensionRasterScaleFor(bounds) {
  const longestSide = Math.max(1, bounds.width, bounds.height);
  return Math.min(MAX_RASTER_SCALE, MAX_RASTER_DIMENSION / longestSide);
}

function rasterScaleFor(bounds) {
  const area = Math.max(1, bounds.width * bounds.height);
  const pixelBudgetScale = Math.sqrt(MAX_RASTER_PIXELS_PER_REGION / area);
  return Math.min(dimensionRasterScaleFor(bounds), pixelBudgetScale);
}

function rasterScaleForRegion(region) {
  return typeof region.rasterScale === "number"
    ? region.rasterScale
    : rasterScaleFor(region);
}

function regionArea(region) {
  return region.width * region.height;
}

function rasterPixelArea(region) {
  const scale = rasterScaleForRegion(region);
  return regionArea(region) * scale * scale;
}

function unionRegion(a, b) {
  const x1 = Math.min(a.x, b.x);
  const y1 = Math.min(a.y, b.y);
  const x2 = Math.max(a.x + a.width, b.x + b.width);
  const y2 = Math.max(a.y + a.height, b.y + b.height);
  return {
    x: x1,
    y: y1,
    width: x2 - x1,
    height: y2 - y1,
    rasterScale: Math.max(rasterScaleForRegion(a), rasterScaleForRegion(b)),
    batchRoot: a.batchRoot === b.batchRoot ? a.batchRoot : null
  };
}

function unionRegions(regions) {
  return regions.slice(1).reduce((merged, region) => unionRegion(merged, region), regions[0]);
}

function canBatchRegions(regions) {
  if (regions.length < 2) return false;
  const merged = unionRegions(regions);
  if (Math.max(merged.width, merged.height) * rasterScaleForRegion(merged) > MAX_RASTER_DIMENSION) return false;
  const sourceScale = Math.min.apply(null, regions.map((region) => rasterScaleForRegion(region)));
  if (rasterScaleForRegion(merged) + RASTER_SCALE_EPSILON < sourceScale) return false;

  const sourcePixels = regions.reduce((total, region) => total + rasterPixelArea(region), 0);
  const mergedPixels = rasterPixelArea(merged);
  if (mergedPixels > MAX_RASTER_BATCH_PIXELS) return false;
  // Do not promote a large lower-resolution region to 2x just to absorb a
  // small high-resolution neighbour. Keep both at their original quality.
  const promotedPixels = regions.reduce((total, region) => total +
    regionArea(region) * (merged.rasterScale * merged.rasterScale -
      rasterScaleForRegion(region) * rasterScaleForRegion(region)), 0);
  if (promotedPixels > 250000) return false;

  const wastedPixels = Math.max(0, mergedPixels - sourcePixels);
  return (
    wastedPixels <= MAX_RASTER_MERGE_WASTE_PIXELS &&
    wastedPixels <= sourcePixels * MAX_RASTER_MERGE_WASTE_RATIO
  );
}

function mergeRegionBatches(regions, allowSeparated) {
  const merged = regions.slice();
  while (true) {
    let best = null;
    for (let index = 0; index < merged.length; index += 1) {
      for (let candidateIndex = index + 1; candidateIndex < merged.length; candidateIndex += 1) {
        if (!allowSeparated && !intersects(merged[index], merged[candidateIndex])) continue;
        const pair = [merged[index], merged[candidateIndex]];
        if (!canBatchRegions(pair)) continue;
        const combined = unionRegion(pair[0], pair[1]);
        const wastedPixels = Math.max(
          0,
          rasterPixelArea(combined) - rasterPixelArea(pair[0]) - rasterPixelArea(pair[1])
        );
        if (!best || wastedPixels < best.wastedPixels) {
          best = { index, candidateIndex, combined, wastedPixels };
        }
      }
    }
    if (!best) break;
    merged[best.index] = best.combined;
    merged.splice(best.candidateIndex, 1);
  }
  return merged;
}

function removeContainedRegions(regions) {
  return regions.filter((region, index) => {
    return !regions.some((candidate, candidateIndex) => {
      if (candidateIndex === index) return false;
      const contains =
        candidate.x <= region.x &&
        candidate.y <= region.y &&
        candidate.x + candidate.width >= region.x + region.width &&
        candidate.y + candidate.height >= region.y + region.height;
      if (!contains) return false;

      const candidateArea = candidate.width * candidate.height;
      const regionArea = region.width * region.height;
      return candidateArea > regionArea || candidateIndex < index;
    });
  });
}

function rasterBatchRoot(hit, wrapper, wrapperBounds, region, analysis) {
  const requiredScale = rasterScaleForRegion(region);
  let root = hit.node;
  let parent = hit.node.parent;
  while (parent && parent !== wrapper) {
    const cached = analysis && analysis.entryByNode.get(parent);
    const parentRegion = localClippedRegion(cached ? cached.visualBounds : nodeBoundsInWrapper(parent, wrapperBounds), wrapperBounds);
    if (
      parentRegion &&
      dimensionRasterScaleFor(parentRegion) + RASTER_SCALE_EPSILON >= requiredScale &&
      regionArea(parentRegion) * requiredScale * requiredScale <= MAX_RASTER_BATCH_PIXELS
    ) {
      root = parent;
    }
    parent = parent.parent;
  }
  return root;
}

function plannedEffectRegions(analysis) {
  const initial = analysis.hits
    .map((hit) => {
      const region = localClippedRegion(hit.bounds, analysis.wrapperBounds);
      if (!region) return null;
      region.rasterScale = rasterScaleFor(region);
      region.batchRoot = rasterBatchRoot(
        hit,
        analysis.wrapper,
        analysis.wrapperBounds,
        region,
        analysis
      );
      return region;
    })
    .filter((region) => region !== null);

  const distinct = removeContainedRegions(initial);
  const groups = new Map();
  for (let index = 0; index < distinct.length; index += 1) {
    const region = distinct[index];
    const group = groups.get(region.batchRoot) || [];
    group.push(region);
    groups.set(region.batchRoot, group);
  }

  const grouped = [];
  for (const regions of groups.values()) {
    if (canBatchRegions(regions)) {
      grouped.push(unionRegions(regions));
    } else {
      grouped.push.apply(grouped, mergeRegionBatches(regions, true));
    }
  }

  // Different component roots may still overlap on canvas. Combining those
  // crops avoids duplicate renders without rasterizing any additional gap.
  return mergeRegionBatches(grouped, false);
}

function plannedSnapshotBatches(regions) {
  // Capture nearby tiny patches together, but do NOT enlarge the PDF patch
  // union. Gaps retain exactly the same native text/vector treatment.
  const batches = regions.map((region) => ({ region, clips: [region] }));
  for (let i = 0; i < batches.length; i++) {
    if (rasterPixelArea(batches[i].region) > 65536) continue;
    for (let j = i + 1; j < batches.length; j++) {
      const a = batches[i].region;
      const b = batches[j].region;
      if (rasterPixelArea(b) > 65536) continue;
      const scale = rasterScaleForRegion(a);
      if (Math.abs(scale - rasterScaleForRegion(b)) > RASTER_SCALE_EPSILON) continue;
      // Preserve the original pixel grid, including fractional source origins.
      if ([b.x - a.x, b.y - a.y].some((delta) => Math.abs(delta * scale - Math.round(delta * scale)) > 0.0001)) continue;
      const region = unionRegion(a, b);
      if (rasterPixelArea(region) > 131072 ||
          Math.max(region.width, region.height) * scale > MAX_RASTER_DIMENSION) continue;
      batches[i] = { region, clips: batches[i].clips.concat(batches[j].clips) };
      batches.splice(j--, 1);
    }
  }
  return batches;
}

async function captureEffectRegion(wrapperBounds, region, rasterScale, createdNodes, index) {
  const slice = figma.createSlice();
  createdNodes.push(slice);
  slice.name = `_PDF Effect Snapshot ${index + 1}`;
  slice.resize(region.width, region.height);
  slice.x = wrapperBounds.x + region.x;
  slice.y = wrapperBounds.y + region.y;

  try {
    const pngBytes = await slice.exportAsync({
      format: "PNG",
      contentsOnly: false,
      useAbsoluteBounds: false,
      constraint: { type: "SCALE", value: rasterScale },
      colorProfile: "DOCUMENT"
    });
    return { region, pngBytes };
  } finally {
    if (!slice.removed) slice.remove();
  }
}

async function captureEffectSnapshots(wrapperBounds, regions, createdNodes) {
  if (regions.length === 0) {
    return [];
  }

  // Figma serializes much of its renderer internally. A small worker pool keeps
  // the pipeline busy without queueing dozens of large canvas renders at once.
  const batches = plannedSnapshotBatches(regions);
  const outcomes = new Array(batches.length);
  let nextIndex = 0;
  let completed = 0;
  let failed = false;
  const largest = Math.max(...batches.map((batch) => rasterPixelArea(batch.region)));
  const workerCount = Math.min(MAX_PARALLEL_RASTER_EXPORTS, batches.length,
    Math.max(1, Math.floor(MAX_PARALLEL_RASTER_PIXELS / Math.max(1, largest))));
  if (activeJob) activeJob.raster = {
    patches: regions.length, captures: batches.length, workers: workerCount,
    pixels: batches.reduce((sum, batch) => sum + rasterPixelArea(batch.region), 0)
  };
  reportStage("snapshots", { completed, count: batches.length });
  const worker = async () => {
    while (!failed && nextIndex < batches.length) {
      const index = nextIndex;
      nextIndex += 1;
      const { region, clips } = batches[index];
      const rasterScale = rasterScaleForRegion(region);
      const started = Date.now();
      try {
        const snapshot = await captureEffectRegion(
          wrapperBounds,
          region,
          rasterScale,
          createdNodes,
          index
        );
        snapshot.clips = clips;
        outcomes[index] = { snapshot, error: null };
        completed++;
        reportStage("snapshots", { completed, count: batches.length });
      } catch (error) {
        outcomes[index] = { snapshot: null, error };
        failed = true;
      } finally {
        if (activeJob) activeJob.timings.push({ stage: "snapshot", index,
          pixels: rasterPixelArea(region), ms: Date.now() - started });
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  const failure = outcomes.find((outcome) => outcome && outcome.error);
  if (failure) throw failure.error;
  return outcomes.map((outcome) => outcome.snapshot);
}

function neutralizeEffectHits(hits) {
  let neutralized = 0;
  for (let index = 0; index < hits.length; index += 1) {
    const hit = hits[index];
    try {
      // Never hide the container: its unaffected/overflowing children still
      // belong in the native PDF outside the raster patches.
      const effects = hit.node.effects;
      const risky = riskyEffects({ effects });
      hit.node.effects = effects.filter((effect) => risky.indexOf(effect) === -1);
      neutralized += 1;
    } catch (error) {
      throw new Error(`无法安全固化图层“${hit.node.name}”，已停止导出以避免内容缺失。`);
    }
  }
  return neutralized;
}


async function exportWrapperToPdf(wrapper, createdNodes) {
  if (activeJob) activeJob.timings.push({ stage: "copy", ms: Date.now() - activeJob.startedAt });
  const analysis = await timedStage("analyze", () => analyzeEffectLayers(wrapper));
  const hits = analysis.hits;
  const regions = await timedStage("plan", () => hits.length > 0 ? plannedEffectRegions(analysis) : []);
  let foregroundCandidates = await timedStage("foreground-plan", () =>
    filterWritableForegroundCandidates(foregroundCandidatesForRegions(analysis, regions)));
  const foregroundOverlay = await timedStage("foreground-copy", () =>
    createForegroundOverlay(wrapper, foregroundCandidates, createdNodes));
  let foregroundPdfBytes = null;
  if (!foregroundOverlay) foregroundCandidates = [];

  // Validate the foreground BEFORE any PNG rendering. A failure now falls back
  // to one complete snapshot pass, instead of rendering the entire batch twice.
  if (foregroundOverlay) {
    try {
      foregroundPdfBytes = await timedStage("foreground-export", () => exportForegroundPdf(foregroundOverlay));
    } catch (error) {
      recordWarning("foreground-export", error);
      foregroundCandidates = [];
    } finally {
      if (!foregroundOverlay.removed) foregroundOverlay.remove();
    }
  }
  let snapshots = [];
  if (regions.length > 0) {
    const foregroundStates = captureForegroundOpacity(foregroundCandidates);
    setForegroundOpacity(foregroundCandidates, 0);
    try {
      snapshots = await timedStage("snapshots", () =>
        captureEffectSnapshots(analysis.wrapperBounds, regions, createdNodes));
    } finally {
      restoreForegroundOpacity(foregroundStates);
    }
    await timedStage("neutralize", () => neutralizeEffectHits(hits));
  }
  const nativePdfBytes = await timedStage("native-export", () => wrapper.exportAsync({
    format: "PDF", contentsOnly: true, useAbsoluteBounds: false, colorProfile: "DOCUMENT"
  }));
  const plainRegion = (region) => ({
    x: region.x, y: region.y, width: region.width, height: region.height
  });
  return {
    nativePdfBytes, foregroundPdfBytes, width: wrapper.width, height: wrapper.height,
    snapshots: snapshots.map((snapshot) => ({
      region: plainRegion(snapshot.region),
      clips: snapshot.clips.map(plainRegion), pngBytes: snapshot.pngBytes
    })),
    stabilizedEffects: hits.length,
    stabilizedTiles: snapshots.length,
    stabilizedForeground: foregroundPdfBytes ? foregroundCandidates.length : 0
  };
}

function removeIfOrphaned(node, expectedParent) {
  if (!node || node.removed) return;
  if (node.parent !== expectedParent) node.remove();
}

async function exportFrameToPdf(node, color) {
  const wrapper = createExportFrame(node.width, node.height, color, node.name);
  const createdNodes = [];
  try {
    const clone = node.clone();
    createdNodes.push(clone);
    wrapper.appendChild(clone);
    clone.relativeTransform = [[1, 0, 0], [0, 1, 0]];
    return await exportWrapperToPdf(wrapper, createdNodes);
  } finally {
    for (let index = 0; index < createdNodes.length; index += 1) {
      removeIfOrphaned(createdNodes[index], wrapper);
    }
    if (!wrapper.removed) wrapper.remove();
  }
}

async function exportSliceToPdf(node, color) {
  const bounds = node.absoluteBoundingBox;
  if (!bounds) throw new Error("无法读取切片范围，请确认切片位于当前页面中。");

  const sourceNodes = figma.currentPage.children.filter((child) => {
    if (child.type === "SLICE" || child.visible === false) return false;
    const childBounds = renderBoundsOrBoundingBox(child);
    return childBounds ? intersects(bounds, childBounds) : false;
  });

  const wrapper = createExportFrame(bounds.width, bounds.height, color, node.name);
  const createdNodes = [];
  try {
    for (let index = 0; index < sourceNodes.length; index += 1) {
      const source = sourceNodes[index];
      if (source.type === "SECTION") {
        await appendSectionVisual(source, wrapper, bounds, createdNodes);
        continue;
      }

      const transform = source.absoluteTransform;
      const clone = source.clone();
      createdNodes.push(clone);
      wrapper.appendChild(clone);
      clone.relativeTransform = transformWithinBounds(transform, bounds);
    }
    return await exportWrapperToPdf(wrapper, createdNodes);
  } finally {
    for (let index = 0; index < createdNodes.length; index += 1) {
      removeIfOrphaned(createdNodes[index], wrapper);
    }
    if (!wrapper.removed) wrapper.remove();
  }
}

async function exportSectionToPdf(node, color) {
  if (node.sectionContentsHidden) {
    throw new Error("所选 Section 的内容已隐藏，请先在 Figma 中显示区域内容后再导出。");
  }

  const bounds = node.absoluteBoundingBox;
  if (!bounds) throw new Error("无法读取 Section 范围，请确认区域位于当前页面中。");

  const wrapper = createExportFrame(bounds.width, bounds.height, color, node.name);
  const createdNodes = [];
  try {
    await appendSectionVisual(node, wrapper, bounds, createdNodes);
    return await exportWrapperToPdf(wrapper, createdNodes);
  } finally {
    for (let index = 0; index < createdNodes.length; index += 1) {
      removeIfOrphaned(createdNodes[index], wrapper);
    }
    if (!wrapper.removed) wrapper.remove();
  }
}

figma.on("selectionchange", sendSelection);
sendSelection();

figma.ui.onmessage = async (message) => {
  if (message.type === "resize-ui") {
    if (Number.isFinite(message.height)) figma.ui.resize(360, Math.max(360, Math.min(900, Math.ceil(message.height))));
    return;
  }
  if (message.type === "compose-complete" || message.type === "compose-error") {
    if (!pendingComposition || message.jobId !== pendingComposition.jobId) return;
    const pending = pendingComposition;
    pendingComposition = null;
    clearTimeout(pending.timeout);
    if (message.type === "compose-error") pending.reject(new Error(message.message || "PDF 合成失败"));
    else pending.resolve();
    return;
  }
  if (message.type === "cancel") {
    if (pendingComposition) {
      clearTimeout(pendingComposition.timeout);
      pendingComposition.reject(new Error("导出已取消"));
      pendingComposition = null;
    }
    figma.closePlugin();
    return;
  }

  if (message.type !== "export" || exportRunning) return;

  const selectedIds = Array.isArray(message.nodeIds) ? message.nodeIds : [];
  const nodes = figma.currentPage.selection.filter(
    (node) => SUPPORTED_TYPES.indexOf(node.type) !== -1 && selectedIds.indexOf(node.id) !== -1
  );

  if (nodes.length === 0) {
    figma.ui.postMessage({ type: "export-error", message: "请先选择至少一个切片、画框或区域。" });
    return;
  }

  exportRunning = true;
  const requestId = message.requestId || `export-${++requestCounter}`;
  const backgroundColor = parseHexColor(message.backgroundColor);
  figma.ui.postMessage({ type: "export-start", count: nodes.length, requestId });

  try {
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index];
      activeJob = { requestId, jobId: `${requestId}:${index}`, index, total: nodes.length,
        name: node.name || `figma-export-${index + 1}`, startedAt: Date.now(), timings: [], warnings: [] };
      reportStage("copy");
      let result = node.type === "SLICE"
        ? await exportSliceToPdf(node, backgroundColor)
        : node.type === "SECTION"
          ? await exportSectionToPdf(node, backgroundColor)
          : await exportFrameToPdf(node, backgroundColor);

      // Temporary canvas nodes have already been cleaned up. Only plain data
      // crosses into the browser runtime; no pdf-lib code runs in this sandbox.
      result.compression = ["fidelity", "balanced", "light"].includes(message.compression) ? message.compression : "fidelity";
      const completion = finishInUI(result);
      result = null; // Release sandbox-side byte arrays while the UI owns the job.
      await completion;
    }
    figma.ui.postMessage({ type: "export-complete", requestId, total: nodes.length });
  } catch (error) {
    const detail = error && error.message ? error.message : String(error);
    figma.ui.postMessage({ type: "export-error", requestId, message: `PDF 导出失败：${detail}`,
      timings: activeJob && activeJob.timings, warnings: activeJob && activeJob.warnings });
  } finally {
    activeJob = null;
    exportRunning = false;
  }
};
