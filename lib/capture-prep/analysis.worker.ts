/** Blur, perceptual-hash and overlap-feature measurement, off the main thread. One photo per message. */
import { measurePhoto } from "./measure";
import type { AnalysisMessage, JobRequest, WorkerScope } from "./protocol";

const scope = self as unknown as WorkerScope<JobRequest, AnalysisMessage>;
scope.postMessage({ id: 0, type: "ready" });
scope.onmessage = async event => {
  const { id, file } = event.data;
  try {
    const { blur, hash, features, takenAt } = await measurePhoto(file);
    // Typed arrays are structured-cloned (~17 KB per photo); not transferred, so a failed post loses nothing.
    scope.postMessage({ id, type: "done", blur, hash, features, takenAt });
  } catch (error) {
    scope.postMessage({ id, type: "error", reason: "failed", message: (error as Error).message || "Could not analyse this photo." });
  }
};
