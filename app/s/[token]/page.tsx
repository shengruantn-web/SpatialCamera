import type { Metadata } from "next";
import { headers } from "next/headers";
import SharedScene from "../../../components/SharedScene";
import { shareMetadata, sharedName } from "../../../lib/share-page";

// S8: the public share page. worker/share.ts checks the token (and counts the view) before this renders.
export const dynamic = "force-dynamic";
export async function generateMetadata(): Promise<Metadata> {
  return shareMetadata(sharedName(await headers()));
}

export default async function SharePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return <SharedScene token={token} name={sharedName(await headers())} embed={false} />;
}
