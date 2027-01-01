import { runPdfJob } from "./pdf-job.js";

// The worker and its dependencies are bundled inline. No CDN or network access.
const workerSource = __PDF_WORKER_SOURCE__;
let running = null;
const yieldToUI = () => new Promise((resolve) => setTimeout(resolve, 0));

export function cancel() {
  if (!running) return;
  running.cancelled = true;
  if (running.abort) running.abort();
}

function startWorker() {
  return new Promise((resolve) => {
    let worker;
    let url;
    let timer;
    let settled = false;
    const finish = (usable) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
      if (!usable && worker) worker.terminate();
      resolve(usable ? worker : null);
    };
    try {
      url = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
      worker = new Worker(url);
      worker.onmessage = ({ data }) => { if (data.type === "ready") finish(true); };
      worker.onerror = (event) => { event.preventDefault(); finish(false); };
      timer = setTimeout(() => finish(false), 1500);
    } catch (error) { finish(false); }
  });
}

export async function compose(jobId, payload, onProgress = () => {}) {
  if (running) throw new Error("Another PDF composition is already running.");
  const token = {};
  running = token;
  let worker;
  try {
    // Native-only PDFs also receive lossless optimization (or an explicit
    // lossy profile), without rasterizing their page content.
    worker = await startWorker();
    if (token.cancelled) throw new Error("PDF composition cancelled.");
    if (worker) {
      return await new Promise((resolve, reject) => {
        token.abort = () => reject(new Error("PDF composition cancelled."));
        worker.onmessage = ({ data }) => {
          if (data.jobId !== jobId) return;
          if (data.type === "progress") onProgress(data.progress);
          if (data.type === "result") resolve({ bytes: data.bytes,
            diagnostics: { ...data.diagnostics, mode: "worker" } });
          if (data.type === "error") reject(new Error(data.message));
        };
        worker.onerror = (event) => {
          event.preventDefault();
          reject(new Error(event.message || "PDF worker failed."));
        };
        worker.onmessageerror = () => reject(new Error("PDF worker message could not be read."));
        // Transfer ownership after successful startup. Runtime/data errors are
        // reported, never silently rerun an expensive job with detached buffers.
        const arrays = [payload.nativePdfBytes, payload.foregroundPdfBytes,
          ...payload.snapshots.map((snapshot) => snapshot.pngBytes)].filter(Boolean);
        worker.postMessage({ jobId, payload }, Array.from(new Set(arrays.map((bytes) => bytes.buffer))));
      });
    }
    onProgress({ stage: "ui-fallback" });
    const result = await runPdfJob(payload, onProgress, async () => {
      await yieldToUI();
      if (token.cancelled) throw new Error("PDF composition cancelled.");
    });
    return { ...result, diagnostics: { ...result.diagnostics, mode: "ui-fallback" } };
  } finally {
    if (worker) worker.terminate();
    if (running === token) running = null;
  }
}
