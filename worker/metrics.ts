// S15 (PRD X2, PRD §5, spec §2): `GET /api/metrics`, the signed-in owner's capture metrics against the
// PRD targets. handleApi has already authenticated `owner` and checked the bindings; any thrown error
// reaches its catch (generic 500). Read-only and owner-scoped: the query never sees another owner's rows.
import { computeCaptureMetrics, METRICS_MAX_DAYS, METRICS_SAMPLE_LIMIT, parseMetricsDays, type MetricsRow } from "../lib/metrics";

const DAY_MS = 86_400_000;
const COLUMNS = "status,queued_at,aligning_at,training_at,exporting_at,ready_at,alignment_ratio,result_bytes,spz_bytes";

const json = (value: unknown, status = 200, headers: HeadersInit = {}) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store", ...headers } });

export async function handleMetrics(request: Request, env: { DB: D1Database }, owner: string, url: URL, now: number): Promise<Response> {
  if (request.method !== "GET") return json({ error: "Method not allowed." }, 405, { Allow: "GET" });
  const days = parseMetricsDays(url.searchParams.get("days"));
  if (days === undefined) return json({ error: `days must be a whole number from 1 to ${METRICS_MAX_DAYS}.` }, 400);
  const since = days == null ? null : now - days * DAY_MS;
  // Latest first on the (owner, created_at) index; one extra row tells us whether the list was cut short.
  // `deleting` is a hidden tombstone (spec §7.10), never a capture the owner sees.
  const rows = (await env.DB.prepare(`SELECT ${COLUMNS} FROM captures WHERE owner=? AND status!='deleting'${since == null ? "" : " AND created_at>=?"} ORDER BY created_at DESC LIMIT ?`)
    .bind(...(since == null ? [owner] : [owner, since]), METRICS_SAMPLE_LIMIT + 1).all<MetricsRow>()).results;
  const truncated = rows.length > METRICS_SAMPLE_LIMIT;
  return json({
    window_days: days,
    since,
    generated_at: now,
    sample_limit: METRICS_SAMPLE_LIMIT,
    ...computeCaptureMetrics(truncated ? rows.slice(0, METRICS_SAMPLE_LIMIT) : rows, truncated),
  });
}
