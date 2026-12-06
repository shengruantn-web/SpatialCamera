"use client";
import { useEffect, useId, useRef, useState } from "react";
import { Expand, RotateCcw, Pause, Play, Move, LoaderCircle, AlertCircle } from "lucide-react";
import type { SplatMesh } from "@sparkjsdev/spark";
import type { Vector3, WebGLRenderer } from "three";
import { attemptController, describeFailure, DownloadError, EngineError, openScene, progressText, sceneOutcome, type Download, type LoadPhase } from "../lib/scene";
import { applyKeyAction, keyAction, KEY_SHORTCUTS, KEYBOARD_HELP } from "../lib/viewer-keys";
/** `fallbackUrl`: loaded instead when `url` downloads but cannot be decoded (the PLY behind an SPZ). */
/** `caption` (S8): the line under the name; defaults to "Your captured world". `preview` (S11): a rough draft. */
/** `lodUrl` (S12): a coarse LOD shown first while `url` downloads behind it; if it fails, `url` loads as usual. */
export type SceneSource = { url?: string; fallbackUrl?: string; lodUrl?: string; file?: File; name: string; sample?: boolean; caption?: string; preview?: boolean };

type EngineEvents = { onLost: () => void; onRestored: () => void };
/**
 * One WebGL context per engine: the renderer, Spark renderer, camera and controls are created once, and a
 * scene change only swaps (and disposes) the SplatMesh. Browsers cap live WebGL contexts, so recreating
 * the renderer per scene eventually loses the oldest one. After a context loss the component builds a
 * fresh engine (a new generation) rather than trusting Spark's GPU state to survive a restore.
 */
async function createEngine(host: HTMLDivElement, events: EngineEvents) {
  // A chunk that fails to load is a network problem: "Reload scene" rebuilds the engine and retries it.
  const modules: Modules = await Promise.all([
    import("three"), import("@sparkjsdev/spark"), import("three/addons/controls/OrbitControls.js"),
  ]).catch(error => { throw new DownloadError(`Could not load the 3D viewer: ${String(error)}`); });
  let renderer: WebGLRenderer;
  try { renderer = new modules[0].WebGLRenderer({ antialias: false, alpha: true }); }
  catch (error) { throw new EngineError(String(error)); }
  // Each build step registers its undo, so a failure part-way leaves no listener, observer, Spark renderer,
  // canvas or WebGL context behind.
  const undo: (() => void)[] = [];
  try { return buildEngine(host, events, modules, renderer, undo); }
  catch (error) {
    for (const step of undo.reverse()) { try { step(); } catch { /* keep releasing the rest */ } }
    try { renderer.dispose(); renderer.forceContextLoss(); } catch { /* already unusable */ }
    renderer.domElement.remove();
    throw new EngineError(String(error));
  }
}
type Modules = [typeof import("three"), typeof import("@sparkjsdev/spark"), typeof import("three/addons/controls/OrbitControls.js")];
function buildEngine(host: HTMLDivElement, { onLost, onRestored }: EngineEvents, [THREE, { SparkRenderer, SplatMesh }, { OrbitControls }]: Modules, renderer: WebGLRenderer, undo: (() => void)[]) {
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5)); renderer.setClearColor(0x000000, 0);
  const canvas = renderer.domElement;
  // R4.4: a focusable widget with its own keys (lib/viewer-keys.ts); screen readers pass keys through to it.
  canvas.setAttribute("role", "application");
  canvas.setAttribute("aria-roledescription", "3D viewer");
  canvas.setAttribute("aria-keyshortcuts", KEY_SHORTCUTS);
  canvas.tabIndex = 0;
  host.appendChild(canvas);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 1000);
  camera.position.set(0, 0, 5);
  const orbit = new OrbitControls(camera, canvas);
  orbit.enableDamping = false; orbit.autoRotateSpeed = 0.65;
  let disposed = false;
  let lost = false;
  let frameId = 0;
  function requestRender() {
    if (disposed || lost || frameId) return;
    frameId = requestAnimationFrame(() => {
      frameId = 0;
      if (disposed || lost) return;
      orbit.update(); renderer.render(scene, camera);
      if (orbit.autoRotate) requestRender();
    });
  }
  // preventDefault tells the browser we can handle a restore; without it the context stays lost for good.
  const contextLost = (event: Event) => { event.preventDefault(); lost = true; cancelAnimationFrame(frameId); frameId = 0; onLost(); };
  const contextRestored = () => onRestored();
  undo.push(() => orbit.dispose());
  canvas.addEventListener("webglcontextlost", contextLost);
  canvas.addEventListener("webglcontextrestored", contextRestored);
  undo.push(() => { canvas.removeEventListener("webglcontextlost", contextLost); canvas.removeEventListener("webglcontextrestored", contextRestored); });
  orbit.addEventListener("change", requestRender);
  undo.push(() => { disposed = true; cancelAnimationFrame(frameId); orbit.removeEventListener("change", requestRender); });
  const spark = new SparkRenderer({ renderer, onDirty: requestRender }); scene.add(spark);
  undo.push(() => spark.dispose());
  const resize = () => {
    if (!host.clientWidth || !host.clientHeight) return;
    renderer.setSize(host.clientWidth, host.clientHeight);
    camera.aspect = host.clientWidth / host.clientHeight; camera.updateProjectionMatrix(); requestRender();
  };
  const observer = new ResizeObserver(resize); observer.observe(host);
  undo.push(() => observer.disconnect());
  resize();
  let shown: SplatMesh | null = null;
  let resetView: (() => void) | null = null;
  const keydown = (event: KeyboardEvent) => {
    const action = shown && !lost ? keyAction(event) : null;
    if (!action) return;
    event.preventDefault(); // arrows and Page keys would otherwise scroll the page
    if (action.kind === "reset") { resetView?.(); requestRender(); return; }
    const next = applyKeyAction(action, camera.position, orbit.target, orbit.minDistance, orbit.maxDistance);
    camera.position.set(next.position.x, next.position.y, next.position.z);
    orbit.target.set(next.target.x, next.target.y, next.target.z);
    orbit.update(); requestRender();
  };
  canvas.addEventListener("keydown", keydown);
  undo.push(() => canvas.removeEventListener("keydown", keydown));
  /** Replaces the displayed mesh, disposing the previous one (its GPU textures and worker buffers). */
  function show(mesh: SplatMesh | null) {
    if (shown) { scene.remove(shown); shown.dispose(); }
    shown = mesh;
    if (mesh) scene.add(mesh);
    requestRender();
  }
  return {
    THREE, SplatMesh, renderer, scene, camera, orbit, requestRender, show,
    /** What Home does: the loaded scene's framing. */
    setReset(reset: (() => void) | null) { resetView = reset; },
    dispose() {
      if (disposed) return;
      show(null); disposed = true;
      // Our own forceContextLoss below must not read as a lost context.
      canvas.removeEventListener("webglcontextlost", contextLost); canvas.removeEventListener("webglcontextrestored", contextRestored);
      canvas.removeEventListener("keydown", keydown); resetView = null;
      observer.disconnect(); cancelAnimationFrame(frameId); orbit.removeEventListener("change", requestRender); orbit.dispose();
      // Release the context now rather than at garbage collection (the viewer unmounts on tab changes).
      spark.dispose(); renderer.dispose(); renderer.forceContextLoss(); canvas.remove();
    },
  };
}
type Engine = Awaited<ReturnType<typeof createEngine>>;

/** Disposes a mesh that never reached the screen, once its load settles (Spark finishes the worker call first). */
function discard(mesh: SplatMesh) {
  mesh.initialized.then(() => mesh.dispose(), () => mesh.dispose());
}
// `phase` (S12): what is downloading; "detail" while a coarse LOD is on screen and the full scene loads behind it.
type ViewState = { loading: boolean; error: string; retry: boolean; count: number; loaded: number; total: number; received: boolean; notice: string; phase: LoadPhase };
const opening: ViewState = { loading: true, error: "", retry: false, count: 0, loaded: 0, total: 0, received: false, notice: "", phase: "scene" };
const FALLBACK_NOTICE = "The compact SPZ could not be decoded, so the full PLY is loading instead (a larger download).";

export default function SplatViewer({ source }: { source: SceneSource }) {
  const container = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const engine = useRef<Promise<Engine> | null>(null);
  const controls = useRef<{ reset: () => void; rotate: (value: boolean) => void } | null>(null);
  const [state, setState] = useState(opening);
  const [rotating, setRotating] = useState(false);
  // Bumped to rebuild the engine and reload the scene: after a WebGL context restore, or on "Reload scene".
  const [generation, setGeneration] = useState(0);
  const [lost, setLost] = useState(false);
  // The keyboard hint replaces the pointer hint while the canvas has keyboard (not mouse) focus.
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const helpId = useId();
  // A rebuild removes the old canvas; if it had focus, the new one takes it so a keyboard user is not dropped to <body>.
  const refocus = useRef(false);
  const reload = () => { setLost(false); setGeneration(g => g + 1); };
  useEffect(() => {
    const host = container.current!;
    const created = createEngine(host, {
      onLost: () => setLost(true),
      onRestored: () => { setLost(false); setGeneration(g => g + 1); },
    });
    engine.current = created;
    created.then(instance => {
      if (!refocus.current || engine.current !== created) return;
      refocus.current = false;
      instance.renderer.domElement.focus({ preventScroll: true });
    }, () => { refocus.current = false; });
    return () => {
      // Firefox fires no blur when a focused element is removed, so the keyboard hint is cleared here.
      refocus.current = host.contains(document.activeElement);
      setKeyboardFocus(false);
      engine.current = null; controls.current = null;
      created.then(instance => instance.dispose(), () => {});
    };
  }, [generation]);
  useEffect(() => {
    let alive = true;
    // Meshes handed to Spark but not on screen; whoever drops one disposes it once its load settles.
    const pending = new Set<SplatMesh>();
    // Stops every download of this load (the LOD's and the full scene's) when the source changes, the engine
    // is rebuilt, or the viewer unmounts.
    const abort = new AbortController();
    // The camera pose the last framing left; null until something is on screen.
    let framed: { position: Vector3; target: Vector3; radius: number } | null = null;
    // Reset the loading state when synchronizing a new external WebGL scene.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setState(opening); setRotating(false); controls.current = null;
    /** Downloads (or reads) one scene into a mesh and waits for Spark to settle it. Null once this load is gone. */
    async function decode({ SplatMesh }: Engine, url: string | undefined, phase: LoadPhase) {
      // Real byte counts as Spark reads the stream (ADR-0005). Updates are coalesced to whole percents (or
      // 256 KB steps when the length is unknown) so a fast stream does not re-render per chunk.
      let step = -1;
      const onBytes = (loaded: number, total: number, done: boolean) => {
        const next = done ? Infinity : total ? Math.floor(loaded / total * 100) : Math.floor(loaded / 262144);
        if (!alive || next === step) return;
        step = next;
        setState(current => ({ ...current, phase, loaded, total, received: done }));
      };
      let download: Download | null = null;
      let attempt: AbortController | null = null;
      let mesh: SplatMesh;
      if (source.file) {
        const bytes = await source.file.arrayBuffer();
        if (!alive) return null;
        mesh = new SplatMesh({ fileBytes: bytes, fileName: source.file.name });
      } else {
        if (!url) throw new Error("No scene to load.");
        attempt = attemptController(abort.signal);
        const opened = await openScene(url, attempt.signal, onBytes);
        if (!alive) { void opened.stream.cancel().catch(() => {}); return null; }
        download = opened.download;
        mesh = new SplatMesh({ stream: opened.stream, streamLength: opened.streamLength, fileName: opened.fileName });
      }
      pending.add(mesh);
      // Spark's example is camera-down; Nerfstudio exports Z-up.
      if (source.sample) mesh.rotation.x = Math.PI;
      else if (!source.file) mesh.rotation.x = -Math.PI / 2;
      let decodeError: unknown = null;
      try { await mesh.initialized; } catch (error) { decodeError = error; }
      if (!alive) return null; // the cleanup discards it
      const failure = (download as Download | null)?.failure;
      // The LOD has no fallback of its own: the full scene behind it is the fallback.
      const outcome = sceneOutcome({ failure, decodeError, url, fallbackUrl: phase === "coarse" ? undefined : source.fallbackUrl });
      if (outcome !== "show") {
        // Spark holds the stream locked, so close this attempt's connection through its own signal; whatever
        // loads next gets a fresh attempt.
        attempt?.abort();
        pending.delete(mesh); discard(mesh);
      }
      return { mesh, outcome, failure, decodeError };
    }
    /**
     * Puts a decoded mesh on screen (disposing the one it replaces) and frames it, unless the camera has left the
     * coarse LOD's framing (dragged, zoomed, panned, moved by keys or rotating): full detail then appears under
     * the user's view. The tolerance absorbs the rounding OrbitControls adds on every update.
     */
    function place({ THREE, scene, camera, orbit, requestRender, show, setReset }: Engine, mesh: SplatMesh) {
      const keepView = framed !== null && (orbit.autoRotate || camera.position.distanceTo(framed.position) > framed.radius * 1e-4
        || orbit.target.distanceTo(framed.target) > framed.radius * 1e-4);
      pending.delete(mesh);
      show(mesh);
      scene.updateMatrixWorld(true);
      const box = mesh.getBoundingBox().applyMatrix4(mesh.matrixWorld);
      const center = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3());
      const radius = Math.max(size.x, size.y, size.z, 0.1);
      const reset = () => {
        orbit.target.copy(center);
        camera.position.copy(center).add(new THREE.Vector3(radius * 0.1, radius * 0.08, radius * 1.65));
        camera.near = Math.max(radius / 1000, 0.001); camera.far = radius * 100; camera.updateProjectionMatrix();
        orbit.minDistance = radius * 0.03; orbit.maxDistance = radius * 10; orbit.update();
      };
      if (!keepView) { reset(); framed = { position: camera.position.clone(), target: orbit.target.clone(), radius }; }
      setReset(reset); controls.current = { reset, rotate: value => { orbit.autoRotate = value; requestRender(); } };
      requestRender();
    }
    async function load(created: Promise<Engine>): Promise<void> {
      const engine = await created;
      if (!alive) return;
      const { renderer, orbit, show, setReset } = engine;
      orbit.autoRotate = false;
      show(null); setReset(null); // never leave the previous scene on screen under the new name
      renderer.domElement.setAttribute("aria-label", `Interactive 3D scene: ${source.name}`);
      renderer.domElement.setAttribute("aria-describedby", helpId);
      // S12 (spec §7.13): a small coarse LOD first, so the scene appears within a second or two. Any problem
      // with it only means waiting for the full scene, exactly as without one.
      if (source.lodUrl && !source.file) {
        let reason: unknown;
        try {
          const lod = await decode(engine, source.lodUrl, "coarse");
          if (!lod) return;
          if (lod.outcome === "show") {
            place(engine, lod.mesh);
            const count = lod.mesh.packedSplats?.numSplats ?? 0;
            setState({ ...opening, loading: false, phase: "detail", count });
          } else reason = lod.failure ?? lod.decodeError;
        } catch (error) { reason = error; }
        if (!alive) return;
        if (framed === null) {
          console.warn("The coarse LOD could not be shown; loading the full scene.", reason);
          setState(opening);
        }
      }
      const phase = framed === null ? "scene" : "detail";
      let url = source.url;
      for (;;) {
        const result = await decode(engine, url, phase);
        if (!result) return;
        const { mesh, outcome, failure, decodeError } = result;
        if (outcome === "download-error") throw new DownloadError(String(failure));
        if (outcome === "decode-error") throw decodeError;
        if (outcome === "show") {
          place(engine, mesh);
          setState(current => ({ ...opening, loading: false, count: mesh.packedSplats?.numSplats ?? 0, notice: current.notice }));
          return;
        }
        // An SPZ that arrived whole but will not decode: load the PLY archive instead (behind the LOD, if one
        // is on screen), and say so.
        console.warn("SPZ decode failed; loading the PLY instead.", decodeError);
        url = source.fallbackUrl;
        setState(current => ({ ...current, loaded: 0, total: 0, received: false, notice: FALLBACK_NOTICE }));
      }
    }
    const created = engine.current;
    (created ? load(created) : Promise.reject(new Error("Viewer is not mounted."))).catch(error => {
      for (const mesh of pending) discard(mesh);
      pending.clear();
      if (!alive) return;
      // A coarse LOD already on screen goes too (and stops any rotation the disabled controls could not stop):
      // the error stands alone, as it does without a LOD.
      controls.current = null; setRotating(false);
      created?.then(({ orbit, show, setReset }) => { if (alive) { orbit.autoRotate = false; show(null); setReset(null); } }, () => {});
      setState({ ...opening, loading: false, ...describeFailure(error, Boolean(source.fallbackUrl)) });
    });
    return () => {
      alive = false; controls.current = null;
      abort.abort();
      for (const mesh of pending) discard(mesh);
      pending.clear();
    };
  }, [source, generation, helpId]);
  const downloading = state.loading && !source.file && state.loaded > 0;
  const decoding = downloading && state.received;
  // What a screen reader hears (`spoken`) has no byte counts: they would be re-announced constantly.
  const { text: message, spoken } = source.file ? { text: "Reading your file…", spoken: "Reading your file" } : progressText(state.phase, state);
  // S12: a coarse LOD is on screen and usable while the full scene downloads behind it.
  const detail = state.phase === "detail" && !state.loading && !state.error;
  const blocked = state.loading || !!state.error || lost;
  return <div className="viewer" ref={frame}>
    <div className="viewer-top"><span><span className="live-dot" /> INTERACTIVE 3D</span><span>{source.sample ? "SAMPLE SCENE" : source.preview ? "QUICK PREVIEW" : "GAUSSIAN SPLAT"}</span></div>
    <div className="viewer-canvas" ref={container}
      onFocus={event => setKeyboardFocus(event.target instanceof HTMLCanvasElement && event.target.matches(":focus-visible"))}
      onBlur={() => setKeyboardFocus(false)}
      // A click focuses the canvas without :focus-visible; a later viewer key should still show the keyboard hint.
      onKeyDown={event => { if (event.target instanceof HTMLCanvasElement && keyAction(event)) setKeyboardFocus(true); }} />
    {/* Hidden: read only as the canvas description, not a second time as page text. */}
    <p id={helpId} hidden>{KEYBOARD_HELP}.</p>
    <div className="crosshair tl" /><div className="crosshair tr" /><div className="crosshair bl" /><div className="crosshair br" />
    {lost ? <div className="viewer-message error" role="alert"><AlertCircle size={25} aria-hidden="true" /><span>The 3D view stopped because the graphics context was lost (the GPU was reset or the browser reclaimed it).</span><button type="button" onClick={reload}>Reload scene</button></div>
      : <>
        {state.loading && <div className="viewer-message"><LoaderCircle className="spin" size={24} aria-hidden="true" />
          <span role="status">{state.notice && <span className="viewer-notice">{state.notice} </span>}<span className="sr-only">{spoken}</span><span aria-hidden="true">{message}</span></span>
          {downloading && !decoding && state.total > 0 && <progress value={state.loaded} max={state.total} aria-label="Scene download progress" />}</div>}
        {state.error && <div className="viewer-message error" role="alert"><AlertCircle size={25} aria-hidden="true" /><span>{state.error}</span>{state.retry && <button type="button" onClick={reload}>Reload scene</button>}</div>}
        {detail && <div className="viewer-detail"><span role="status">{state.notice && <span className="viewer-notice">{state.notice} </span>}<span className="sr-only">{spoken}</span><span aria-hidden="true">{message}</span></span>
          {state.loaded > 0 && !state.received && state.total > 0 && <progress value={state.loaded} max={state.total} aria-label="Full detail download progress" />}</div>}
      </>}
    <div className="viewer-bottom"><div><h3>{source.name}</h3><p>{source.sample ? <>Viewer sample by <a href="https://sparkjs.dev/" target="_blank" rel="noreferrer">Spark ↗</a></> : source.caption ?? "Your captured world"}{state.count > 0 && <> · {(state.count / 1000).toFixed(0)}k splats</>}{!state.loading && !detail && state.notice && <> · Showing the full PLY (the SPZ could not be decoded)</>}</p></div>
      <div className="viewer-tools"><button disabled={blocked} title={rotating ? "Pause rotation" : "Rotate scene"} aria-label={rotating ? "Pause rotation" : "Rotate scene"} onClick={() => { controls.current?.rotate(!rotating); setRotating(!rotating); }}>{rotating ? <Pause size={16} /> : <Play size={16} />}</button><button disabled={blocked} title="Reset view" aria-label="Reset view" onClick={() => controls.current?.reset()}><RotateCcw size={16} /></button><button title="Fullscreen" aria-label="Fullscreen" onClick={() => { const promise = document.fullscreenElement ? document.exitFullscreen() : frame.current?.requestFullscreen(); promise?.catch(() => {}); }}><Expand size={16} /></button></div>
    </div>
    {!blocked && <div className="viewer-hint" aria-hidden="true"><Move size={13} /> {keyboardFocus ? KEYBOARD_HELP : "Drag to orbit · Scroll to zoom · Right-drag to pan"}</div>}
  </div>;
}
