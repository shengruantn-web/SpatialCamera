import type { Metadata } from "next";
import { BrandHomeLink } from "../components/Brand";
import SiteFooter from "../components/SiteFooter";

export const metadata: Metadata = { title: "Page not found · Spatial Camera" };

// S21: any path the app has no page for. Like the share error pages, it calls no API.
export default function NotFound() {
  return <>
    <header className="header"><BrandHomeLink /></header>
    <main>
      <article className="page-message">
        <h1>Page not found</h1>
        <p>There is nothing at this address. Check the link, or{" "}
          {/* A full page load, like the brand link (components/Brand.tsx). */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a href="/">go to the Studio</a>.
        </p>
      </article>
      <SiteFooter />
    </main>
  </>;
}
