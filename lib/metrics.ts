// S15 (PRD X2, PRD §5): per-owner capture metrics, computed from the stage timestamps the pipeline
// already records (spec §1). Pure so it can be unit-tested; worker/metrics.ts feeds it rows from D1 and
// components/CaptureStats.tsx renders the result. No migration: every input column already exists.
import type { CaptureStatus } from "./types";

/** Below this many samples a metric is reported but not judged against its target. */
export const METRICS_MIN_SAMPLES = 5;
/** The route reads at most this many of the owner's latest captures. */
export const METRICS_SAMPLE_LIMIT = 1000;
/** Largest accepted `?days=` window. */
export const METRICS_MAX_DAYS = 365;

const MINUTE = 60_000;
/** The app counts MB as 1024² bytes (lib/validation.ts, Studio's formatBytes). */
const MB = 1024 * 1024;

/** The columns the route selects; names match the D1 columns. */
export interface MetricsRow {
  status: string;
  queued_at: number | null;
  aligning_at: number | null;
  training_at: number | null;
  exporting_at: number | null;
  ready_at: number | null;
  alignment_ratio: number | null;
  result_bytes: number | null;
  spz_bytes: number | null;
}

/** A PRD §5 target. Every target here is judged on the median (or the rate), never on p90. */
export interface MetricTarget {
  comparison: "lt" | "gte";
  value: number;
  /** Human wording, e.g. "< 20 min". */
  label: string;
}

/** `no_target`: informational, the PRD sets no target. `insufficient_data`: fewer than METRICS_MIN_SAMPLES samples. */
export type MetricVerdict = "met" | "not_met" | "insufficient_data" | "no_target";

export interface RateMetric {
  /** ready ÷ (ready + failed); null when no capture has finished. */
  value: number | null;
  ready: number;
  failed: number;
  samples: number;
  target: MetricTarget;
  verdict: MetricVerdict;
  definition: string;
}

export interface DistributionMetric {
  samples: number;
  median: number | null;
  p90: number | null;
  target: MetricTarget | null;
  verdict: MetricVerdict;
  definition: string;
}

export interface CaptureMetrics {
  /** Captures considered (latest first, at most METRICS_SAMPLE_LIMIT), `deleting` excluded by the query. */
  captures: number;
  /** True when the owner has more captures in the window than were read. */
  truncated: boolean;
  min_samples: number;
  status_counts: Record<string, number>;
  success_rate: RateMetric;
  /** Upload complete (queued) → refined result stored (ready), ms. */
  time_to_refined_ms: DistributionMetric;
  /** aligning → training, ms. */
  aligning_ms: DistributionMetric;
  /** training → exporting, ms. */
  training_ms: DistributionMetric;
  /** Registered ÷ submitted photos (0..1). */
  alignment_ratio: DistributionMetric;
  /** SPZ bytes the viewer loads, or the PLY's when there is no SPZ. */
  delivered_bytes: DistributionMetric;
}

export const METRIC_TARGETS = {
  success_rate: { comparison: "gte", value: 0.8, label: "≥ 80%" },
  time_to_refined_ms: { comparison: "lt", value: 20 * MINUTE, label: "< 20 min" },
  alignment_ratio: { comparison: "gte", value: 0.9, label: "≥ 90%" },
  delivered_bytes: { comparison: "lt", value: 15 * MB, label: "< 15 MB" },
} as const satisfies Record<string, MetricTarget>;

export const METRIC_DEFINITIONS = {
  success_rate: "ready ÷ (ready + failed). Captures still uploading, queued or processing are not counted.",
  time_to_refined_ms: "Upload complete (queued) to refined result stored (ready), for ready captures. Excludes download and rendering in the browser.",
  aligning_ms: "Time in the aligning stage (aligning to training), for any capture that got past it.",
  training_ms: "Time in the training stage (training to exporting), for any capture that got past it.",
  alignment_ratio: "Registered ÷ submitted photos, as reported by the GPU worker, for every capture that reported one.",
  delivered_bytes: "Size of the file the viewer loads for a ready capture: the SPZ, or the PLY when there is no SPZ.",
} as const;

/** Every visible status, so `status_counts` always lists them (zeros included). `deleting` is never read. */
const COUNTED_STATUSES: readonly CaptureStatus[] = ["uploading", "queued", "previewing", "aligning", "training", "exporting", "ready", "failed"];

/** Linear-interpolated quantile of an ascending array (numpy's default method); null when empty. */
export function quantile(sorted: readonly number[], q: number): number | null {
  if (!sorted.length) return null;
  const position = (sorted.length - 1) * Math.min(1, Math.max(0, q));
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Elapsed ms from `start` to `end`, or null when either is missing or the clock ran backwards. */
const span = (start: number | null, end: number | null): number | null =>
  finite(start) && finite(end) && end >= start ? end - start : null;

function judge(value: number | null, samples: number, target: MetricTarget | null): MetricVerdict {
  if (!target) return "no_target";
  if (value == null || samples < METRICS_MIN_SAMPLES) return "insufficient_data";
  const met = target.comparison === "lt" ? value < target.value : value >= target.value;
  return met ? "met" : "not_met";
}

function distribution(values: (number | null)[], target: MetricTarget | null, definition: string): DistributionMetric {
  const sorted = values.filter(finite).sort((a, b) => a - b);
  const median = quantile(sorted, 0.5);
  return { samples: sorted.length, median, p90: quantile(sorted, 0.9), target, verdict: judge(median, sorted.length, target), definition };
}

/**
 * Aggregates one owner's captures. `rows` must already exclude `deleting` and be bounded by the caller;
 * `truncated` says whether the caller cut the list short.
 *
 * Stage timestamps belong to the current attempt (a resubmit clears them, spec §1), so every duration is
 * per attempt. A time to the preview is not reported: no column records when a preview became available
 * (`previewing_at` is when the worker claimed the job).
 */
export function computeCaptureMetrics(rows: readonly MetricsRow[], truncated = false): CaptureMetrics {
  const statusCounts: Record<string, number> = Object.fromEntries(COUNTED_STATUSES.map(status => [status, 0]));
  for (const row of rows) statusCounts[row.status] = (statusCounts[row.status] ?? 0) + 1;
  const ready = rows.filter(row => row.status === "ready");
  const readyCount = ready.length;
  const failedCount = statusCounts.failed ?? 0;
  const finished = readyCount + failedCount;
  const rate = finished ? readyCount / finished : null;
  return {
    captures: rows.length,
    truncated,
    min_samples: METRICS_MIN_SAMPLES,
    status_counts: statusCounts,
    success_rate: {
      value: rate, ready: readyCount, failed: failedCount, samples: finished,
      target: METRIC_TARGETS.success_rate, verdict: judge(rate, finished, METRIC_TARGETS.success_rate), definition: METRIC_DEFINITIONS.success_rate,
    },
    time_to_refined_ms: distribution(ready.map(row => span(row.queued_at, row.ready_at)), METRIC_TARGETS.time_to_refined_ms, METRIC_DEFINITIONS.time_to_refined_ms),
    aligning_ms: distribution(rows.map(row => span(row.aligning_at, row.training_at)), null, METRIC_DEFINITIONS.aligning_ms),
    training_ms: distribution(rows.map(row => span(row.training_at, row.exporting_at)), null, METRIC_DEFINITIONS.training_ms),
    alignment_ratio: distribution(
      rows.map(row => finite(row.alignment_ratio) && row.alignment_ratio >= 0 && row.alignment_ratio <= 1 ? row.alignment_ratio : null),
      METRIC_TARGETS.alignment_ratio, METRIC_DEFINITIONS.alignment_ratio,
    ),
    delivered_bytes: distribution(
      ready.map(row => finite(row.spz_bytes) && row.spz_bytes > 0 ? row.spz_bytes : finite(row.result_bytes) && row.result_bytes > 0 ? row.result_bytes : null),
      METRIC_TARGETS.delivered_bytes, METRIC_DEFINITIONS.delivered_bytes,
    ),
  };
}

/**
 * Parses `?days=`: null (absent or empty) means all time; a whole number 1..METRICS_MAX_DAYS is a window;
 * anything else is undefined (the route answers 400).
 */
export function parseMetricsDays(raw: string | null): number | null | undefined {
  if (raw == null || raw === "") return null;
  if (!/^\d{1,3}$/.test(raw)) return undefined;
  const days = Number(raw);
  return days >= 1 && days <= METRICS_MAX_DAYS ? days : undefined;
}

// Display helpers round down, so a value shown next to a "< X" target never reads as X when it is met,
// and one shown next to a "≥ X" target never reads as X when it is not.

/** "42 s", "4 min 12 s", "1 h 5 min". */
export function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes} min ${seconds % 60} s` : `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

/** Same units as Studio's formatBytes (1024-based). */
export function formatMetricBytes(bytes: number): string {
  return bytes < MB ? `${Math.floor(bytes / 1024)} KB` : `${(Math.floor(bytes / MB * 10 + 1e-9) / 10).toFixed(1)} MB`;
}

/** "80%", "89.9%". */
export function formatPercent(ratio: number): string {
  const tenths = Math.floor(ratio * 1000 + 1e-9) / 10;
  return `${Number.isInteger(tenths) ? tenths : tenths.toFixed(1)}%`;
}
