import { runPdfJob } from "./pdf-job.js";

self.onmessage = async ({ data }) => {
  const { jobId, payload } = data;
  try {
    const result = await runPdfJob(payload, (progress) =>
      self.postMessage({ type: "progress", jobId, progress }));
    self.postMessage({ type: "result", jobId, ...result }, [result.bytes.buffer]);
  } catch (error) {
    self.postMessage({ type: "error", jobId, message: error.message || String(error) });
  }
};
self.postMessage({ type: "ready" });
