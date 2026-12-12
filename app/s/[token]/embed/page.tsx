import type { Metadata } from "next";
import { headers } from "next/headers";
import SharedScene from "../../../../components/SharedScene";
import { shareMetadata, sharedName } from "../../../../lib/share-page";

// S8: the chrome-free view for <iframe> embeds. worker/share.ts checks the token, counts the view and
// sends `frame-ancestors *` for this route only.
export const dynamic = "force-dynamic";
export async function generateMetadata(): Promise<Metadata> {
  return shareMetadata(sharedName(await headers()));
}

export default async function ShareEmbedPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return <SharedScene token={token} name={sharedName(await headers())} embed />;
}
