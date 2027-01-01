/**
 * Keyboard control of the 3D viewer (PRD R4.4). OrbitControls only pans with the arrow keys, so a keyboard
 * user could not turn or zoom the scene. Pure math on plain vectors so it is testable without WebGL.
 *
 * Arrow keys orbit, Shift + arrow keys pan, + / − (or PageUp / PageDown) zoom, Home resets the view.
 */
export type Vec3 = { x: number; y: number; z: number };
export type KeyAction =
  | { kind: "orbit"; dTheta: number; dPhi: number }
  | { kind: "pan"; right: number; up: number }
  | { kind: "zoom"; factor: number }
  | { kind: "reset" };
export type KeyInput = { key: string; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean };

/** One key press turns the camera 7.5°, pans 5 % of the distance to the target, or zooms by 10 %. */
export const ORBIT_STEP = Math.PI / 24;
export const PAN_STEP = 0.05;
export const ZOOM_STEP = 0.9;
/** Text for the visible hint and the screen-reader description. */
/** The arrows move the camera (ArrowLeft takes it to the left), which turns the scene the other way, unlike a mouse drag. */
export const KEYBOARD_HELP = "Arrow keys orbit the camera · Shift+arrows pan · + and − zoom · Home resets";
/** ARIA writes the plus key as "Plus", since "+" separates the keys of one shortcut. */
export const KEY_SHORTCUTS = "ArrowLeft ArrowRight ArrowUp ArrowDown Shift+ArrowLeft Shift+ArrowRight Shift+ArrowUp Shift+ArrowDown Plus - PageUp PageDown Home";

/** The viewer action for a key press, or null to let the browser handle it (modified keys, Tab, …). */
export function keyAction({ key, shiftKey = false, ctrlKey = false, metaKey = false, altKey = false }: KeyInput): KeyAction | null {
  if (ctrlKey || metaKey || altKey) return null; // browser zoom, tab switching and screen-reader commands
  const arrow = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] } as Record<string, [number, number]>)[key];
  if (arrow) {
    const [h, v] = arrow;
    // Left moves the camera left around the target; up raises it (smaller polar angle).
    return shiftKey ? { kind: "pan", right: h * PAN_STEP, up: v * PAN_STEP } : { kind: "orbit", dTheta: h * ORBIT_STEP, dPhi: -v * ORBIT_STEP };
  }
  // "+" usually needs Shift, so Shift is ignored for the zoom and reset keys.
  if (key === "+" || key === "=" || key === "PageUp") return { kind: "zoom", factor: ZOOM_STEP };
  if (key === "-" || key === "_" || key === "PageDown") return { kind: "zoom", factor: 1 / ZOOM_STEP };
  if (key === "Home") return { kind: "reset" };
  return null;
}

const sub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const add = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const scale = (a: Vec3, s: number): Vec3 => ({ x: a.x * s, y: a.y * s, z: a.z * s });
const length = (a: Vec3) => Math.hypot(a.x, a.y, a.z);
const cross = (a: Vec3, b: Vec3): Vec3 => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const normalize = (a: Vec3): Vec3 => { const l = length(a); return l > 0 ? scale(a, 1 / l) : a; };

/** Keeps the camera off the poles, where the orbit's up direction (+Y) would flip. */
const POLE_MARGIN = 0.01;

/**
 * The camera position and orbit target after an orbit, pan or zoom (Y up, as OrbitControls assumes).
 * Distances stay within [minDistance, maxDistance]. "reset" is handled by the caller and returns the input.
 */
export function applyKeyAction(action: KeyAction, position: Vec3, target: Vec3, minDistance = 0, maxDistance = Infinity): { position: Vec3; target: Vec3 } {
  const offset = sub(position, target);
  const radius = length(offset);
  if (!(radius > 0) || action.kind === "reset") return { position, target };
  if (action.kind === "orbit") {
    const theta = Math.atan2(offset.x, offset.z) + action.dTheta;
    const phi = Math.min(Math.PI - POLE_MARGIN, Math.max(POLE_MARGIN, Math.acos(Math.min(1, Math.max(-1, offset.y / radius))) + action.dPhi));
    const next = { x: radius * Math.sin(phi) * Math.sin(theta), y: radius * Math.cos(phi), z: radius * Math.sin(phi) * Math.cos(theta) };
    return { position: add(target, next), target };
  }
  if (action.kind === "zoom") {
    const next = Math.min(maxDistance, Math.max(minDistance, radius * action.factor));
    return { position: add(target, scale(offset, next / radius)), target };
  }
  // Pan in the screen plane: camera right and camera up, scaled by the distance so a step feels the same at any zoom.
  const forward = scale(offset, -1 / radius);
  let right = cross(forward, { x: 0, y: 1, z: 0 });
  if (length(right) < 1e-6) right = { x: 1, y: 0, z: 0 }; // looking straight up or down
  right = normalize(right);
  const up = normalize(cross(right, forward));
  const shift = add(scale(right, action.right * radius), scale(up, action.up * radius));
  return { position: add(position, shift), target: add(target, shift) };
}
