// Checks a deployed site through its hosting gateway, the last step of every deploy (S20, docs/DEPLOY.md):
//
//   WORKER_TOKEN=… [SPATIAL_GATEWAY_HEADERS='{"Name":"value"}'] npm run smoke:prod -- https://your-site
//
// Use smoke:private for a fully gated Sites deployment. It does not certify public access.
// Only GET requests, none of which writes: no capture, claim, lease, share or worker heartbeat. Prints PASS
// or FAIL per check and exits 1 if any failed, 2 on a usage error. Never prints the token or the headers.
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The Cron Trigger runs every 5 minutes; two missed runs fail the check. */
export const CRON_MAX_AGE_S = 600;
/** What the hosting gateway must serve without sign-in, the type each answers with, and what only the app's file holds. */
export const ANONYMOUS_PAGES = [
  ["/privacy", "text/html", /<article class="legal"><h1>Privacy<\/h1>/],
  ["/terms", "text/html", /<article class="legal"><h1>Terms<\/h1>/],
  ["/third-party-notices.txt", "text/plain", /^Spatial Camera: third-party notices$/m],
  ["/favicon.svg", "image/svg+xml", /^<(svg|\?xml)/],
];
const STATIC_ASSET = /["'](\/_next\/static\/[^"'?#\s]+\.(js|css))["'?#]/;
const ASSET_TYPES = { js: ["text/javascript", "application/javascript"], css: ["text/css"] };

/** An error message for a URL the token must not be sent to, as gpu-worker/worker.py refuses it; else null. */
export function urlProblem(text) {
  let url;
  try { url = new URL(text); } catch { return "Invalid site URL."; }
  if (url.username || url.password || url.search || url.hash) return "Use the site origin without credentials, query parameters or fragments.";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return null;
  return `Use an https:// URL (http:// only for localhost, 127.0.0.1 or ::1): ${url.origin}`;
}

const redirected = response => response.status >= 300 && response.status < 400;
const contentType = response => response.headers.get("content-type") ?? "";
const parseJson = text => { try { return JSON.parse(text); } catch { return null; } };
function expectPage(response, ...types) {
  if (redirected(response)) throw new Error(`HTTP ${response.status} redirect: the gateway must serve this path without sign-in`);
  if (response.status !== 200) throw new Error(`HTTP ${response.status}, expected 200`);
  const got = contentType(response);
  if (!types.some(type => got.startsWith(type))) throw new Error(`Content-Type ${got || "missing"}, expected ${types.join(" or ")}: a gateway page instead of the app's file?`);
}

/** Runs a release profile against `base` and returns `[{ name, ok, detail }]`. */
export async function smoke(base, { privateSite = false, token = "", gatewayHeaders = {}, fetch = globalThis.fetch, timeoutMs = 15_000 } = {}) {
  const problem = urlProblem(base);
  if (problem) throw new Error(problem);
  const origin = new URL(base).origin;
  const get = async (path, headers = {}) => {
    try { return await fetch(origin + path, { headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) }); }
    catch { throw new Error("Request failed or timed out."); }
  };
  const results = [];
  const check = async (name, run) => {
    try {
      results.push({ name, ok: true, detail: await run() ?? "" });
    } catch (error) {
      results.push({ name, ok: false, detail: error.cause?.message ?? error.message });
    }
  };

  if (privateSite) await checkPrivateRoutes(get, check, gatewayHeaders);
  else await checkPublicRoutes(get, check);
  const status = await checkProcessor(get, check, token, gatewayHeaders);
  if (privateSite) {
    await check("no stuck deletions or abandoned cleanup", () => {
      if (!status) throw new Error("needs the status check to pass");
      const { stuck_deletions: stuck, gc_gave_up: abandoned } = status;
      if (![stuck, abandoned].every(count)) throw new Error("invalid cleanup counts");
      if (stuck || abandoned) throw new Error(`${stuck} stuck deletions and ${abandoned} abandoned cleanups`);
    });
  }
  return results;
}

// This profile is deliberately specific to owner-private Sites. The gateway returns 401 for
// signed-out requests. A generic denial, a redirect or a 200 page cannot establish that rule.
async function checkPrivateRoutes(get, check, gatewayHeaders) {
  const routes = ["/", ...ANONYMOUS_PAGES.map(([path]) => path), "/s/", "/api/health"];
  for (const route of routes) {
    const forged = route === "/api/health";
    const name = forged ? "a forged identity cannot access /api/health" : `${route} requires sign-in`;
    await check(name, async () => {
      const path = route === "/s/" ? route + randomBytes(16).toString("base64url") : route;
      const response = await get(path, forged ? { "oai-authenticated-user-email": "smoke-forged@example.invalid" } : {});
      await response.body?.cancel();
      if (response.status !== 401) throw new Error(`HTTP ${response.status}, expected the private gateway's 401`);
      return "HTTP 401";
    });
  }
  await check("gateway service access alone cannot authorize the processor", async () => {
    const response = await get("/api/worker/status", gatewayHeaders);
    const parsed = parseJson(await response.text());
    if (response.status !== 401 || parsed?.error !== "Unauthorized worker.") {
      throw new Error(`HTTP ${response.status}, expected the processor's 401 JSON`);
    }
    return "HTTP 401";
  });
}

async function checkPublicRoutes(get, check) {
  await check("a forged oai-authenticated-user-email gets no access (F1)", async () => {
    const expected = "expected 401, 403, a sign-in redirect or a sign-in page";
    let response, body;
    try {
      response = await get("/api/captures", { "oai-authenticated-user-email": "smoke-forged@example.invalid" });
      body = await response.text();
    } catch (error) {
      throw new Error(`inconclusive, no answer (${error.cause?.message ?? error.message}); ${expected}`);
    }
    if (Array.isArray(parseJson(body)?.captures)) throw new Error(`HTTP ${response.status} with the Worker's captures list: the gateway passed the forged header through; it must strip it on every request`);
    if (response.status === 401 || response.status === 403) return `HTTP ${response.status}`;
    if (redirected(response)) return `HTTP ${response.status} redirect`;
    if (response.status === 200 && contentType(response).startsWith("text/html")) return "HTTP 200 sign-in page";
    throw new Error(`inconclusive, HTTP ${response.status} ${contentType(response) || "without a Content-Type"}; ${expected}`);
  });
  await check("an unknown share link reaches the Worker's 404 without sign-in", async () => {
    const response = await get(`/s/${randomBytes(16).toString("base64url")}`);
    const body = await response.text();
    if (redirected(response)) throw new Error(`HTTP ${response.status} redirect: the gateway must serve /s/* without sign-in`);
    if (response.status !== 404 || !body.includes("This link is not available")) throw new Error(`HTTP ${response.status} without the Worker's "This link is not available" page`);
    return "HTTP 404";
  });
  let privacy = "";
  for (const [path, type, marker] of ANONYMOUS_PAGES) {
    await check(`${path} answers without sign-in`, async () => {
      const response = await get(path);
      const body = await response.text();
      expectPage(response, type);
      if (!marker.test(body)) throw new Error(`HTTP 200 ${type} without ${marker}: not the app's file (a gateway sign-in page?)`);
      if (path === "/privacy") privacy = body;
      return "HTTP 200";
    });
  }
  await check("a /_next/static/ asset the privacy page loads answers without sign-in", async () => {
    const [, asset, extension] = STATIC_ASSET.exec(privacy) ?? [];
    if (!asset) throw new Error("the privacy page did not load, or references no /_next/static/ .js or .css file");
    const response = await get(asset);
    await response.body?.cancel();
    try { expectPage(response, ...ASSET_TYPES[extension]); } catch (error) { throw new Error(`${asset}: ${error.message}`); }
    return asset;
  });
}

const count = value => Number.isSafeInteger(value) && value >= 0;
const states = ["uploading", "queued", "previewing", "aligning", "training", "exporting", "ready", "failed", "deleting"];
const ageOrNull = value => value === null || count(value);

async function checkProcessor(get, check, token, gatewayHeaders) {
  let status = null;
  await check("GET /api/worker/status with WORKER_TOKEN returns JSON (gateway service access)", async () => {
    if (!token) throw new Error("WORKER_TOKEN is not set");
    const response = await get("/api/worker/status", { ...gatewayHeaders, Authorization: `Bearer ${token}` });
    const parsed = parseJson(await response.text());
    if (response.status !== 200) {
      if (response.status === 401 && parsed?.error === "Unauthorized worker.") {
        throw new Error("HTTP 401: Unauthorized worker. WORKER_TOKEN does not match the site's.");
      }
      if (response.status === 503 && parsed?.error === "GPU worker authentication is not configured.") {
        throw new Error("HTTP 503: GPU worker authentication is not configured.");
      }
      throw new Error(`HTTP ${response.status} from the gateway or server. Check /api/worker/* and SPATIAL_GATEWAY_HEADERS.`);
    }
    if (!states.every(key => count(parsed?.captures?.[key])) ||
        ![parsed.failed_last_24h, parsed.stuck_deletions, parsed.gc_gave_up].every(count) ||
        ![parsed.worker_seen_age_s, parsed.oldest_queued_age_s].every(ageOrNull)) {
      throw new Error("HTTP 200 without valid queue counts and ages");
    }
    status = parsed;
    return `${parsed.captures.queued} queued`;
  });
  await check(`the cron ran in the last ${CRON_MAX_AGE_S / 60} minutes`, async () => {
    if (!status) throw new Error("needs the status check to pass");
    const age = status.cron_run_age_s;
    if (age === null) throw new Error("no cron run recorded, check the five-minute trigger and Worker logs");
    if (!count(age)) throw new Error("missing or invalid cron age");
    if (age > CRON_MAX_AGE_S) throw new Error(`last run ${age} s ago`);
    return `last run ${age} s ago`;
  });
  return status;
}

const USAGE = "Usage: WORKER_TOKEN=… [SPATIAL_GATEWAY_HEADERS='{…}'] npm run smoke:prod -- [--private] <site URL>";

async function main() {
  const args = process.argv.slice(2);
  const privateSite = args[0] === "--private";
  if (privateSite) args.shift();
  const base = args[0] ?? process.env.SPATIAL_URL;
  if (!base || args.length > 1) { console.error(USAGE); return 2; }
  const problem = urlProblem(base);
  if (problem) { console.error(problem); return 2; }
  let gatewayHeaders;
  try { gatewayHeaders = JSON.parse(process.env.SPATIAL_GATEWAY_HEADERS || "{}"); } catch { console.error("SPATIAL_GATEWAY_HEADERS must be a JSON object."); return 2; }
  if (!gatewayHeaders || Array.isArray(gatewayHeaders) || typeof gatewayHeaders !== "object" ||
      Object.entries(gatewayHeaders).some(([k, v]) => typeof v !== "string" || k.toLowerCase() === "authorization")) {
    console.error("SPATIAL_GATEWAY_HEADERS must map header names to strings. Authorization is reserved for WORKER_TOKEN.");
    return 2;
  }
  if (privateSite) console.log("Owner-private Sites check. Public sharing and launch readiness are outside this profile.");
  const results = await smoke(base, { privateSite, token: process.env.WORKER_TOKEN ?? "", gatewayHeaders });
  for (const { name, ok, detail } of results) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
  const failed = results.filter(result => !result.ok).length;
  console.log(failed ? `${failed} of ${results.length} checks failed against ${new URL(base).origin}.` : `All ${results.length} checks passed against ${new URL(base).origin}.`);
  return failed ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
