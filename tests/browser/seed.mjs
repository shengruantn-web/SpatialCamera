// S21: a finished capture with a share link in the local dev server's state, so the browser suite can open a
// share page and its embed without a GPU worker. playwright.config.ts runs it before starting the server;
// run it by hand before a `npm run dev` the suite reuses:
//
//   node tests/browser/seed.mjs                 # .wrangler/state/v3 (the dev server's state)
//   node tests/browser/seed.mjs --persist <dir> # another persisted state root
//
// Safe to run repeatedly: it replaces the capture and link it made before. The owner is not the dev
// server's signed-in user, so the Studio's library never shows it.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "../../db/migrate.mjs";

/** The link's token: 22 base64url characters, like a real one. It exists only in local state. */
export const FIXTURE_SHARE_TOKEN = "a11yFixtureShareLink00";
export const FIXTURE_CAPTURE_NAME = "Courtyard fountain";
const CAPTURE_ID = "00000000-0000-4000-8000-00000000a11e";
const OWNER = "a11y-fixture@example.invalid";
const LOCAL_DATABASE_ID = "00000000-0000-4000-8000-000000000000"; // vite.config.ts
const LOCAL_BUCKET_NAME = "site-creator-r2"; // vite.config.ts

/** Seeds the capture and its link in a persisted Miniflare state root. */
export async function seed(persistRoot) {
  const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: "export default { fetch() { return new Response(null, { status: 204 }); } }", compatibilityDate: "2026-01-01",
    d1Databases: { DB: LOCAL_DATABASE_ID }, r2Buckets: { BUCKET: LOCAL_BUCKET_NAME }, resourcePersistencePath: persistRoot,
  }));
  try {
    const db = await mf.getD1Database("DB");
    const bucket = await mf.getR2Bucket("BUCKET");
    await migrate(db);
    const spz = await readFile(new URL("../fixtures/sample-scene.spz", import.meta.url));
    const ply = Buffer.from("ply\nformat binary_little_endian 1.0\nelement vertex 0\nend_header\n");
    const spzKey = `${CAPTURE_ID}/attempts/a1/result.spz`;
    const plyKey = `${CAPTURE_ID}/attempts/a1/result.ply`;
    await bucket.put(spzKey, spz);
    await bucket.put(plyKey, ply);
    const now = Date.now();
    await db.batch([
      db.prepare("DELETE FROM shares WHERE capture_id=?").bind(CAPTURE_ID),
      db.prepare("DELETE FROM captures WHERE id=?").bind(CAPTURE_ID),
      db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,uploaded_count,result_key,result_bytes,spz_key,spz_bytes) VALUES (?,?,?,'ready',?,?,12,12,?,?,?,?)")
        .bind(CAPTURE_ID, OWNER, FIXTURE_CAPTURE_NAME, now, now, plyKey, ply.length, spzKey, spz.length),
      db.prepare("INSERT INTO shares (id,capture_id,token_hash,created_at,allow_download) VALUES (?,?,?,?,1)")
        .bind(`${CAPTURE_ID}-share`, CAPTURE_ID, createHash("sha256").update(FIXTURE_SHARE_TOKEN).digest("hex"), now),
    ]);
  } finally {
    await mf.dispose();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const flag = process.argv.indexOf("--persist");
  const persistRoot = resolve(flag > -1 ? process.argv[flag + 1] : ".wrangler/state/v3");
  await seed(persistRoot);
  console.log(`Seeded the shared capture /s/${FIXTURE_SHARE_TOKEN} in ${persistRoot}`);
}
