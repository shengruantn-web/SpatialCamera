"use client";
/**
 * S8 (ADR-0010): the public, read-only view of a shared capture, as a page (`/s/:token`) or as a
 * chrome-free embed (`/s/:token/embed`). Everything it loads is token-scoped and checked by the Worker on
 * every request (worker/share.ts): the scene, the optional PLY download and the small info document.
 */
import { useEffect, useMemo, useState } from "react";
import { AlertCircle, Download, LoaderCircle } from "lucide-react";
import SplatViewer, { type SceneSource } from "./SplatViewer";
import { BrandHomeLink } from "./Brand";
import SiteFooter from "./SiteFooter";

// S18a: `format` is null when the owner turned the download off and the scene has no SPZ. The full PLY
// is then never served, so there is nothing to view.
type Info = { name: string; format: "spz" | "ply" | null; scene_bytes: number | null; lod_bytes: number | null /* S12 */; download: boolean; download_bytes: number | null };
const formatBytes = (n: number) => n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

/** `name` is the capture's name, which the Worker passed to the server render (lib/share-page.ts). */
export default function SharedScene({ token, name, embed }: { token: string; name: string; embed: boolean }) {
  const base = `/s/${encodeURIComponent(token)}`;
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    fetch(`${base}/info`, { cache: "no-store", signal: controller.signal })
      .then(async response => {
        if (response.ok) return response.json() as Promise<Info>;
        throw new Error(response.status === 404 ? "This link is not available. It may have been revoked."
          : response.status === 429 ? "Too many requests from your network. Try again in a minute."
          : "The shared scene could not be opened. Please try again.");
      })
      .then(setInfo)
      .catch((e: Error) => {
        if (controller.signal.aborted) return;
        setError(e.name === "TypeError" ? "The server could not be reached. Please try again." : e.message);
      });
    return () => controller.abort();
  }, [base]);
  // Stable while the info is unchanged, so the viewer loads the scene once.
  const source = useMemo<SceneSource | null>(() => info?.format ? {
    url: `${base}/scene`, name: info.name, caption: "Shared scene · view only",
    // The full PLY is the decode fallback only when the owner allowed downloading it.
    fallbackUrl: info.format === "spz" && info.download ? `${base}/download` : undefined,
    // S12: the coarse LOD first, when the scene has one.
    lodUrl: info.lod_bytes != null ? `${base}/scene?lod=0` : undefined,
  } : null, [base, info]);
  const unavailable = info && !info.format
    ? "This scene is not viewable right now. The owner has not allowed the full scene to be shared." : "";

  const status = error || unavailable
    ? <div className="notice error share-status" role="alert"><AlertCircle size={16} aria-hidden="true" />{error || unavailable}</div>
    : !source
      ? <div className="share-status" role="status"><LoaderCircle className="spin" size={18} aria-hidden="true" /> Opening the shared scene…</div>
      : null;
  if (embed) return <main className="share-embed" aria-label={name}>{status ?? (source && <SplatViewer source={source} />)}</main>;
  return <div className="share-page">
    <header className="header"><BrandHomeLink /></header>
    <main className="share-main">
      <h1 className="share-title">{name}</h1>
      {status ?? (source && <>
        {/* Keeps the heading order: the viewer's own title is an h3. */}
        <h2 className="sr-only">3D scene</h2>
        <SplatViewer source={source} />
        <div className="share-meta">
          <p>A read-only 3D scene shared from Spatial Camera. The photos it was made from are not shared.{info?.download ? " The PLY download is the full-detail file, which other splat viewers and editors can open." : ""}</p>
          {info?.download && <a className="primary" href={`${base}/download`} download>
            <Download size={16} aria-hidden="true" /> Download PLY{info.download_bytes ? ` · ${formatBytes(info.download_bytes)}` : ""}
          </a>}
        </div>
      </>)}
      <SiteFooter report />
    </main>
  </div>;
}
