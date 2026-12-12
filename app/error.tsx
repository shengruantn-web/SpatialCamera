"use client";

import { BrandHomeLink } from "../components/Brand";
import SiteFooter from "../components/SiteFooter";

// S21: a page that failed to render, in the style of app/not-found.tsx.
export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <>
    <header className="header"><BrandHomeLink /></header>
    <main>
      <article className="page-message">
        <h1>Something went wrong</h1>
        <p>This page could not be shown. <button type="button" onClick={reset}>Try again</button></p>
      </article>
      <SiteFooter />
    </main>
  </>;
}
