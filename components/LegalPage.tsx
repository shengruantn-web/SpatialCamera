import type { ReactNode } from "react";
import { BrandHomeLink } from "./Brand";
import SiteFooter from "./SiteFooter";

// S19: the frame of /privacy and /terms. It calls no API, so a signed-out visitor can read it.
export default function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return <>
    <header className="header"><BrandHomeLink /></header>
    <main>
      <article className="legal">
        <h1>{title}</h1>
        <p className="notice">Draft. The highlighted items are for the site’s operator to fill in before launch.</p>
        {children}
      </article>
      <SiteFooter />
    </main>
  </>;
}

/** A fact only the site's operator can supply. It stays visible until they replace it. */
export function Owner({ children }: { children: string }) {
  return <mark className="owner-fact">[OWNER: {children}]</mark>;
}
