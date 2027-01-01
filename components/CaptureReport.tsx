"use client";
import { useState } from "react";
import { FileDown } from "lucide-react";
import { isSignedOut } from "../lib/client";
import { formatDuration, formatPercent } from "../lib/metrics";
import type { Capture } from "../lib/types";

type ReportResponse = {
  schema_version?: number;
  capture_id?: string;
  status?: string;
  timestamps_ms?: { queued: number | null };
  error?: string;
};

export default function CaptureReport({ capture, onSignedOut }: { capture: Capture; onSignedOut: () => void }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const finish = capture.status === "ready" ? capture.ready_at : capture.failed_at;
  const elapsed = finish != null && capture.queued_at != null && finish >= capture.queued_at ? finish - capture.queued_at : null;
  async function download() {
    setLoading(true);
    setError("");
    try {
      const response = await fetch(`/api/captures/${capture.id}/report.json`, { redirect: "manual", cache: "no-store" });
      if (isSignedOut(response)) { onSignedOut(); return; }
      const report = await response.json().catch(() => null) as ReportResponse | null;
      if (!response.ok || !report) throw new Error(report?.error || "Could not download the report. Try again.");
      // A retry in another tab can replace this attempt even while the details panel is open.
      if (report.schema_version !== 1 || report.capture_id !== capture.id || report.status !== capture.status
          || report.timestamps_ms?.queued !== (capture.queued_at ?? null)) {
        throw new Error("This report no longer matches the capture on screen. Reopen it from My captures.");
      }
      const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2) + "\n"], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `capture-${capture.id}-report.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not download the report. Try again.");
    } finally {
      setLoading(false);
    }
  }
  return <div className="capture-report">
    {(capture.alignment_ratio != null || elapsed != null) && <dl>
      {capture.alignment_ratio != null && <div><dt>{capture.source_kind === "video" ? "Selected frames aligned" : "Photos aligned"}</dt>
        <dd>{formatPercent(capture.alignment_ratio)}</dd></div>}
      {elapsed != null && <div><dt>{capture.status === "ready" ? "Time to result" : "Time to failure"}</dt><dd>{formatDuration(elapsed)}</dd></div>}
    </dl>}
    <button type="button" className="secondary-button" onClick={download} disabled={loading} aria-busy={loading}>
      <FileDown size={16} aria-hidden="true" /> Download capture report
    </button>
    <p>Private JSON for this attempt.{capture.status === "failed" && " Save it before retrying to keep these measurements."}</p>
    {error && <p className="notice error" role="alert">{error}</p>}
  </div>;
}
