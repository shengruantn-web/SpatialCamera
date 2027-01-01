/**
 * S8 (ADR-0010, PRD R5.4, spec §7.9): read-only share links and embeds.
 *
 * A link is a 128-bit random bearer token. The owner sees it once, when it is created; the database keeps
 * only its SHA-256 (`shares.token_hash`, unique index), so every public request hashes the presented token
 * and looks the link up by that index. A public request is served only while the link is not revoked and
 * its capture is `ready`, and that is checked on every request, scene bytes included, so revoking a link
 * (or deleting or resubmitting the capture) takes effect on the next request.
 */
import { boundedBody, legacyResultKey, publishedLodKey, publishedSpzKey, type ApiEnv } from "./api";
import { SHARE_NAME_HEADER } from "../lib/share-page";
import { contentDisposition } from "./download"; // S22

/** A Workers Rate Limiting binding (`ratelimits` in the Wrangler config). */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface ShareEnv extends ApiEnv {
  /** Public requests per client IP per minute, per isolate (default DEFAULT_SHARE_RATE_LIMIT). Unused while SHARE_LIMITER works. */
  SHARE_RATE_LIMIT?: string;
  /** S15: when bound, public requests are limited by this binding instead of the per-isolate window (spec §7.9). */
  SHARE_LIMITER?: RateLimiter;
}

/** Active (unrevoked) links one capture may have at a time. */
export const MAX_ACTIVE_SHARES = 20;
/** 16 random bytes, base64url without padding. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const PUBLIC_ROUTE = /^\/s\/([^/]+)(?:\/(embed|info|scene|download))?$/;
const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store", ...headers } });

export function newShareToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
/** Lowercase hex SHA-256: what `shares.token_hash` holds. */
export async function hashShareToken(token: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return Array.from(digest, b => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------------------------------
// Owner API: /api/captures/:id/shares[/:shareId[/revoke]]. Called by handleApi after it has loaded the
// capture for the signed-in owner and checked the request's origin, so `capture` is always the caller's.
// ---------------------------------------------------------------------------------------------------

type ShareRow = { id: string; created_at: number; revoked_at: number | null; views: number; allow_download: number };
const shareColumns = "id,created_at,revoked_at,views,allow_download";
/** What the owner sees. Never the token (it is not stored) or its hash. */
const toShare = (row: ShareRow) => ({
  id: row.id, created_at: row.created_at, revoked_at: row.revoked_at, views: row.views, allow_download: Boolean(row.allow_download),
});

/** Share settings: a JSON object of at most 4 KB, read as it streams and abandoned at the cap (S18a). */
async function smallJson(request: Request): Promise<Record<string, unknown> | null> {
  let bytes: Uint8Array;
  try { bytes = request.body ? await boundedBody(request, 4096) : new Uint8Array(); } catch { return null; }
  const text = new TextDecoder().decode(bytes);
  if (!text.trim()) return {};
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

export async function handleOwnerShares(request: Request, env: ApiEnv, capture: { id: string; status: string }, rest: string[], now: number): Promise<Response> {
  const db = env.DB;
  const id = capture.id;
  if (rest.length === 0 && request.method === "GET") {
    const { results } = await db.prepare(`SELECT ${shareColumns} FROM shares WHERE capture_id=? ORDER BY created_at DESC LIMIT 100`).bind(id).all<ShareRow>();
    return json({ shares: results.map(toShare) });
  }
  if (rest.length === 0 && request.method === "POST") {
    const body = await smallJson(request);
    if (!body || (body.allow_download !== undefined && typeof body.allow_download !== "boolean")) return json({ error: "Invalid share settings." }, 400);
    const notReady = () => json({ error: "Only a finished scene can be shared." }, 409);
    if (capture.status !== "ready") return notReady();
    const token = newShareToken();
    const row: ShareRow = { id: crypto.randomUUID(), created_at: now, revoked_at: null, views: 0, allow_download: body.allow_download ? 1 : 0 };
    // Both conditions live in the one INSERT, so concurrent creates can neither exceed the cap nor add a
    // link to a capture that stopped being ready (resubmitted, being deleted) after it was read.
    const inserted = await db.prepare(`INSERT INTO shares (id,capture_id,token_hash,created_at,allow_download) SELECT ?,?,?,?,?
      WHERE EXISTS (SELECT 1 FROM captures WHERE id=? AND status='ready')
        AND (SELECT COUNT(*) FROM shares WHERE capture_id=? AND revoked_at IS NULL) < ?`)
      .bind(row.id, id, await hashShareToken(token), now, row.allow_download, id, id, MAX_ACTIVE_SHARES).run();
    if (!inserted.meta.changes) {
      const ready = await db.prepare("SELECT 1 AS ok FROM captures WHERE id=? AND status='ready'").bind(id).first();
      if (!ready) return notReady();
      return json({ error: `A capture can have at most ${MAX_ACTIVE_SHARES} active links. Revoke one first.` }, 409);
    }
    // The only response that ever contains the token.
    return json({ share: toShare(row), token, path: `/s/${token}` }, 201);
  }
  const shareId = rest[0] ?? "";
  const load = () => db.prepare(`SELECT ${shareColumns} FROM shares WHERE id=? AND capture_id=?`).bind(shareId, id).first<ShareRow>();
  if (rest.length === 1 && request.method === "PATCH") {
    const body = await smallJson(request);
    if (!body || typeof body.allow_download !== "boolean") return json({ error: "Invalid share settings." }, 400);
    const updated = await db.prepare("UPDATE shares SET allow_download=? WHERE id=? AND capture_id=? AND revoked_at IS NULL").bind(body.allow_download ? 1 : 0, shareId, id).run();
    const row = await load();
    if (!row) return json({ error: "Link not found." }, 404);
    if (!updated.meta.changes) return json({ error: "This link was revoked." }, 409);
    return json({ share: toShare(row) });
  }
  if (rest.length === 2 && rest[1] === "revoke" && request.method === "POST") {
    // Idempotent: revoking a revoked link keeps its first revocation time.
    await db.prepare("UPDATE shares SET revoked_at=? WHERE id=? AND capture_id=? AND revoked_at IS NULL").bind(now, shareId, id).run();
    const row = await load();
    if (!row) return json({ error: "Link not found." }, 404);
    return json({ share: toShare(row) });
  }
  return json({ error: "Not found." }, 404);
}

// ---------------------------------------------------------------------------------------------------
// Rate limiting for the public routes, keyed on the client IP (`CF-Connecting-IP`).
//
// S15: when the deployment binds a Workers Rate Limiting namespace as `SHARE_LIMITER` (README, Sharing
// deploy notes), it decides: its counters are shared by the isolates of a Cloudflare location, and its
// limit and period come from the binding's config (`SHARE_RATE_LIMIT` is then unused). It reports no reset
// time, so a refusal answers Retry-After: 60, the longest period it supports. If the binding throws, the
// request fails open to the per-isolate window below (logged once per isolate): a broken limiter must not
// take the share links down with it.
//
// Without the binding, or when it throws, the fallback is a fixed one-minute window per client IP held in
// module memory. Limits, stated plainly:
// - It is per isolate. Cloudflare runs many isolates across many locations, so the effective global limit
//   is the per-isolate limit times however many isolates a client's requests happen to reach; an isolate
//   that is evicted forgets its counts.
// - Clients behind one NAT share a budget; a client with many IPs gets many budgets.
// - Memory is bounded at MAX_TRACKED_CLIENTS windows; past that the oldest windows are forgotten early.
// It stops a single client hammering one isolate (scraping, accidental refresh loops) and keeps D1 and R2
// load per isolate bounded. Token guessing is not what it protects against: a 128-bit token cannot be
// guessed. Production should bind SHARE_LIMITER (or put a WAF rate-limiting rule on `/s/*`).
//
// A request without `CF-Connecting-IP` is not rate-limited (logged once per isolate). Cloudflare's edge
// sets that header on every request it proxies, so it is missing only off the edge (local dev, tests,
// an internal service call). Pooling all such requests in one shared bucket would let a single client
// exhaust it and lock out everyone else in that bucket, which is worse than not limiting a path that
// public traffic does not take. If the hosting gateway sits in front and does not forward the real
// client IP, every request carries the gateway's IP instead and shares one budget: the gateway must
// forward a trustworthy client IP (ADR-0010, Risks).
// ---------------------------------------------------------------------------------------------------

export const DEFAULT_SHARE_RATE_LIMIT = 120;
const RATE_WINDOW_MS = 60_000;
const MAX_TRACKED_CLIENTS = 10_000;
const windows = new Map<string, { start: number; count: number }>();
let warnedNoClientIp = false;
let warnedLimiterFailed = false;
/** Seconds a client refused by SHARE_LIMITER is told to wait: the binding's longest period. */
const LIMITER_RETRY_AFTER = 60;

/** Counts one request; returns 0 when allowed, otherwise the seconds until the client's window resets. */
export function takeRateLimit(client: string, limit: number, now = Date.now()) {
  let entry = windows.get(client);
  if (!entry || now - entry.start >= RATE_WINDOW_MS) {
    windows.delete(client);
    // A window is (re)inserted when it starts, so iteration order is oldest window first.
    for (const key of windows.keys()) {
      if (windows.size < MAX_TRACKED_CLIENTS) break;
      windows.delete(key);
    }
    entry = { start: now, count: 0 };
    windows.set(client, entry);
  }
  if (entry.count >= limit) return Math.max(1, Math.ceil((entry.start + RATE_WINDOW_MS - now) / 1000));
  entry.count++;
  return 0;
}

/** 0 when the request may proceed, otherwise its Retry-After in seconds. */
async function rateLimitRetryAfter(env: ShareEnv, client: string, limit: number): Promise<number> {
  if (env.SHARE_LIMITER) {
    try {
      const { success } = await env.SHARE_LIMITER.limit({ key: client });
      return success ? 0 : LIMITER_RETRY_AFTER;
    } catch (error) {
      if (!warnedLimiterFailed) {
        warnedLimiterFailed = true;
        console.error("share links: SHARE_LIMITER failed; falling back to the per-isolate limiter", error);
      }
    }
  }
  return takeRateLimit(client, limit);
}

// ---------------------------------------------------------------------------------------------------
// Public routes (worker/index.ts sends every /s/* request here; no gateway identity is read):
//   GET /s/:token            share page (vinext app route app/s/[token]); counts a view
//   GET /s/:token/embed      chrome-free page for <iframe>; counts a view; embeddable by any site
//   GET /s/:token/info       {name, format, scene_bytes, lod_bytes, download, download_bytes} for those pages
//   GET /s/:token/scene      the SPZ, or the PLY when the capture has no SPZ
//   GET /s/:token/scene?lod=0  S12: the coarse LOD shown before the scene; 404 when the capture has none
//   GET /s/:token/download   the PLY as an attachment, only when the owner allowed downloads
// Anything else under /s/ is 404. A revoked, unknown or malformed token, or a capture that is not
// `ready`, gets the same 404 on every route, so a response never tells those cases apart.
// ---------------------------------------------------------------------------------------------------

type SharedCapture = {
  share_id: string; allow_download: number; name: string; status: string; capture_id: string;
  result_key: string | null; result_bytes: number | null; spz_key: string | null; spz_bytes: number | null;
  lod_key: string | null; lod_bytes: number | null; // S12
};
/** Only the columns serving needs: never the owner, photos, lease, error or other ids. */
const SHARED_SELECT = `SELECT s.id AS share_id,s.allow_download,c.id AS capture_id,c.name,c.status,c.result_key,c.result_bytes,c.spz_key,c.spz_bytes,c.lod_key,c.lod_bytes
  FROM shares s JOIN captures c ON c.id=s.capture_id WHERE s.token_hash=? AND s.revoked_at IS NULL AND c.status='ready'`;

/** Every public response: no token in Referer headers sent onward, not indexed, no sniffing. */
const BASE_HEADERS = { "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff" };
/** Data responses (JSON, scene bytes) are never documents: no scripts, no framing. */
const DATA_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";
/**
 * S18a: the policy of the share page and the embed. Scripts come only from this origin, or inline with
 * this response's nonce, which vinext puts on every inline and preloaded script it renders (it reads the
 * nonce from the CSP header of the request it is given). The Spark viewer compiles WebAssembly
 * ('wasm-unsafe-eval') and runs its decoder in a blob: (or data:) worker; the stylesheet imports Google
 * Fonts. The embed is the one response any site may frame. It has no X-Frame-Options: that would
 * override nothing in modern browsers but block older ones.
 */
function pagePolicy(kind: "page" | "embed", nonce: string) {
  return [
    "default-src 'self'", `script-src 'self' 'nonce-${nonce}' 'wasm-unsafe-eval'`, "worker-src 'self' blob: data:",
    "connect-src 'self' blob: data:", "img-src 'self' data: blob:", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com", "object-src 'none'", "base-uri 'none'", "form-action 'none'",
    kind === "embed" ? "frame-ancestors *" : "frame-ancestors 'none'",
  ].join("; ");
}

type PageKind = "page" | "embed" | null;
const newNonce = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
/** S21: the error pages' look, from app/globals.css (paper, ink, muted, line, green, orange) with system fonts. */
const ERROR_STYLE = "body{margin:0;background:#f8f7f4;color:#292c26;font:15px/1.6 system-ui,-apple-system,'Segoe UI',Arial,sans-serif}"
  + "header{display:flex;align-items:center;height:70px;padding:0 5%;border-bottom:1px solid #e4e5dc}"
  + ".brand{display:flex;align-items:center;gap:9px;color:inherit;text-decoration:none;font-size:19px;font-weight:650;letter-spacing:-.6px}"
  + ".brand svg{color:#596c50}.light{font-weight:400}.beta{font-size:8px;letter-spacing:1px;font-weight:600;border:1px solid #d9dcd2;padding:3px 5px;border-radius:3px;align-self:flex-start;margin-top:4px}"
  + "main{max-width:36rem;padding:56px 5%}h1{font:400 clamp(34px,6vw,48px)/1.15 Georgia,serif;letter-spacing:-.8px;margin:0 0 14px}p{margin:0;color:#666a5f}"
  + "footer{padding:0 5% 32px;font-size:12px}footer a{color:#666a5f;margin-right:16px}a:hover{color:#bc4b29}a:focus-visible{outline:2px solid #bc4b29;outline-offset:3px}"
  + ".sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap}";
/** The Scan mark of components/Brand.tsx (lucide), inline so the page loads nothing. */
const BRAND_MARK = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/></svg>';
/**
 * An HTML error page for page routes, in the app's style (S21). Its one stylesheet is inline under this
 * response's nonce; it runs no script. The page's brand links home and its footer to the legal pages; the
 * embed's shows only the message, so a revoked embed says so inside the host page. Only the embed's may be
 * framed; every other page refuses framing.
 */
function htmlError(kind: "page" | "embed", status: number, title: string, text: string) {
  const nonce = newNonce();
  const headers: Record<string, string> = {
    ...BASE_HEADERS, "Cache-Control": "no-store", "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; ${kind === "embed" ? "frame-ancestors *" : "frame-ancestors 'none'"}`,
  };
  if (kind !== "embed") headers["X-Frame-Options"] = "DENY";
  const message = `<main><h1>${title}</h1><p>${text}</p></main>`;
  const body = kind === "embed" ? message
    : `<header><a class="brand" href="/">${BRAND_MARK}<span>spatial <span class="light">camera</span></span><span class="beta">LAB</span><span class="sr-only">home</span></a></header>`
      + `${message}<footer><nav aria-label="Legal"><a href="/privacy">Privacy</a><a href="/terms">Terms</a></nav></footer>`;
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · Spatial Camera</title>`
    + `<style nonce="${nonce}">${ERROR_STYLE}</style>${body}</html>`, { status, headers });
}
/** `false` for data routes (JSON); otherwise the page kind (`null`: an unknown path under /s/). */
function notFound(page: PageKind | false) {
  if (page === false) return json({ error: "This link is not available." }, 404, { ...BASE_HEADERS, "Content-Security-Policy": DATA_CSP });
  return htmlError(page ?? "page", 404, "This link is not available", "It may have been revoked, or the scene is no longer shared.");
}
function unavailable(page: PageKind | false) {
  if (page === false) return json({ error: "Sharing is not available right now." }, 503, { ...BASE_HEADERS, "Retry-After": "30", "Content-Security-Policy": DATA_CSP });
  const response = htmlError(page ?? "page", 503, "Sharing is not available right now", "Please try again in a moment.");
  response.headers.set("Retry-After", "30");
  return response;
}

/**
 * Scene bytes: `private, no-cache` with the object's ETag. The browser may keep the bytes but must ask
 * again before every use; each such request runs the full token check, and an unchanged scene answers
 * 304 without resending the body. A revoked link therefore stops working on the next view, while repeat
 * views of a live link cost no download. Shared caches never store it (`private`).
 */
async function objectResponse(env: ShareEnv, request: Request, key: string, mime: string, headers: Record<string, string>, conditional: boolean) {
  const object = await env.BUCKET.get(key, conditional ? { onlyIf: request.headers } : {});
  if (!object) return notFound(false);
  const common = { ...BASE_HEADERS, "Content-Security-Policy": DATA_CSP, ETag: object.httpEtag, ...headers };
  // R2 returns the object without a body when a precondition fails: If-Match / If-Unmodified-Since → 412,
  // If-None-Match / If-Modified-Since → 304.
  if (!("body" in object)) return new Response(null, { status: preconditionFailed(request, object) ? 412 : 304, headers: common });
  return new Response(request.method === "HEAD" ? null : object.body, { headers: { "Content-Type": mime, "Content-Length": String(object.size), ...common } });
}

/** RFC 9110 §13.2.2: If-Match is evaluated first; without it, If-Unmodified-Since. */
function preconditionFailed(request: Request, object: R2Object) {
  const ifMatch = request.headers.get("if-match");
  if (ifMatch) {
    if (ifMatch.trim() === "*") return false;
    // If-Match uses the strong comparison: a weak validator never matches.
    return !ifMatch.split(",").map(tag => tag.trim()).some(tag => !tag.startsWith("W/") && tag === object.httpEtag);
  }
  const since = Date.parse(request.headers.get("if-unmodified-since") ?? "");
  return Number.isFinite(since) && object.uploaded.getTime() > since + 999;
}

/**
 * True for /s and /s/*, however the first segment is spelled or percent-encoded. worker/index.ts sends all
 * of these here, so a spelling the app router would decode or fold to /s/ (`/%73/…`, `/S/…`, `//s/…`)
 * can never render the share page without the token check.
 */
export function isSharePath(pathname: string) {
  let decoded = pathname;
  try { decoded = decodeURIComponent(pathname); } catch { /* malformed: test the raw path */ }
  return /^\/+s(\/|$)/i.test(decoded) || /^\/+s(\/|$)/i.test(pathname);
}

/** Link previews and crawlers fetch a page without anyone viewing it. Best effort: UAs can be anything. */
const BOT_UA = /bot|crawler|spider|preview|facebookexternalhit|slackbot|discordbot|twitterbot|whatsapp|telegrambot/i;
/** Loads that are not a person opening the link: prefetch/prerender, router prefetches and known bots. */
const isUncountedLoad = (request: Request) => {
  const purpose = `${request.headers.get("sec-purpose") ?? ""} ${request.headers.get("purpose") ?? ""}`;
  return /prefetch|prerender/i.test(purpose) || request.headers.has("next-router-prefetch") || BOT_UA.test(request.headers.get("user-agent") ?? "");
};

/**
 * `renderPage` renders the vinext app route for the request (the share page or the embed). It is only
 * called after the token was checked, so the page itself never sees a link that is not live.
 */
export async function handleSharePublic(request: Request, env: ShareEnv, renderPage: (request: Request) => Promise<Response>): Promise<Response> {
  const match = PUBLIC_ROUTE.exec(new URL(request.url).pathname);
  const route = match ? (match[2] ?? "page") as Route : null;
  const pageKind: PageKind | false = route === "page" || route === "embed" ? route : route === null ? null : false;
  try {
    return await servePublic(request, env, renderPage, match, route, pageKind);
  } catch (error) {
    // D1 or R2 unavailable (or the page render threw): a clean 503 with no-store, never a stack trace.
    console.error("share links: public request failed", error);
    return unavailable(pageKind);
  }
}

type Route = "page" | "embed" | "info" | "scene" | "download";
async function servePublic(request: Request, env: ShareEnv, renderPage: (request: Request) => Promise<Response>, match: RegExpExecArray | null, route: Route | null, pageKind: PageKind | false): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ error: "Method not allowed." }, 405, { ...BASE_HEADERS, Allow: "GET, HEAD", "Content-Security-Policy": DATA_CSP });
  }
  const limit = Math.floor(Number(env.SHARE_RATE_LIMIT)) > 0 ? Math.floor(Number(env.SHARE_RATE_LIMIT)) : DEFAULT_SHARE_RATE_LIMIT;
  const client = request.headers.get("cf-connecting-ip")?.trim();
  if (!client && !warnedNoClientIp) {
    warnedNoClientIp = true;
    console.warn("share links: request without CF-Connecting-IP; public share routes are not rate-limited for such requests");
  }
  const retryAfter = client ? await rateLimitRetryAfter(env, client, limit) : 0;
  if (retryAfter) {
    return json({ error: "Too many requests. Try again shortly." }, 429, { ...BASE_HEADERS, "Retry-After": String(retryAfter), "Content-Security-Policy": DATA_CSP });
  }
  const token = match?.[1] ?? "";
  if (!route || !TOKEN_PATTERN.test(token)) return notFound(pageKind);
  if (!env.DB || !env.BUCKET) return unavailable(pageKind);
  const hash = await hashShareToken(token);

  if (route === "page" || route === "embed") {
    // One statement checks the link and counts the view. HEAD, prefetches and bots are checked, not counted.
    const counted = request.method === "GET" && !isUncountedLoad(request);
    const live = counted
      ? await env.DB.prepare("UPDATE shares SET views=views+1 WHERE token_hash=? AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM captures WHERE id=shares.capture_id AND status='ready') RETURNING (SELECT name FROM captures WHERE id=shares.capture_id) AS name").bind(hash).first<{ name: string }>()
      : await env.DB.prepare(SHARED_SELECT).bind(hash).first<SharedCapture>();
    if (!live) return notFound(route);
    // S18a: a fresh nonce per response, handed to the renderer in the request's CSP header (replacing any
    // the client sent), and the same policy on the response, replacing any the renderer set. S21: the
    // capture's name goes to the renderer the same way, for the page title and link previews.
    const policy = pagePolicy(route, newNonce());
    const forwarded = new Headers(request.headers);
    forwarded.set("Content-Security-Policy", policy);
    forwarded.set(SHARE_NAME_HEADER, encodeURIComponent(live.name));
    const rendered = await renderPage(new Request(request, { headers: forwarded }));
    const response = new Response(rendered.body, rendered);
    for (const [name, value] of Object.entries({ ...BASE_HEADERS, "Content-Security-Policy": policy, "Cache-Control": "no-store" })) response.headers.set(name, value);
    if (route === "embed") response.headers.delete("X-Frame-Options");
    else response.headers.set("X-Frame-Options", "DENY");
    return response;
  }

  const shared = await env.DB.prepare(SHARED_SELECT).bind(hash).first<SharedCapture>();
  if (!shared) return notFound(false);
  const spzKey = publishedSpzKey({ status: shared.status, result_key: shared.result_key, spz_key: shared.spz_key, spz_bytes: shared.spz_bytes });
  const plyKey = shared.result_key ?? legacyResultKey(shared.capture_id);
  const lodKey = publishedLodKey(shared); // S12
  const download = Boolean(shared.allow_download);
  // S18a: without an SPZ the only scene is the full-precision PLY, so it is viewable only when the owner
  // allowed downloads. Otherwise the link serves no scene data at all (the page says it is not viewable).
  const sceneKey = spzKey ?? (download ? plyKey : null);
  if (route === "info") {
    return json({
      name: shared.name, format: spzKey ? "spz" : sceneKey ? "ply" : null, scene_bytes: spzKey ? shared.spz_bytes : sceneKey ? shared.result_bytes : null,
      lod_bytes: sceneKey && lodKey ? shared.lod_bytes : null, download, download_bytes: download ? shared.result_bytes : null,
    }, 200, { ...BASE_HEADERS, "Content-Security-Policy": DATA_CSP });
  }
  if (route === "scene") {
    if (!sceneKey) return notFound(false);
    // S12: `?lod=0` is the coarse LOD, under the same token check and caching as the scene itself.
    const level = new URL(request.url).searchParams.get("lod");
    if (level !== null) {
      if (level !== "0" || !lodKey) return notFound(false);
      return objectResponse(env, request, lodKey, "application/x-spz", { "Cache-Control": "private, no-cache", "X-Splat-Format": "spz" }, true);
    }
    return objectResponse(env, request, sceneKey, spzKey ? "application/x-spz" : "application/octet-stream", {
      "Cache-Control": "private, no-cache", "X-Splat-Format": spzKey ? "spz" : "ply",
    }, true);
  }
  // route === "download": the full-precision PLY, only with the owner's opt-in.
  if (!download) return notFound(false);
  return objectResponse(env, request, plyKey, "application/octet-stream", {
    "Cache-Control": "private, no-store", "Content-Disposition": contentDisposition(shared.name, "ply"),
  }, false);
}
