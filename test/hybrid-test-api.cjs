const fs = require("node:fs");
const path = require("node:path");
const pdfLib = require("pdf-lib");
const source = fs.readFileSync(path.join(__dirname, "..", "code.js"), "utf8");
const library = source.slice(source.indexOf("const SUPPORTED_TYPES"), source.indexOf('figma.on("selectionchange"'));
const composerSource = fs.readFileSync(path.join(__dirname, "..", "pdf-composer.js"), "utf8");
const composer = composerSource.slice(composerSource.indexOf("const PDF_OBJECTS_PER_TICK"))
  .replace(/export \{[^}]+\};/, "");
module.exports = new Function(...Object.keys(pdfLib), `${library}\n${composer}\nreturn {composeHybridPdf, subtractRegion, pdfRegionPath, analyzeEffectLayers, foregroundCandidatesForRegions, plannedEffectRegions, plannedSnapshotBatches};`)(...Object.values(pdfLib));
