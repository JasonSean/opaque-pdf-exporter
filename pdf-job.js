import { composeHybridPdf } from "./pdf-composer.js";
import { optimizePdfBytes, compressionMode } from "./pdf-optimizer.js";

export async function runPdfJob(payload, onProgress = () => {}, yieldControl) {
  const started = Date.now();
  const steps = [];
  const progress = (progress) => {
      steps.push({ ...progress, elapsedMs: Date.now() - started });
      onProgress(progress);
    };
  const baseline = await composeHybridPdf(payload.nativePdfBytes,
    { snapshots: payload.snapshots }, payload.foregroundPdfBytes, payload, progress, yieldControl);
  progress({stage:"pdf-optimize"});
  const bytes=await optimizePdfBytes(baseline,compressionMode(payload.compression),progress,yieldControl);
  return { bytes, diagnostics: { composeMs: Date.now() - started, steps,
    compression:compressionMode(payload.compression),beforeBytes:baseline.length,afterBytes:bytes.length } };
}
