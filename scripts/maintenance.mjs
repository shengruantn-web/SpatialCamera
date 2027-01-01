// One operator invocation makes at most one request. Keep diagnostics independent of input and response text.
import { validateHeaderName, validateHeaderValue } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const usage = "Usage: npm run maintenance -- (--check | --run) <origin>";
const statusFields = ["stale_leases", "due_deletions", "due_collections", "gc_gave_up", "cron_run_age_s", "manual_started_age_s", "manual_completed_age_s"];
const runFields = ["expired_leases", "purged_captures", "collected_captures", "orphan_objects_deleted"];
const errors = new Map([
  [401, ["Unauthorized operator."]],
  [404, ["Not found."]],
  [409, ["Scheduled maintenance is current."]],
  [429, ["Manual maintenance ran recently."]],
  [503, ["Maintenance storage unavailable.", "Maintenance was incomplete.",
    "Maintenance completion could not be confirmed.", "Maintenance could not be confirmed.", "Maintenance status unavailable."]],
]);
const hints = {
  401: "Unauthorized maintenance request.",
  404: "Maintenance is disabled or unavailable on this version.",
  409: "A recent scheduled heartbeat prevents a manual run.",
  429: "The manual run cooldown is active.",
  503: "Partial failure or storage unavailable. Check status before attempting another pass.",
};

function originOf(input) {
  // Check the spelling first. URL normalizes dot segments, backslashes and empty userinfo.
  if (!/^https?:\/\/[^\s/@?#\\]+\/?$/i.test(input) || /[\x00-\x20\x7f]/.test(input)) return null;
  try {
    const url = new URL(input);
    const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
    return url.protocol === "https:" || loopback ? url.origin : null;
  } catch { return null; }
}

function gatewayHeaders(raw) {
  const data = JSON.parse(raw ?? "{}");
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
  const headers = new Headers();
  const reserved = /^(?:authorization|host|x-job-lease|x-spatial-maintenance|forwarded|x-forwarded-.+|oai-authenticated-.+|cf-access-authenticated-.+|cf-access-jwt-assertion|remote-user|x-(?:authenticated|auth-request|remote|original)-.+|connection|content-length|transfer-encoding|proxy-authorization|upgrade)$/i;
  for (const [name, value] of Object.entries(data)) {
    validateHeaderName(name);
    if (typeof value !== "string" || reserved.test(name) || headers.has(name)) throw new Error();
    validateHeaderValue(name, value);
    headers.set(name, value);
  }
  return headers;
}

export async function main(args = process.argv.slice(2), env = process.env) {
  const [mode, target] = args;
  const origin = originOf(target);
  if (args.length !== 2 || !["--check", "--run"].includes(mode) || !origin) {
    console.error(usage);
    return 2;
  }
  const token = env.MAINTENANCE_TOKEN;
  if (typeof token !== "string" || token.length !== 64 || !/^[0-9a-f]+$/.test(token) || token === env.WORKER_TOKEN) {
    console.error("Set an independent MAINTENANCE_TOKEN of 64 lowercase hex characters.");
    return 2;
  }
  let headers;
  try { headers = gatewayHeaders(env.SPATIAL_GATEWAY_HEADERS); }
  catch { console.error("Invalid or reserved SPATIAL_GATEWAY_HEADERS."); return 2; }
  headers.set("Authorization", "Bearer " + token);
  const run = mode === "--run";
  if (run) {
    headers.set("X-Spatial-Maintenance", "run");
    console.error("Starting one maintenance pass. It may permanently delete eligible data.");
  }
  try {
    const response = await fetch(origin + "/api/maintenance/" + (run ? "run" : "status"), {
      method: run ? "POST" : "GET", headers, redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    if (response.status !== 200) {
      const body = await response.json().catch(() => null);
      console.error(errors.get(response.status)?.includes(body?.error)
        ? hints[response.status] : `Unexpected maintenance response (HTTP ${response.status}). Check gateway access.`);
      return 1;
    }
    const data = await response.json();
    const output = {};
    for (const key of run ? runFields : statusFields) {
      const value = data?.[key];
      if (!(Number.isSafeInteger(value) && value >= 0) && !(key.endsWith("_age_s") && value === null)) {
        console.error("Invalid maintenance response.");
        return 1;
      }
      output[key] = value;
    }
    console.log(JSON.stringify(output));
    if (!run) console.error("These counts exclude orphan objects in storage.");
    if (output.gc_gave_up) console.error("Abandoned collections need separate operator review.");
    console.error("Check the scheduled heartbeat separately.");
    return 0;
  } catch {
    console.error("Maintenance request failed. Completion is unconfirmed.");
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
