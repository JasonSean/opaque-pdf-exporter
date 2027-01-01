const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { PDFDict, PDFDocument, PDFName, StandardFonts } = require("pdf-lib");
const { composeHybridPdf } = require("./hybrid-test-api.cjs");

const pluginCode = fs.readFileSync(path.join(__dirname, "..", "dist", "code.js"), "utf8");
const uiHtml = fs.readFileSync(path.join(__dirname, "..", "ui.html"), "utf8");
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
const MOCK_PNG_BYTES = Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z0x8AAAAASUVORK5CYII=",
  "base64"
));

async function createNativePdf(width, height) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([Math.max(1, width), Math.max(1, height)]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText("Searchable native text", {
    x: 10,
    y: Math.max(10, height - 24),
    size: 12,
    font
  });
  return pdf.save({ useObjectStreams: false });
}

async function pageImageReferenceCount(pdfBytes) {
  const pdf = await PDFDocument.load(pdfBytes);
  const page = pdf.getPages()[0];
  const resources = page.node.Resources();
  const xObjects = resources.lookupMaybe(PDFName.of("XObject"), PDFDict);
  if (!xObjects) return 0;

  const imageReferences = new Set();
  for (const [, reference] of xObjects.entries()) {
    const object = pdf.context.lookup(reference);
    const subtype = object && object.dict && object.dict.get(PDFName.of("Subtype"));
    if (subtype && subtype.toString() === "/Image") imageReferences.add(reference.toString());
  }
  return imageReferences.size;
}

async function pageFormReferenceCount(pdfBytes) {
  const pdf = await PDFDocument.load(pdfBytes);
  const page = pdf.getPages()[0];
  const resources = page.node.Resources();
  const xObjects = resources.lookupMaybe(PDFName.of("XObject"), PDFDict);
  if (!xObjects) return 0;

  let count = 0;
  for (const [, reference] of xObjects.entries()) {
    const object = pdf.context.lookup(reference);
    const subtype = object && object.dict && object.dict.get(PDFName.of("Subtype"));
    if (subtype && subtype.toString() === "/Form") count += 1;
  }
  return count;
}

function basePdfSnapshot(environment) {
  return environment.pdfSnapshots.find((snapshot) => !snapshot.nodeName.startsWith("_PDF Foreground -"));
}

function foregroundPdfSnapshot(environment) {
  return environment.pdfSnapshots.find((snapshot) => snapshot.nodeName.startsWith("_PDF Foreground -"));
}

function findSnapshotNode(snapshot, name) {
  if (snapshot.name === name) return snapshot;
  for (const child of snapshot.children || []) {
    const found = findSnapshotNode(child, name);
    if (found) return found;
  }
}

function effectiveRasterPixels(exportedImage) {
  return exportedImage.width * exportedImage.height * exportedImage.scale * exportedImage.scale;
}

function expectedRasterScale(width, height) {
  return Math.min(
    2,
    4000 / Math.max(1, width, height),
    Math.sqrt(2000000 / Math.max(1, width * height))
  );
}

function createEnvironment(selection, pageNodes = [], options = {}) {
  const environmentOptions = options;
  let nextId = 1;
  let currentPage = null;
  const messages = [];
  const pdfSnapshots = [];
  const pngExports = [];
  const imageReadiness = { sizeChecks: 0, byteChecks: 0 };
  const cloneCalls = { count: 0 };
  const imageResources = { count: 0 };

  function multiplyTransforms(a, b) {
    return [
      [
        a[0][0] * b[0][0] + a[0][1] * b[1][0],
        a[0][0] * b[0][1] + a[0][1] * b[1][1],
        a[0][0] * b[0][2] + a[0][1] * b[1][2] + a[0][2]
      ],
      [
        a[1][0] * b[0][0] + a[1][1] * b[1][0],
        a[1][0] * b[0][1] + a[1][1] * b[1][1],
        a[1][0] * b[0][2] + a[1][1] * b[1][2] + a[1][2]
      ]
    ];
  }

  function invertTransform(transform) {
    const a = transform[0][0];
    const c = transform[0][1];
    const e = transform[0][2];
    const b = transform[1][0];
    const d = transform[1][1];
    const f = transform[1][2];
    const determinant = a * d - b * c;
    return [
      [d / determinant, -c / determinant, (c * f - d * e) / determinant],
      [-b / determinant, a / determinant, (b * e - a * f) / determinant]
    ];
  }

  class MockNode {
    get effects() {
      return JSON.parse(JSON.stringify(this._effects || []));
    }

    set effects(value) {
      this._effects = JSON.parse(JSON.stringify(value));
    }

    constructor(type, properties = {}) {
      this.id = properties.id || `mock:${nextId++}`;
      this.type = type;
      this.name = properties.name || type;
      this.width = properties.width || 1;
      this.height = properties.height || 1;
      this._x = properties.x || 0;
      this._y = properties.y || 0;
      this.visible = properties.visible !== false;
      this.removed = false;
      this.parent = null;
      this.children = [];
      this.fills = properties.fills || [];
      this.fillStyleId = properties.fillStyleId || "";
      this.fillStyleRestorations = 0;
      this.strokes = properties.strokes || [];
      this.effects = properties.effects || [];
      this.blendMode = properties.blendMode || "NORMAL";
      this.opacity = properties.opacity === undefined ? 1 : properties.opacity;
      this.layoutMode = properties.layoutMode || "NONE";
      this.itemReverseZIndex = properties.itemReverseZIndex || false;
      this._staleAbsoluteBoundingBox = properties.staleAbsoluteBoundingBox || null;
      this._staleAbsoluteRenderBounds = properties.staleAbsoluteRenderBounds || null;
      this._relativeTransform = (properties.relativeTransform || properties.absoluteTransform || [
        [1, 0, this._x],
        [0, 1, this._y]
      ]).map(row => row.slice());
      this._x = this._relativeTransform[0][2];
      this._y = this._relativeTransform[1][2];
      this.sectionContentsHidden = properties.sectionContentsHidden || false;
      this.failPdfExport = properties.failPdfExport || false;
      this.clipsContent = properties.clipsContent || false;
      this.cornerRadius = properties.cornerRadius || 0;
      this.locked = false;
      this.isMask = properties.isMask || false;
      this.maskType = properties.maskType || "ALPHA";

      for (const child of properties.children || []) this.appendChild(child);
    }

    get x() {
      return this._x;
    }

    set x(value) {
      this._x = value;
      if (this._relativeTransform) this._relativeTransform[0][2] = value;
    }

    get y() {
      return this._y;
    }

    set y(value) {
      this._y = value;
      if (this._relativeTransform) this._relativeTransform[1][2] = value;
    }

    get relativeTransform() {
      return this._relativeTransform;
    }

    set relativeTransform(value) {
      this._relativeTransform = value;
      this._x = value[0][2];
      this._y = value[1][2];
    }

    get absoluteTransform() {
      if (!this.parent || this.parent.type === "PAGE") return this.relativeTransform;
      return multiplyTransforms(this.parent.absoluteTransform, this.relativeTransform);
    }

    get absoluteBoundingBox() {
      if (this._staleAbsoluteBoundingBox) return this._staleAbsoluteBoundingBox;
      const transform = this.absoluteTransform;
      const points = [
        [0, 0],
        [this.width, 0],
        [0, this.height],
        [this.width, this.height]
      ].map((point) => ({
        x: transform[0][0] * point[0] + transform[0][1] * point[1] + transform[0][2],
        y: transform[1][0] * point[0] + transform[1][1] * point[1] + transform[1][2]
      }));
      const xs = points.map((point) => point.x);
      const ys = points.map((point) => point.y);
      return {
        x: Math.min(...xs),
        y: Math.min(...ys),
        width: Math.max(...xs) - Math.min(...xs),
        height: Math.max(...ys) - Math.min(...ys)
      };
    }

    get absoluteRenderBounds() {
      return this._staleAbsoluteRenderBounds || this.absoluteBoundingBox;
    }

    resize(width, height) {
      this.width = width;
      this.height = height;
    }

    appendChild(child) {
      if (child.parent) {
        const previousIndex = child.parent.children.indexOf(child);
        if (previousIndex !== -1) child.parent.children.splice(previousIndex, 1);
      }
      child.parent = this;
      this.children.push(child);
    }

    insertChild(index, child) {
      if (child.parent) {
        const previousIndex = child.parent.children.indexOf(child);
        if (previousIndex !== -1) child.parent.children.splice(previousIndex, 1);
      }
      child.parent = this;
      this.children.splice(index, 0, child);
    }

    clone() {
      cloneCalls.count += 1;
      const clone = new MockNode(this.type, {
        name: this.name,
        width: this.width,
        height: this.height,
        visible: this.visible,
        fills: this.fills,
        fillStyleId: this.fillStyleId,
        strokes: this.strokes,
        effects: this.effects,
        blendMode: this.blendMode,
        opacity: this.opacity,
        layoutMode: this.layoutMode,
        itemReverseZIndex: this.itemReverseZIndex,
        staleAbsoluteBoundingBox: this._staleAbsoluteBoundingBox,
        staleAbsoluteRenderBounds: this._staleAbsoluteRenderBounds,
        relativeTransform: this.relativeTransform,
        absoluteTransform: this.absoluteTransform,
        absoluteBoundingBox: this.absoluteBoundingBox,
        absoluteRenderBounds: this.absoluteRenderBounds,
        sectionContentsHidden: this.sectionContentsHidden,
        failPdfExport: this.failPdfExport,
        isMask: this.isMask,
        maskType: this.maskType,
        clipsContent: this.clipsContent,
        cornerRadius: this.cornerRadius,
        children: this.children.map((child) => child.cloneDetached())
      });
      currentPage.appendChild(clone);
      return clone;
    }

    cloneDetached() {
      return new MockNode(this.type, {
        name: this.name,
        width: this.width,
        height: this.height,
        visible: this.visible,
        fills: this.fills,
        fillStyleId: this.fillStyleId,
        strokes: this.strokes,
        effects: this.effects,
        blendMode: this.blendMode,
        opacity: this.opacity,
        layoutMode: this.layoutMode,
        itemReverseZIndex: this.itemReverseZIndex,
        staleAbsoluteBoundingBox: this._staleAbsoluteBoundingBox,
        staleAbsoluteRenderBounds: this._staleAbsoluteRenderBounds,
        relativeTransform: this.relativeTransform,
        absoluteTransform: this.absoluteTransform,
        absoluteBoundingBox: this.absoluteBoundingBox,
        absoluteRenderBounds: this.absoluteRenderBounds,
        sectionContentsHidden: this.sectionContentsHidden,
        failPdfExport: this.failPdfExport,
        isMask: this.isMask,
        maskType: this.maskType,
        clipsContent: this.clipsContent,
        cornerRadius: this.cornerRadius,
        children: this.children.map((child) => child.cloneDetached())
      });
    }

    findAll(predicate) {
      const matches = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (predicate(child)) matches.push(child);
          visit(child);
        }
      };
      visit(this);
      return matches;
    }

    async setFillsAsync(fills) {
      this.fills = fills;
      this.fillStyleId = "";
    }

    async setFillStyleIdAsync(fillStyleId) {
      this.fillStyleId = fillStyleId;
      this.fillStyleRestorations += 1;
    }

    async exportAsync(options) {
      const summarize = (child) => ({
        name: child.name,
        type: child.type,
        fills: child.fills,
        effects: child.effects,
        opacity: child.opacity,
        visible: child.visible,
        isMask: child.isMask,
        clipsContent: child.clipsContent,
        cornerRadius: child.cornerRadius,
        transform: child.relativeTransform,
        tileCount: child.children.length,
        children: child.children
          .filter((descendant) => descendant.visible !== false)
          .map(summarize)
      });
      if (options.format === "PDF") {
        if (options && this.name.startsWith("_PDF Foreground -") && environmentOptions.failForegroundPdf) {
          throw new Error("Mock foreground export failure");
        }
        if (this.failPdfExport) throw new Error("Mock PDF export failure");
        const snapshot = {
          nodeName: this.name,
          nodeType: this.type,
          wrapperFill: this.fills,
          x: this.x,
          y: this.y,
          children: this.children
            .filter((child) => child.visible !== false)
            .map(summarize)
        };
        pdfSnapshots.push(JSON.parse(JSON.stringify(snapshot)));
      }
      if (options.format === "PNG") {
        pngExports.push({
          x: this.x,
          y: this.y,
          width: this.width,
          height: this.height,
          scale: options.constraint.value,
          contentsOnly: options.contentsOnly,
          scene: currentPage.children
            .filter((node) => node.visible !== false && node.type !== "SLICE" &&
              node.x < this.x + this.width && node.x + node.width > this.x &&
              node.y < this.y + this.height && node.y + node.height > this.y)
            .map(summarize)
        });
        return environmentOptions.pngBytes || MOCK_PNG_BYTES;
      }
      return createNativePdf(this.width, this.height);
    }

    remove() {
      if (this.removed) return;
      if (this.parent) {
        const index = this.parent.children.indexOf(this);
        if (index !== -1) this.parent.children.splice(index, 1);
      }
      const markRemoved = (node) => {
        node.removed = true;
        for (const child of node.children) markRemoved(child);
      };
      markRemoved(this);
      this.parent = null;
    }
  }

  const materialize = (source, parentAbsoluteTransform = null) => {
    const relativeTransform = parentAbsoluteTransform
      ? multiplyTransforms(invertTransform(parentAbsoluteTransform), source.absoluteTransform)
      : source.relativeTransform;
    return new MockNode(source.type, {
      id: source.id,
      name: source.name,
      width: source.width,
      height: source.height,
      visible: source.visible,
      fills: source.fills,
      fillStyleId: source.fillStyleId,
      strokes: source.strokes,
      effects: source.effects,
      blendMode: source.blendMode,
      opacity: source.opacity,
      layoutMode: source.layoutMode,
      itemReverseZIndex: source.itemReverseZIndex,
      staleAbsoluteBoundingBox: source.staleAbsoluteBoundingBox,
      staleAbsoluteRenderBounds: source.staleAbsoluteRenderBounds,
      relativeTransform,
      sectionContentsHidden: source.sectionContentsHidden,
      failPdfExport: source.failPdfExport,
      isMask: source.isMask,
      clipsContent: source.clipsContent,
      cornerRadius: source.cornerRadius,
      children: source.children.map((child) => materialize(child, source.absoluteTransform))
    });
  };

  currentPage = new MockNode("PAGE", { name: "Page" });
  const selectedNode = materialize(selection);
  const materializedPageNodes = pageNodes.map(materialize);
  currentPage.selection = [selectedNode];
  currentPage.appendChild(selectedNode);
  for (const node of materializedPageNodes) currentPage.appendChild(node);

  const figma = {
    currentPage,
    viewport: { center: { x: 0, y: 0 } },
    ui: {
      postMessage(message) {
        messages.push(message);
        if (message.type === "export-prepared" && !environmentOptions.holdComposition) {
          const payload = message.payload;
          // Simulate the UI acknowledgement, not PDF code inside Figma's VM.
          Promise.resolve().then(async () => {
            try {
              const bytes = await composeHybridPdf(payload.nativePdfBytes, payload,
                payload.foregroundPdfBytes, payload);
              messages.push({ type: "export-pdf", ...payload, bytes });
              await figma.ui.onmessage({ type: "compose-complete", jobId: message.jobId });
            } catch (error) {
              await figma.ui.onmessage({ type: "compose-error", jobId: message.jobId, message: error.message });
            }
          });
        }
      },
      onmessage: null
    },
    showUI() {},
    on() {},
    closePlugin() {},
    createFrame() {
      const node = new MockNode("FRAME", {
        failPdfExport: options.failCreatedFramePdfExport || false
      });
      currentPage.appendChild(node);
      return node;
    },
    createRectangle() {
      const node = new MockNode("RECTANGLE");
      currentPage.appendChild(node);
      return node;
    },
    createSlice() {
      const node = new MockNode("SLICE");
      currentPage.appendChild(node);
      return node;
    },
    createImage(bytes) {
      imageResources.count += 1;
      const rasterExport = pngExports[pngExports.length - 1];
      return {
        hash: `image:${nextId++}`,
        async getSizeAsync() {
          imageReadiness.sizeChecks += 1;
          return {
            width: Math.round(rasterExport.width * rasterExport.scale),
            height: Math.round(rasterExport.height * rasterExport.scale)
          };
        },
        async getBytesAsync() {
          imageReadiness.byteChecks += 1;
          return bytes;
        }
      };
    },
    union(nodes, parent) {
      const absoluteTransforms = nodes.map((node) => node.absoluteTransform);
      const bounds = nodes.map((node) => node.absoluteBoundingBox);
      const x = Math.min(...bounds.map((bound) => bound.x));
      const y = Math.min(...bounds.map((bound) => bound.y));
      const x2 = Math.max(...bounds.map((bound) => bound.x + bound.width));
      const y2 = Math.max(...bounds.map((bound) => bound.y + bound.height));
      const operation = new MockNode("BOOLEAN_OPERATION", {
        width: x2 - x,
        height: y2 - y,
        relativeTransform: multiplyTransforms(invertTransform(parent.absoluteTransform), [[1, 0, x], [0, 1, y]])
      });
      parent.appendChild(operation);
      nodes.forEach((node, index) => {
        operation.appendChild(node);
        node.relativeTransform = multiplyTransforms(invertTransform(operation.absoluteTransform), absoluteTransforms[index]);
      });
      return operation;
    },
    group(nodes, parent) {
      const absoluteTransforms = nodes.map((node) => node.absoluteTransform);
      const bounds = nodes.map((node) => node.absoluteBoundingBox);
      const x = Math.min(...bounds.map((bound) => bound.x));
      const y = Math.min(...bounds.map((bound) => bound.y));
      const x2 = Math.max(...bounds.map((bound) => bound.x + bound.width));
      const y2 = Math.max(...bounds.map((bound) => bound.y + bound.height));
      const group = new MockNode("GROUP", {
        width: x2 - x,
        height: y2 - y,
        relativeTransform: multiplyTransforms(invertTransform(parent.absoluteTransform), [[1, 0, x], [0, 1, y]])
      });
      parent.appendChild(group);
      nodes.forEach((node, index) => {
        group.appendChild(node);
        node.relativeTransform = multiplyTransforms(invertTransform(group.absoluteTransform), absoluteTransforms[index]);
      });
      return group;
    }
  };

  vm.runInNewContext(pluginCode, {
    figma,
    __html__: "",
    ArrayBuffer,
    DataView,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    clearTimeout,
    setTimeout
  }, { filename: "dist/code.js" });
  return {
    figma,
    messages,
    pdfSnapshots,
    pngExports,
    imageReadiness,
    imageResources,
    cloneCalls,
    currentPage,
    selectedNode,
    materializedPageNodes
  };
}

async function testSectionExport() {
  const normalChild = createSourceNode("RECTANGLE", {
    name: "Content",
    width: 60,
    height: 30,
    absoluteTransform: [[1, 0, 140], [0, 1, 260]]
  });
  const nestedText = createSourceNode("TEXT", {
    name: "Nested text",
    width: 50,
    height: 20,
    absoluteTransform: [[1, 0, 310], [0, 1, 360]]
  });
  const nestedSection = createSourceNode("SECTION", {
    name: "Nested Section",
    width: 100,
    height: 80,
    fills: [{ type: "SOLID", color: { r: 222 / 255, g: 173 / 255, b: 238 / 255 } }],
    absoluteTransform: [[1, 0, 300], [0, 1, 350]],
    children: [nestedText]
  });
  const riskyFrame = createSourceNode("FRAME", {
    name: "Blurred panel",
    width: 4200,
    height: 100,
    effects: [{ type: "BACKGROUND_BLUR", visible: true }],
    absoluteTransform: [[1, 0, 500], [0, 1, 700]]
  });
  const section = createSourceNode("SECTION", {
    id: "126:6803",
    name: "Export Section",
    width: 5000,
    height: 1000,
    fills: [{ type: "SOLID", color: { r: 1, g: 0, b: 0 } }],
    absoluteTransform: [[1, 0, 100], [0, 1, 200]],
    absoluteBoundingBox: { x: 100, y: 200, width: 5000, height: 1000 },
    children: [normalChild, nestedSection, riskyFrame]
  });

  const environment = createEnvironment(section);
  const selectionMessage = environment.messages.find((message) => message.type === "selection-change");
  assert.equal(selectionMessage.supported[0].nodeType, "SECTION");

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.ok(exported, "Section should produce a PDF message");
  assert.equal(exported.stabilizedEffects, 1);
  assert.equal(exported.stabilizedTiles, 1);

  const snapshot = environment.pdfSnapshots[0];
  assert.deepEqual(snapshot.wrapperFill[0].color, { r: 1, g: 1, b: 1 });
  assert.deepEqual(snapshot.children[0].fills[0].color, { r: 1, g: 0, b: 0 });
  assert.deepEqual(snapshot.children[0].transform, [[1, 0, 0], [0, 1, 0]]);
  assert.deepEqual(snapshot.children[1].transform, [[1, 0, 40], [0, 1, 60]]);
  assert.equal(snapshot.children[2].name, "Nested text");
  assert.deepEqual(snapshot.children[2].transform, [[1, 0, 210], [0, 1, 160]]);
  assert.equal(snapshot.children[3].name, "Blurred panel");
  assert.equal(snapshot.children[3].tileCount, 0);
  assert.deepEqual(snapshot.children[3].effects, []);
  assert.equal(snapshot.children[3].opacity, 1);
  assert.deepEqual(snapshot.children[3].transform, [[1, 0, 400], [0, 1, 500]]);
  assert.equal(snapshot.children.length, 4);
  assert.equal(environment.pngExports.length, 1);
  assert.equal(environment.imageResources.count, 0);
  assert.equal(environment.imageReadiness.sizeChecks, 0);
  assert.equal(environment.imageReadiness.byteChecks, 0);
  assert.equal(environment.pngExports[0].width, 4204);
  assert.equal(environment.pngExports[0].height, 104);
  assert.ok(Math.abs(environment.pngExports[0].scale - 4000 / 4204) < 1e-9);
  assert.equal(environment.pngExports[0].contentsOnly, false);
  assert.ok(effectiveRasterPixels(environment.pngExports[0]) < 5000 * 1000 * 0.1);
  assert.equal(await pageImageReferenceCount(exported.bytes), 1);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testSliceStabilizesEffectsAndSkipsDefaultSectionBackground() {
  const sectionContent = createSourceNode("FRAME", {
    name: "Section content",
    width: 80,
    height: 40,
    effects: [{ type: "BACKGROUND_BLUR", visible: true }],
    absoluteTransform: [[1, 0, 150], [0, 1, 260]]
  });
  const sourceSection = createSourceNode("SECTION", {
    name: "Canvas organization Section",
    width: 750,
    height: 624,
    fills: [{ type: "SOLID", color: { r: 222 / 255, g: 173 / 255, b: 238 / 255 } }],
    absoluteTransform: [[1, 0, 120], [0, 1, 220]],
    absoluteBoundingBox: { x: 120, y: 220, width: 750, height: 624 },
    children: [sectionContent]
  });
  const slice = createSourceNode("SLICE", {
    id: "slice:666",
    name: "Slice 666",
    width: 500,
    height: 400,
    absoluteTransform: [[1, 0, 100], [0, 1, 200]],
    absoluteBoundingBox: { x: 100, y: 200, width: 500, height: 400 }
  });
  const environment = createEnvironment(slice, [sourceSection]);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.ok(exported, "Slice should produce a PDF message");
  assert.equal(exported.stabilizedEffects, 1);
  assert.equal(exported.stabilizedTiles, 1);

  const snapshot = environment.pdfSnapshots[0];
  assert.equal(snapshot.children.length, 1);
  assert.equal(snapshot.children[0].name, "Section content");
  assert.equal(snapshot.children[0].type, "FRAME");
  assert.equal(snapshot.children[0].tileCount, 0);
  assert.deepEqual(snapshot.children[0].effects, []);
  assert.equal(snapshot.children[0].opacity, 1);
  assert.deepEqual(snapshot.children[0].transform, [[1, 0, 50], [0, 1, 60]]);
  assert.equal(environment.pngExports.length, 1);
  assert.equal(environment.imageResources.count, 0);
  assert.equal(environment.imageReadiness.sizeChecks, 0);
  assert.equal(environment.imageReadiness.byteChecks, 0);
  assert.equal(environment.pngExports[0].width, 84);
  assert.equal(environment.pngExports[0].height, 44);
  assert.equal(environment.pngExports[0].scale, 2);
  assert.equal(environment.pngExports[0].contentsOnly, false);
  assert.ok(effectiveRasterPixels(environment.pngExports[0]) < 500 * 400 * 2 * 2 * 0.02);
  assert.equal(await pageImageReferenceCount(exported.bytes), 1);
  assert.deepEqual(environment.currentPage.children, [
    environment.selectedNode,
    environment.materializedPageNodes[0]
  ]);
}

async function testSliceKeepsNormalContentNative() {
  const normalFrame = createSourceNode("FRAME", {
    name: "Normal content",
    width: 200,
    height: 100,
    absoluteTransform: [[1, 0, 120], [0, 1, 230]]
  });
  const slice = createSourceNode("SLICE", {
    id: "slice:native",
    name: "Native Slice",
    width: 500,
    height: 400,
    absoluteTransform: [[1, 0, 100], [0, 1, 200]],
    absoluteBoundingBox: { x: 100, y: 200, width: 500, height: 400 }
  });
  const environment = createEnvironment(slice, [normalFrame]);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedEffects, 0);
  assert.equal(exported.stabilizedTiles, 0);
  assert.equal(environment.pngExports.length, 0);
  assert.equal(environment.pdfSnapshots[0].children[0].name, "Normal content");
  assert.deepEqual(environment.pdfSnapshots[0].children[0].transform, [[1, 0, 20], [0, 1, 30]]);
  assert.deepEqual(environment.currentPage.children, [
    environment.selectedNode,
    environment.materializedPageNodes[0]
  ]);
}

async function testTallSliceKeepsSmallEffectTileAtHighResolution() {
  const effect = createSourceNode("FRAME", {
    name: "Local glass on tall Slice",
    width: 750,
    height: 500,
    effects: [{ type: "GLASS", visible: true, radius: 24 }],
    absoluteTransform: [[1, 0, 300], [0, 1, 6000]]
  });
  const sourceFrame = createSourceNode("FRAME", {
    name: "Tall Slice source",
    width: 6999,
    height: 15656,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    children: [effect]
  });
  const slice = createSourceNode("SLICE", {
    id: "slice:tall-local-effect",
    name: "Tall Slice with local effect",
    width: 6999,
    height: 15656,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    absoluteBoundingBox: { x: 0, y: 0, width: 6999, height: 15656 }
  });
  const environment = createEnvironment(slice, [sourceFrame]);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#000000",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedEffects, 1);
  assert.equal(exported.stabilizedTiles, 1);
  assert.equal(environment.pngExports[0].width, 754);
  assert.equal(environment.pngExports[0].height, 504);
  assert.ok(Math.abs(environment.pngExports[0].scale - expectedRasterScale(754, 504)) < 1e-9);
  assert.ok(effectiveRasterPixels(environment.pngExports[0]) <= 2000000.1);
  assert.equal(Math.round(environment.pngExports[0].width * environment.pngExports[0].scale), 1508);
  assert.ok(environment.pngExports[0].width * environment.pngExports[0].scale <= 4000);
  assert.ok(environment.pngExports[0].height * environment.pngExports[0].scale <= 4000);
  assert.deepEqual(environment.currentPage.children, [
    environment.selectedNode,
    environment.materializedPageNodes[0]
  ]);
}

async function testLargeEffectRegionUsesAdaptiveScale() {
  const effect = createSourceNode("FRAME", {
    name: "Large glass region",
    width: 1600,
    height: 1200,
    effects: [{ type: "GLASS", visible: true, radius: 24 }],
    absoluteTransform: [[1, 0, 20], [0, 1, 20]]
  });
  const frame = createSourceNode("FRAME", {
    id: "frame:large-adaptive-effect",
    name: "Large adaptive effect page",
    width: 1800,
    height: 1400,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    absoluteBoundingBox: { x: 0, y: 0, width: 1800, height: 1400 },
    children: [effect]
  });
  const environment = createEnvironment(frame);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#000000",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedEffects, 1);
  assert.equal(exported.stabilizedTiles, 1);
  assert.equal(environment.pngExports.length, 1);
  assert.ok(environment.pngExports[0].scale < 1.1);
  assert.ok(effectiveRasterPixels(environment.pngExports[0]) <= 2000000.1);
  assert.equal(await pageImageReferenceCount(exported.bytes), 1);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testDefaultSectionBackgroundIsIgnored() {
  const content = createSourceNode("RECTANGLE", {
    name: "Root Section content",
    width: 40,
    height: 40,
    absoluteTransform: [[1, 0, 20], [0, 1, 30]]
  });
  const section = createSourceNode("SECTION", {
    id: "section:default-purple",
    name: "Default purple Section",
    width: 200,
    height: 160,
    fills: [{ type: "SOLID", color: { r: 222 / 255, g: 173 / 255, b: 238 / 255 } }],
    absoluteTransform: [[1, 0, 10], [0, 1, 10]],
    absoluteBoundingBox: { x: 10, y: 10, width: 200, height: 160 },
    children: [content]
  });
  const environment = createEnvironment(section);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const snapshot = environment.pdfSnapshots[0];
  assert.equal(snapshot.children.length, 1);
  assert.equal(snapshot.children[0].name, "Root Section content");
}

async function testBoundPurpleSectionBackgroundIsPreserved() {
  const content = createSourceNode("RECTANGLE", {
    name: "Bound Section content",
    width: 40,
    height: 40,
    absoluteTransform: [[1, 0, 20], [0, 1, 30]]
  });
  const boundPurpleFill = {
    type: "SOLID",
    color: { r: 222 / 255, g: 173 / 255, b: 238 / 255 },
    boundVariables: { color: { type: "VARIABLE_ALIAS", id: "VariableID:1:2" } }
  };
  const section = createSourceNode("SECTION", {
    id: "section:bound-purple",
    name: "Bound purple Section",
    width: 200,
    height: 160,
    fills: [boundPurpleFill],
    absoluteTransform: [[1, 0, 10], [0, 1, 10]],
    absoluteBoundingBox: { x: 10, y: 10, width: 200, height: 160 },
    children: [content]
  });
  const environment = createEnvironment(section);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const snapshot = environment.pdfSnapshots[0];
  assert.equal(snapshot.children[0].name, "Bound purple Section - Section Background");
  assert.deepEqual(snapshot.children[0].fills[0], boundPurpleFill);
  assert.equal(snapshot.children[1].name, "Bound Section content");
}

async function testFrameUsesNativePdfPath() {
  const originalFill = { type: "PATTERN", sourceNodeId: "pattern:source" };
  const content = createSourceNode("RECTANGLE", {
    id: "frame:content",
    name: "Original content",
    width: 200,
    height: 100,
    absoluteTransform: [[1, 0, 20], [0, 1, 30]]
  });
  const frame = createSourceNode("FRAME", {
    id: "frame:phone",
    name: "Phone frame",
    width: 750,
    height: 1624,
    fills: [originalFill],
    fillStyleId: "style:frame-fill",
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    absoluteBoundingBox: { x: 0, y: 0, width: 750, height: 1624 },
    children: [content]
  });
  const environment = createEnvironment(frame);
  const originalChildren = environment.selectedNode.children.slice();

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedEffects, 0);
  assert.equal(exported.stabilizedTiles, 0);
  assert.equal(environment.pngExports.length, 0);
  assert.equal(environment.pdfSnapshots[0].nodeName, "_PDF Export - Phone frame");
  assert.equal(environment.pdfSnapshots[0].nodeType, "FRAME");
  assert.deepEqual(environment.pdfSnapshots[0].wrapperFill[0], {
    type: "SOLID",
    color: { r: 1, g: 1, b: 1 },
    opacity: 1,
    blendMode: "NORMAL"
  });
  assert.equal(environment.pdfSnapshots[0].wrapperFill.length, 1);
  assert.equal(environment.pdfSnapshots[0].children[0].name, "Phone frame");
  assert.deepEqual(environment.pdfSnapshots[0].children[0].fills, [originalFill]);
  assert.equal(environment.pdfSnapshots[0].children[0].children[0].name, "Original content");
  assert.equal(environment.cloneCalls.count, 1);
  assert.equal(environment.imageReadiness.sizeChecks, 0);
  assert.equal(environment.imageReadiness.byteChecks, 0);
  assert.deepEqual(environment.selectedNode.fills, [originalFill]);
  assert.equal(environment.selectedNode.fillStyleId, "style:frame-fill");
  assert.equal(environment.selectedNode.fillStyleRestorations, 0);
  assert.deepEqual(environment.selectedNode.children, originalChildren);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testMissingBackgroundDefaultsToBlack() {
  const frame = createSourceNode("FRAME", {
    id: "frame:black-default",
    name: "Black default background",
    width: 320,
    height: 240,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    absoluteBoundingBox: { x: 0, y: 0, width: 320, height: 240 }
  });
  const environment = createEnvironment(frame);

  await environment.figma.ui.onmessage({
    type: "export",
    nodeIds: [environment.selectedNode.id]
  });

  assert.deepEqual(environment.pdfSnapshots[0].wrapperFill[0].color, { r: 0, g: 0, b: 0 });
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testFrameStabilizesBackgroundBlur() {
  const blurredPanel = createSourceNode("FRAME", {
    id: "frame:blurred-panel",
    name: "Rounded blur panel",
    width: 4200,
    height: 100,
    effects: [{ type: "BACKGROUND_BLUR", visible: true }],
    absoluteTransform: [[1, 0, 100], [0, 1, 200]],
    staleAbsoluteBoundingBox: { x: 5200, y: 3000, width: 4200, height: 100 },
    staleAbsoluteRenderBounds: { x: 5190, y: 2990, width: 4220, height: 120 }
  });
  const frame = createSourceNode("FRAME", {
    id: "frame:blurred-page",
    name: "Page with background blur",
    width: 5000,
    height: 1000,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    absoluteBoundingBox: { x: 0, y: 0, width: 5000, height: 1000 },
    children: [blurredPanel]
  });
  const environment = createEnvironment(frame);
  const originalChildren = environment.selectedNode.children.slice();

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedEffects, 1);
  assert.equal(exported.stabilizedTiles, 1);
  assert.equal(environment.pngExports.length, 1);
  assert.equal(environment.imageResources.count, 0);
  assert.equal(environment.imageReadiness.sizeChecks, 0);
  assert.equal(environment.imageReadiness.byteChecks, 0);
  assert.equal(environment.pngExports[0].width, 4204);
  assert.equal(environment.pngExports[0].height, 104);
  assert.ok(Math.abs(environment.pngExports[0].scale - 4000 / 4204) < 1e-9);
  assert.equal(environment.pngExports[0].contentsOnly, false);
  assert.ok(effectiveRasterPixels(environment.pngExports[0]) < 5000 * 1000 * 0.1);
  assert.equal(environment.pdfSnapshots[0].nodeName, "_PDF Export - Page with background blur");
  assert.equal(environment.pdfSnapshots[0].children[0].name, "Page with background blur");
  assert.equal(environment.pdfSnapshots[0].children[0].children[0].name, "Rounded blur panel");
  assert.deepEqual(environment.pdfSnapshots[0].children[0].children[0].effects, []);
  assert.equal(environment.pdfSnapshots[0].children[0].children[0].opacity, 1);
  assert.equal(environment.pdfSnapshots[0].children.length, 1);
  assert.equal(await pageImageReferenceCount(exported.bytes), 1);
  assert.deepEqual(environment.selectedNode.children, originalChildren);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testNearbyEffectRegionsShareRasterBatch() {
  const first = createSourceNode("FRAME", {
    name: "First repeated blur",
    width: 750,
    height: 640,
    effects: [{ type: "LAYER_BLUR", visible: true }],
    absoluteTransform: [[1, 0, 0], [0, 1, 0]]
  });
  const second = createSourceNode("FRAME", {
    name: "Second repeated blur",
    width: 750,
    height: 640,
    effects: [{ type: "LAYER_BLUR", visible: true }],
    absoluteTransform: [[1, 0, 900], [0, 1, 0]]
  });
  const gapText = createSourceNode("TEXT", {
    name: "Vector text between raster batches",
    width: 100,
    height: 24,
    absoluteTransform: [[1, 0, 775], [0, 1, 300]]
  });
  const frame = createSourceNode("FRAME", {
    id: "frame:repeated-effects",
    name: "Repeated effect regions",
    width: 1650,
    height: 640,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    absoluteBoundingBox: { x: 0, y: 0, width: 1650, height: 640 },
    children: [first, gapText, second]
  });
  const environment = createEnvironment(frame);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedEffects, 2);
  assert.equal(exported.stabilizedTiles, 1);
  assert.equal(exported.stabilizedForeground, 1);
  assert.equal(environment.pngExports.length, 1);
  assert.equal(environment.imageResources.count, 0);

  const baseSnapshot = basePdfSnapshot(environment);
  const nativeEffects = baseSnapshot.children[0].children;
  assert.equal(nativeEffects.length, 3);
  assert.deepEqual(nativeEffects.map((node) => node.name), [
    "First repeated blur",
    "Vector text between raster batches",
    "Second repeated blur"
  ]);
  assert.deepEqual(nativeEffects.map((node) => node.effects), [[], [], []]);
  assert.deepEqual(nativeEffects.map((node) => node.opacity), [1, 1, 1]);
  assert.equal(baseSnapshot.children.length, 1);
  assert.deepEqual(environment.pngExports.map((item) => [item.width, item.height, item.scale]), [
    [1650, 640, expectedRasterScale(752, 640)]
  ]);
  assert.equal(environment.pngExports[0].scale, expectedRasterScale(752, 640));
  assert.ok(effectiveRasterPixels(environment.pngExports[0]) <= 6000000.1);
  assert.ok(environment.pngExports.every((item) => item.contentsOnly === false));
  assert.equal(
    findSnapshotNode(foregroundPdfSnapshot(environment), "Vector text between raster batches").name,
    "Vector text between raster batches"
  );
  assert.equal(
    environment.pngExports[0].scene[0].children[0].children[1].opacity,
    0
  );
  assert.equal(await pageImageReferenceCount(exported.bytes), 1);
  assert.equal(await pageFormReferenceCount(exported.bytes), 1);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testOverlappingEffectRegionsShareSnapshot() {
  const first = createSourceNode("FRAME", {
    name: "First overlapping blur",
    width: 180,
    height: 100,
    effects: [{ type: "BACKGROUND_BLUR", visible: true, radius: 16 }],
    absoluteTransform: [[1, 0, 40], [0, 1, 50]]
  });
  const second = createSourceNode("FRAME", {
    name: "Second overlapping glass",
    width: 180,
    height: 100,
    effects: [{ type: "GLASS", visible: true, radius: 16 }],
    absoluteTransform: [[1, 0, 100], [0, 1, 50]]
  });
  const frame = createSourceNode("FRAME", {
    id: "frame:overlapping-snapshot",
    name: "Overlapping snapshot regions",
    width: 340,
    height: 220,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    absoluteBoundingBox: { x: 0, y: 0, width: 340, height: 220 },
    children: [first, second]
  });
  const environment = createEnvironment(frame);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedEffects, 2);
  assert.equal(exported.stabilizedTiles, 1);
  assert.deepEqual(
    [environment.pngExports[0].width, environment.pngExports[0].height, environment.pngExports[0].scale],
    [244, 104, 2]
  );
  assert.equal(await pageImageReferenceCount(exported.bytes), 1);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testContainedEffectRegionUsesOneSnapshot() {
  const inner = createSourceNode("FRAME", {
    name: "Inner blur",
    width: 100,
    height: 80,
    effects: [{ type: "LAYER_BLUR", visible: true }],
    absoluteTransform: [[1, 0, 80], [0, 1, 70]]
  });
  const outer = createSourceNode("FRAME", {
    name: "Outer glass",
    width: 240,
    height: 180,
    effects: [{ type: "GLASS", visible: true }],
    absoluteTransform: [[1, 0, 20], [0, 1, 30]],
    children: [inner]
  });
  const frame = createSourceNode("FRAME", {
    id: "frame:contained-effects",
    name: "Contained effects",
    width: 320,
    height: 240,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    absoluteBoundingBox: { x: 0, y: 0, width: 320, height: 240 },
    children: [outer]
  });
  const environment = createEnvironment(frame);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedEffects, 2);
  assert.equal(exported.stabilizedTiles, 1);
  assert.equal(environment.pngExports.length, 1);
  assert.deepEqual(
    [environment.pngExports[0].width, environment.pngExports[0].height, environment.pngExports[0].scale],
    [244, 184, 2]
  );
  assert.equal(environment.pngExports[0].contentsOnly, false);
  assert.equal(await pageImageReferenceCount(exported.bytes), 1);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testEffectContainerKeepsTextNative() {
  const label = createSourceNode("TEXT", {
    name: "Searchable glass label",
    width: 160,
    height: 24,
    absoluteTransform: [[1, 0, 60], [0, 1, 70]]
  });
  const glass = createSourceNode("FRAME", {
    name: "Glass panel with text",
    width: 240,
    height: 120,
    effects: [{ type: "GLASS", visible: true, radius: 20 }],
    absoluteTransform: [[1, 0, 40], [0, 1, 40]],
    children: [label]
  });
  const frame = createSourceNode("FRAME", {
    id: "frame:glass-text",
    name: "Glass text page",
    width: 320,
    height: 240,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    absoluteBoundingBox: { x: 0, y: 0, width: 320, height: 240 },
    children: [glass]
  });
  const environment = createEnvironment(frame);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedEffects, 1);
  assert.equal(exported.stabilizedTiles, 1);
  assert.equal(exported.stabilizedForeground, 1);
  assert.equal(environment.imageResources.count, 0);

  const baseSnapshot = basePdfSnapshot(environment);
  const nativeGlass = baseSnapshot.children[0].children[0];
  assert.equal(nativeGlass.name, "Glass panel with text");
  assert.deepEqual(nativeGlass.effects, []);
  assert.equal(nativeGlass.opacity, 1);
  assert.equal(nativeGlass.visible, true);
  assert.equal(nativeGlass.children[0].name, "Searchable glass label");
  assert.equal(nativeGlass.children[0].opacity, 1);

  const foregroundSnapshot = foregroundPdfSnapshot(environment);
  assert.deepEqual(foregroundSnapshot.wrapperFill, []);
  const foregroundLabel = findSnapshotNode(foregroundSnapshot, "Searchable glass label");
  assert.equal(foregroundLabel.opacity, 1);
  assert.deepEqual(foregroundLabel.transform, [[1, 0, 20], [0, 1, 30]]);
  assert.ok(foregroundSnapshot.x > environment.pngExports[0].x + environment.pngExports[0].width);
  assert.equal(environment.pngExports[0].scene.length, 1, "Foreground PDF must not contaminate PNG renders");
  const rasterizedGlass = environment.pngExports[0].scene[0].children[0].children[0];
  assert.equal(rasterizedGlass.children[0].name, "Searchable glass label");
  assert.equal(rasterizedGlass.children[0].opacity, 0);
  assert.equal(await pageImageReferenceCount(exported.bytes), 1);
  assert.equal(await pageFormReferenceCount(exported.bytes), 1);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testVectorSiblingAboveBlurStaysNative() {
  const blur = createSourceNode("RECTANGLE", {
    name: "Blur surface",
    width: 180,
    height: 100,
    effects: [{ type: "BACKGROUND_BLUR", visible: true, radius: 16 }],
    absoluteTransform: [[1, 0, 40], [0, 1, 50]]
  });
  const icon = createSourceNode("VECTOR", {
    name: "Native icon above blur",
    width: 24,
    height: 24,
    absoluteTransform: [[1, 0, 80], [0, 1, 80]]
  });
  const frame = createSourceNode("FRAME", {
    id: "frame:vector-above",
    name: "Vector above blur",
    width: 280,
    height: 200,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    children: [blur, icon]
  });
  const environment = createEnvironment(frame);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedForeground, 1);
  const baseChildren = basePdfSnapshot(environment).children[0].children;
  assert.equal(baseChildren[0].name, "Blur surface");
  assert.equal(baseChildren[0].opacity, 1);
  assert.equal(baseChildren[1].name, "Native icon above blur");
  assert.equal(baseChildren[1].opacity, 1);

  const overlayChildren = foregroundPdfSnapshot(environment).children[0].children;
  assert.deepEqual(overlayChildren.map((node) => node.name), ["Blur surface", "Native icon above blur"]);
  assert.equal(overlayChildren[0].opacity, 0);
  assert.equal(overlayChildren[1].opacity, 1);
  const rasterizedChildren = environment.pngExports[0].scene[0].children[0].children;
  assert.equal(rasterizedChildren[1].name, "Native icon above blur");
  assert.equal(rasterizedChildren[1].opacity, 0);
  assert.equal(await pageFormReferenceCount(exported.bytes), 1);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testVectorSiblingBelowBlurIsNotPromoted() {
  const icon = createSourceNode("VECTOR", {
    name: "Vector below blur",
    width: 24,
    height: 24,
    absoluteTransform: [[1, 0, 80], [0, 1, 80]]
  });
  const blur = createSourceNode("RECTANGLE", {
    name: "Blur above vector",
    width: 180,
    height: 100,
    effects: [{ type: "BACKGROUND_BLUR", visible: true, radius: 16 }],
    absoluteTransform: [[1, 0, 40], [0, 1, 50]]
  });
  const frame = createSourceNode("FRAME", {
    id: "frame:vector-below",
    name: "Vector below blur",
    width: 280,
    height: 200,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    children: [icon, blur]
  });
  const environment = createEnvironment(frame);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedForeground, 0);
  assert.equal(foregroundPdfSnapshot(environment), undefined);
  const baseChildren = basePdfSnapshot(environment).children[0].children;
  assert.equal(baseChildren[0].name, "Vector below blur");
  assert.equal(baseChildren[0].opacity, 1);
  assert.equal(baseChildren[1].opacity, 1);
  assert.equal(await pageFormReferenceCount(exported.bytes), 0);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testPlainTextBelowSingleBlurStaysInBackdrop() {
  const text = createSourceNode("TEXT", {
    name: "Plain text below blur surface",
    width: 150,
    height: 24,
    absoluteTransform: [[1, 0, 80], [0, 1, 80]]
  });
  const blur = createSourceNode("RECTANGLE", {
    name: "Blur surface above text",
    width: 180,
    height: 100,
    effects: [{ type: "BACKGROUND_BLUR", visible: true, radius: 16 }],
    absoluteTransform: [[1, 0, 40], [0, 1, 50]]
  });
  const frame = createSourceNode("FRAME", {
    id: "frame:text-below-single-blur",
    name: "Text below single blur",
    width: 280,
    height: 200,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    children: [text, blur]
  });
  const environment = createEnvironment(frame);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedForeground, 0);
  assert.equal(foregroundPdfSnapshot(environment), undefined);
  assert.equal(basePdfSnapshot(environment).children[0].children[0].opacity, 1);
  assert.equal(environment.pngExports[0].scene[0].children[0].children[0].opacity, 1);
  assert.equal(await pageFormReferenceCount(exported.bytes), 0);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testForegroundBelowHigherOverlappingEffectIsNotPromoted() {
  const lowerGlass = createSourceNode("FRAME", {
    name: "Lower glass",
    width: 180,
    height: 100,
    effects: [{ type: "GLASS", visible: true, radius: 16 }],
    absoluteTransform: [[1, 0, 40], [0, 1, 50]],
    children: [createSourceNode("TEXT", {
      name: "Text between overlapping effects",
      width: 120,
      height: 24,
      absoluteTransform: [[1, 0, 70], [0, 1, 80]]
    })]
  });
  const upperBlur = createSourceNode("RECTANGLE", {
    name: "Upper overlapping blur",
    width: 180,
    height: 100,
    effects: [{ type: "BACKGROUND_BLUR", visible: true, radius: 16 }],
    absoluteTransform: [[1, 0, 40], [0, 1, 50]]
  });
  const frame = createSourceNode("FRAME", {
    id: "frame:overlapping-effects",
    name: "Overlapping effects",
    width: 280,
    height: 200,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    children: [lowerGlass, upperBlur]
  });
  const environment = createEnvironment(frame);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedEffects, 2);
  assert.equal(exported.stabilizedForeground, 0);
  assert.equal(foregroundPdfSnapshot(environment), undefined);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testForegroundOverlayKeepsMaskOrderAndAncestorOpacity() {
  const mask = createSourceNode("VECTOR", {
    name: "Header alpha mask",
    width: 180,
    height: 40,
    isMask: true,
    absoluteTransform: [[1, 0, 60], [0, 1, 70]]
  });
  const title = createSourceNode("TEXT", {
    name: "My bills header",
    width: 120,
    height: 24,
    opacity: 0.8,
    absoluteTransform: [[1, 0, 70], [0, 1, 78]]
  });
  const glass = createSourceNode("FRAME", {
    name: "Masked glass header",
    width: 220,
    height: 100,
    opacity: 0.5,
    effects: [{ type: "BACKGROUND_BLUR", visible: true, radius: 16 }],
    absoluteTransform: [[1, 0, 40], [0, 1, 50]],
    children: [mask, title]
  });
  const frame = createSourceNode("FRAME", {
    id: "frame:masked-header",
    name: "Masked header page",
    width: 300,
    height: 200,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    children: [glass]
  });
  const environment = createEnvironment(frame);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedForeground, 0);
  assert.equal(foregroundPdfSnapshot(environment), undefined);
  const rasterGlass = findSnapshotNode(environment.pngExports[0].scene[0], "Masked glass header");
  const overlayChildren = rasterGlass.children;
  assert.deepEqual(overlayChildren.map((node) => node.name), [
    "Header alpha mask",
    "My bills header"
  ]);
  assert.equal(overlayChildren[0].isMask, true);
  assert.equal(rasterGlass.opacity, 0.5);
  assert.equal(overlayChildren[1].opacity, 0.8);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testSliceKeepsGlassTextNative() {
  const glass = createSourceNode("FRAME", {
    name: "Slice glass panel",
    width: 180,
    height: 100,
    effects: [{ type: "GLASS", visible: true, radius: 16 }],
    absoluteTransform: [[1, 0, 140], [0, 1, 250]],
    children: [createSourceNode("TEXT", {
      name: "Native text in Slice glass",
      width: 120,
      height: 24,
      absoluteTransform: [[1, 0, 170], [0, 1, 280]]
    })]
  });
  const sourceFrame = createSourceNode("FRAME", {
    name: "Slice source frame",
    width: 300,
    height: 200,
    absoluteTransform: [[1, 0, 100], [0, 1, 200]],
    children: [glass]
  });
  const slice = createSourceNode("SLICE", {
    id: "slice:glass-text",
    name: "Slice with glass text",
    width: 300,
    height: 200,
    absoluteTransform: [[1, 0, 100], [0, 1, 200]],
    absoluteBoundingBox: { x: 100, y: 200, width: 300, height: 200 }
  });
  const environment = createEnvironment(slice, [sourceFrame]);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedEffects, 1);
  assert.equal(exported.stabilizedForeground, 1);
  assert.equal(
    findSnapshotNode(foregroundPdfSnapshot(environment), "Native text in Slice glass").name,
    "Native text in Slice glass"
  );
  assert.deepEqual(
    findSnapshotNode(foregroundPdfSnapshot(environment), "Native text in Slice glass").transform,
    [[1, 0, 30], [0, 1, 30]]
  );
  assert.equal(await pageFormReferenceCount(exported.bytes), 1);
  assert.deepEqual(environment.currentPage.children, [
    environment.selectedNode,
    environment.materializedPageNodes[0]
  ]);
}

async function testSectionKeepsGlassTextNative() {
  const glass = createSourceNode("FRAME", {
    name: "Section glass panel",
    width: 180,
    height: 100,
    effects: [{ type: "GLASS", visible: true, radius: 16 }],
    absoluteTransform: [[1, 0, 140], [0, 1, 250]],
    children: [createSourceNode("TEXT", {
      name: "Native text in Section glass",
      width: 120,
      height: 24,
      absoluteTransform: [[1, 0, 170], [0, 1, 280]]
    })]
  });
  const section = createSourceNode("SECTION", {
    id: "section:glass-text",
    name: "Section with glass text",
    width: 300,
    height: 200,
    absoluteTransform: [[1, 0, 100], [0, 1, 200]],
    absoluteBoundingBox: { x: 100, y: 200, width: 300, height: 200 },
    children: [glass]
  });
  const environment = createEnvironment(section);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const exported = environment.messages.find((message) => message.type === "export-pdf");
  assert.equal(exported.stabilizedEffects, 1);
  assert.equal(exported.stabilizedForeground, 1);
  assert.equal(
    findSnapshotNode(foregroundPdfSnapshot(environment), "Native text in Section glass").name,
    "Native text in Section glass"
  );
  assert.deepEqual(
    findSnapshotNode(foregroundPdfSnapshot(environment), "Native text in Section glass").transform,
    [[1, 0, 30], [0, 1, 30]]
  );
  assert.equal(await pageFormReferenceCount(exported.bytes), 1);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testForegroundKeepsRoundedClippingHierarchy() {
  const text = createSourceNode("TEXT", { name:"Overflow title",width:160,height:30,
    absoluteTransform:[[1,0,100],[0,1,90]] });
  const glass = createSourceNode("FRAME", { name:"Rounded clipping panel",width:130,height:100,
    clipsContent:true,cornerRadius:24,absoluteTransform:[[1,0,40],[0,1,40]],
    effects:[{type:"BACKGROUND_BLUR",radius:16,visible:true}],children:[text] });
  const frame = createSourceNode("FRAME", { name:"Clipped foreground",width:300,height:200,
    absoluteTransform:[[1,0,0],[0,1,0]],children:[glass] });
  const env=createEnvironment(frame);
  await env.figma.ui.onmessage({type:"export",nodeIds:[env.selectedNode.id]});
  const exported=env.messages.find(m=>m.type==="export-pdf");
  assert.ok(exported);
  assert.equal(exported.stabilizedForeground,1);
  const ancestor=findSnapshotNode(foregroundPdfSnapshot(env),"Rounded clipping panel");
  assert.equal(ancestor.clipsContent,true);
  assert.equal(ancestor.cornerRadius,24);
  assert.deepEqual(ancestor.fills,[]);
  assert.deepEqual(ancestor.effects,[]);
  assert.equal(ancestor.children[0].name,"Overflow title");
  assert.deepEqual(ancestor.children[0].transform,[[1,0,60],[0,1,50]]);
}

async function testLayerBlurDoesNotPromoteDescendantText() {
  const text=createSourceNode("TEXT",{name:"Intentionally blurred text",width:100,height:30,
    absoluteTransform:[[1,0,60],[0,1,60]]});
  const blur=createSourceNode("FRAME",{name:"Blurred group",width:200,height:120,
    effects:[{type:"LAYER_BLUR",radius:12,visible:true}],children:[text],absoluteTransform:[[1,0,30],[0,1,30]]});
  const frame=createSourceNode("FRAME",{name:"Layer blur",width:300,height:200,children:[blur],absoluteTransform:[[1,0,0],[0,1,0]]});
  const env=createEnvironment(frame);
  await env.figma.ui.onmessage({type:"export",nodeIds:[env.selectedNode.id]});
  const exported=env.messages.find(m=>m.type==="export-pdf");
  assert.equal(exported.stabilizedForeground,0);
  assert.equal(findSnapshotNode(env.pngExports[0].scene[0],"Intentionally blurred text").opacity,1);
  assert.equal(findSnapshotNode(basePdfSnapshot(env),"Intentionally blurred text").opacity,1);
}

async function testCompositeBoundaryExpandsToAncestor() {
  for(const kind of ["opacity","masks","blend"]) {
    const effect=createSourceNode("RECTANGLE",{name:"Small glass",width:40,height:40,
      effects:[{type:"BACKGROUND_BLUR",radius:4}],absoluteTransform:[[1,0,80],[0,1,80]]});
    const text=createSourceNode("TEXT",{name:"Composite text",width:80,height:30,absoluteTransform:[[1,0,70],[0,1,70]]});
    const masks=kind==="masks"?[0,1].map(i=>createSourceNode("VECTOR",{name:`Mask ${i}`,width:120,height:100,isMask:true,absoluteTransform:[[1,0,40],[0,1,40]]})):[];
    const group=createSourceNode("FRAME",{name:"Composite root",width:180,height:120,
      opacity:kind==="opacity"?0.5:1,blendMode:kind==="blend"?"MULTIPLY":"NORMAL",
      children:[...masks,effect,text],absoluteTransform:[[1,0,30],[0,1,30]]});
    const frame=createSourceNode("FRAME",{name:"Boundary case",width:300,height:200,children:[group],absoluteTransform:[[1,0,0],[0,1,0]]});
    const env=createEnvironment(frame);
    await env.figma.ui.onmessage({type:"export",nodeIds:[env.selectedNode.id]});
    const exported=env.messages.find(m=>m.type==="export-pdf");
    assert.ok(exported,kind);
    assert.equal(exported.stabilizedForeground,0,kind);
    assert.ok(env.pngExports[0].width>=180,kind);
    assert.equal(findSnapshotNode(env.pngExports[0].scene[0],"Composite text").opacity,1,kind);
    assert.equal(findSnapshotNode(basePdfSnapshot(env),"Composite root").opacity,group.opacity,kind);
  }
}

async function testForegroundFailureRecapturesCompleteScene() {
  const glass=createSourceNode("FRAME",{name:"Glass",width:180,height:120,
    effects:[{type:"GLASS",radius:10}],absoluteTransform:[[1,0,30],[0,1,30]],
    children:[createSourceNode("TEXT",{name:"Fallback text",width:80,height:20,absoluteTransform:[[1,0,50],[0,1,50]]})]});
  const frame=createSourceNode("FRAME",{name:"Fallback",width:250,height:180,children:[glass],absoluteTransform:[[1,0,0],[0,1,0]]});
  const env=createEnvironment(frame,[],{failForegroundPdf:true});
  await env.figma.ui.onmessage({type:"export",nodeIds:[env.selectedNode.id]});
  const exported=env.messages.find(m=>m.type==="export-pdf");
  assert.ok(exported);
  assert.equal(exported.stabilizedForeground,0);
  assert.equal(env.pngExports.length,1,"foreground failure must not render every PNG twice");
  assert.equal(findSnapshotNode(env.pngExports[0].scene[0],"Fallback text").opacity,1);
  assert.ok(env.messages.some(m=>m.type==="export-progress" && m.stage==="fallback"));
  assert.deepEqual(env.currentPage.children,[env.selectedNode]);
}

async function testTransparentSnapshotFailsClosed() {
  const upng=require("node:module").createRequire(require.resolve("pdf-lib"))("@pdf-lib/upng").default;
  const png=new Uint8Array(upng.encode([new Uint8Array([255,0,0,128]).buffer],1,1,0));
  const blur=createSourceNode("FRAME",{name:"Transparent capture",width:100,height:100,
    effects:[{type:"LAYER_BLUR",radius:8}],absoluteTransform:[[1,0,0],[0,1,0]]});
  const env=createEnvironment(blur,[],{pngBytes:png});
  await env.figma.ui.onmessage({type:"export",nodeIds:[env.selectedNode.id]});
  assert.equal(env.messages.some(m=>m.type==="export-pdf"),false);
  assert.match(env.messages.find(m=>m.type==="export-error").message,/透明像素/);
  assert.deepEqual(env.currentPage.children,[env.selectedNode]);
}

async function testReverseStackingOrder() {
  const text=createSourceNode("TEXT",{name:"Top text in reverse stack",width:80,height:20,absoluteTransform:[[1,0,50],[0,1,50]]});
  const blur=createSourceNode("RECTANGLE",{name:"Glass below",width:150,height:100,
    effects:[{type:"BACKGROUND_BLUR",radius:10}],absoluteTransform:[[1,0,20],[0,1,20]]});
  const frame=createSourceNode("FRAME",{name:"Reverse stack",width:200,height:150,itemReverseZIndex:true,
    children:[text,blur],absoluteTransform:[[1,0,0],[0,1,0]]});
  const env=createEnvironment(frame);
  await env.figma.ui.onmessage({type:"export",nodeIds:[env.selectedNode.id]});
  assert.equal(env.messages.find(m=>m.type==="export-pdf").stabilizedForeground,1);
  assert.equal(findSnapshotNode(foregroundPdfSnapshot(env),text.name).opacity,1);
}

async function testOverlappingBatchCannotExceedDimensionLimit() {
  const effects=[0,2000].map(x=>createSourceNode("FRAME",{name:`Wide effect ${x}`,width:3000,height:100,
    effects:[{type:"LAYER_BLUR",radius:1}],absoluteTransform:[[1,0,x],[0,1,0]]}));
  const frame=createSourceNode("FRAME",{name:"Wide overlapping batches",width:5000,height:100,
    children:effects,absoluteTransform:[[1,0,0],[0,1,0]]});
  const env=createEnvironment(frame);
  await env.figma.ui.onmessage({type:"export",nodeIds:[env.selectedNode.id]});
  assert.ok(env.messages.find(m=>m.type==="export-pdf"));
  assert.equal(env.pngExports.length,2);
  assert.ok(env.pngExports.every(p=>Math.max(p.width,p.height)*p.scale<=4000.01));
}

async function testFrameRestoresOriginalStateAfterExportError() {
  const originalFill = { type: "PATTERN", sourceNodeId: "pattern:error-source" };
  const frame = createSourceNode("FRAME", {
    id: "frame:error",
    name: "Frame with failed export",
    width: 320,
    height: 240,
    fills: [originalFill],
    fillStyleId: "style:error-fill",
    failPdfExport: true,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    absoluteBoundingBox: { x: 0, y: 0, width: 320, height: 240 }
  });
  const environment = createEnvironment(frame, [], { failCreatedFramePdfExport: true });

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const error = environment.messages.find((message) => message.type === "export-error");
  assert.match(error.message, /Mock PDF export failure/);
  assert.deepEqual(environment.selectedNode.fills, [originalFill]);
  assert.equal(environment.selectedNode.fillStyleId, "style:error-fill");
  assert.equal(environment.selectedNode.fillStyleRestorations, 0);
  assert.equal(environment.cloneCalls.count, 1);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testHiddenSectionError() {
  const section = createSourceNode("SECTION", {
    id: "hidden:1",
    name: "Hidden Section",
    width: 100,
    height: 100,
    sectionContentsHidden: true,
    absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 100 }
  });
  const environment = createEnvironment(section);

  await environment.figma.ui.onmessage({
    type: "export",
    backgroundColor: "#FFFFFF",
    nodeIds: [environment.selectedNode.id]
  });

  const error = environment.messages.find((message) => message.type === "export-error");
  assert.match(error.message, /内容已隐藏/);
  assert.equal(environment.pdfSnapshots.length, 0);
  assert.deepEqual(environment.currentPage.children, [environment.selectedNode]);
}

async function testCompositionHandshakeAndBusyGuard() {
  const frame = createSourceNode("FRAME", { name:"Handshake",width:100,height:100,
    absoluteTransform:[[1,0,0],[0,1,0]] });
  const env=createEnvironment(frame,[],{holdComposition:true});
  let finished=false;
  const first=env.figma.ui.onmessage({type:"export",requestId:"first",nodeIds:[env.selectedNode.id]}).then(()=>{finished=true;});
  for(let i=0;i<30 && !env.messages.some(m=>m.type==="export-prepared");i++)await new Promise(r=>setTimeout(r,1));
  const prepared=env.messages.find(m=>m.type==="export-prepared");
  assert.ok(prepared);
  assert.deepEqual(env.currentPage.children,[env.selectedNode],"temporary nodes must be removed before UI composition");
  assert.equal(finished,false);
  await env.figma.ui.onmessage({type:"export",requestId:"duplicate",nodeIds:[env.selectedNode.id]});
  assert.equal(env.messages.filter(m=>m.type==="export-start").length,1,"controller must reject duplicate jobs");
  await env.figma.ui.onmessage({type:"compose-complete",jobId:"wrong-job"});
  assert.equal(finished,false,"stale acknowledgements must not unlock the queue");
  await env.figma.ui.onmessage({type:"compose-complete",jobId:prepared.jobId});
  await first;
  assert.ok(env.messages.some(m=>m.type==="export-complete" && m.requestId==="first"));
  assert.ok(prepared.timings.some(t=>t.stage==="native-export"));
  assert.equal(pluginCode.includes("PngEmbedder"),false,"no PDF compression code in Figma sandbox bundle");
}

function testUiDefaultsLanguageSwitchAndVersion() {
  assert.match(uiHtml, /\.action\s*\{[\s\S]*?height:\s*48px/);
  assert.match(uiHtml, /main\s*\{[\s\S]*?padding:\s*16px;/);
  assert.match(uiHtml, /\.progress\s*\{[\s\S]*?margin:\s*0 0 12px/);
  assert.match(uiHtml, /\.compression-options\s*\{[^}]*gap:\s*12px/);
  assert.match(uiHtml, /\.bottom-meta\s*\{[\s\S]*?margin-top:\s*24px/);
  assert.match(uiHtml, /\.language-switch\s*\{[\s\S]*?border-radius:\s*999px/);
  assert.match(uiHtml, /\.language-switch\s*\{[\s\S]*?border:\s*1px solid rgba\(255, 255, 255, 0\.1\)/);
  assert.match(uiHtml, /id="language-toggle"[\s\S]*?data-lang="zh"/);
  assert.match(uiHtml, /<span class="lang-zh">中文<\/span>/);
  assert.match(uiHtml, /<span class="lang-en">EN<\/span>/);
  assert.match(uiHtml, /<title>Opaque PDF Export<\/title>/);
  assert.match(uiHtml, /id="background"[^>]*value="#000000"/);
  assert.match(uiHtml, /id="hex"[^>]*value="#000000"/);
  assert.match(uiHtml, /<h1>导出不穿透 PDF<\/h1>/);
  assert.match(uiHtml, /支持 Slice、Frame、Section 一键导出/);
  assert.match(uiHtml, /<span>PDF背景色<\/span>/);
  assert.match(
    uiHtml,
    /普通文字和矢量内容保持原生；模糊、玻璃等效果自动局部固化为静态效果，避免导出穿透/
  );
  assert.match(uiHtml, /title:\s*"Export Opaque PDF"/);
  assert.match(uiHtml, /backgroundLabel:\s*"PDF background color"/);
  assert.match(uiHtml, /export:\s*"Export PDF"/);
  assert.match(uiHtml, /aria-label="版本 V1\.2\.0">V1\.2\.0</);
  assert.match(uiHtml, /name="compression" value="balanced" checked/);
  assert.equal(manifest.name, "Opaque PDF Export");
  assert.equal(packageJson.name, "opaque-pdf-export");
  assert.equal(packageJson.version, "1.2.0");
  assert.equal(manifest.ui, "dist/ui.html");
}

function createSourceNode(type, properties) {
  const node = {
    id: properties.id || `source:${Math.random()}`,
    type,
    name: properties.name || type,
    width: properties.width || 1,
    height: properties.height || 1,
    visible: properties.visible !== false,
    fills: properties.fills || [],
    fillStyleId: properties.fillStyleId || "",
    strokes: properties.strokes || [],
    effects: properties.effects || [],
    blendMode: properties.blendMode || "NORMAL",
    opacity: properties.opacity === undefined ? 1 : properties.opacity,
    layoutMode: "NONE",
    itemReverseZIndex: properties.itemReverseZIndex || false,
    staleAbsoluteBoundingBox: properties.staleAbsoluteBoundingBox || null,
    staleAbsoluteRenderBounds: properties.staleAbsoluteRenderBounds || null,
    relativeTransform: properties.absoluteTransform,
    absoluteTransform: properties.absoluteTransform,
    absoluteBoundingBox: properties.absoluteBoundingBox || {
      x: properties.absoluteTransform[0][2],
      y: properties.absoluteTransform[1][2],
      width: properties.width || 1,
      height: properties.height || 1
    },
    absoluteRenderBounds: properties.absoluteBoundingBox,
    sectionContentsHidden: properties.sectionContentsHidden || false,
    failPdfExport: properties.failPdfExport || false,
    isMask: properties.isMask || false,
    clipsContent: properties.clipsContent || false,
    cornerRadius: properties.cornerRadius || 0,
    children: properties.children || [],
    parent: null,
    removed: false
  };
  for (const child of node.children) child.parent = node;
  return node;
}

testSectionExport()
  .then(testSliceStabilizesEffectsAndSkipsDefaultSectionBackground)
  .then(testSliceKeepsNormalContentNative)
  .then(testTallSliceKeepsSmallEffectTileAtHighResolution)
  .then(testDefaultSectionBackgroundIsIgnored)
  .then(testBoundPurpleSectionBackgroundIsPreserved)
  .then(testFrameUsesNativePdfPath)
  .then(testMissingBackgroundDefaultsToBlack)
  .then(testFrameStabilizesBackgroundBlur)
  .then(testNearbyEffectRegionsShareRasterBatch)
  .then(testOverlappingEffectRegionsShareSnapshot)
  .then(testContainedEffectRegionUsesOneSnapshot)
  .then(testLargeEffectRegionUsesAdaptiveScale)
  .then(testEffectContainerKeepsTextNative)
  .then(testVectorSiblingAboveBlurStaysNative)
  .then(testVectorSiblingBelowBlurIsNotPromoted)
  .then(testPlainTextBelowSingleBlurStaysInBackdrop)
  .then(testForegroundBelowHigherOverlappingEffectIsNotPromoted)
  .then(testForegroundOverlayKeepsMaskOrderAndAncestorOpacity)
  .then(testSliceKeepsGlassTextNative)
  .then(testSectionKeepsGlassTextNative)
  .then(testForegroundKeepsRoundedClippingHierarchy)
  .then(testLayerBlurDoesNotPromoteDescendantText)
  .then(testCompositeBoundaryExpandsToAncestor)
  .then(testForegroundFailureRecapturesCompleteScene)
  .then(testTransparentSnapshotFailsClosed)
  .then(testReverseStackingOrder)
  .then(testOverlappingBatchCannotExceedDimensionLimit)
  .then(testFrameRestoresOriginalStateAfterExportError)
  .then(testHiddenSectionError)
  .then(testCompositionHandshakeAndBusyGuard)
  .then(testUiDefaultsLanguageSwitchAndVersion)
  .then(() => console.log("Frame, Slice, and Section export tests passed."))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
