import type { Metadata } from "next";

/**
 * S21 (spec §7.9): worker/share.ts sends the checked link's capture name to the share page and embed in this
 * request header, percent-encoded, replacing any the client sent. The pages are rendered only by the Worker
 * after it checks the token, so the header always comes from the database.
 */
export const SHARE_NAME_HEADER = "x-share-name";
const FALLBACK_NAME = "Shared scene";
const DESCRIPTION = "A 3D scene shared from Spatial Camera. Open it to look around in your browser.";

export function sharedName(headers: Headers) {
  try {
    return decodeURIComponent(headers.get(SHARE_NAME_HEADER) ?? "").trim() || FALLBACK_NAME;
  } catch {
    return FALLBACK_NAME;
  }
}

/** The page title and the link-preview tags. They carry the capture's name and nothing else about it. */
export function shareMetadata(name: string): Metadata {
  return {
    title: `${name} · Spatial Camera`,
    description: DESCRIPTION,
    robots: { index: false, follow: false },
    referrer: "no-referrer",
    openGraph: { title: name, description: DESCRIPTION, siteName: "Spatial Camera", type: "website" },
    twitter: { card: "summary", title: name, description: DESCRIPTION },
  };
}
