import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

let keys;
before(async () => {
  const result = await build({ entryPoints: ['lib/viewer-keys.ts'], bundle: true, write: false, format: 'esm', platform: 'neutral' });
  keys = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
});

const near = (actual, expected, message) => {
  for (const axis of ['x', 'y', 'z']) assert.ok(Math.abs(actual[axis] - expected[axis]) < 1e-9, `${message}: ${axis} ${actual[axis]} ≠ ${expected[axis]}`);
};
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const origin = { x: 0, y: 0, z: 0 };

test('keys map to orbit, pan, zoom and reset; modified and unrelated keys are left to the browser', () => {
  assert.deepEqual(keys.keyAction({ key: 'ArrowLeft' }), { kind: 'orbit', dTheta: -keys.ORBIT_STEP, dPhi: -0 });
  assert.equal(keys.keyAction({ key: 'ArrowUp' }).dPhi, -keys.ORBIT_STEP);
  assert.deepEqual(keys.keyAction({ key: 'ArrowRight', shiftKey: true }), { kind: 'pan', right: keys.PAN_STEP, up: 0 });
  assert.deepEqual(keys.keyAction({ key: '+', shiftKey: true }), { kind: 'zoom', factor: keys.ZOOM_STEP });
  assert.deepEqual(keys.keyAction({ key: '=' }), { kind: 'zoom', factor: keys.ZOOM_STEP });
  assert.deepEqual(keys.keyAction({ key: 'PageDown' }), { kind: 'zoom', factor: 1 / keys.ZOOM_STEP });
  assert.deepEqual(keys.keyAction({ key: 'Home' }), { kind: 'reset' });
  for (const input of [{ key: 'Tab' }, { key: 'Enter' }, { key: ' ' }, { key: 'ArrowLeft', ctrlKey: true }, { key: '+', metaKey: true }, { key: 'ArrowUp', altKey: true }]) {
    assert.equal(keys.keyAction(input), null, JSON.stringify(input));
  }
});

test('orbiting keeps the distance to the target, and left then right returns to the start', () => {
  const target = { x: 1, y: 2, z: 3 };
  const start = { x: 1, y: 2, z: 8 };
  const left = keys.applyKeyAction(keys.keyAction({ key: 'ArrowLeft' }), start, target);
  assert.ok(left.position.x < target.x, 'ArrowLeft moves the camera to the left (−X when looking down −Z)');
  assert.ok(Math.abs(distance(left.position, target) - 5) < 1e-9);
  assert.deepEqual(left.target, target);
  const back = keys.applyKeyAction(keys.keyAction({ key: 'ArrowRight' }), left.position, target);
  near(back.position, start, 'left then right');
  const up = keys.applyKeyAction(keys.keyAction({ key: 'ArrowUp' }), start, target);
  assert.ok(up.position.y > start.y, 'ArrowUp raises the camera');
});

test('orbiting up stops short of the pole instead of flipping over it', () => {
  let state = { position: { x: 0, y: 0, z: 5 }, target: origin };
  for (let i = 0; i < 40; i++) state = keys.applyKeyAction(keys.keyAction({ key: 'ArrowUp' }), state.position, state.target);
  assert.ok(state.position.y > 4.99 && state.position.y < 5, `near the top: ${state.position.y}`);
  assert.ok(state.position.z > 0, 'still on the starting side');
});

test('zoom scales the distance within the limits', () => {
  const start = { x: 0, y: 0, z: 10 };
  const zin = keys.applyKeyAction(keys.keyAction({ key: '+' }), start, origin, 1, 20);
  near(zin.position, { x: 0, y: 0, z: 9 }, 'zoom in');
  const clampedIn = keys.applyKeyAction({ kind: 'zoom', factor: 0.01 }, start, origin, 2, 20);
  near(clampedIn.position, { x: 0, y: 0, z: 2 }, 'min distance');
  const clampedOut = keys.applyKeyAction({ kind: 'zoom', factor: 100 }, start, origin, 2, 20);
  near(clampedOut.position, { x: 0, y: 0, z: 20 }, 'max distance');
});

test('panning moves camera and target together in the screen plane', () => {
  const start = { x: 0, y: 0, z: 10 };
  const right = keys.applyKeyAction(keys.keyAction({ key: 'ArrowRight', shiftKey: true }), start, origin);
  near(right.target, { x: 0.5, y: 0, z: 0 }, 'target moves right by 5 % of the distance');
  near(right.position, { x: 0.5, y: 0, z: 10 }, 'camera moves with it');
  const up = keys.applyKeyAction(keys.keyAction({ key: 'ArrowUp', shiftKey: true }), start, origin);
  near(up.target, { x: 0, y: 0.5, z: 0 }, 'pan up');
  // Looking straight down there is no horizontal right vector; panning still works and stays finite.
  const top = keys.applyKeyAction({ kind: 'pan', right: 0.1, up: 0 }, { x: 0, y: 10, z: 0 }, origin);
  assert.ok(Object.values(top.position).every(Number.isFinite));
  assert.ok(Math.abs(distance(top.position, top.target) - 10) < 1e-9);
});

test('reset and a degenerate camera leave the view unchanged', () => {
  const start = { x: 0, y: 0, z: 10 };
  assert.deepEqual(keys.applyKeyAction({ kind: 'reset' }, start, origin), { position: start, target: origin });
  assert.deepEqual(keys.applyKeyAction({ kind: 'orbit', dTheta: 1, dPhi: 0 }, origin, origin), { position: origin, target: origin });
});
