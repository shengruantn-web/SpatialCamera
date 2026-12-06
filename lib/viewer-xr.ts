/**
 * "View in VR" (PRD R5.5, S16): WebXR support detection and the state behind the viewer's VR button. Pure, so it
 * is testable without a headset; components/SplatViewer.tsx owns the session itself (through Spark's SparkXr).
 *
 * The button exists only while `immersive-vr` is supported and a scene is on screen, so it is never a dead control.
 */
import type { Vec3 } from "./viewer-keys";

/** The part of `navigator.xr` detection needs. */
export type XrSystemLike = { isSessionSupported(mode: "immersive-vr"): Promise<boolean> };

/**
 * Whether this browser can start an `immersive-vr` session. Never throws: no `navigator.xr` (most desktop
 * browsers, insecure origins), a rejection (an iframe whose embedder did not allow `xr-spatial-tracking`) and
 * anything but a plain `true` all read as unsupported.
 */
export async function detectImmersiveVr(xr: XrSystemLike | null | undefined): Promise<boolean> {
  if (!xr || typeof xr.isSessionSupported !== "function") return false;
  try { return (await xr.isSessionSupported("immersive-vr")) === true; } catch { return false; }
}

export type XrState = {
  support: "unknown" | "supported" | "unsupported";
  phase: "idle" | "entering" | "presenting";
  /** Announced through the viewer's status region; plain text. */
  message: string;
  /** The last attempt to enter VR failed. */
  error: boolean;
};
export type XrEvent =
  | { type: "support"; supported: boolean }
  | { type: "enter" } // the button was pressed
  | { type: "entered" } // the session is presenting
  | { type: "failed" } // the attempt ended without presenting
  | { type: "exited" } // the session ended (the button, the headset, a scene change, a lost context)
  | { type: "dismiss" } // a new scene: drop a stale message
  | { type: "reset" }; // a new engine: detection starts over

export const XR_INITIAL: XrState = { support: "unknown", phase: "idle", message: "", error: false };
export const XR_MESSAGES = {
  entering: "Entering VR…",
  presenting: "Viewing in VR. Use the headset, or press Exit VR here, to leave.",
  failed: "VR could not start. Check that the headset is connected and that the browser may use it, then try again.",
  exited: "Left VR.",
} as const;

export function xrReducer(state: XrState, event: XrEvent): XrState {
  switch (event.type) {
    case "support": {
      const support = event.supported ? "supported" : "unsupported";
      return support === state.support ? state : { ...state, support };
    }
    case "enter":
      if (state.support !== "supported" || state.phase !== "idle") return state;
      return { ...state, phase: "entering", message: XR_MESSAGES.entering, error: false };
    case "entered":
      if (state.phase === "presenting") return state;
      return { ...state, phase: "presenting", message: XR_MESSAGES.presenting, error: false };
    case "failed":
      if (state.phase !== "entering") return state;
      return { ...state, phase: "idle", message: XR_MESSAGES.failed, error: true };
    case "exited":
      if (state.phase === "idle") return state;
      return { ...state, phase: "idle", message: XR_MESSAGES.exited, error: false };
    case "dismiss":
      if (state.phase !== "idle" || (!state.message && !state.error)) return state;
      return { ...state, message: "", error: false };
    case "reset":
      return XR_INITIAL;
  }
}

/**
 * What the VR button shows. Hidden unless VR is supported and a scene is ready; once a session is starting or
 * running it stays, so the way out never disappears under the user.
 */
export function xrButton(state: XrState, sceneReady: boolean): { visible: boolean; label: string; busy: boolean } {
  return {
    visible: state.support === "supported" && (sceneReady || state.phase !== "idle"),
    label: state.phase === "presenting" ? "Exit VR" : "View in VR",
    busy: state.phase === "entering",
  };
}

/** Whether the viewer's VR note is shown on screen (it is always read out): while VR starts or runs, or after a failure. */
export function xrNoteVisible(state: XrState): boolean {
  return Boolean(state.message) && (state.phase !== "idle" || state.error);
}

/**
 * The yaw (radians about +Y) that turns a VR rig standing at `position` to face `target`: three.js cameras look
 * down −Z, so this solves R_y(yaw)·(0, 0, −1) ∥ (target − position) in the horizontal plane. Straight above or
 * below the target there is no heading to keep, and the rig faces −Z.
 */
export function vrStartYaw(position: Vec3, target: Vec3): number {
  const dx = target.x - position.x, dy = target.y - position.y, dz = target.z - position.z;
  const horizontal = Math.hypot(dx, dz);
  if (!(horizontal > Math.hypot(dx, dy, dz) * 1e-6)) return 0;
  return Math.atan2(-dx, -dz);
}

/**
 * Thumbstick speed in scene units per second: crossing the desktop framing distance takes four seconds at full
 * tilt, whatever the reconstruction's scale (Nerfstudio scenes have none). Falls back to 1 unit/s.
 */
export function vrMoveSpeed(viewDistance: number): number {
  return Number.isFinite(viewDistance) && viewDistance > 0 ? viewDistance / 4 : 1;
}
