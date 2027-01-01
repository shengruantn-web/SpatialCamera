import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

let xr;
before(async () => {
  const result = await build({ entryPoints: ['lib/viewer-xr.ts'], bundle: true, write: false, format: 'esm', platform: 'neutral' });
  xr = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
});

/** A stubbed navigator.xr that records the modes it is asked about. */
function stubXr(answer) {
  const asked = [];
  return { asked, isSessionSupported(mode) { asked.push(mode); return typeof answer === 'function' ? answer(mode) : Promise.resolve(answer); } };
}

test('detection: immersive-vr supported only on a plain true', async () => {
  const yes = stubXr(true);
  assert.equal(await xr.detectImmersiveVr(yes), true);
  assert.deepEqual(yes.asked, ['immersive-vr']);
  assert.equal(await xr.detectImmersiveVr(stubXr(false)), false);
  // A truthy non-boolean is not a yes.
  assert.equal(await xr.detectImmersiveVr(stubXr('true')), false);
  assert.equal(await xr.detectImmersiveVr(stubXr(undefined)), false);
});

test('detection: no navigator.xr, a broken one, or a rejection reads as unsupported', async () => {
  assert.equal(await xr.detectImmersiveVr(undefined), false);
  assert.equal(await xr.detectImmersiveVr(null), false);
  assert.equal(await xr.detectImmersiveVr({}), false);
  // An iframe without allow="xr-spatial-tracking" rejects with SecurityError.
  assert.equal(await xr.detectImmersiveVr(stubXr(() => Promise.reject(new DOMException('blocked', 'SecurityError')))), false);
  // A synchronous throw as well.
  assert.equal(await xr.detectImmersiveVr(stubXr(() => { throw new Error('boom'); })), false);
});

function run(events, from = xr.XR_INITIAL) {
  return events.reduce((state, event) => xr.xrReducer(state, event), from);
}
const supported = () => run([{ type: 'support', supported: true }]);

test('state: support is recorded and unchanged support keeps the same object', () => {
  const state = supported();
  assert.equal(state.support, 'supported');
  assert.equal(xr.xrReducer(state, { type: 'support', supported: true }), state);
  assert.equal(run([{ type: 'support', supported: false }]).support, 'unsupported');
});

test('state: enter → entered → exited, with a plain-text message at each step', () => {
  let state = xr.xrReducer(supported(), { type: 'enter' });
  assert.equal(state.phase, 'entering');
  assert.equal(state.message, 'Entering VR…');
  state = xr.xrReducer(state, { type: 'entered' });
  assert.equal(state.phase, 'presenting');
  assert.match(state.message, /Viewing in VR/);
  state = xr.xrReducer(state, { type: 'exited' });
  assert.equal(state.phase, 'idle');
  assert.equal(state.message, 'Left VR.');
  assert.equal(state.error, false);
});

test('state: enter is ignored unless supported and idle', () => {
  assert.equal(xr.xrReducer(xr.XR_INITIAL, { type: 'enter' }), xr.XR_INITIAL);
  const unsupported = run([{ type: 'support', supported: false }]);
  assert.equal(xr.xrReducer(unsupported, { type: 'enter' }), unsupported);
  const entering = xr.xrReducer(supported(), { type: 'enter' });
  assert.equal(xr.xrReducer(entering, { type: 'enter' }), entering);
  const presenting = xr.xrReducer(entering, { type: 'entered' });
  assert.equal(xr.xrReducer(presenting, { type: 'enter' }), presenting);
});

test('state: a failed attempt returns to idle with an error, and a retry clears it', () => {
  const failed = run([{ type: 'enter' }, { type: 'failed' }], supported());
  assert.equal(failed.phase, 'idle');
  assert.equal(failed.error, true);
  assert.match(failed.message, /VR could not start/);
  const retry = xr.xrReducer(failed, { type: 'enter' });
  assert.equal(retry.error, false);
  assert.equal(retry.phase, 'entering');
  // A late failure (the session did start) changes nothing.
  const presenting = run([{ type: 'enter' }, { type: 'entered' }], supported());
  assert.equal(xr.xrReducer(presenting, { type: 'failed' }), presenting);
});

test('state: exited from idle is ignored; dismiss clears only an idle message', () => {
  const idle = supported();
  assert.equal(xr.xrReducer(idle, { type: 'exited' }), idle);
  const left = run([{ type: 'enter' }, { type: 'entered' }, { type: 'exited' }], idle);
  assert.equal(xr.xrReducer(left, { type: 'dismiss' }).message, '');
  const failed = run([{ type: 'enter' }, { type: 'failed' }], idle);
  assert.deepEqual(xr.xrReducer(failed, { type: 'dismiss' }), { ...failed, message: '', error: false });
  const presenting = run([{ type: 'enter' }, { type: 'entered' }], idle);
  assert.equal(xr.xrReducer(presenting, { type: 'dismiss' }), presenting);
  assert.equal(xr.xrReducer(idle, { type: 'dismiss' }), idle);
});

test('state: reset starts detection over from any phase', () => {
  const presenting = run([{ type: 'enter' }, { type: 'entered' }], supported());
  assert.deepEqual(xr.xrReducer(presenting, { type: 'reset' }), xr.XR_INITIAL);
});

test('button: never a dead control', () => {
  // Unknown or unsupported: hidden, scene or not.
  assert.equal(xr.xrButton(xr.XR_INITIAL, true).visible, false);
  assert.equal(xr.xrButton(run([{ type: 'support', supported: false }]), true).visible, false);
  // Supported but no scene on screen (loading, failed, context lost): hidden.
  assert.equal(xr.xrButton(supported(), false).visible, false);
  assert.deepEqual(xr.xrButton(supported(), true), { visible: true, label: 'View in VR', busy: false });
  // Starting or running: stays, even if the scene goes away, so there is always a way out.
  const entering = xr.xrReducer(supported(), { type: 'enter' });
  assert.deepEqual(xr.xrButton(entering, false), { visible: true, label: 'View in VR', busy: true });
  const presenting = xr.xrReducer(entering, { type: 'entered' });
  assert.deepEqual(xr.xrButton(presenting, false), { visible: true, label: 'Exit VR', busy: false });
});

test('note: shown while starting, running or after a failure; "Left VR." is only read out', () => {
  const idle = supported();
  assert.equal(xr.xrNoteVisible(idle), false);
  assert.equal(xr.xrNoteVisible(xr.xrReducer(idle, { type: 'enter' })), true);
  assert.equal(xr.xrNoteVisible(run([{ type: 'enter' }, { type: 'entered' }], idle)), true);
  assert.equal(xr.xrNoteVisible(run([{ type: 'enter' }, { type: 'failed' }], idle)), true);
  assert.equal(xr.xrNoteVisible(run([{ type: 'enter' }, { type: 'entered' }, { type: 'exited' }], idle)), false);
});

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ≉ ${expected}`);
/** Where R_y(yaw) sends the camera's forward axis (0, 0, −1). */
const forward = yaw => ({ x: -Math.sin(yaw), z: -Math.cos(yaw) });

test('start yaw: the rig faces the orbit target', () => {
  // The default framing: camera on +Z looking down −Z needs no turn.
  close(xr.vrStartYaw({ x: 0, y: 0, z: 5 }, { x: 0, y: 0, z: 0 }), 0);
  for (const [position, target] of [
    [{ x: 3, y: 1, z: 0 }, { x: 0, y: 0, z: 0 }],
    [{ x: -2, y: 0, z: -2 }, { x: 1, y: 4, z: 1 }],
    [{ x: 0.1, y: 0.08, z: 1.65 }, { x: 0, y: 0, z: 0 }],
    [{ x: 0, y: 0, z: -5 }, { x: 0, y: 0, z: 0 }],
  ]) {
    const yaw = xr.vrStartYaw(position, target);
    const dx = target.x - position.x, dz = target.z - position.z, h = Math.hypot(dx, dz);
    const f = forward(yaw);
    close(f.x, dx / h);
    close(f.z, dz / h);
  }
});

test('start yaw: straight above or below the target, or on it, faces −Z', () => {
  assert.equal(xr.vrStartYaw({ x: 0, y: 5, z: 0 }, { x: 0, y: 0, z: 0 }), 0);
  assert.equal(xr.vrStartYaw({ x: 1, y: -5, z: 1 }, { x: 1, y: 0, z: 1 }), 0);
  assert.equal(xr.vrStartYaw({ x: 1, y: 2, z: 3 }, { x: 1, y: 2, z: 3 }), 0);
  assert.ok(Number.isFinite(xr.vrStartYaw({ x: NaN, y: 0, z: 0 }, { x: 0, y: 0, z: 0 })));
});

test('move speed: a quarter of the viewing distance per second, else 1', () => {
  assert.equal(xr.vrMoveSpeed(8), 2);
  assert.equal(xr.vrMoveSpeed(0.4), 0.1);
  for (const bad of [0, -3, NaN, Infinity]) assert.equal(xr.vrMoveSpeed(bad), 1);
});
