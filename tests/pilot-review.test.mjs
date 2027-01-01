import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/pilot-review.mjs", import.meta.url));
const secret = "private-detail";

// Entirely synthetic reports and measurements, isolated to a disposable folder.
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "pilot-review-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function run(...args) {
    return spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", timeout: 30000 });
  }
  function ok(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /private-detail/);
    return result.stdout;
  }
  const write = (name, data) => writeFileSync(join(cwd, name), JSON.stringify(data));
  const cohort = { ...JSON.parse(ok("--template")), backend: "test", hardware: secret };
  write("cohort.json", cohort);
  const sheet = JSON.parse(ok("--outcomes", "cohort.json"));
  const attempt = JSON.parse(ok("--attempt"));
  const args = ["cohort.json", "outcomes.json"];
  function review(json = true) {
    write("outcomes.json", sheet);
    return json ? JSON.parse(ok(...args, "--json")) : ok(...args);
  }
  function reject(pattern) {
    write("cohort.json", cohort);
    write("outcomes.json", sheet);
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /private-detail/);
    assert.match(result.stderr, pattern);
  }
  function add(row, status, ratio, { id = `cap-${row}`, video = false, accepted = status === "ready" ? true : null } = {}) {
    const scene = sheet.scenes[row];
    const n = scene.attempts.length;
    const report = status === "unfinished" ? null : `row-${row}-try-${n}.json`;
    const entry = { ...attempt, report, capture_id: id, accepted, rejection_reason: accepted === false ? secret : null,
      worker_minutes: 30, support_minutes: 15, wall_minutes: 40, storage_cost: 1 };
    scene.attempts.push(entry);
    if (report) write(report, {
      schema_version: 1, scope: "current_attempt", capture_id: id, status, source_kind: video ? "video" : "photos",
      declared_photo_count: video ? null : 20, extracted_frame_count: null, alignment_ratio: ratio,
      timestamps_ms: { queued: n * 100, previewing: null, aligning: null, training: null, exporting: null,
        ready: null, failed: null, [status]: n * 100 + 50 },
      artifacts: status === "ready" ? {
        ply: { path: `/api/captures/${id}/result.ply?download`, bytes: null },
        future_asset: { path: secret },
      } : {},
    });
    return entry;
  }
  return { cwd, sheet, cohort, review, reject, add, write, run, ok };
}

test("an empty declaration preserves all ten unknowns, and a changed cohort cannot borrow its sheet", (t) => {
  const { cohort, sheet, review, reject } = fixture(t);
  const result = review();
  assert.equal(result.first.unstarted, 10);
  assert.deepEqual(result.registration, { recorded: 0, missing: 10, median: null });
  assert.equal(result.provisional_aims.median_90_percent, null);
  assert.equal(result.paired.pilot_minutes, null);
  assert.match(review(false), /Unquotable/);
  sheet.scenes[0].id = "S02";
  reject(/unique code/);
  sheet.scenes[0].id = "S01";
  cohort.backend = "changed";
  reject(/Cohort changed/);
  cohort.scenes[0] = "S02";
  reject(/ten distinct/);
  cohort.scenes.pop();
  reject(/ten distinct/);
});

test("retry recovery and a reshoot leave first fractions and readiness unchanged, with costs for every attempt", (t) => {
  const { sheet, review, add, reject } = fixture(t);
  Object.assign(sheet, { currency: "USD", worker_per_hour: 10, support_per_hour: 20,
    batch_accepted: true, paid: false, reordered: null });
  add(0, "failed", 0);
  add(0, "ready", 1);
  add(1, "ready", 0.85, { accepted: false });
  add(1, "ready", 1, { id: "new-id" });
  add(2, "ready", 0.95, { video: true });
  add(3, "ready", 1);
  for (let i = 4; i < 9; i++) add(i, "ready", null);
  add(9, "failed", null);
  for (const [i, same_inputs] of [true, false, true].entries()) {
    Object.assign(sheet.scenes[i], { same_inputs, baseline_minutes: 12, pilot_minutes: i === 2 ? null : 0 });
  }
  const result = review();
  assert.deepEqual(result.first, { ready: 8, failed: 2, unfinished: 0, unstarted: 0 });
  assert.deepEqual(result.registration, { recorded: 4, missing: 6, median: 0.9 });
  assert.deepEqual(result.provisional_aims, { ready_8_of_10: true, median_90_percent: true });
  assert.deepEqual(result.paired, { count: 1, baseline_minutes: 12, pilot_minutes: 0, difference_minutes: -12 });
  assert.deepEqual(result.followups, { retries: 1, reshoots: 1, unknown: 0 });
  assert.deepEqual(result.decisions, { batch_accepted: true, paid: false, reordered: null });
  assert.equal(result.attempts, 12);
  assert.equal(result.failed_attempts, 2);
  assert.equal(result.accepted, 9);
  assert.equal(result.costs.per_accepted, 132 / 9);
  assert.equal(result.totals.wall_minutes, 480);
  assert.match(review(false), /Ready 8\/10/);
  sheet.scenes[0].attempts[0].storage_cost = null;
  assert.equal(review().costs.per_accepted, null);
  sheet.scenes[0].attempts[0].storage_cost = -1;
  reject(/nonnegative storage_cost/);
});

test("unfinished retry, unknown decisions and zero accepted cannot be priced", (t) => {
  const { sheet, add, review } = fixture(t);
  Object.assign(sheet, { currency: "EUR", worker_per_hour: 0, support_per_hour: 0 });
  for (let i = 0; i < 10; i++) add(i, "failed", null);
  assert.deepEqual(review().costs.blockers, ["no accepted scenes"]);
  add(0, "ready", 1);
  add(1, "unfinished");
  add(2, "ready", 0.8, { accepted: null });
  const result = review();
  assert.equal(result.incomplete, 1);
  assert.equal(result.pending, 1);
  assert.equal(result.costs.per_accepted, null);
  assert.equal(result.first.failed, 10);
});

test("rejects cross-scene reuse, mismatched captures, duplicate snapshots and out-of-order retries", (t) => {
  const { cwd, add, reject, write } = fixture(t);
  const a = add(0, "failed", 0.3);
  const b = add(0, "ready", 0.9);
  const c = add(1, "unfinished");
  c.capture_id = a.capture_id;
  reject(/retry chain/);
  c.capture_id = "other";
  b.capture_id = secret;
  reject(/matching v1/);
  b.capture_id = a.capture_id;
  b.report = a.report;
  reject(/unique report/);
  b.report = "copy.json";
  const copy = JSON.parse(readFileSync(join(cwd, a.report)));
  write("copy.json", copy);
  reject(/chronological/);
  copy.alignment_ratio = 1.1;
  write("copy.json", copy);
  reject(/matching v1/);
});

test("report filenames are local, bounded and private even on errors", (t) => {
  const { cwd, add, reject } = fixture(t);
  const a = add(0, "ready", null);
  symlinkSync(join(cwd, a.report), join(cwd, secret + ".json"));
  a.report = "../" + secret + ".json";
  reject(/unique report/);
  a.report = secret + ".json";
  reject(/readable local/);
  a.report = "long.json";
  writeFileSync(join(cwd, a.report), secret.repeat(2000));
  reject(/16 KiB/);
  writeFileSync(join(cwd, a.report), secret);
  reject(/JSON syntax/);
});

test("a saved report prepares an attempt locally without inferring paid time or acceptance", (t) => {
  const { add, ok, review, sheet, cwd } = fixture(t);
  const a = add(0, "failed", 0.2);
  const filled = JSON.parse(ok("--attempt", join(cwd, a.report)));
  assert.deepEqual(filled, { ...JSON.parse(ok("--attempt")), capture_id: a.capture_id, report: a.report });
  sheet.scenes[0].attempts.push(JSON.parse(ok("--attempt")));
  const partial = review();
  assert.deepEqual(partial.followups, { retries: 0, reshoots: 0, unknown: 1 });
  assert.equal(partial.attempts, 2);
  assert.equal(partial.first.failed, 1);
  assert.equal(partial.incomplete, 10);
  assert.equal(partial.totals.worker_minutes, null);
  assert.equal(partial.costs.per_accepted, null);
});

test("v1 report fields, stage ordering and package correspondence are checked", (t) => {
  const { cwd, add, review, write, reject } = fixture(t);
  const a = add(0, "ready", 0.95);
  const data = JSON.parse(readFileSync(join(cwd, a.report)));
  const valid = { ...data, artifacts: {
    ply: { ...data.artifacts.ply, bytes: 1000, sha256: "a".repeat(64) },
    colmap_zip: { path: "/api/captures/cap-0/research.zip", bytes: 1234, sha256: "b".repeat(64) },
  }};
  write(a.report, valid);
  assert.equal(review().accepted, 1);
  for (const bad of [
    { ...valid, declared_photo_count: 201 },
    { ...valid, declared_photo_count: 0 },
    { ...valid, extracted_frame_count: 20 },
    { ...valid, artifacts: { ...valid.artifacts, ply: data.artifacts.ply } },
    { ...valid, artifacts: { ...valid.artifacts, colmap_zip: { ...valid.artifacts.colmap_zip, path: secret } } },
    { ...valid, artifacts: { ...valid.artifacts, colmap_zip: { ...valid.artifacts.colmap_zip, sha256: secret } } },
    { ...valid, timestamps_ms: { ...data.timestamps_ms, training: 60 } },
    { ...valid, timestamps_ms: { ...data.timestamps_ms, aligning: 15, training: 14 } },
    { ...valid, timestamps_ms: { ...data.timestamps_ms, failed: 11 } },
    { ...valid, source_kind: "video", declared_photo_count: null, extracted_frame_count: 1 },
  ]) {
    write(a.report, bad);
    reject(/matching v1/);
  }
  for (const n of [0, 201, 1.5]) {
    write(a.report, { ...data, source_kind: "video", declared_photo_count: null, extracted_frame_count: n });
    reject(/matching v1/);
  }
  write(a.report, { ...data, source_kind: "video", declared_photo_count: null, extracted_frame_count: 200 });
  assert.equal(review().first.ready, 1);
});

test("unknown costs stay unknown and zero baselines are compared in minutes", (t) => {
  const { add, sheet, review, reject } = fixture(t);
  for (let i = 0; i < 10; i++) add(i, "ready", null);
  Object.assign(sheet.scenes[0], { same_inputs: true, baseline_minutes: 0, pilot_minutes: 5 });
  const result = review();
  assert.equal(result.paired.difference_minutes, 5);
  assert.equal(result.registration.median, null);
  assert.equal(result.provisional_aims.median_90_percent, null);
  assert.equal(result.costs.per_accepted, null);
  sheet.scenes[0].attempts[0].worker_minutes = 41;
  reject(/worker_minutes/);
});

test("printable HTML omits private notes, capture identifiers and report paths", (t) => {
  const { add, ok, sheet, write } = fixture(t);
  add(0, "ready", 0.99, { accepted: false, id: "sensitive-identifier" });
  add(1, "unfinished");
  write("outcomes.json", sheet);
  const html = ok("cohort.json", "outcomes.json", "--html");
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /default-src 'none'/);
  assert.match(html, /Cost per accepted scene unavailable/);
  assert.match(html, /Rejected/);
  assert.match(html, /1 \/ 10/);
  assert.equal(html.match(/<th scope="row">/g).length, 10);
  assert.doesNotMatch(html, /<script|<img|<iframe|https?:\/\/|sensitive-identifier|row-0-try|\.json|\.zip|\.ply|\/api\//i);
});

test("a duplicated or escaped key cannot silently replace earlier attempts or decisions", (t) => {
  const { cwd, sheet, add, run, review } = fixture(t);
  const a = add(0, "failed", 0.7);
  const score = JSON.stringify(sheet).replace('"attempts":', '"attempts":[],"atte\\u006dpts":');
  writeFileSync(join(cwd, "outcomes.json"), score);
  const result = run("cohort.json", "outcomes.json");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /duplicate/i);
  assert.equal(result.stdout, "");
  const path = join(cwd, a.report);
  const body = readFileSync(path, "utf8");
  writeFileSync(path, body.replace('"status":', '"status":"ready","status":'));
  writeFileSync(join(cwd, "outcomes.json"), JSON.stringify(sheet));
  assert.match(run("cohort.json", "outcomes.json").stderr, /duplicate/i);
  const clean = JSON.parse(body);
  clean.future = { str: '"status":true, "{}":false', nested: [{ status: "uncounted" }, { status: 2 }] };
  writeFileSync(path, JSON.stringify(clean));
  assert.equal(review().first.failed, 1);
});
