import type { Metadata } from "next";
import "./globals.css";
import "./share.css"; // S8 share links
import "./camera.css"; // S9 phone camera
import "./video.css"; // S10 video captures
import "./metrics.css"; // S15 capture stats
import "./legal.css"; // S19 privacy and terms
import "./phones.css"; // S22 phones and sessions

export const metadata: Metadata = {
  title: "Spatial Camera — Places worth keeping",
  description: "Turn a set of photos into a 3D scene you can explore in your browser.",
  icons: {
    icon: "/favicon.svg",
    shortcut: "/favicon.svg",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
