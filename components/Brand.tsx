import { Scan } from "lucide-react";

/**
 * S21: the wordmark inside every brand link or button. It has no aria-label, so its accessible name is the
 * visible "spatial camera LAB" followed by "home", and speech users can say what they see.
 */
export default function BrandMark() {
  return <>
    <span className="brand-mark"><Scan size={22} aria-hidden="true" /></span>
    <span>spatial <span className="brand-light">camera</span></span>
    <span className="beta">LAB</span>
    <span className="sr-only">home</span>
  </>;
}

/** The brand as a link to the Studio, for pages a signed-out visitor can open. */
export function BrandHomeLink() {
  // A full page load, not <Link>: a signed-out visitor goes through the gateway's sign-in instead of an RSC fetch it refuses.
  // eslint-disable-next-line @next/next/no-html-link-for-pages
  return <a className="brand" href="/"><BrandMark /></a>;
}
