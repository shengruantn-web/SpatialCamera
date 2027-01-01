"use client";
/**
 * S15 (PRD X2, PRD §5): "Your capture stats" in the library. Real numbers from GET /api/metrics next to
 * the PRD targets; nothing is shown until enough captures have finished (ADR-0005: no stand-in data).
 */
import { useEffect, useId, useState } from "react";
import type { Capture } from "../lib/types";
import { formatDuration, formatMetricBytes, formatPercent, type CaptureMetrics, type DistributionMetric, type MetricVerdict } from "../lib/metrics";

type MetricsResponse = CaptureMetrics & { window_days: number | null; sample_limit: number };
type Row = { label: string; metric: DistributionMetric; format: (value: number) => string; showP90: boolean };

const verdictText = (verdict: MetricVerdict, samples: number, min: number) =>
  verdict === "met" ? "Met" : verdict === "not_met" ? "Not met" : verdict === "no_target" ? "No target" : `Too few (${samples} of ${min})`;

function Verdict({ verdict, samples, min }: { verdict: MetricVerdict; samples: number; min: number }) {
  return <span className={`stat-verdict ${verdict}`}>{verdictText(verdict, samples, min)}</span>;
}

export default function CaptureStats({ captures }: { captures: Capture[] }) {
  const heading = useId();
  const [data, setData] = useState<MetricsResponse | null>(null);
  const [error, setError] = useState("");
  // Refetch only when what the stats depend on changes: a capture finishing, failing, appearing or going.
  const finished = captures.filter(c => c.status === "ready" || c.status === "failed");
  const key = `${captures.length}:${finished.filter(c => c.status === "ready").length}:${finished.length}`;

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/metrics", { cache: "no-store", signal: controller.signal })
      .then(async response => {
        const body = await response.json().catch(() => null) as (MetricsResponse & { error?: string }) | null;
        if (!response.ok || !body) throw new Error(body?.error ?? "Your stats could not be loaded.");
        setData(body);
        setError("");
      })
      .catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Your stats could not be loaded."); });
    return () => controller.abort();
  }, [key]);

  let body;
  if (!data) body = error ? <p className="stats-note">{error}</p> : <p className="stats-note" role="status">Loading your stats…</p>;
  else if (data.success_rate.samples < data.min_samples) {
    body = <p className="stats-note">Stats appear once {data.min_samples} captures have finished (ready or failed). {data.success_rate.samples} {data.success_rate.samples === 1 ? "has" : "have"} so far.</p>;
  } else {
    const min = data.min_samples;
    const rows: Row[] = [
      { label: "Time to refined result", metric: data.time_to_refined_ms, format: formatDuration, showP90: true },
      { label: "Alignment ratio", metric: data.alignment_ratio, format: formatPercent, showP90: false },
      { label: "Delivered size", metric: data.delivered_bytes, format: formatMetricBytes, showP90: true },
      { label: "Aligning stage", metric: data.aligning_ms, format: formatDuration, showP90: true },
      { label: "Training stage", metric: data.training_ms, format: formatDuration, showP90: true },
    ];
    const rate = data.success_rate;
    body = <>
      <div className="stats-table-wrap"><table className="stats-table" aria-labelledby={heading}>
        <thead><tr><th scope="col">Measure</th><th scope="col">Yours</th><th scope="col">Target</th><th scope="col">Result</th></tr></thead>
        <tbody>
          <tr>
            <th scope="row">Success rate</th>
            <td>{rate.value == null ? "—" : formatPercent(rate.value)}<small>{rate.ready} of {rate.samples} finished</small></td>
            <td>{rate.target.label}</td>
            <td><Verdict verdict={rate.verdict} samples={rate.samples} min={min} /></td>
          </tr>
          {rows.map(({ label, metric, format, showP90 }) => <tr key={label}>
            <th scope="row">{label}</th>
            <td>{metric.median == null ? "—" : `${format(metric.median)} median`}<small>{metric.samples ? `${showP90 && metric.p90 != null ? `p90 ${format(metric.p90)} · ` : ""}${metric.samples} ${metric.samples === 1 ? "capture" : "captures"}` : "No data yet"}</small></td>
            <td>{metric.target ? `${metric.target.label} median` : "—"}</td>
            <td><Verdict verdict={metric.verdict} samples={metric.samples} min={min} /></td>
          </tr>)}
        </tbody>
      </table></div>
      <details className="stats-definitions">
        <summary>How these are measured</summary>
        <dl>
          <dt>Success rate</dt><dd>{rate.definition}</dd>
          {rows.map(({ label, metric }) => <div key={label}><dt>{label}</dt><dd>{metric.definition}</dd></div>)}
        </dl>
      </details>
      {error && <p className="stats-note" role="status">Could not refresh: {error} Showing the last figures loaded.</p>}
      <p className="stats-note">From your {data.truncated ? `latest ${data.captures}` : data.captures} captures. Success rate counts only finished captures. Times are for each capture’s latest attempt; the 20-minute target assumes a 24 GB GPU. Time to a first preview is not measured yet.</p>
    </>;
  }

  return <section className="capture-stats" aria-labelledby={heading}>
    <h3 id={heading}>Your capture stats</h3>
    {body}
  </section>;
}
