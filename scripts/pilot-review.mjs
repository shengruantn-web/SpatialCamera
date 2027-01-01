#!/usr/bin/env node
// Offline S28 review. No network, credentials, writes, or report paths in output.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { renderPilotReview } from "./pilot-print.mjs";

const usage = `Spatial Camera · ten-scene pilot
  --template                       Print a blank cohort
  --outcomes cohort.json           Print its empty score sheet
  --attempt [report.json]          Print an attempt to copy, optionally using a saved report
  cohort.json outcomes.json [--json | --html]

Keep reports beside outcomes.json. Save each report before retrying.
See docs/plan/pilot-review.md for instructions.`;

const blankAttempt = {
  capture_id: null, report: null, wall_minutes: null, worker_minutes: null,
  support_minutes: null, storage_cost: null, accepted: null, rejection_reason: null,
};
const blankCohort = {
  backend: "", hardware: "", scenes: Array.from({ length: 10 }, (_, i) => `S${String(i + 1).padStart(2, "0")}`),
};

class InputError extends Error {}
function check(condition, message) {
  if (!condition) throw new InputError(message);
}
const object = (item) => item !== null && typeof item === "object" && !Array.isArray(item);
const label = (value) => typeof value === "string" && !!value.trim() && value.length <= 128 && !/\p{C}/u.test(value);
const measurement = (value) => value === null || (Number.isFinite(value) && value >= 0 && value <= 1e9);
const decision = (value) => value === null || typeof value === "boolean";
const captureId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const reportName = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,160}\.json$/.test(value);
const render = (value) => console.log(JSON.stringify(value, null, 2));

function fields(item, template, where) {
  check(object(item) && Object.keys(item).length === Object.keys(template).length &&
    Object.keys(template).every((key) => Object.hasOwn(item, key)), `${where} needs the exact template fields.`);
}

function decode(text, where) {
  // Parse for syntax first. In valid JSON only object keys have a colon after their
  // closing quote. Read complete strings so braces and colons inside notes are inert.
  const result = JSON.parse(text);
  const sets = [];
  for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}]/gu)) {
    if (token === "{") sets.push(new Set());
    else if (token === "}") sets.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1));
      const fields = sets.at(-1);
      check(!fields.has(key), where + " contains duplicate JSON fields. Keep every attempt under one key.");
      fields.add(key);
    }
  }
  return result;
}

function load(path, where, limit = 128 * 1024) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error();
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes) !== stat.size) throw new Error();
    return decode(new TextDecoder("utf-8", { fatal: true }).decode(bytes), where);
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError(`${where} needs a readable local JSON file of at most ${limit / 1024} KiB. Check spelling and JSON syntax.`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function sheet(cohort) {
  fields(cohort, blankCohort, "Cohort");
  const { backend, hardware, scenes } = cohort;
  check(label(backend) && label(hardware), "Enter the backend and hardware in the cohort first.");
  check(Array.isArray(scenes) && scenes.length === 10 &&
    scenes.every((id) => typeof id === "string" && /^[A-Z][A-Z0-9_-]{0,19}$/.test(id)) &&
    new Set(scenes).size === 10, "Declare exactly ten distinct anonymous scene codes such as S01.");
  return {
    cohort_sha256: createHash("sha256").update(JSON.stringify({ backend, hardware, scenes })).digest("hex"),
    currency: null, worker_per_hour: null, support_per_hour: null,
    batch_accepted: null, paid: null, reordered: null,
    scenes: scenes.map((id) => ({
      id, same_inputs: null, baseline_minutes: null, pilot_minutes: null, attempts: [],
    })),
  };
}

function readReport(path, where, expectedId) {
  const report = load(path, where, 16 * 1024);
  const invalid = `${where} needs a matching v1 current-attempt report.`;
  const id = report?.capture_id;
  check(report?.schema_version === 1 && report.scope === "current_attempt" && captureId(id) &&
    (expectedId === undefined || id === expectedId), invalid);
  const { source_kind: source, status, alignment_ratio: ratio, timestamps_ms: times,
    declared_photo_count: photos, extracted_frame_count: frames, artifacts } = report;
  const count = (n) => Number.isSafeInteger(n) && n >= 0;
  const validCount = (n) => count(n) && n > 0 && n <= 200;
  check((source === "photos" && validCount(photos) && frames === null) ||
    (source === "video" && photos === null && (frames === null || validCount(frames))), invalid);
  check(measurement(ratio) && (ratio === null || ratio <= 1), invalid);
  const stages = ["queued", "previewing", "aligning", "training", "exporting", "ready", "failed"];
  check(object(times) && stages.every((key) => times[key] === null || count(times[key])), invalid);
  const stamps = stages.map((key) => times[key]).filter((stamp) => stamp !== null);
  check(stamps.every((stamp, i) => !i || stamp >= stamps[i - 1]), invalid);
  const validFile = (item, suffix) => object(item) && item.path === `/api/captures/${id}/${suffix}` &&
    (item.bytes === null || (count(item.bytes) && item.bytes > 0));
  check(object(artifacts) && ((status === "failed" && times.ready === null && !Object.keys(artifacts).length) ||
    (status === "ready" && times.failed === null && validFile(artifacts.ply, "result.ply?download"))), invalid);
  // Never follow report links. Validate known v1 artifacts, ignore future names.
  for (const [key, path] of [["spz", "scene"], ["lod_spz", "scene?lod=0"]]) {
    if (Object.hasOwn(artifacts, key)) check(validFile(artifacts[key], path), invalid);
  }
  if (Object.hasOwn(artifacts, "colmap_zip")) {
    const matches = (file) => file.bytes !== null && typeof file.sha256 === "string" && /^[a-f0-9]{64}$/.test(file.sha256);
    check(source === "photos" && validFile(artifacts.colmap_zip, "research.zip") &&
      matches(artifacts.colmap_zip) && matches(artifacts.ply), invalid);
  }
  return { id, status, ratio, queued: times.queued, end: stamps.at(-1) ?? null, source, photos };
}

function median(numbers) {
  if (!numbers.length) return null;
  const sorted = numbers.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  // Avoid treating (0.85 + 0.95) / 2 as just below the 90% aim.
  return sorted.length % 2 ? sorted[mid] : Number(((sorted[mid - 1] + sorted[mid]) / 2).toPrecision(15));
}

function score(cohort, outcomes, folder) {
  const template = sheet(cohort);
  fields(outcomes, template, "Outcomes");
  check(outcomes.cohort_sha256 === template.cohort_sha256, "Cohort changed. Use the original declaration and matching score sheet.");
  const { currency, worker_per_hour, support_per_hour, batch_accepted, paid, reordered, scenes } = outcomes;
  check(currency === null || (typeof currency === "string" && /^[A-Z]{3}$/.test(currency)), "Use a three-letter currency code or null.");
  check([worker_per_hour, support_per_hour].every(measurement), "Use nonnegative hourly rates or null.");
  check([batch_accepted, paid, reordered].every(decision), "Use true, false or null for each batch decision.");
  check(Array.isArray(scenes) && scenes.length === 10, "Keep all ten outcome rows, including unstarted scenes.");
  const ids = new Set(), captures = new Map(), reports = new Set();
  const first = { ready: 0, failed: 0, unfinished: 0, unstarted: 0 };
  const totals = { wall_minutes: 0, worker_minutes: 0, support_minutes: 0, storage_cost: 0 };
  const paired = { count: 0, baseline_minutes: null, pilot_minutes: null, difference_minutes: null };
  const followups = { retries: 0, reshoots: 0, unknown: 0 };
  const ratios = [];
  let accepted = 0, pending = 0, rejected = 0, incomplete = 0, attempts = 0, failed = 0;

  const rows = scenes.map((scene, i) => {
    const row = `Scene row ${i + 1}`;
    fields(scene, template.scenes[0], row);
    check(cohort.scenes.includes(scene.id) && !ids.has(scene.id), `${row} needs a unique code from the cohort.`);
    ids.add(scene.id);
    check(Array.isArray(scene.attempts) && scene.attempts.length <= 20, `${row} allows up to 20 attempts.`);
    check(decision(scene.same_inputs) && measurement(scene.baseline_minutes) && measurement(scene.pilot_minutes),
      `${row} needs same_inputs and nonnegative hands-on minutes or null.`);
    let previous;
    const history = scene.attempts.map((attempt, j) => {
      const where = `${row}, attempt ${j + 1}`;
      fields(attempt, blankAttempt, where);
      const { capture_id: id, report, accepted: choice, rejection_reason: reason } = attempt;
      check(captureId(id) || (report === null && id === null), `${where} needs the Studio capture ID.`);
      check(!previous || previous.status === "failed" || previous.accepted === false,
        `${where} must follow a failure or a rejected delivery.`);
      const prior = captures.get(id);
      check(!prior || (prior === previous && prior.status === "failed"), `${where} reuses a capture outside its failed retry chain.`);
      let result = { status: "unfinished", ratio: null };
      if (report !== null) {
        check(reportName(report) && !reports.has(report.toLowerCase()),
          `${where} needs a unique report filename beside the outcomes file.`);
        reports.add(report.toLowerCase());
        result = readReport(join(folder, report), where, id);
        if (previous) {
          check(previous.queued !== null && result.queued !== null && result.queued > previous.queued &&
            (previous.end === null || result.queued >= previous.end), `${where} needs distinct chronological submission times.`);
        }
        check(!prior || (prior.source === result.source && prior.photos === result.photos), `${where} changed source on retry.`);
      }
      check(decision(choice) && (result.status === "ready" || choice === null) &&
        (choice === false ? label(reason) : reason === null), `${where} needs an acceptance decision only for ready work and a reason for rejection.`);
      for (const key of Object.keys(totals)) {
        check(measurement(attempt[key]), `${where} needs nonnegative ${key} or null.`);
        if (attempt[key] === null) totals[key] = null;
        else if (totals[key] !== null) totals[key] += attempt[key];
      }
      check(attempt.wall_minutes === null || attempt.worker_minutes === null ||
        attempt.worker_minutes <= attempt.wall_minutes, `${where} has more worker_minutes than elapsed wall_minutes.`);
      if (previous) followups[id === null ? "unknown" : prior ? "retries" : "reshoots"]++;
      if (result.status === "failed") failed++;
      attempts++;
      previous = { ...result, accepted: choice };
      if (id !== null) captures.set(id, previous);
      return { status: result.status, alignment_ratio: result.ratio, accepted: choice };
    });
    first[history[0]?.status ?? "unstarted"]++;
    if (history[0]?.alignment_ratio != null) ratios.push(history[0].alignment_ratio);
    const complete = previous && previous.status !== "unfinished";
    if (!complete) incomplete++;
    else if (previous.accepted === true) accepted++;
    else if (previous.accepted === false) rejected++;
    else if (previous.status === "ready") pending++;
    const comparable = !!complete && scene.same_inputs === true && scene.baseline_minutes !== null && scene.pilot_minutes !== null;
    if (comparable) {
      paired.count++;
      paired.baseline_minutes = (paired.baseline_minutes ?? 0) + scene.baseline_minutes;
      paired.pilot_minutes = (paired.pilot_minutes ?? 0) + scene.pilot_minutes;
    }
    return { id: scene.id, attempts: history, comparable };
  });

  const middle = median(ratios);
  if (paired.count) paired.difference_minutes = paired.pilot_minutes - paired.baseline_minutes;
  const blockers = [];
  if (!accepted) blockers.push("no accepted scenes");
  if (incomplete) blockers.push("unstarted or unfinished scenes");
  if (pending) blockers.push("pending scene decisions");
  if ([currency, worker_per_hour, support_per_hour, totals.worker_minutes, totals.support_minutes, totals.storage_cost].includes(null)) {
    blockers.push("missing currency, rates or costs");
  }
  const cost = (minutes, rate) => minutes === null || rate === null ? null : minutes * rate / 60;
  const worker = cost(totals.worker_minutes, worker_per_hour);
  const support = cost(totals.support_minutes, support_per_hour);
  const total = [worker, support, totals.storage_cost].includes(null) ? null : worker + support + totals.storage_cost;
  return {
    cohort_sha256: template.cohort_sha256, first,
    registration: { recorded: ratios.length, missing: 10 - ratios.length, median: middle },
    provisional_aims: { ready_8_of_10: first.ready >= 8, median_90_percent: middle === null ? null : middle >= 0.9 },
    attempts, failed_attempts: failed, followups, incomplete, accepted, rejected, pending,
    paired, totals, costs: { currency, worker, support, storage: totals.storage_cost, total,
      per_accepted: blockers.length ? null : total / accepted, blockers },
    decisions: { batch_accepted, paid, reordered }, scenes: rows,
  };
}

function summarize(result) {
  const { first, registration, paired, totals, costs, decisions, followups, provisional_aims: aims } = result;
  const show = (value) => value === null ? "unknown" : Number(value.toFixed(4));
  const yes = (value) => value === null ? "unknown" : value ? "yes" : "no";
  const percent = (ratio) => ratio === null ? "unknown" : `${show(100 * ratio)}%`;
  console.log([
    "First attempts · 10 declared scenes · provisional aims",
    `Ready ${first.ready}/10 (aim ≥8 met? ${yes(aims.ready_8_of_10)}) · failed ${first.failed} · unfinished ${first.unfinished} · unstarted ${first.unstarted}`,
    `Median registration ${percent(registration.median)} (aim ≥90% met? ${yes(aims.median_90_percent)}) · recorded ${registration.recorded}/10 · missing ${registration.missing}`,
    "",
    ...result.scenes.map((scene) => {
      const trail = scene.attempts.map((entry) =>
        `${entry.status} (${percent(entry.alignment_ratio)})${entry.status === "ready" ? " accepted? " + yes(entry.accepted) : ""}`);
      return `${scene.id}  ${trail.join(" → ") || "unstarted"}`;
    }),
    "",
    `All attempts ${result.attempts} · Failed attempts ${result.failed_attempts} · Incomplete scenes ${result.incomplete}`,
    `Retries ${followups.retries} · Reshoots ${followups.reshoots} · Unidentified ${followups.unknown}`,
    `Latest ready deliveries · ${result.accepted} accepted · ${result.rejected} rejected · ${result.pending} awaiting decision`,
    `Paired hands-on minutes (${paired.count}/10) · baseline ${show(paired.baseline_minutes)} · pilot ${show(paired.pilot_minutes)} · pilot minus baseline ${show(paired.difference_minutes)}`,
    `Summed minutes · wall ${show(totals.wall_minutes)} · worker ${show(totals.worker_minutes)} · support ${show(totals.support_minutes)}`,
    `Costs (${costs.currency ?? "currency unknown"}) · worker ${show(costs.worker)} · support ${show(costs.support)} · storage ${show(costs.storage)} · total ${show(costs.total)}`,
    costs.blockers.length ? `Unquotable · ${costs.blockers.join(", ")}` : `Cost per accepted scene ${costs.currency} ${show(costs.per_accepted)}`,
    `Batch accepted? ${yes(decisions.batch_accepted)} · Paid? ${yes(decisions.paid)} · Reordered? ${yes(decisions.reordered)}`,
  ].join("\n"));
}

function main(args) {
  if (args.length === 1 && args[0] === "--help") return console.log(usage);
  if (args.length === 1 && args[0] === "--template") return render(blankCohort);
  if (args.length === 1 && args[0] === "--attempt") return render(blankAttempt);
  if (args.length === 2 && args[0] === "--attempt") {
    const name = basename(args[1]);
    check(reportName(name), "Use a report filename with letters, digits, underscores or hyphens and a .json extension.");
    const { id } = readReport(args[1], "Attempt");
    return render({ ...blankAttempt, capture_id: id, report: name });
  }
  if (args.length === 2 && args[0] === "--outcomes") return render(sheet(load(args[1], "Cohort")));
  check(args.length === 2 || (args.length === 3 && ["--json", "--html"].includes(args[2])), usage);
  const result = score(load(args[0], "Cohort"), load(args[1], "Outcomes"), dirname(args[1]));
  if (args[2] === "--html") process.stdout.write(renderPilotReview(result));
  else if (args[2]) render(result);
  else summarize(result);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof InputError ? error.message : "Could not review these local files.");
  process.exitCode = 1;
}
