import { Scan } from "lucide-react";
import { version } from "../package.json";

// S19: the footer of the Studio and the legal pages. Plain links, so a signed-out visitor fetches nothing but the page.
// S21: the share page adds a link to how to report a shared scene (terms, "Reporting a shared scene").
export default function SiteFooter({ report = false }: { report?: boolean }) {
  return <footer>
    <span><Scan size={14} aria-hidden="true" /> CAPTURE SOMETHING REAL.</span>
    <span>Photos in. A little world out.<span className="footer-dot">·</span>{`Spatial Camera v${version}`}</span>
    <nav aria-label="Legal">
      {report && <><a href="/terms#report">Report this capture</a><span className="footer-dot">·</span></>}
      <a href="/privacy">Privacy</a><span className="footer-dot">·</span><a href="/terms">Terms</a><span className="footer-dot">·</span><a href="/third-party-notices.txt">Third-party notices</a>
    </nav>
  </footer>;
}
