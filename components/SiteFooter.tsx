import { Scan } from "lucide-react";

// S19: the footer of the Studio and the legal pages. Plain links, so a signed-out visitor fetches nothing but the page.
export default function SiteFooter() {
  return <footer>
    <span><Scan size={14} /> CAPTURE SOMETHING REAL.</span>
    <span>Photos in. A little world out.<span className="footer-dot">·</span>Spatial Camera Lab</span>
    <nav aria-label="Legal"><a href="/privacy">Privacy</a><span className="footer-dot">·</span><a href="/terms">Terms</a><span className="footer-dot">·</span><a href="/third-party-notices.txt">Third-party notices</a></nav>
  </footer>;
}
