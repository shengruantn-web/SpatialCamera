/**
 * Scene download for the viewer, kept free of React and three.js so it can be tested in Node.
 */
/** The scene's bytes never arrived in full (network, HTTP status, or an abort). Not a decoding problem. */
export class DownloadError extends Error {}
/** The 3D engine (WebGL renderer, Spark renderer) could not be built in this browser. Not the scene's fault. */
export class EngineError extends Error {}
export type Download = { failure: unknown };
/**
 * Fetches a scene on the main thread (so an AbortSignal can stop it) and hands Spark a stream of its body,
 * counting bytes for the progress display as Spark pulls them. Spark cannot take a stream that errors (its
 * worker would wait forever), so a broken download ends the stream early and is recorded in `download`;
 * the caller checks it before blaming the file.
 */
export async function openScene(url: string, signal: AbortSignal, onBytes: (loaded: number, total: number, done: boolean) => void, fetcher: typeof fetch = fetch) {
  let response: Response;
  try { response = await fetcher(url, { signal }); }
  catch (error) { throw new DownloadError(String(error)); }
  if (!response.ok || !response.body) throw new DownloadError(`HTTP ${response.status}`);
  // Content-Length counts the bytes as sent, but the stream yields them decoded, so the two agree only for a
  // response that is not encoded. A cross-origin response (the sample on sparkjs.dev, which gzips it) shows its
  // Content-Length but CORS hides its Content-Encoding, so its length is never taken as the body's. A
  // cross-origin body cut short still fails: the browser errors its stream when the connection ends early.
  const length = Number(response.headers.get("content-length"));
  const total = response.type !== "cors" && !response.headers.get("content-encoding") && Number.isFinite(length) && length > 0 ? length : 0;
  // Spark picks its decoder from the file name; the scene route says which format it served.
  const format = response.headers.get("x-splat-format") ?? new URL(url, globalThis.location?.href ?? "http://localhost/").pathname.match(/\.(\w+)$/)?.[1] ?? "ply";
  const reader = response.body.getReader();
  const download: Download = { failure: null };
  let loaded = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (total && loaded < total) throw new Error(`body ended at ${loaded} of ${total} bytes`);
          onBytes(loaded, total, true); controller.close(); return;
        }
        loaded += value.byteLength;
        onBytes(loaded, total >= loaded ? total : 0, false);
        controller.enqueue(value);
      } catch (error) {
        download.failure = error ?? new Error("download failed");
        controller.close();
      }
    },
    cancel(reason) { void reader.cancel(reason).catch(() => {}); },
  });
  return { stream, streamLength: total || undefined, fileName: `scene.${format.toLowerCase()}`, download };
}

export type SceneOutcome = "show" | "download-error" | "fallback" | "decode-error";
/**
 * What the viewer does once Spark settles: a download that broke is reported as such even if a partial file
 * happened to decode; a file that arrived whole but will not decode falls back to `fallbackUrl` (the PLY
 * behind an SPZ) once, and is otherwise reported as undecodable.
 */
export function sceneOutcome({ failure, decodeError, url, fallbackUrl }: { failure: unknown; decodeError: unknown; url?: string; fallbackUrl?: string }): SceneOutcome {
  if (failure) return "download-error";
  if (!decodeError) return "show";
  return fallbackUrl && url !== fallbackUrl ? "fallback" : "decode-error";
}

/**
 * One controller per download attempt, aborted with `parent` (unmount, new scene) but also abortable on its
 * own: when an SPZ fails to decode, its attempt is aborted before the PLY fallback starts, closing the SPZ
 * connection that Spark's locked stream would otherwise keep open through the larger download.
 */
export function attemptController(parent: AbortSignal) {
  const attempt = new AbortController();
  if (parent.aborted) attempt.abort(parent.reason);
  // An aborted attempt removes its listener; the parent lives only as long as one scene effect anyway.
  else parent.addEventListener("abort", () => attempt.abort(parent.reason), { once: true, signal: attempt.signal });
  return attempt;
}

/**
 * S12 (ADR-0007, spec §7.13): what a load is fetching. `scene` is the only download of a plain load; `coarse` is
 * the small LOD fetched first, while the screen is still empty; `detail` is the full scene downloading behind a
 * LOD that is already on screen.
 */
export type LoadPhase = "scene" | "coarse" | "detail";
export const megabytes = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const PHASE_WORDS: Record<LoadPhase, { opening: string; preparing: string; downloading: string; spoken: string }> = {
  scene: { opening: "Opening your scene", preparing: "Preparing your scene", downloading: "Downloading · ", spoken: "Downloading your scene" },
  coarse: { opening: "Opening your scene", preparing: "Preparing a first look", downloading: "Downloading a first look · ", spoken: "Downloading a first look" },
  detail: { opening: "Loading full detail", preparing: "Preparing full detail", downloading: "Loading full detail… ", spoken: "Loading full detail" },
};
/**
 * The progress line for real byte counts (ADR-0005), and what a screen reader hears instead (no byte counts,
 * which would be re-announced on every update; whole quarters at most). The coarse LOD is called a first look
 * and the download behind it full detail, so a coarse scene is never presented as the finished one.
 */
export function progressText(phase: LoadPhase, { loaded, total, received }: { loaded: number; total: number; received: boolean }) {
  const words = PHASE_WORDS[phase];
  if (!loaded) return { text: `${words.opening}…`, spoken: words.opening };
  if (received) return { text: `${words.preparing}…`, spoken: words.preparing };
  return total
    ? { text: `${words.downloading}${megabytes(loaded)} of ${megabytes(total)}`, spoken: `${words.spoken}, ${Math.floor(loaded / total * 4) * 25}%` }
    : { text: `${words.downloading}${megabytes(loaded)}`, spoken: words.spoken };
}

/**
 * What the viewer says when a scene fails, decided by where the error came from rather than its message:
 * a download (retryable), building the engine (the browser cannot run WebGL2), or decoding the file.
 */
export function describeFailure(error: unknown, hasFallback: boolean): { error: string; retry: boolean } {
  if (error instanceof DownloadError) return { retry: true, error: "This scene could not be downloaded. Check your connection and try again." };
  if (error instanceof EngineError) return { retry: false, error: "This browser could not start WebGL2. Try a browser with hardware acceleration enabled." };
  return {
    retry: false,
    error: hasFallback ? "Neither the compressed copy (SPZ) nor the full-detail file (PLY) of this scene could be opened." : "This scene could not be decoded. The file may be damaged or in an unsupported format.",
  };
}
