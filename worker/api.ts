import {
  isGzip, parsePlyHeader, photoSize /* S18a */, parseSpzHeader, parseWorkerMetrics, validateManifest, validateName, MAX_IMAGE_BYTES, MAX_PLY_BYTES, MAX_SPZ_BYTES,
  MAX_LOD_BYTES, MAX_LOD_POINTS, MAX_SPLAT_POINTS, // S12
  isVideo, validateVideoManifest, videoPartBytes, videoParts, VIDEO_PART_BYTES, VIDEO_TYPES,
  MAX_ACTIVE_CAPTURES, MAX_OWNER_STORAGE_BYTES, // S18a
} from "../lib/validation";
import { MAX_DECODE_PIXELS, megapixels, withinDecodeLimit } from "../lib/capture-prep/dimensions"; // S18a
import { handleOwnerShares } from "./share"; // S8
import { handleMetrics } from "./metrics"; // S15
import { contentDisposition } from "./download"; // S22
import { digestCheck, researchFormat } from "./research";

export interface ApiEnv {
  DB: D1Database;
  BUCKET: R2Bucket;
  WORKER_TOKEN?: string;
  MAINTENANCE_TOKEN?: string;
  LOCAL_DEV?: string;
}
type Job = {
  id: string; owner: string; name: string; status: string; lease: string | null; image_count: number; updated_at: number;
  result_key: string | null; spz_key: string | null; spz_bytes: number | null; ready_at: number | null;
  result_bytes: number | null; alignment_ratio: number | null; failed_at: number | null;
  queued_at: number | null; previewing_at: number | null; aligning_at: number | null;
  training_at: number | null; exporting_at: number | null;
  // S10 (ADR-0009)
  source_kind: "photos" | "video"; video_key: string | null; video_upload_id: string | null; video_bytes: number | null;
  video_mime: string | null; video_uploaded: number; keep_video: number;
  preview_key: string | null; preview_bytes: number | null; // S11 (ADR-0008)
  lod_key: string | null; lod_bytes: number | null; // S12 (ADR-0007)
  checkpoint_key: string | null; // S13 (spec §7.14)
  research_export: number; research_bytes: number | null; research_key: string | null;
  research_ply_sha256: string | null; research_sha256: string | null; extracted_frame_count: number | null;
};
type ImageRow = { id: string; name: string; bytes: number; mime: string; uploaded: number; object_key: string | null };
// S11 (ADR-0008): `previewing` comes first, and only for a worker that asked for it at claim.
const active = ["previewing", "aligning", "training", "exporting"];
const ACTIVE_SQL = active.map(status => `'${status}'`).join(",");
// ---- S18a (spec §7.16): per-owner quotas ------------------------------------------------------------
// Both read the owner as ?1. They run inside the statement that creates (or resubmits) a capture, so two
// concurrent requests cannot both pass a check only one of them fits.
const OWNER_ACTIVE = `(SELECT COUNT(*) FROM captures WHERE owner=?1 AND status IN ('uploading','queued',${ACTIVE_SQL}))`;
/** Declared photo and video bytes (a video until it is dropped after processing) plus every stored result. */
const OWNER_STORED = `(SELECT COALESCE(SUM(COALESCE(result_bytes,0)+COALESCE(spz_bytes,0)+COALESCE(lod_bytes,0)+COALESCE(preview_bytes,0)+COALESCE(checkpoint_bytes,0)+COALESCE(research_bytes,0)
  +CASE WHEN video_key IS NOT NULL OR status='uploading' THEN COALESCE(video_bytes,0) ELSE 0 END
  +(SELECT COALESCE(SUM(bytes),0) FROM images WHERE capture_id=captures.id)),0) FROM captures WHERE owner=?1 AND status!='deleting')`;
const TOO_MANY_ACTIVE = `You already have ${MAX_ACTIVE_CAPTURES} captures uploading or processing. Wait for one to finish, or delete one that is still uploading, then try again.`;
const GIB = 1024 * 1024 * 1024;
/** Which quota refused a create: called after the guarded INSERT changed nothing. */
async function refuseOverQuota(db: D1Database, owner: string): Promise<never> {
  const usage = await db.prepare(`SELECT ${OWNER_ACTIVE} AS active,${OWNER_STORED} AS stored`).bind(owner).first<{ active: number; stored: number }>();
  if ((usage?.active ?? 0) >= MAX_ACTIVE_CAPTURES) fail(TOO_MANY_ACTIVE, 409);
  fail(`This capture would take your storage past ${MAX_OWNER_STORAGE_BYTES / GIB} GB (${((usage?.stored ?? 0) / GIB).toFixed(1)} GB used). Delete captures you no longer need, then try again.`, 409);
}
// ---- end S18a ---------------------------------------------------------------------------------------
/** A job whose `updated_at` is older than this in an active state has lost its lease (spec §1). */
export const LEASE_TTL_MS = 10 * 60_000;
// Transient upload/storage failures are 503 so clients retry; 400 means the payload itself is wrong.
const RETRY_UPLOAD = "The upload was interrupted or could not be stored. Please retry.";
const STALE_ERROR = "The processor stopped responding. Retry this capture when it reconnects.";
// Everything the owner may see. Never includes lease, result_key or R2 object keys.
const publicFields = ["id", "name", "status", "created_at", "updated_at", "image_count", "uploaded_count", "error", "result_bytes",
  "spz_bytes", "queued_at", "aligning_at", "training_at", "exporting_at", "ready_at", "failed_at", "alignment_ratio",
  "source_kind", "video_bytes", "video_uploaded", "keep_video", "video_stored", // S10
  "previewing_at", "preview_bytes", // S11
  "lod_bytes", "research_export", "research_bytes"] as const;
// S10: `video_stored` is derived, so the video's R2 key never leaves the server.
const VIDEO_STORED = "(video_key IS NOT NULL AND video_uploaded=1)";
const publicColumns = publicFields.map(field => field === "video_stored" ? `${VIDEO_STORED} AS video_stored` : field).join(",");
// Past `uploading` every manifest image is uploaded (I2) and frozen (I5), so `uploaded_count` is
// `image_count`. Reading it that way keeps rows created before the counter existed correct without a
// data backfill; while `uploading`, every image PUT recounts it (§7.2).
// `spz_bytes` is recorded by the attempt's SPZ PUT while it is still exporting, but describes a scene only
// once that attempt publishes, so it reads as null before `ready`. S11: `preview_bytes` is the reverse: it
// describes the preview the owner may load, which exists only while the attempt is still processing.
// S12: `lod_bytes` is recorded and published like `spz_bytes`, so it too reads as null before `ready`.
const toPublic = (row: Record<string, unknown>) => Object.fromEntries(publicFields.map(field =>
  [field, (field === "uploaded_count" && row.status !== "uploading" ? row.image_count
    : (field === "spz_bytes" || field === "lod_bytes" || field === "research_bytes") && row.status !== "ready" ? null
    : field === "preview_bytes" && !active.includes(String(row.status)) ? null
    : field === "video_stored" && !("video_stored" in row) ? Number(row.video_key != null && row.video_uploaded === 1) : row[field]) ?? null]));
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
class ApiError extends Error { constructor(message: string, public status = 400) { super(message); } }
function fail(message: string, status = 400): never { throw new ApiError(message, status); }

/**
 * What an attempt recorded but did not publish, cleared whenever it stops (fails, expires) or a new attempt
 * claims: its SPZ, S11 its preview and S12 its LOD. Attempt GC deletes the objects once nothing references them.
 */
const UNPUBLISHED_CLEARED = "spz_key=NULL,spz_bytes=NULL,preview_key=NULL,preview_bytes=NULL,lod_key=NULL,lod_bytes=NULL,research_key=NULL,research_bytes=NULL,research_ply_sha256=NULL,research_sha256=NULL";
const isStale = (row: { status?: unknown; updated_at?: unknown }, now: number) =>
  active.includes(String(row.status)) && Number(row.updated_at) < now - LEASE_TTL_MS;
/**
 * Expired worker leases become actionable failures, never fabricated progress.
 * Runs from the Cron Trigger (worker/index.ts `scheduled`), on every claim, and from the owner list only
 * when it returned a stale row — never unconditionally per request. `also` joins the same batch.
 */
export async function sweepStaleLeases(db: D1Database, now = Date.now(), ...also: D1PreparedStatement[]) {
  const [expired] = await db.batch([
    db.prepare(`UPDATE captures SET status='failed',error=?,lease=NULL,${UNPUBLISHED_CLEARED},failed_at=?,updated_at=? WHERE status IN (${ACTIVE_SQL}) AND updated_at < ?`)
      .bind(STALE_ERROR, now, now, now - LEASE_TTL_MS),
    // I1 repair: before S2 a worker-reported `failed` kept its lease (`ready` always cleared it).
    // Clears those rows in bounded batches over the status index instead of a migration backfill.
    db.prepare("UPDATE captures SET lease=NULL WHERE id IN (SELECT id FROM captures WHERE status='failed' AND lease IS NOT NULL LIMIT 100)"),
    ...also,
  ]);
  return expired.meta.changes;
}
/** `worker_health` rows: 'gpu' on every authenticated worker call but the status route, 'cron' on every scheduled run (S20). */
const heartbeat = (db: D1Database, id: "gpu" | "cron", now: number) =>
  db.prepare("INSERT INTO worker_health (id,last_seen) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET last_seen=excluded.last_seen").bind(id, now);
/** Same as the sweep, for one capture already read and found stale (keeps reads write-free otherwise). */
async function expireCapture(db: D1Database, id: string, now: number) {
  await db.prepare(`UPDATE captures SET status='failed',error=?,lease=NULL,${UNPUBLISHED_CLEARED},failed_at=?,updated_at=? WHERE id=? AND status IN (${ACTIVE_SQL}) AND updated_at < ?`)
    .bind(STALE_ERROR, now, now, id, now - LEASE_TTL_MS).run();
}
export async function handleScheduled(env: Pick<ApiEnv, "DB" | "BUCKET">) {
  if (!env.DB) return;
  // S20: the run records itself in the sweep's batch, so it costs no extra subrequest (§7.17).
  const now = Date.now();
  await sweepStaleLeases(env.DB, now, heartbeat(env.DB, "cron", now));
  if (!env.BUCKET) return;
  await cleanupPass(env);
}

/** Scheduled and operator runs share the same retention rules and 40-call storage budget.
 * Keep going if one phase fails, but never issue a clean operator receipt for a partial failure. */
async function cleanupPass(env: Pick<ApiEnv, "DB" | "BUCKET">) {
  const failed = (phase: string) => (error: unknown) => {
    console.error(phase, error);
    return null;
  };
  const purge: Budget = { left: PURGE_SUBREQUESTS_PER_RUN };
  const purged = await purgeDeletedCaptures(env, { budget: purge }).catch(failed("Capture deletion run failed"));
  const used = PURGE_SUBREQUESTS_PER_RUN - purge.left;
  const attempts: Budget = { left: GC_SUBREQUESTS_PER_RUN - ORPHAN_SWEEP_SUBREQUESTS - used };
  const collected = await collectAttemptGarbage(env, { budget: attempts }).catch(failed("Attempt collection run failed"));
  const orphans = await sweepOrphanedPrefixes(env).catch(failed("Orphan sweep failed"));
  if (purge.failed || attempts.failed || purged === null || collected === null || orphans === null) return null;
  return { purged_captures: purged, collected_captures: collected, orphan_objects_deleted: orphans };
}

/** Leases are bearer secrets, so R2 keys carry a digest of the lease rather than the lease itself. */
async function attemptDirFor(id: string, lease: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(lease)));
  const attempt = Array.from(digest.slice(0, 16), b => b.toString(16).padStart(2, "0")).join("");
  return `${id}/attempts/${attempt}`;
}
/**
 * Every result PUT writes a key of its own (`{attempt}/result.{nonce}.ply|spz`) that nothing reads until a
 * conditional UPDATE records it, so no request can change bytes that are already published (C2): a late
 * or duplicate PUT can only create an unreferenced object, which it then deletes.
 */
const uploadKeyIn = (dir: string, extension: "ply" | "spz") => `${dir}/result.${crypto.randomUUID()}.${extension}`;
const inDir = (key: string | null | undefined, dir: string): key is string => Boolean(key?.startsWith(`${dir}/`));
/** Rows published before per-upload keys kept their SPZ beside a fixed `{attempt}/result.ply`. */
const legacySpzKeyFor = (resultKey: string) => resultKey.replace(/\/result\.ply$/, "/result.spz");
export const legacyResultKey = (id: string) => `${id}/result.ply`; // S8: exported for worker/share.ts
type Published = Pick<Job, "status" | "result_key" | "spz_key" | "spz_bytes">;
/** The SPZ a ready capture serves, if any. S8: exported for worker/share.ts. */
export const publishedSpzKey = (row: Published) => row.status !== "ready" || row.spz_bytes == null ? null
  : row.spz_key ?? (row.result_key && /\/result\.ply$/.test(row.result_key) ? legacySpzKeyFor(row.result_key) : null);
/** S12 (ADR-0007): the coarse LOD a ready capture serves before its full scene, if its attempt sent one. */
export const publishedLodKey = (row: Pick<Job, "status" | "lod_key" | "lod_bytes">) =>
  row.status === "ready" && row.lod_bytes != null ? row.lod_key : null;

/** S26. A portable snapshot of one owner-authorized row. Never spread the row, even on failure:
 * free-text errors can include worker paths, and the capture's checkpoint can be from another attempt. */
function captureReport(job: Job) {
  if (job.status !== "ready" && job.status !== "failed") fail("The capture is still in progress.", 409);
  const base = `/api/captures/${encodeURIComponent(job.id)}`;
  const artifacts: Record<string, { bytes: number | null; path: string; sha256?: string }> = {};
  if (job.status === "ready") {
    artifacts.ply = { bytes: job.result_bytes, path: `${base}/result.ply?download` };
    if (publishedSpzKey(job)) artifacts.spz = { bytes: job.spz_bytes, path: `${base}/scene` };
    if (publishedLodKey(job)) artifacts.lod_spz = { bytes: job.lod_bytes, path: `${base}/scene?lod=0` };
    if (job.research_export && job.research_key && job.research_sha256 && job.research_ply_sha256) {
      artifacts.colmap_zip = { bytes: job.research_bytes, path: `${base}/research.zip`, sha256: job.research_sha256 };
      artifacts.ply.sha256 = job.research_ply_sha256;
    }
  }
  return Response.json({
    schema_version: 1, scope: "current_attempt", capture_id: job.id, source_kind: job.source_kind, status: job.status,
    declared_photo_count: job.source_kind === "photos" ? job.image_count : null,
    extracted_frame_count: job.source_kind === "video" ? job.extracted_frame_count : null, alignment_ratio: job.alignment_ratio,
    timestamps_ms: {
      queued: job.queued_at, previewing: job.previewing_at, aligning: job.aligning_at, training: job.training_at,
      exporting: job.exporting_at, ready: job.ready_at, failed: job.failed_at,
    },
    artifacts,
  }, { headers: {
    "Content-Disposition": contentDisposition(`capture-${job.id}-report`, "json"),
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
  } });
}

const GC_LIST_LIMIT = 100;
const GC_CAPTURES_PER_RUN = 10;
const GC_PAGES_PER_CAPTURE = 5;
/**
 * D1 and R2 calls one collection may make. Workers Free allows 50 subrequests per invocation: the cron
 * spends 1 on the lease sweep and at most 40 here; the inline collection after a publish, which already
 * made about 8, at most 12. Whatever is left over is picked up by the next cron tick.
 */
export const GC_SUBREQUESTS_PER_RUN = 40;
const GC_SUBREQUESTS_INLINE = 12;
/** Collecting a capture needs its row read, one list, one delete and the final mark update, plus one in reserve to record a failure. */
const GC_MIN_PER_CAPTURE = 5;
/**
 * `gc_pending` is 0 (clean) or 1 + the number of failed collections. A capture that fails is retried after
 * the others (the cron orders by it) and given up after GC_MAX_FAILURES, keeping a truthy mark for the logs.
 */
export const GC_MAX_FAILURES = 5;
type Budget = { left: number; failed?: boolean };
const spend = (budget: Budget) => { budget.left--; };
/** Lists keys under a prefix, a bounded number of pages, and deletes those not kept; true if more remain. */
async function deleteUnder(bucket: R2Bucket, prefix: string, keep: (object: R2Object) => boolean = () => false, pages = 1, budget: Budget = { left: Infinity }, reserve = 0) {
  let cursor: string | undefined;
  for (let page = 0; page < pages; page++) {
    if (budget.left < 2 + reserve) return true; // a list and a delete, keeping `reserve` for the caller
    spend(budget);
    const listing = await bucket.list({ prefix, limit: GC_LIST_LIMIT, ...(cursor ? { cursor } : {}) });
    const doomed = listing.objects.filter(object => !keep(object)).map(object => object.key);
    if (doomed.length) { spend(budget); await bucket.delete(doomed); }
    if (!listing.truncated) return false;
    cursor = listing.cursor;
  }
  return true;
}
/** Removes what an attempt that can no longer publish stored. Never called for the published attempt. */
const deleteAttempt = (bucket: R2Bucket, dir: string, why: string) =>
  deleteUnder(bucket, `${dir}/`).catch(error => console.error(`Could not delete ${why}`, dir, error));
/**
 * Attempt garbage collection (C3, spec §7.7). Every claim marks its capture `gc_pending`. Once the capture
 * is terminal, everything under `{id}/attempts/` except the published PLY, SPZ LOD and requested COLMAP package is garbage: an attempt
 * that died between its SPZ and its PLY, a superseded attempt, a duplicate PUT that lost. For a `failed`
 * capture, objects stored after it failed are left alone in case they belong to a newer attempt (the owner
 * may resubmit between this read and the listing); that attempt's own checks clean them up.
 * Returns true when the capture is clean and its mark was cleared; false when it is not terminal, changed
 * meanwhile, or has more to delete than this budget allowed (it stays marked for the next run).
 *
 * S10 (ADR-0009, spec §7.11): a published video capture's source video goes in the same pass unless the
 * owner chose to keep it: everything under `{id}/video/` (the referenced video and any upload that lost
 * its commit) or, when kept, everything but the referenced video. The mark update clears `video_key`
 * in the same statement. A failed capture keeps its video so a retry can extract frames again.
 */
async function collectCapture(env: Pick<ApiEnv, "DB" | "BUCKET">, id: string, budget: Budget) {
  if (budget.left < GC_MIN_PER_CAPTURE) return false;
  spend(budget);
  const row = await env.DB.prepare("SELECT status,result_key,spz_key,spz_bytes,lod_key,lod_bytes,research_key,updated_at,source_kind,video_key,keep_video FROM captures WHERE id=?").bind(id)
    .first<Published & Pick<Job, "lod_key" | "lod_bytes" | "research_key" | "source_kind" | "video_key" | "keep_video"> & { updated_at: number }>();
  if (!row || (row.status !== "ready" && row.status !== "failed")) return false;
  const video = row.status === "ready" && row.source_kind === "video"; // S10
  const keep = new Set([row.status === "ready" ? row.result_key : null, publishedSpzKey(row), publishedLodKey(row), row.status === "ready" ? row.research_key : null].filter(Boolean));
  // Two in reserve: the mark update below, and recording a failure should the next call throw; S10: two
  // more for the video prefix's list and delete.
  const more = await deleteUnder(env.BUCKET, `${id}/attempts/`,
    object => keep.has(object.key) || (row.status === "failed" && object.uploaded.getTime() > row.updated_at), GC_PAGES_PER_CAPTURE, budget, video ? 4 : 2);
  if (more) return false;
  // S10: one page is plenty (the referenced video plus one object per upload that lost its commit).
  if (video && await deleteUnder(env.BUCKET, `${id}/video/`, object => row.keep_video === 1 && object.key === row.video_key, 1, budget, 2)) return false;
  spend(budget);
  const cleared = await env.DB.prepare(`UPDATE captures SET gc_pending=0${video ? ",video_key=CASE WHEN keep_video=1 THEN video_key END" : ""} WHERE id=? AND status=? AND updated_at=?`)
    .bind(id, row.status, row.updated_at).run();
  return cleared.meta.changes > 0;
}
/** Right after a publish: this capture only, within what is left of the request's subrequests. */
const collectPublished = (env: Pick<ApiEnv, "DB" | "BUCKET">, id: string) => collectCapture(env, id, { left: GC_SUBREQUESTS_INLINE });
/**
 * Cron: terminal captures still marked, those that never failed first (oldest first), within a subrequest
 * budget shared across captures. A capture whose collection throws has its mark incremented so it sinks
 * behind the rest and cannot starve them; past GC_MAX_FAILURES it is no longer selected. Returns how many
 * captures were cleaned.
 */
export async function collectAttemptGarbage(env: Pick<ApiEnv, "DB" | "BUCKET">, { limit = GC_CAPTURES_PER_RUN, budget = { left: GC_SUBREQUESTS_PER_RUN } }: { limit?: number; budget?: Budget } = {}) {
  spend(budget);
  const { results } = await env.DB.prepare("SELECT id,gc_pending FROM captures WHERE gc_pending BETWEEN 1 AND ? AND status IN ('ready','failed') ORDER BY gc_pending,updated_at LIMIT ?")
    .bind(GC_MAX_FAILURES, limit).all<{ id: string; gc_pending: number }>();
  let cleaned = 0;
  for (const { id, gc_pending: marked } of results) {
    if (budget.left < GC_MIN_PER_CAPTURE) break;
    try { if (await collectCapture(env, id, budget)) cleaned++; }
    catch (error) {
      budget.failed = true;
      console.error("Attempt garbage collection failed", id, error);
      try {
        spend(budget);
        // Stays truthy: only a successful collection (or a new claim, which resets it to 1) changes that.
        await env.DB.prepare("UPDATE captures SET gc_pending=gc_pending+1 WHERE id=? AND gc_pending>0").bind(id).run();
        if (marked >= GC_MAX_FAILURES) console.error(`Attempt garbage collection gave up after ${GC_MAX_FAILURES} failures; objects under ${id}/attempts/ need manual cleanup`);
      } catch (markError) { console.error("Could not record the collection failure", id, markError); }
    }
  }
  return cleaned;
}
// ---- S7: capture deletion (spec §7.10) -------------------------------------------------------------
/** R2 returns at most 1000 keys per list and deletes at most 1000 per call. */
const PURGE_LIST_LIMIT = 1000;
/**
 * Calls the DELETE request may spend purging (it has made at most 4 before this), and the cron's share
 * of its collection budget. A capture with more objects than that stays `deleting` for the next tick.
 */
export const PURGE_SUBREQUESTS_INLINE = 30;
export const PURGE_SUBREQUESTS_PER_RUN = 20;
const PURGE_CAPTURES_PER_RUN = 5;
/**
 * No request that stores an object may do so later than this after it started (image PUTs check before
 * storing, result PUTs before each chunk and before completing the stream), so a request admitted before
 * a capture turned `deleting` has stored whatever it will ever store within this time of the flip.
 */
export const REQUEST_DEADLINE_MS = 30 * 60_000;
/**
 * How long a deleted capture's row is kept as a tombstone after the status flip: longer than any admitted
 * request can live (REQUEST_DEADLINE_MS plus slack), so the final listing, taken after it, sees every
 * object a late writer stored, even one whose own cleanup failed (I7).
 */
export const PURGE_GRACE_MS = 60 * 60_000;
type PurgeOutcome = "more" | "emptied" | "removed";
/**
 * Removes every object under `{id}/` (uploads, legacy images, attempts, published and legacy results).
 * Runs only on a `deleting` row; `since` is its `updated_at` (the flip, or later). When a listing comes
 * back with nothing left over, the image rows go and the capture row stays as a tombstone with
 * `gc_pending=0` ("emptied"), unless that listing started after the grace window: then no request can
 * store under the prefix any more, the bucket is clean for good, and the capture row goes too ("removed").
 * "more" when the budget ran out first.
 */
async function purgeCapture(env: Pick<ApiEnv, "DB" | "BUCKET">, id: string, since: number, budget: Budget, upload?: VideoUpload): Promise<PurgeOutcome> {
  // S10: abort before listing. Incomplete parts require R2's lifecycle rule on failure (§7.11).
  // Continue the purge but withhold a successful operator receipt if cancellation is unconfirmed.
  if (upload?.video_upload_id && upload.video_key) {
    if (budget.left < 4) return "more";
    spend(budget);
    if (!await abortVideoUpload(env.BUCKET, upload.video_key, upload.video_upload_id)) budget.failed = true;
  }
  // A page needs a list and a delete, and the final statement one more.
  while (budget.left >= 3) {
    const listedAt = Date.now();
    spend(budget);
    // No cursor: what this deletes is gone, so the next listing starts at what is left.
    const listing = await env.BUCKET.list({ prefix: `${id}/`, limit: PURGE_LIST_LIMIT });
    if (listing.objects.length) { spend(budget); await env.BUCKET.delete(listing.objects.map(object => object.key)); }
    if (listing.truncated) continue;
    spend(budget);
    const images = env.DB.prepare("DELETE FROM images WHERE capture_id=? AND EXISTS (SELECT 1 FROM captures WHERE id=? AND status='deleting')").bind(id, id);
    if (listedAt - since > PURGE_GRACE_MS) {
      await env.DB.batch([
        images,
        // Remove scheduling identity only with its last capture, in the same transaction.
        env.DB.prepare(`DELETE FROM owner_dispatch WHERE owner=(SELECT owner FROM captures WHERE id=? AND status='deleting')
          AND NOT EXISTS (SELECT 1 FROM captures WHERE captures.owner=owner_dispatch.owner AND id!=?)`).bind(id, id),
        env.DB.prepare("DELETE FROM captures WHERE id=? AND status='deleting'").bind(id),
      ]);
      return "removed";
    }
    await env.DB.batch([images, env.DB.prepare("UPDATE captures SET gc_pending=0,video_upload_id=NULL WHERE id=? AND status='deleting'").bind(id)]);
    return "emptied";
  }
  return "more";
}
/**
 * Cron: deleted captures that may still hold objects (`gc_pending` 1) and tombstones past the grace
 * window, oldest first; tombstones inside the window cost nothing. A capture whose purge throws has its
 * `updated_at` moved forward so it goes behind the others next time (which only lengthens its grace).
 * Returns how many capture rows were removed.
 */
export async function purgeDeletedCaptures(env: Pick<ApiEnv, "DB" | "BUCKET">, { budget = { left: PURGE_SUBREQUESTS_PER_RUN } }: { budget?: Budget } = {}) {
  spend(budget);
  const { results } = await env.DB.prepare("SELECT id,updated_at,video_key,video_upload_id FROM captures WHERE status='deleting' AND (gc_pending>0 OR updated_at<?) ORDER BY updated_at LIMIT ?")
    .bind(Date.now() - PURGE_GRACE_MS, PURGE_CAPTURES_PER_RUN).all<{ id: string; updated_at: number } & VideoUpload>();
  let removed = 0;
  for (const { id, updated_at: since, ...upload } of results) {
    if (budget.left < 3) break;
    try { if (await purgeCapture(env, id, since, budget, upload) === "removed") removed++; }
    catch (error) {
      budget.failed = true;
      console.error("Capture deletion failed; the next run retries it", id, error);
      if (budget.left < 1) break;
      spend(budget);
      await env.DB.prepare("UPDATE captures SET updated_at=? WHERE id=? AND status='deleting'").bind(Date.now(), id).run()
        .catch(markError => console.error("Could not reschedule the deletion", id, markError));
    }
  }
  return removed;
}
/**
 * S7 backstop for I7: R2 gives no bound on how long a put may take to complete, so a writer can store an
 * object after its capture's tombstone was removed, and if its commit and its own cleanup both fail the
 * object has no row. A capture row is always inserted before any object under `{id}/` is written and an
 * id is never reused, so a prefix with no row only exists after a deletion. Each cron run lists up to
 * ORPHAN_PREFIXES_PER_RUN top-level prefixes from a random point in the key space (wrapping to the start),
 * looks them up in one D1 query, and deletes the objects older than ORPHAN_MIN_AGE_MS under prefixes with
 * no row. A prefix whose row exists, in any status, is never touched (a tombstone is the purge's job).
 */
export const ORPHAN_SWEEP_SUBREQUESTS = 5; // list + wrap-around list + lookup + one orphan's list and delete
export const ORPHAN_MIN_AGE_MS = PURGE_GRACE_MS;
const ORPHAN_PREFIXES_PER_RUN = 1000; // R2's list limit; the lookup binds them as one JSON parameter
const CAPTURE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export async function sweepOrphanedPrefixes(env: Pick<ApiEnv, "DB" | "BUCKET">,
  { budget = { left: ORPHAN_SWEEP_SUBREQUESTS }, start = crypto.randomUUID(), now = Date.now() }: { budget?: Budget; start?: string; now?: number } = {}) {
  let deleted = 0;
  if (budget.left < 4) return deleted; // a listing, the lookup, and one prefix's list and delete
  spend(budget);
  const first = await env.BUCKET.list({ delimiter: "/", startAfter: start, limit: ORPHAN_PREFIXES_PER_RUN });
  const prefixes = new Set(first.delimitedPrefixes);
  if (!first.truncated && prefixes.size < ORPHAN_PREFIXES_PER_RUN && budget.left >= 4) {
    spend(budget); // reached the end of the key space: carry on from the start, up to `start`
    const wrapped = await env.BUCKET.list({ delimiter: "/", limit: ORPHAN_PREFIXES_PER_RUN - prefixes.size });
    for (const prefix of wrapped.delimitedPrefixes) if (prefix <= start) prefixes.add(prefix);
  }
  const ids = [...prefixes].map(prefix => prefix.slice(0, -1)).filter(id => CAPTURE_ID.test(id));
  if (!ids.length || budget.left < 3) return deleted;
  spend(budget);
  const { results } = await env.DB.prepare("SELECT id FROM captures WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids)).all<{ id: string }>();
  const known = new Set(results.map(row => row.id));
  for (const id of ids) {
    if (known.has(id)) continue;
    if (budget.left < 2) break;
    spend(budget);
    const listing = await env.BUCKET.list({ prefix: `${id}/`, limit: PURGE_LIST_LIMIT });
    const doomed = listing.objects.filter(object => now - object.uploaded.getTime() > ORPHAN_MIN_AGE_MS).map(object => object.key);
    if (!doomed.length) continue;
    spend(budget);
    await env.BUCKET.delete(doomed);
    console.warn("Deleted objects with no capture row", id, doomed.length);
    deleted += doomed.length;
  }
  return deleted;
}
// ---- S10: video multipart uploads (spec §7.11) -------------------------------------------------------
type VideoUpload = Pick<Job, "video_key" | "video_upload_id">;
/** Never throws. A failed abort relies on the bucket's incomplete-upload lifecycle rule. */
async function abortVideoUpload(bucket: R2Bucket, key: string, uploadId: string) {
  try { await bucket.resumeMultipartUpload(key, uploadId).abort(); return true; }
  catch (error) { console.error("Could not abort a video upload. Verify the R2 lifecycle rule.", error); return false; }
}
/** A writer stored `key` and now commits it: if the commit throws, the object goes with it (§7.10). */
async function committing<T>(bucket: R2Bucket, key: string, commit: () => Promise<T>) {
  try { return await commit(); }
  catch (error) {
    await bucket.delete(key).catch(cleanupError => console.error("Could not delete an uncommitted object", key, cleanupError));
    throw error;
  }
}
// ---- end S7 ---------------------------------------------------------------------------------------
const imageKey = (captureId: string, image: ImageRow) => image.object_key ?? `${captureId}/images/${image.id}`;

/** The whole body, read as it streams and refused (413) once it passes `max`, before more is buffered. */
export async function boundedBody(request: Request, max: number) {
  if (Number(request.headers.get("content-length") || 0) > max) fail("File is too large.", 413);
  const reader = request.body?.getReader();
  if (!reader) fail("An upload is required.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { value, done } = await reader.read().catch(() => fail(RETRY_UPLOAD, 503));
    if (done) break;
    length += value.length;
    if (length > max) { await reader.cancel(); fail("File is too large.", 413); }
    chunks.push(value);
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}
/** S18a: a claim body is `{}` or `{ "preview": true }`. */
const CLAIM_BODY_BYTES = 4096;
async function readJson(request: Request) {
  try { return JSON.parse(new TextDecoder().decode(await boundedBody(request, 128 * 1024))); }
  catch (error) { if (error instanceof ApiError) throw error; fail("Invalid JSON."); }
}
/** Follows the whole upload after its first bytes were vetted; `false` from either call rejects it (400). */
type SplatCheck = { write(chunk: Uint8Array<ArrayBuffer>): Promise<boolean>; end(): Promise<boolean>; abort(): void };
type SplatFormat = {
  label: string; max: number; contentType: string; invalid: string; prefixBytes?: number;
  /** Vets the first bytes (at least 16 KB unless the file is shorter); null rejects before anything is stored. */
  inspect(prefix: Uint8Array<ArrayBuffer>, length: number): Promise<SplatCheck | null> | SplatCheck | null;
};
const HEADER_ONLY: SplatCheck = { write: async () => true, end: async () => true, abort: () => {} };
const PLY: SplatFormat = {
  label: "PLY", max: MAX_PLY_BYTES, contentType: "application/octet-stream",
  invalid: "Expected a binary little-endian Gaussian-splat PLY with scale, rotation, opacity and color properties, exactly as long as its header implies.",
  // S18a: the declared length must be exactly the header plus vertex count × stride, so the body cannot
  // claim more splats than it carries (or carry bytes the header does not describe).
  inspect: (prefix, length) => {
    const layout = parsePlyHeader(prefix);
    return layout && layout.headerBytes + layout.vertices * layout.stride === length ? HEADER_ONLY : null;
  },
};
/**
 * Inflates the entire upload as it streams through (C1). A truncated, padded or corrupt gzip stream fails
 * in DecompressionStream (workerd rejects incomplete data, a bad CRC and any byte after the member), and
 * the decompressed size must be exactly what the header implies. Counting stops past that size, so the
 * header's point count is also the zip-bomb cap: decompressed bytes are only counted, never held.
 */
function exactInflation(expected: number): SplatCheck {
  const inflate = new DecompressionStream("gzip");
  const writer = inflate.writable.getWriter();
  const reader = inflate.readable.getReader();
  let total = 0;
  let ok = true;
  const drained = (async () => {
    while (true) {
      const next = await reader.read();
      if (next.done) return total === expected;
      total += next.value.length;
      if (total > expected) { await reader.cancel().catch(() => {}); return false; }
    }
  })().catch(() => false).then(result => { if (!result) ok = false; return result; });
  return {
    async write(chunk) {
      if (ok) await writer.write(chunk).catch(() => { ok = false; });
      return ok;
    },
    async end() {
      if (ok) await writer.close().catch(() => { ok = false; });
      else await writer.abort().catch(() => {});
      return (await drained) && ok;
    },
    /** Releases the decompressor when the upload fails for another reason (a broken stream, R2). */
    abort() {
      ok = false;
      writer.abort().catch(() => {});
      reader.cancel().catch(() => {});
    },
  };
}
/** S12: the full scene and the coarse LOD share one SPZ check; only the size and point caps differ. */
const spzFormat = (label: string, max: number, maxPoints: number, invalid: string): SplatFormat => ({
  label, max, contentType: "application/x-spz", invalid,
  async inspect(prefix, length) {
    if (!isGzip(prefix)) return null;
    // Inflate only the prefix, and only far enough to read the 16-byte header. A prefix cut mid-stream
    // ends in an "unexpected end of file" error, but only after the header bytes have been read.
    const inflate = new DecompressionStream("gzip");
    const reader = inflate.readable.getReader();
    const writer = inflate.writable.getWriter();
    writer.write(prefix).then(() => writer.close()).catch(() => {});
    const header = new Uint8Array(16);
    let filled = 0;
    try {
      while (filled < 16) {
        const next = await reader.read();
        if (next.done) break;
        const take = next.value.subarray(0, 16 - filled);
        header.set(take, filled);
        filled += take.length;
      }
    } catch { /* A corrupt stream, or a prefix cut before 16 output bytes; judged below. */ }
    await reader.cancel().catch(() => {});
    const parsed = filled === 16 ? parseSpzHeader(header, length) : null;
    return parsed && parsed.points <= maxPoints ? exactInflation(parsed.rawBytes) : null;
  },
});
const SPZ = spzFormat("SPZ", MAX_SPZ_BYTES, MAX_SPLAT_POINTS,
  "Expected a complete gzip SPZ (version 2 or 3) whose data matches its header.");
const LOD_SPZ = spzFormat("LOD SPZ", MAX_LOD_BYTES, MAX_LOD_POINTS,
  `Expected a complete gzip SPZ (version 2 or 3) of at most ${MAX_LOD_POINTS.toLocaleString("en-US")} splats whose data matches its header.`);
/**
 * S13 (PRD R3.6, spec §7.14): an alignment checkpoint, a gzip tar the worker packs after a fresh alignment
 * and unpacks (and validates member by member) before reusing it. Opaque here: the API checks only the
 * size and the gzip header, and serves the bytes back to a later attempt of the same capture.
 */
export const MAX_CHECKPOINT_BYTES = 64 * 1024 * 1024;
const CHECKPOINT: SplatFormat = {
  label: "checkpoint", max: MAX_CHECKPOINT_BYTES, contentType: "application/gzip",
  invalid: "Expected a gzip-compressed tar alignment checkpoint.",
  inspect: prefix => isGzip(prefix) ? HEADER_ONLY : null,
};
const CHECKPOINT_BACKENDS = ["brush", "nerfstudio"];
const CHECKPOINT_VERSION = /^[A-Za-z0-9._@+-]{1,64}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
class InvalidSplat extends Error {}
async function storeSplat(request: Request, bucket: R2Bucket, key: string, format: SplatFormat = PLY, deadline = Infinity) {
  const late = () => { if (Date.now() > deadline) throw new Error("The upload outlived the request deadline."); }; // S7 (§7.10)
  const length = Number(request.headers.get("content-length"));
  if (!Number.isSafeInteger(length) || length <= 0 || length > format.max) fail(`Supply a ${format.label} with Content-Length between 1 byte and ${format.max / 1024 / 1024} MB.`, 413);
  const reader = request.body?.getReader();
  if (!reader) fail(`A ${format.label} is required.`);
  // Inspect the first bytes before storing anything; stream the rest without holding it in Worker memory.
  const prefix: Uint8Array<ArrayBuffer>[] = [];
  let read = 0;
  try {
    while (read < (format.prefixBytes ?? 16384)) {
      const next = await reader.read();
      if (next.done) break;
      prefix.push(next.value);
      read += next.value.length;
    }
  } catch { fail(RETRY_UPLOAD, 503); }
  const head = new Uint8Array(read);
  prefix.reduce((offset, chunk) => { head.set(chunk, offset); return offset + chunk.length; }, 0);
  const check = await format.inspect(head, length);
  if (!check) { await reader.cancel(); fail(format.invalid); }
  const stream = new FixedLengthStream(length);
  const writer = stream.writable.getWriter();
  const pump = async () => {
    let received = 0;
    // Each chunk is checked before it is forwarded, and the stream is closed only after the whole check
    // passes, so a rejected upload aborts the R2 put instead of completing it.
    const forward = async (chunk: Uint8Array<ArrayBuffer>) => {
      late(); // S7
      received += chunk.length;
      if (received > length) throw new Error("Body longer than its Content-Length.");
      if (!(await check.write(chunk))) throw new InvalidSplat();
      await writer.write(chunk);
    };
    try {
      for (const chunk of prefix) await forward(chunk);
      while (true) { const next = await reader.read(); if (next.done) break; await forward(next.value); }
      // A short body is a broken connection (retryable), not a bad file: judged before the content.
      if (received !== length) throw new Error("Body shorter than its Content-Length.");
      if (!(await check.end())) throw new InvalidSplat();
      late(); // S7: closing the stream is what completes the object
      await writer.close();
    } catch (error) { check.abort(); await writer.abort(error).catch(() => {}); throw error; }
  };
  // If R2 gives up first, nothing reads the stream any more: abort it so the pump stops instead of hanging.
  const put = bucket.put(key, stream.readable, { httpMetadata: { contentType: format.contentType } })
    .catch(error => { writer.abort(error).catch(() => {}); throw error; });
  const [pumped, stored] = await Promise.allSettled([pump(), put]);
  if (pumped.status === "fulfilled" && stored.status === "fulfilled") return length;
  await reader.cancel().catch(() => {});
  if (pumped.status === "rejected" && pumped.reason instanceof InvalidSplat) {
    await bucket.delete(key).catch(() => {});
    fail(format.invalid);
  }
  // A broken request stream, short body or R2 error is transient: 503 so the worker retries (400 is final).
  fail(RETRY_UPLOAD, 503);
}
async function verifyWorker(request: Request, env: ApiEnv) {
  if (!env.WORKER_TOKEN || env.WORKER_TOKEN.length < 32) fail("GPU worker authentication is not configured.", 503);
  const supplied = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (!await matchesToken(supplied, env.WORKER_TOKEN)) fail("Unauthorized worker.", 401);
}
async function matchesToken(supplied: string, expected: string) {
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([digest(supplied), digest(expected)]);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}
// ---- S20 (spec §7.17): operator status --------------------------------------------------------------
const STATUSES = ["uploading", "queued", ...active, "ready", "failed", "deleting"];
/** Three missed cron runs. */
const STUCK_DELETION_MS = 15 * 60_000;
const ageSeconds = (at: number | null, now: number) => at == null ? null : Math.max(0, Math.floor((now - at) / 1000));
/** `GET /api/worker/status`: counts and ages from one D1 batch, never an id, owner, name, key or lease. */
async function operationsStatus(db: D1Database, now: number) {
  const [counts, summary] = await db.batch([
    db.prepare("SELECT status,COUNT(*) AS n FROM captures GROUP BY status"),
    // A deletion is stuck when it still holds objects 15 minutes after its last change, or its tombstone
    // outlived the grace window by as much.
    db.prepare(`SELECT (SELECT MIN(COALESCE(queued_at,updated_at)) FROM captures WHERE status='queued') AS oldest_queued,
      (SELECT COUNT(*) FROM captures WHERE status='deleting' AND updated_at < CASE WHEN gc_pending>0 THEN ?1 ELSE ?2 END) AS stuck_deletions,
      (SELECT COUNT(*) FROM captures WHERE status='failed' AND failed_at >= ?3) AS failed_last_24h,
      (SELECT COUNT(*) FROM captures WHERE gc_pending > ?4 AND status IN ('ready','failed')) AS gc_gave_up,
      (SELECT last_seen FROM worker_health WHERE id='gpu') AS worker_seen,
      (SELECT last_seen FROM worker_health WHERE id='cron') AS cron_ran`)
      .bind(now - STUCK_DELETION_MS, now - PURGE_GRACE_MS - STUCK_DELETION_MS, now - 24 * 3600_000, GC_MAX_FAILURES),
  ]);
  const captures: Record<string, number> = Object.fromEntries(STATUSES.map(status => [status, 0]));
  for (const { status, n } of counts.results as { status: string; n: number }[]) captures[status] = n;
  const row = summary.results[0] as { oldest_queued: number | null; stuck_deletions: number; failed_last_24h: number; gc_gave_up: number; worker_seen: number | null; cron_ran: number | null };
  return {
    captures,
    oldest_queued_age_s: ageSeconds(row.oldest_queued, now),
    stuck_deletions: row.stuck_deletions,
    failed_last_24h: row.failed_last_24h,
    gc_gave_up: row.gc_gave_up,
    worker_seen_age_s: ageSeconds(row.worker_seen, now),
    cron_run_age_s: ageSeconds(row.cron_ran, now),
  };
}
// ---- end S20 ----------------------------------------------------------------------------------------
// S30. A one-time operator pass for a site missing scheduled runs. A status request never
// takes the slot. Neither endpoint marks the processor or scheduled trigger as alive.
const MANUAL_INTERVAL_MS = 5 * 60_000;
const RECENT_CRON_S = 600;

async function maintenanceStatus(env: ApiEnv, now: number) {
  const row = await env.DB.prepare(`
    SELECT
      (SELECT COUNT(*) FROM captures WHERE status IN (${ACTIVE_SQL}) AND updated_at<?1) AS stale_leases,
      (SELECT COUNT(*) FROM captures WHERE status='deleting' AND (gc_pending>0 OR updated_at<?2)) AS due_deletions,
      (SELECT COUNT(*) FROM captures WHERE status IN ('ready','failed') AND gc_pending BETWEEN 1 AND ?3) AS due_collections,
      (SELECT COUNT(*) FROM captures WHERE status IN ('ready','failed') AND gc_pending>?3) AS gc_gave_up,
      (SELECT last_seen FROM worker_health WHERE id='cron') AS scheduled,
      (SELECT last_seen FROM worker_health WHERE id='manual_started') AS started,
      (SELECT last_seen FROM worker_health WHERE id='manual_completed') AS completed`)
    .bind(now - LEASE_TTL_MS, now - PURGE_GRACE_MS, GC_MAX_FAILURES)
    .first<{ stale_leases: number; due_deletions: number; due_collections: number; gc_gave_up: number;
      scheduled: number | null; started: number | null; completed: number | null }>();
  if (!row) fail("Maintenance status unavailable.", 503);
  // Test the binding without fetching media, returning object names or scanning the bucket.
  await env.BUCKET.list({ limit: 1 });
  return json({
    stale_leases: row.stale_leases, due_deletions: row.due_deletions, due_collections: row.due_collections, gc_gave_up: row.gc_gave_up,
    cron_run_age_s: ageSeconds(row.scheduled, now),
    manual_started_age_s: ageSeconds(row.started, now), manual_completed_age_s: ageSeconds(row.completed, now),
  });
}

async function manualCleanup(env: ApiEnv, now: number) {
  // Exclude recent cron activity and competing operators atomically across all isolates.
  // A failed pass keeps its slot so a retry storm cannot run unbounded storage work.
  // Match the smoke check's integer age of at most 600 s, including the last fractional second.
  const recent = now - (RECENT_CRON_S + 1) * 1000;
  const slot = await env.DB.prepare(`
    INSERT INTO worker_health (id,last_seen)
    SELECT 'manual_started', ?1
    WHERE NOT EXISTS (SELECT 1 FROM worker_health WHERE id='cron' AND last_seen>?2)
    ON CONFLICT(id) DO UPDATE SET last_seen=excluded.last_seen WHERE worker_health.last_seen<=?3`)
    .bind(now, recent, now - MANUAL_INTERVAL_MS).run();
  if (!slot.meta.changes) {
    const cron = await env.DB.prepare("SELECT 1 FROM worker_health WHERE id='cron' AND last_seen>?").bind(recent).first();
    if (cron) fail("Scheduled maintenance is current.", 409);
    fail("Manual maintenance ran recently.", 429);
  }
  const expired = await sweepStaleLeases(env.DB, now);
  const receipt = await cleanupPass(env);
  if (!receipt) fail("Maintenance was incomplete.", 503);
  // A slow pass cannot mark a newer pass complete.
  const done = await env.DB.prepare(`
    INSERT INTO worker_health (id,last_seen)
    SELECT 'manual_completed', ?1 WHERE EXISTS (SELECT 1 FROM worker_health WHERE id='manual_started' AND last_seen=?2)
    ON CONFLICT(id) DO UPDATE SET last_seen=excluded.last_seen`).bind(Date.now(), now).run();
  if (!done.meta.changes) fail("Maintenance completion could not be confirmed.", 503);
  return json({ expired_leases: expired, ...receipt });
}

async function handleMaintenance(request: Request, url: URL, env: ApiEnv) {
  const secret = env.MAINTENANCE_TOKEN;
  if (!secret || !/^[0-9a-f]{64}$/.test(secret) || secret === env.WORKER_TOKEN) fail("Not found.", 404);
  const supplied = request.headers.get("authorization")?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
  if (!supplied || !await matchesToken(supplied, secret)) fail("Unauthorized operator.", 401);
  const read = request.method === "GET" && url.pathname === "/api/maintenance/status";
  const run = request.method === "POST" && url.pathname === "/api/maintenance/run";
  if (!read && !run) fail("Not found.", 404);
  if (url.search || (run && request.headers.get("x-spatial-maintenance") !== "run")) fail("Invalid maintenance request.");
  if (request.body) {
    try { await boundedBody(request, 0); } catch { fail("Maintenance accepts no input."); }
  }
  if (!env.DB || !env.BUCKET) fail("Maintenance storage unavailable.", 503);
  try {
    return read ? await maintenanceStatus(env, Date.now()) : await manualCleanup(env, Date.now());
  } catch (error) {
    if (error instanceof ApiError) throw error;
    console.error("Maintenance storage operation failed.");
    fail("Maintenance could not be confirmed.", 503);
  }
}

/**
 * S18a: with `revalidate`, the response carries the object's ETag and answers that request's
 * If-None-Match with a bodiless 304, so a `no-cache` response is cheap to reuse. (No Last-Modified is
 * sent, so browsers revalidate with the ETag alone.)
 */
async function objectResponse(env: ApiEnv, key: string, mime: string, disposition?: string, headers: Record<string, string> = {}, revalidate?: Request) {
  const ifNoneMatch = revalidate?.headers.get("if-none-match");
  const object = await env.BUCKET.get(key, ifNoneMatch ? { onlyIf: new Headers({ "if-none-match": ifNoneMatch }) } : {});
  if (!object) fail("File not found.", 404);
  const common = {
    "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    ...(revalidate ? { ETag: object.httpEtag } : {}), ...headers,
  };
  // R2 returns the object without a body when the precondition fails, that is when the ETag matches.
  if (!("body" in object)) return new Response(null, { status: 304, headers: common });
  // Bytes are served exactly as stored (an SPZ is gzip data, not a gzip Content-Encoding).
  return new Response(object.body, { headers: {
    "Content-Type": mime, "Content-Length": String(object.size),
    ...(disposition ? { "Content-Disposition": disposition } : {}),
    ...common,
  } });
}

type VideoPart = { part_number: unknown; etag: unknown };
const REPLACED_UPLOAD = "This video upload was replaced or cancelled. Start the upload again.";
/**
 * S10 (ADR-0009, spec §7.11): the owner's video, uploaded through R2 multipart. `job` is this owner's
 * capture (loaded and 404ed by the caller, so another owner never gets here).
 *   POST   video/upload             start or restart → { upload, part_bytes, parts }
 *   PUT    video/parts/{n}?upload=  part n, exactly its size → { part_number, etag }
 *   POST   video/complete?upload=   { parts: [{ part_number, etag }] } for parts 1..N → { ok }
 *   DELETE video/upload?upload=     abort → { ok }
 *   GET    video                    the stored video (the owner's copy; shares never serve it)
 * The upload id lives on the row (`video_upload_id`), the only place R2 lets us keep it. Every upload
 * writes a key of its own that nothing reads until the commit UPDATE records it, and every write is
 * conditional on `status='uploading'`, so nothing changes the video once the capture is submitted (I5).
 */
async function handleVideo(request: Request, env: ApiEnv, job: Job, rest: string[], url: URL, deadline: number): Promise<Response> {
  if (job.source_kind !== "video") fail("Video not found.", 404);
  const route = rest.join("/");
  const mime = job.video_mime ?? "video/mp4";
  if (route === "" && request.method === "GET") {
    if (!job.video_uploaded || !job.video_key) fail("Video not found.", 404);
    return objectResponse(env, job.video_key, mime, url.searchParams.has("download") ? contentDisposition(job.name, VIDEO_TYPES[mime] ?? "mp4") : undefined);
  }
  const bytes = job.video_bytes ?? 0;
  const parts = videoParts(bytes);
  const closed = () => fail("This capture no longer accepts a video.", 409);
  if (route === "complete" && request.method === "POST" && job.video_uploaded && !job.video_upload_id && job.status === "uploading") {
    await request.body?.cancel().catch(() => {});
    return json({ ok: true }); // a retried complete whose first response was lost
  }
  if (job.status !== "uploading" || job.video_uploaded) closed();
  if (route === "upload" && request.method === "POST") {
    const key = `${job.id}/video/${crypto.randomUUID()}.${VIDEO_TYPES[mime] ?? "mp4"}`;
    let upload: R2MultipartUpload;
    try { upload = await env.BUCKET.createMultipartUpload(key, { httpMetadata: { contentType: mime } }); }
    catch { fail(RETRY_UPLOAD, 503); }
    // Compare-and-swap on the upload this request saw: of two concurrent starts exactly one wins, and a
    // start that loses to a delete or a completed upload changes nothing.
    let claimed: D1Result;
    try {
      claimed = await env.DB.prepare("UPDATE captures SET video_key=?,video_upload_id=? WHERE id=? AND status='uploading' AND source_kind='video' AND video_uploaded=0 AND video_upload_id IS ?")
        .bind(key, upload.uploadId, job.id, job.video_upload_id).run();
    } catch (error) { await abortVideoUpload(env.BUCKET, key, upload.uploadId); throw error; }
    if (!claimed.meta.changes) {
      await abortVideoUpload(env.BUCKET, key, upload.uploadId);
      fail("The video upload changed meanwhile. Please retry.", 409);
    }
    // The upload this one replaced (a reload, another tab) can no longer complete through this API.
    if (job.video_upload_id && job.video_key) await abortVideoUpload(env.BUCKET, job.video_key, job.video_upload_id);
    return json({ upload: upload.uploadId, part_bytes: VIDEO_PART_BYTES, parts }, 201);
  }
  // The remaining routes act on the upload the client started; another tab's (replaced) upload gets 409.
  if (!job.video_upload_id || !job.video_key || url.searchParams.get("upload") !== job.video_upload_id) fail(REPLACED_UPLOAD, 409);
  const key = job.video_key;
  const uploadId = job.video_upload_id;
  if (route === "upload" && request.method === "DELETE") {
    const cleared = await env.DB.prepare("UPDATE captures SET video_key=NULL,video_upload_id=NULL WHERE id=? AND status='uploading' AND video_upload_id=?")
      .bind(job.id, uploadId).run();
    if (cleared.meta.changes) await abortVideoUpload(env.BUCKET, key, uploadId);
    return json({ ok: true });
  }
  const upload = env.BUCKET.resumeMultipartUpload(key, uploadId);
  // An R2 call failed: if the row moved on, the upload is gone for good (409); otherwise retry (503).
  const r2Failed = async (): Promise<never> => {
    const current = await env.DB.prepare("SELECT status,video_upload_id FROM captures WHERE id=?").bind(job.id).first<Pick<Job, "status" | "video_upload_id">>();
    if (current?.status !== "uploading" || current.video_upload_id !== uploadId) fail(REPLACED_UPLOAD, 409);
    fail(RETRY_UPLOAD, 503);
  };
  if (rest[0] === "parts" && rest.length === 2 && request.method === "PUT") {
    const n = /^[1-9]\d{0,5}$/.test(rest[1]) ? Number(rest[1]) : 0;
    if (n < 1 || n > parts) fail(`Video part numbers run from 1 to ${parts}.`);
    const expected = videoPartBytes(bytes, n);
    const declared = request.headers.get("content-length");
    if (declared !== null && Number(declared) !== expected) fail(`Video part ${n} must be exactly ${expected} bytes.`);
    const body = await boundedBody(request, expected);
    if (body.length !== expected) fail(`Video part ${n} must be exactly ${expected} bytes.`);
    if (n === 1 && !isVideo(body)) fail("This file is not an MP4 or MOV video.");
    if (Date.now() > deadline) fail(RETRY_UPLOAD, 503); // S7: never store past the request deadline
    let part: R2UploadedPart;
    try { part = await upload.uploadPart(n, body); } catch { return r2Failed(); }
    return json({ part_number: part.partNumber, etag: part.etag });
  }
  if (route === "complete" && request.method === "POST") {
    const input = await readJson(request) as { parts?: VideoPart[] } | null;
    const list = input && typeof input === "object" ? input.parts : undefined;
    if (!Array.isArray(list) || list.length !== parts || list.some((part, index) => !part || typeof part !== "object" ||
      part.part_number !== index + 1 || typeof part.etag !== "string" || !part.etag || part.etag.length > 256)) fail(`Send all ${parts} video parts, in order, with their etags.`);
    if (Date.now() > deadline) fail(RETRY_UPLOAD, 503); // completing is what stores the object
    let object: R2Object;
    try { object = await upload.complete(list.map(part => ({ partNumber: part.part_number as number, etag: part.etag as string }))); }
    catch { return r2Failed(); }
    if (object.size !== bytes) {
      await env.BUCKET.delete(key).catch(error => console.error("Could not delete a mis-sized video", key, error));
      await env.DB.prepare("UPDATE captures SET video_key=NULL,video_upload_id=NULL WHERE id=? AND video_upload_id=?").bind(job.id, uploadId).run();
      fail("The uploaded video does not match its declared size. Start the upload again.");
    }
    // S7: committing() deletes the object if the UPDATE throws; a commit that loses (deleted, replaced)
    // deletes it too. The key is this upload's own, so no other upload's object is ever touched.
    const committed = await committing(env.BUCKET, key, () => env.DB.prepare("UPDATE captures SET video_uploaded=1,video_upload_id=NULL WHERE id=? AND status='uploading' AND video_upload_id=? AND video_key=?")
      .bind(job.id, uploadId, key).run());
    if (!committed.meta.changes) {
      await env.BUCKET.delete(key).catch(error => console.error("Could not delete an uncommitted video", key, error));
      closed();
    }
    return json({ ok: true });
  }
  fail("Not found.", 404);
}

export async function handleApi(request: Request, env: ApiEnv): Promise<Response> {
  const deadline = Date.now() + REQUEST_DEADLINE_MS; // S7: stores after this are refused (§7.10)
  try {
    const url = new URL(request.url);
    const path = url.pathname.split("/").filter(Boolean);
    const isWorker = path[1] === "worker";
    if (!["GET", "HEAD"].includes(request.method) && !isWorker) {
      const origin = request.headers.get("origin");
      if (origin && origin !== url.origin) fail("Cross-origin requests are not allowed.", 403);
      if (request.headers.get("sec-fetch-site") === "cross-site") fail("Cross-site request rejected.", 403);
    }
    if (path[1] === "maintenance") return await handleMaintenance(request, url, env);
    let owner = request.headers.get("oai-authenticated-user-email");
    if (!owner && env.LOCAL_DEV === "true" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) owner = "local-developer";
    if (isWorker) await verifyWorker(request, env);
    else if (!owner) fail("Sign in to access your captures.", 401);
    if (!env.DB || !env.BUCKET) fail("Capture storage is not configured.", 503);
    // Schema comes from Drizzle migrations (drizzle/); no DDL or global sweep runs per request.
    const now = Date.now();

    if (isWorker) {
      // S20: before the heartbeat, so a probe never shows owners "Processor connected".
      if (path[2] === "status" && path.length === 3 && request.method === "GET") return json(await operationsStatus(env.DB, now));
      await heartbeat(env.DB, "gpu", now).run();
      if (path[2] === "claim" && request.method === "POST") {
        // S11 (ADR-0008): a worker that sends `{ preview: true }` starts in `previewing`; any other body
        // (older workers send `{}`) starts in `aligning` as before. The response names the stage.
        // S18a: read under a 4 KB cap as it streams (413 past it), before anything is written.
        const raw = request.body ? await boundedBody(request, CLAIM_BODY_BYTES) : new Uint8Array();
        let asked: { preview?: unknown; research_export?: unknown } | null = null;
        try { asked = JSON.parse(new TextDecoder().decode(raw)); } catch { /* any other body: `aligning` */ }
        // Expire dead attempts first so their captures can be resubmitted.
        await sweepStaleLeases(env.DB, now);
        const lease = crypto.randomUUID();
        const stage = asked && typeof asked === "object" && asked.preview === true ? "previewing" : "aligning";
        // `stage` is one of the two literals above, so naming its column is safe.
        // S13: the claim keeps the capture's alignment checkpoint (it is not an attempt's) and offers it.
        // S24: least recently served owner, then FIFO by submission within that owner.
        // D1 batches are transactions: concurrent workers cannot observe a claim without its turn.
        // A turn is a job start, not a GPU-time promise. New owners start ahead of served owners.
        const [claimedRows] = await env.DB.batch([
          env.DB.prepare(`UPDATE captures SET status='${stage}',lease=?,${UNPUBLISHED_CLEARED},gc_pending=1,${stage}_at=?,updated_at=?
            WHERE id=(SELECT c.id FROM captures c LEFT JOIN owner_dispatch d ON d.owner=c.owner WHERE c.status='queued' AND (c.research_export=0 OR ?=1)
              ORDER BY COALESCE(d.last_turn,0),COALESCE(c.queued_at,c.created_at),c.created_at,c.id LIMIT 1)
            AND status='queued' RETURNING id,status,image_count,source_kind,research_export,video_bytes,video_mime,checkpoint_key,checkpoint_bytes,checkpoint_backend,checkpoint_version,checkpoint_inputs`)
            .bind(lease, now, now, asked?.research_export === true ? 1 : 0),
          env.DB.prepare(`INSERT INTO owner_dispatch (owner,last_turn)
            SELECT owner,(SELECT COALESCE(MAX(last_turn),0)+1 FROM owner_dispatch) FROM captures
            WHERE status=? AND updated_at=? AND lease=?
            ON CONFLICT(owner) DO UPDATE SET last_turn=excluded.last_turn`).bind(stage, now, lease),
        ]);
        const job = claimedRows.results[0] as ({ id: string; status: string; image_count: number; source_kind: string; research_export: number; video_bytes: number | null; video_mime: string | null }
          & { checkpoint_key: string | null; checkpoint_bytes: number | null; checkpoint_backend: string | null; checkpoint_version: string | null; checkpoint_inputs: string | null }) | undefined;
        if (!job) return json({ job: null });
        const { research_export, video_bytes: bytes, video_mime: mime, checkpoint_key: checkpointKey, checkpoint_bytes: checkpointBytes, checkpoint_backend: backend,
          checkpoint_version: version, checkpoint_inputs: inputs, ...claimed } = job;
        // S13 (spec §7.14): what the worker needs to decide whether to download it; never the R2 key.
        const checkpoint = checkpointKey ? { backend, version, inputs, bytes: checkpointBytes } : null;
        // S10: a video job has no images; the worker downloads `worker/{id}/video` and extracts frames.
        if (job.source_kind === "video") return json({ job: { ...claimed, lease, images: [], video: { bytes, mime }, checkpoint } });
        const images = await env.DB.prepare("SELECT id,name,mime FROM images WHERE capture_id=? AND uploaded=1 ORDER BY id").bind(job.id).all();
        return json({ job: { ...claimed, lease, research_export: research_export === 1, images: images.results, checkpoint } });
      }
      const job = await env.DB.prepare("SELECT * FROM captures WHERE id=?").bind(path[2] ?? "").first<Job>();
      const lease = request.headers.get("x-job-lease") ?? "";
      // `result.spz` stores and records the attempt's SPZ without publishing; `result` stores the PLY and
      // publishes the attempt in one conditional UPDATE. Workers that predate SPZ only ever send `result`.
      // S11: `preview.spz` stores and records the attempt's preview while it is `previewing`.
      // S12: `result.lod.spz` stores and records the attempt's coarse LOD, which publishes with the PLY like the SPZ.
      const isResultPut = path.length === 4 && ["result", "result.spz", "result.lod.spz", "preview.spz", "research.zip"].includes(path[3]) && request.method === "PUT";
      const attemptDir = isResultPut && job && lease ? await attemptDirFor(job.id, lease) : null;
      // Idempotent finalisation: the attempt that published may repeat its PUTs (e.g. the response was
      // lost) and gets 200 without writing anything. Recognised by its published key's attempt directory,
      // so `ready` rows still hold no lease (I1).
      if (attemptDir && job?.status === "ready" && inDir(job.result_key, attemptDir)) {
        await request.body?.cancel().catch(() => {});
        return json({ ok: true });
      }
      if (!job || !active.includes(job.status) || !lease || job.lease !== lease || isStale(job, now)) {
        if (job && isStale(job, now)) await expireCapture(env.DB, job.id, now);
        // A superseded attempt can never publish, so whatever it stored is garbage; the published
        // attempt returned above and is never reached here.
        if (attemptDir && !inDir(job?.result_key, attemptDir)) {
          await request.body?.cancel().catch(() => {});
          await deleteAttempt(env.BUCKET, attemptDir, "superseded attempt");
        }
        fail("Job lease expired or invalid.", 409);
      }
      if (path[3] === "images" && request.method === "GET") {
        const image = await env.DB.prepare("SELECT * FROM images WHERE id=? AND capture_id=? AND uploaded=1").bind(path[4] ?? "", job.id).first<ImageRow>();
        if (!image) fail("Photo not found.", 404);
        return objectResponse(env, imageKey(job.id, image), image.mime);
      }
      // S10: the source video, to the attempt holding the lease (never to shares or other owners).
      if (path[3] === "video" && path.length === 4 && request.method === "GET") {
        if (job.source_kind !== "video" || !job.video_uploaded || !job.video_key) fail("Video not found.", 404);
        return objectResponse(env, job.video_key, job.video_mime ?? "video/mp4");
      }
      // S13 (PRD R3.6, spec §7.14): the capture's alignment checkpoint, to the attempt holding the lease.
      if (path[3] === "checkpoint" && path.length === 4 && request.method === "GET") {
        if (!job.checkpoint_key) fail("No checkpoint for this capture.", 404);
        return objectResponse(env, job.checkpoint_key, "application/gzip");
      }
      // S13: recorded only after this attempt's own alignment (`training` or `exporting`) and only while its
      // lease is live. A fresh key per PUT and one conditional UPDATE (as the preview and SPZ do): the newest
      // recorded checkpoint wins and the one it replaced is deleted. It lives beside, not under, attempts/,
      // so claims, failures and attempt GC keep it; the capture's deletion removes it with everything else.
      if (path[3] === "checkpoint" && path.length === 4 && request.method === "PUT") {
        const backend = request.headers.get("x-checkpoint-backend") ?? "";
        const version = request.headers.get("x-checkpoint-version") ?? "";
        const inputs = request.headers.get("x-checkpoint-inputs") ?? "";
        if (!["training", "exporting"].includes(job.status)) { await request.body?.cancel().catch(() => {}); fail("Alignment has not finished for this attempt.", 409); }
        if (!CHECKPOINT_BACKENDS.includes(backend) || !CHECKPOINT_VERSION.test(version) || !SHA256_HEX.test(inputs)) {
          await request.body?.cancel().catch(() => {});
          fail("Describe the checkpoint with X-Checkpoint-Backend, X-Checkpoint-Version and X-Checkpoint-Inputs.");
        }
        const checkpointKey = `${job.id}/checkpoints/alignment.${crypto.randomUUID()}.tar.gz`;
        const bytes = await storeSplat(request, env.BUCKET, checkpointKey, CHECKPOINT, deadline);
        const done = Date.now();
        const [previous, recorded] = await committing(env.BUCKET, checkpointKey, () => env.DB.batch([
          env.DB.prepare("SELECT checkpoint_key FROM captures WHERE id=?").bind(job.id),
          env.DB.prepare("UPDATE captures SET checkpoint_key=?,checkpoint_bytes=?,checkpoint_backend=?,checkpoint_version=?,checkpoint_inputs=? WHERE id=? AND lease=? AND status IN ('training','exporting') AND updated_at>=?")
            .bind(checkpointKey, bytes, backend, version, inputs, job.id, lease, done - LEASE_TTL_MS),
        ]));
        if (!recorded.meta.changes) {
          // Never referenced, so ours alone to delete; the capture keeps whichever checkpoint it had.
          await env.BUCKET.delete(checkpointKey).catch(error => console.error("Could not delete unrecorded checkpoint", checkpointKey, error));
          await expireCapture(env.DB, job.id, done);
          fail("Job lease expired or invalid.", 409);
        }
        const replaced = (previous.results[0] as { checkpoint_key: string | null } | undefined)?.checkpoint_key;
        if (replaced && replaced !== checkpointKey) await env.BUCKET.delete(replaced).catch(error => console.error("Could not delete replaced checkpoint", replaced, error));
        return json({ ok: true });
      }
      if (path[3] === "status" && request.method === "PATCH") {
        const input = await readJson(request);
        if (!input || typeof input !== "object") fail("Invalid processing transition.");
        const next = input.status;
        if (next !== "failed" && (!active.includes(next) || active.indexOf(next) < active.indexOf(job.status) || active.indexOf(next) > active.indexOf(job.status) + 1)) fail("Invalid processing transition.");
        let alignmentRatio: number | null, extractedFrameCount: number | null;
        try { ({ alignmentRatio, extractedFrameCount } = parseWorkerMetrics(input.metrics, job.source_kind === "video")); }
        catch (error) { fail(error instanceof Error ? error.message : "Invalid worker metrics."); }
        const error = next === "failed" ? String(input.error ?? "Reconstruction failed. Try a capture with more overlap.").slice(0, 400) : null;
        // Timestamp taken after the body is read, and updated_at only moves forward: a delayed
        // heartbeat must never make a live job look older than it is (the sweep would fail it).
        // The lease must still be fresh at this moment, so a late heartbeat cannot revive an expired one.
        const at = Date.now();
        // Stamp the stage's entry time only on a real transition, not on a same-stage heartbeat.
        // Column names come from the fixed whitelist above (active stages + failed).
        const stamp = next !== job.status ? `,${next}_at=?` : "";
        const clearLease = next === "failed" ? `,lease=NULL,${UNPUBLISHED_CLEARED}` : "";
        const result = await env.DB.prepare(`UPDATE captures SET status=?,error=?,updated_at=MAX(updated_at,?),alignment_ratio=COALESCE(?,alignment_ratio),extracted_frame_count=COALESCE(?,extracted_frame_count)${stamp}${clearLease} WHERE id=? AND lease=? AND status=? AND updated_at>=?`)
          .bind(next, error, at, alignmentRatio, extractedFrameCount, ...(stamp ? [at] : []), job.id, job.lease, job.status, at - LEASE_TTL_MS).run();
        if (!result.meta.changes) fail("Job changed while updating.", 409);
        return json({ ok: true });
      }
      // S11 (ADR-0008, spec §7.12): the attempt's fast preview, a validated SPZ under the attempt's directory.
      // Recorded only while this lease is live and still `previewing`, so a preview never outlives the stage
      // that may produce it into a later one; the owner may load it until the attempt publishes or fails.
      if (attemptDir && path[3] === "preview.spz") {
        if (job.status !== "previewing") fail("The capture is no longer previewing.", 409);
        const previewKey = `${attemptDir}/preview.${crypto.randomUUID()}.spz`;
        const bytes = await storeSplat(request, env.BUCKET, previewKey, SPZ, deadline);
        const done = Date.now();
        const [previous, recorded] = await committing(env.BUCKET, previewKey, () => env.DB.batch([
          env.DB.prepare("SELECT preview_key FROM captures WHERE id=?").bind(job.id),
          env.DB.prepare("UPDATE captures SET preview_key=?,preview_bytes=? WHERE id=? AND lease=? AND status='previewing' AND updated_at>=?")
            .bind(previewKey, bytes, job.id, lease, done - LEASE_TTL_MS),
        ]));
        if (!recorded.meta.changes) {
          // Never referenced, so ours alone to delete. The attempt itself may still be live in a later stage.
          await env.BUCKET.delete(previewKey).catch(error => console.error("Could not delete unrecorded preview", previewKey, error));
          await expireCapture(env.DB, job.id, done);
          fail("The capture is no longer previewing.", 409);
        }
        const replaced = (previous.results[0] as { preview_key: string | null } | undefined)?.preview_key;
        if (replaced && replaced !== previewKey) await env.BUCKET.delete(replaced).catch(error => console.error("Could not delete replaced preview", replaced, error));
        return json({ ok: true });
      }
      if (attemptDir) {
        if (job.status !== "exporting") fail("The capture is not ready for export.", 409);
        const dir = attemptDir;
        // This request's object was stored but not recorded. If this attempt already published (a
        // duplicate PUT won), the published objects are other keys: drop only ours and acknowledge.
        // A package can be refused for quota or replaced during a PLY upload on a still-live
        // lease. Only discard the other objects if this attempt can no longer publish.
        const unpublished = async (ownKey: string, at: number, quota = false) => {
          // S7: our own key first, by name. deleteAttempt below lists one page, which need not include it
          // (many late PUTs of one attempt); what it misses is left to GC or the deletion tombstone sweep.
          await env.BUCKET.delete(ownKey).catch(error => console.error("Could not delete unrecorded result", ownKey, error));
          const current = await env.DB.prepare("SELECT status,result_key,lease,updated_at FROM captures WHERE id=?").bind(job.id).first<Pick<Job, "status" | "result_key" | "lease" | "updated_at">>();
          if (current?.status === "ready" && inDir(current.result_key, dir)) return json({ ok: true });
          if (current?.lease === lease && current.status === "exporting" && !isStale(current, at)) {
            if (quota) fail("The COLMAP package exceeds the remaining storage quota.", 413);
            fail("The COLMAP package changed during the upload.", 409);
          }
          await deleteAttempt(env.BUCKET, dir, "unpublished attempt");
          await expireCapture(env.DB, job.id, at);
          fail("Job lease expired.", 409);
        };
        if (path[3] === "research.zip") {
          if (!job.research_export || job.source_kind !== "photos") fail("This capture did not request a COLMAP package.", 409);
          const hash = request.headers.get("x-research-sha256") ?? "";
          if (!SHA256_HEX.test(hash)) fail("Supply the COLMAP package checksum in X-Research-SHA256.");
          const images = await env.DB.prepare("SELECT id,mime FROM images WHERE capture_id=? AND uploaded=1 ORDER BY id")
            .bind(job.id).all<Pick<ImageRow, "id" | "mime">>();
          if (images.results.length !== job.image_count) fail("Incomplete capture photos.", 409);
          const key = `${dir}/research.${crypto.randomUUID()}.zip`;
          const format = researchFormat(job.id, images.results, hash);
          const bytes = await storeSplat(request, env.BUCKET, key, format, deadline);
          const done = Date.now();
          // Charge once for the newest package. A retry that replaces a recorded package is
          // checked against the same owner snapshot as the update that switches the key.
          const [previous, recorded] = await committing(env.BUCKET, key, () => env.DB.batch([
            env.DB.prepare("SELECT research_key FROM captures WHERE id=?").bind(job.id),
            env.DB.prepare(`UPDATE captures SET research_key=?2,research_bytes=?3,research_sha256=?4,research_ply_sha256=?5
              WHERE owner=?1 AND id=?6 AND lease=?7 AND status='exporting' AND updated_at>=?8
              AND research_export=1 AND source_kind='photos' AND ${OWNER_STORED} - COALESCE(research_bytes,0) + ?3 <= ?9`)
              .bind(job.owner, key, bytes, hash, format.plyHash, job.id, lease, done - LEASE_TTL_MS, MAX_OWNER_STORAGE_BYTES),
          ]));
          if (!recorded.meta.changes) return await unpublished(key, done, true);
          const replaced = (previous.results[0] as { research_key: string | null } | undefined)?.research_key;
          if (replaced && replaced !== key) await env.BUCKET.delete(replaced).catch(error => console.error("Could not delete replaced COLMAP package", replaced, error));
          return json({ ok: true });
        }
        // S12 (spec §7.13): the coarse LOD goes through the same steps as the SPZ, into its own columns.
        const sidecar = path[3] === "result.spz" ? "spz" : path[3] === "result.lod.spz" ? "lod" : null;
        if (sidecar) {
          const spzKey = sidecar === "spz" ? uploadKeyIn(dir, "spz") : `${dir}/lod.${crypto.randomUUID()}.spz`;
          const bytes = await storeSplat(request, env.BUCKET, spzKey, sidecar === "spz" ? SPZ : LOD_SPZ, deadline); // S7: deadline
          // Recorded on the row, not published: the attempt's PLY PUT publishes it. The UPDATE holds only
          // while this lease is live and still exporting, so a recorded SPZ can never replace a published
          // one, and an SPZ that loses that race was never referenced (C2). Same batch, same snapshot:
          // the SELECT names the SPZ this one replaces. `sidecar` is one of two literals, so naming its
          // columns is safe.
          const done = Date.now();
          // S7: committing() deletes the object if the batch throws.
          const [previous, recorded] = await committing(env.BUCKET, spzKey, () => env.DB.batch([
            env.DB.prepare(`SELECT ${sidecar}_key AS replaced FROM captures WHERE id=?`).bind(job.id),
            env.DB.prepare(`UPDATE captures SET ${sidecar}_key=?,${sidecar}_bytes=? WHERE id=? AND lease=? AND status='exporting' AND updated_at>=?`)
              .bind(spzKey, bytes, job.id, lease, done - LEASE_TTL_MS),
          ]));
          if (!recorded.meta.changes) return await unpublished(spzKey, done);
          const replaced = (previous.results[0] as { replaced: string | null } | undefined)?.replaced;
          if (replaced && replaced !== spzKey) await env.BUCKET.delete(replaced).catch(error => console.error(`Could not delete replaced ${sidecar.toUpperCase()}`, replaced, error));
          return json({ ok: true });
        }
        let plyFormat = PLY;
        if (job.research_export) {
          const hash = job.research_ply_sha256;
          if (!inDir(job.research_key, dir) || !job.research_bytes || !job.research_sha256 || !hash) {
            fail("Upload the requested COLMAP package before its PLY.", 409);
          }
          plyFormat = {
            ...PLY, invalid: "Expected the valid Gaussian PLY identified by this COLMAP package.",
            inspect: async (prefix, length) => await PLY.inspect(prefix, length) ? digestCheck(hash) : null,
          };
        }
        const key = uploadKeyIn(dir, "ply");
        const bytes = await storeSplat(request, env.BUCKET, key, plyFormat, deadline);
        // The lease must still be fresh when the upload completes, not just when it started: an
        // attempt that stopped heartbeating mid-upload has expired even if no sweep has run yet.
        // (The worker heartbeats throughout the upload, so a live long upload stays fresh.)
        // The SPZ this attempt recorded (claim cleared any earlier one) publishes in the same statement,
        // so a capture is never ready with one format of one attempt and the other of another.
        const done = Date.now();
        // S11: the finished scene supersedes the preview; attempt GC (just below) deletes its object.
        // S12: the LOD this attempt recorded publishes too. Claim, failure and expiry clear it, so it is
        // already this attempt's; the prefix test (SET reads the old row) keeps any other attempt's out.
        const own = `${dir}/`;
        // A replacement can land while we stream. A lost response can also cause a retry of
        // identical ZIP bytes at a new key. Require the same attempt and both content hashes.
        const result = await committing(env.BUCKET, key, () => env.DB.prepare(`UPDATE captures SET status='ready',result_key=?,result_bytes=?,ready_at=?,updated_at=MAX(updated_at,?),lease=NULL,error=NULL,preview_key=NULL,preview_bytes=NULL,lod_bytes=CASE WHEN substr(lod_key,1,?)=? THEN lod_bytes END,lod_key=CASE WHEN substr(lod_key,1,?)=? THEN lod_key END
          WHERE id=? AND lease=? AND status='exporting' AND updated_at>=?
          AND (research_export=0 OR (substr(research_key,1,?)=? AND research_sha256=? AND research_ply_sha256=?))`)
          .bind(key, bytes, done, done, own.length, own, own.length, own, job.id, lease, done - LEASE_TTL_MS,
            own.length, own, job.research_sha256, job.research_ply_sha256).run());
        if (!result.meta.changes) return await unpublished(key, done);
        // Earlier attempts' leftovers go now; anything this misses stays marked for the cron (C3).
        await collectPublished(env, job.id).catch(error => console.error("Attempt garbage collection failed", job.id, error));
        return json({ ok: true });
      }
      fail("Unknown worker endpoint.", 404);
    }

    if (path[1] === "health" && request.method === "GET") {
      const health = await env.DB.prepare("SELECT last_seen FROM worker_health WHERE id='gpu'").first<{ last_seen: number }>();
      return json({ storage: true, processor: Boolean(env.WORKER_TOKEN && health && now - health.last_seen < 90_000) });
    }
    if (path[1] === "metrics" && path.length === 2) return await handleMetrics(request, env, owner!, url, now); // S15
    if (path[1] !== "captures") fail("Not found.", 404);
    if (path.length === 2 && request.method === "GET") {
      // S7: a capture being deleted is hidden.
      const list = () => env.DB.prepare(`SELECT ${publicColumns} FROM captures WHERE owner=? AND status!='deleting' ORDER BY created_at DESC LIMIT 100`).bind(owner).all<Record<string, unknown>>();
      let results = (await list()).results;
      // Staleness is checked lazily so polling stays write-free; the cron sweep catches the rest.
      if (results.some(row => isStale(row, now))) { await sweepStaleLeases(env.DB, now); results = (await list()).results; }
      return json({ captures: results });
    }
    if (path.length === 2 && request.method === "POST") {
      const body = await readJson(request);
      // S10 (ADR-0009): one MP4/MOV instead of a photo manifest. The 12–200 photo rule is the photo path's.
      if (body && typeof body === "object" && (body as Record<string, unknown>).source === "video") {
        let input: ReturnType<typeof validateVideoManifest>;
        try { input = validateVideoManifest(body); } catch (error) { fail(error instanceof Error ? error.message : "Invalid capture."); }
        const id = crypto.randomUUID();
        const created = await env.DB.prepare(`INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,source_kind,video_bytes,video_mime,keep_video)
          SELECT ?2,?1,?3,'uploading',?4,?4,0,'video',?5,?6,?7 WHERE ${OWNER_ACTIVE} < ?8 AND ${OWNER_STORED} + ?5 <= ?9`)
          .bind(owner, id, input.name, now, input.video.bytes, input.video.mime, input.keepVideo ? 1 : 0, MAX_ACTIVE_CAPTURES, MAX_OWNER_STORAGE_BYTES).run();
        if (!created.meta.changes) await refuseOverQuota(env.DB, owner!); // S18a
        return json({ id, video: { part_bytes: VIDEO_PART_BYTES, parts: videoParts(input.video.bytes) } }, 201);
      }
      const input = validateManifest(body);
      const id = crypto.randomUUID();
      const images = input.images.map((image, index) => ({ ...image, id: `${String(index).padStart(4, "0")}-${crypto.randomUUID()}` }));
      // D1 batch is transactional: a partial manifest cannot enter the queue.
      // S18a: the capture row is inserted only within the owner's quotas, and each photo only if it was.
      const declared = images.reduce((total, image) => total + image.bytes, 0);
      const [created] = await env.DB.batch([
        env.DB.prepare(`INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,research_export)
          SELECT ?2,?1,?3,'uploading',?4,?4,?5,?9 WHERE ${OWNER_ACTIVE} < ?6 AND ${OWNER_STORED} + ?7 <= ?8`)
          .bind(owner, id, input.name, now, images.length, MAX_ACTIVE_CAPTURES, declared, MAX_OWNER_STORAGE_BYTES, input.researchExport ? 1 : 0),
        ...images.map(image => env.DB.prepare("INSERT INTO images (id,capture_id,name,bytes,mime) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM captures WHERE id=?)")
          .bind(image.id, id, image.name, image.bytes, image.mime, id)),
      ]);
      if (!created.meta.changes) await refuseOverQuota(env.DB, owner!);
      return json({ id, images }, 201);
    }
    const id = path[2] ?? "";
    // S7: a capture being deleted is gone as far as its owner can tell (every route below 404s).
    const loadOwned = () => env.DB.prepare("SELECT * FROM captures WHERE id=? AND owner=? AND status!='deleting'").bind(id, owner).first<Job & Record<string, unknown>>();
    let job = await loadOwned();
    if (!job) fail("Capture not found.", 404);
    if (isStale(job, now)) {
      await expireCapture(env.DB, id, now);
      job = await loadOwned();
      if (!job) fail("Capture not found.", 404);
    }
    // Owner-only. Even a share with PLY downloads enabled never gets registered photos.
    if (path.length === 4 && path[3] === "research.zip" && request.method === "GET") {
      if (job.status !== "ready" || !job.research_export || !job.research_key) fail("No COLMAP package is available.", 404);
      return objectResponse(env, job.research_key, "application/zip", contentDisposition(job.name, "colmap.zip"));
    }
    if (path.length === 4 && path[3] === "report.json") {
      if (request.method !== "GET") fail("Use GET to download a report.", 405);
      return captureReport(job);
    }
    if (path.length === 3 && request.method === "GET") {
      const images = await env.DB.prepare("SELECT id,name,bytes,mime,uploaded FROM images WHERE capture_id=? ORDER BY id").bind(id).all();
      return json({ capture: toPublic(job), images: images.results });
    }
    // S7: rename, in every visible state. updated_at is left alone: the lease checks and the attempt
    // collection read it as the attempt's clock, and a new name is not progress.
    if (path.length === 3 && request.method === "PATCH") {
      const input = await readJson(request);
      if (!input || typeof input !== "object") fail("Invalid capture.");
      const name = validateName((input as Record<string, unknown>).name);
      const renamed = await env.DB.prepare(`UPDATE captures SET name=? WHERE id=? AND owner=? AND status!='deleting' RETURNING ${publicColumns}`)
        .bind(name, id, owner).first<Record<string, unknown>>();
      if (!renamed) fail("Capture not found.", 404);
      return json({ capture: toPublic(renamed) });
    }
    // S7: delete (spec §7.10). One conditional UPDATE settles the race with a claim: it moves only a row
    // with no live lease, and a claim moves only a `queued` row, so exactly one of them wins. A lease that
    // went stale was expired just above, so a dead attempt never blocks a delete.
    if (path.length === 3 && request.method === "DELETE") {
      // For a `deleting` row, gc_pending=1 means objects may remain; updated_at starts the grace window.
      // S10: RETURNING hands the purge an in-flight video upload to abort (the row keeps it until emptied).
      const started = await env.DB.prepare("UPDATE captures SET status='deleting',lease=NULL,gc_pending=1,updated_at=? WHERE id=? AND owner=? AND status IN ('uploading','queued','ready','failed') RETURNING video_key,video_upload_id")
        .bind(now, id, owner).first<VideoUpload>();
      if (!started) {
        const current = await loadOwned();
        if (current && active.includes(current.status)) fail("This capture is being processed. You can delete it once it is ready or has failed.", 409);
        fail("Capture not found.", 404);
      }
      try {
        // Done for the owner once the prefix is empty; the tombstone row goes after the grace window.
        if (await purgeCapture(env, id, now, { left: PURGE_SUBREQUESTS_INLINE }, started) !== "more") return json({ deleted: true });
      } catch (error) { console.error("Capture deletion will be finished by the cron", id, error); }
      // Already hidden everywhere; the cron removes what is left within a few minutes.
      return json({ deleted: true, pending: true }, 202);
    }
    // S8: share links (ADR-0010, spec §7.9). `job` was loaded for this owner, so another owner never
    // reaches its links (404 above); worker/share.ts scopes every query to this capture.
    if (path[3] === "shares") return handleOwnerShares(request, env, job, path.slice(4), now);
    if (path[3] === "video") return await handleVideo(request, env, job, path.slice(4), url, deadline); // S10
    if (path[3] === "images" && job.source_kind !== "video") {
      const image = await env.DB.prepare("SELECT * FROM images WHERE id=? AND capture_id=?").bind(path[4] ?? "", id).first<ImageRow>();
      if (!image) fail("Photo not found.", 404);
      if (request.method === "GET" && image.uploaded) return objectResponse(env, imageKey(id, image), image.mime);
      if (request.method === "PUT") {
        if (job.status !== "uploading") fail("This capture no longer accepts photos.", 409);
        const bytes = await boundedBody(request, MAX_IMAGE_BYTES);
        if (bytes.length !== image.bytes) fail("Photo content does not match its upload manifest.");
        // S18a: a real JPEG or PNG (structure walked, nothing decoded) within the client's 50 MP decode cap.
        const size = photoSize(bytes, image.mime);
        if (!size) fail(`This file is not a readable ${image.mime === "image/png" ? "PNG" : "JPEG"} photo.`);
        if (!withinDecodeLimit(size)) fail(`It is ${size.width} × ${size.height} pixels (${megapixels(size)} MP), over the ${MAX_DECODE_PIXELS / 1e6} MP limit. Reduce its size and add it again.`);
        // Inputs are frozen at submit (T3). Every upload goes to a fresh key that nothing reads until
        // the conditional UPDATE below points the image at it, and that UPDATE only succeeds while the
        // capture is still `uploading`. A PUT that loses to submit deletes its object and gets 409, so
        // a queued/claimed capture's referenced bytes are never overwritten.
        const key = `${id}/uploads/${image.id}/${crypto.randomUUID()}`;
        if (Date.now() > deadline) fail(RETRY_UPLOAD, 503); // S7: never store past the request deadline (§7.10)
        await env.BUCKET.put(key, bytes, { httpMetadata: { contentType: image.mime } }).catch(() => fail(RETRY_UPLOAD, 503));
        // S7: committing() deletes the object if the batch throws.
        // S18a: `object_key IS ?` is a compare-and-swap on the key this request read. Of two concurrent PUTs
        // of one photo exactly one moves the reference; the other deletes what it stored, so no object is
        // left that nothing references.
        const [marked] = await committing(env.BUCKET, key, () => env.DB.batch([
          env.DB.prepare("UPDATE images SET uploaded=1,object_key=? WHERE id=? AND capture_id=? AND object_key IS ? AND EXISTS (SELECT 1 FROM captures WHERE id=? AND status='uploading')").bind(key, image.id, id, image.object_key, id),
          env.DB.prepare("UPDATE captures SET uploaded_count=(SELECT COUNT(*) FROM images WHERE capture_id=? AND uploaded=1) WHERE id=? AND status='uploading'").bind(id, id),
        ]));
        if (!marked.meta.changes) {
          await env.BUCKET.delete(key).catch(error => console.error("Could not delete rejected upload", key, error));
          const current = await loadOwned();
          if (current?.status !== "uploading") fail("This capture no longer accepts photos.", 409);
          // Another PUT of this photo won the swap: the photo is uploaded (and was vetted the same way).
          const latest = await env.DB.prepare("SELECT uploaded FROM images WHERE id=? AND capture_id=?").bind(image.id, id).first<{ uploaded: number }>();
          if (latest?.uploaded) return json({ ok: true });
          fail(RETRY_UPLOAD, 503);
        }
        // A re-upload replaced the object this request read; nothing references it any more.
        if (image.uploaded) await env.BUCKET.delete(imageKey(id, image)).catch(error => console.error("Could not delete replaced upload", error));
        return json({ ok: true });
      }
    }
    if (path[3] === "submit" && request.method === "POST") {
      if (!["uploading", "failed"].includes(job.status)) return json({ status: job.status });
      // One conditional statement keeps I2 atomic. Per-attempt metrics reset so they describe this run.
      // S10: a video capture is complete once its multipart upload completed (and its video still exists).
      // S18a: an `uploading` capture is already counted as active; a `failed` one is resubmitted only
      // within the owner's active-capture quota.
      const result = await env.DB.prepare(`UPDATE captures SET status='queued',error=NULL,lease=NULL,queued_at=?2,previewing_at=NULL,aligning_at=NULL,training_at=NULL,exporting_at=NULL,failed_at=NULL,alignment_ratio=NULL,extracted_frame_count=NULL,updated_at=?2 WHERE id=?3 AND status IN ('uploading','failed') AND (CASE WHEN source_kind='video' THEN video_uploaded=1 AND video_key IS NOT NULL AND video_upload_id IS NULL ELSE image_count=(SELECT COUNT(*) FROM images WHERE capture_id=captures.id AND uploaded=1) END)
        AND (status='uploading' OR ${OWNER_ACTIVE} < ?4)`)
        .bind(owner, now, id, MAX_ACTIVE_CAPTURES).run();
      if (!result.meta.changes) {
        const current = await loadOwned();
        if (current && !["uploading", "failed"].includes(current.status)) return json({ status: current.status });
        if (current?.status === "failed") {
          const usage = await env.DB.prepare(`SELECT ${OWNER_ACTIVE} AS active`).bind(owner).first<{ active: number }>();
          if ((usage?.active ?? 0) >= MAX_ACTIVE_CAPTURES) fail(TOO_MANY_ACTIVE, 409);
        }
        fail(job.source_kind === "video" ? "Upload the video before starting reconstruction." : "Upload all photos before starting reconstruction.", 409);
      }
      return json({ status: "queued" });
    }
    // S11 (ADR-0008): the attempt's fast preview, while it is still processing. Shares never serve it.
    if (path[3] === "preview" && path.length === 4 && request.method === "GET") {
      if (!active.includes(job.status) || !job.preview_key) fail("No preview is available.", 404);
      return objectResponse(env, job.preview_key, "application/x-spz", undefined, { "X-Splat-Format": "spz" });
    }
    // The PLY archive (the full-precision result) and download.
    if (path[3] === "result.ply" && request.method === "GET") {
      if (job.status !== "ready") fail("The scene is not ready yet.", 409);
      return objectResponse(env, job.result_key ?? legacyResultKey(id), "application/octet-stream", url.searchParams.has("download") ? contentDisposition(job.name, "ply") : undefined);
    }
    // What the viewer loads: the SPZ when the attempt published one, otherwise the PLY.
    if (path[3] === "scene" && request.method === "GET") {
      if (job.status !== "ready") fail("The scene is not ready yet.", 409);
      // S12 (spec §7.13): `?lod=0` is the coarse LOD published with the scene; 404 when the attempt sent none.
      const level = url.searchParams.get("lod");
      if (level !== null && level !== "0") fail("Unknown level of detail.", 400);
      const lodKey = level === "0" ? publishedLodKey(job) : null;
      if (level === "0" && !lodKey) fail("This capture has no coarse scene.", 404);
      const spzKey = lodKey ?? publishedSpzKey(job);
      const spz = spzKey != null;
      const key = spzKey ?? job.result_key ?? legacyResultKey(id);
      // S18a: `private, no-cache` with the object's ETag. The browser may keep the bytes but asks before
      // every use, and each ask runs the owner check above, so a deleted, reprocessed or (on a shared
      // computer) signed-out capture is never served from cache; an unchanged scene answers 304 with no body.
      return objectResponse(env, key, spz ? "application/x-spz" : "application/octet-stream", undefined, {
        "Cache-Control": "private, no-cache", "X-Splat-Format": spz ? "spz" : "ply",
      }, request);
    }
    fail("Not found.", 404);
  } catch (error) {
    if (error instanceof ApiError) return json({ error: error.message }, error.status);
    if (error instanceof Error && /Give your|Choose |Use JPG|photo|capture under|Invalid capture/.test(error.message)) return json({ error: error.message }, 400);
    console.error("Capture API error", error);
    return json({ error: "Something went wrong on the server. Your saved captures are safe; please try again." }, 500);
  }
}
