// Revokes a share link from the command line, for a takedown request (S19, spec §7.9):
//
//   npm run takedown -- <share URL or token>                              the local dev database (.wrangler/state)
//   npm run takedown -- <share URL or token> --remote --database <name>   production D1, through the Cloudflare API
//
// `--remote` always needs `--database`: production's name is the one the host gave it (docs/DEPLOY.md), never
// the placeholder `site-creator-d1` that vite.config.ts gives the dev server.
//
// It hashes the token as worker/share.ts does, sets `revoked_at` through `wrangler d1 execute`, and prints
// what it changed. The link and its embed return 404 on their next request; nothing is deleted, so the
// owner still sees the revoked link in the Share panel.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const SHARE_PATH = /^\/s\/([^/]+)(?:\/(?:embed|info|scene|download))?\/?$/;
// The D1 entry vite.config.ts gives the dev server; its placeholder id names the local sqlite file.
export const LOCAL_DATABASE = { binding: "DB", database_name: "site-creator-d1", database_id: "00000000-0000-4000-8000-000000000000" };

/** The token in a share URL (`https://host/s/<token>`, `/embed` and the like), a `/s/<token>` path, or a bare token. */
export function shareToken(input) {
  const text = String(input ?? "").trim();
  let token = text;
  if (text.includes("/")) {
    const absolute = text.startsWith("/") || /^[a-z][a-z\d+.-]*:\/\//i.test(text);
    let path = "";
    try { path = new URL(absolute ? text : `https://${text}`, "https://share.invalid").pathname; } catch { /* reported below */ }
    token = SHARE_PATH.exec(path)?.[1] ?? "";
  }
  if (!TOKEN_PATTERN.test(token)) throw new Error(`Not a share link or token: ${text || "(empty)"}`);
  return token;
}

/** Lowercase hex SHA-256 of the token's UTF-8 bytes: `shares.token_hash`, as hashShareToken in worker/share.ts. */
export const tokenHash = token => createHash("sha256").update(token, "utf8").digest("hex");

/** Revokes the share with this hash unless it already is, then reads the row back. */
export function takedownSql(hash, now) {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("The token hash must be 64 lowercase hex digits");
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error("The revocation time must be a positive integer of epoch milliseconds");
  return [
    `UPDATE shares SET revoked_at=${now} WHERE token_hash='${hash}' AND revoked_at IS NULL RETURNING id;`,
    "SELECT s.id, s.capture_id, s.created_at, s.revoked_at, s.views, s.allow_download, c.status AS capture_status",
    `FROM shares s LEFT JOIN captures c ON c.id=s.capture_id WHERE s.token_hash='${hash}';`,
  ].join("\n");
}

/** What happened, from `wrangler d1 execute --json` output for takedownSql: `{ outcome, share, message }`. */
export function takedownOutcome(output, database) {
  const [update, select] = Array.isArray(output) ? output : [];
  if (!update?.success || !select?.success) throw new Error(`Unexpected output from wrangler: ${JSON.stringify(output)}`);
  const share = select.results?.[0];
  if (!share) return { outcome: "not-found", share: null, message: `No share in ${database} has this token. Nothing changed.` };
  const when = ms => new Date(ms).toISOString();
  const about = `share ${share.id} of capture ${share.capture_id} (created ${when(share.created_at)}, ${share.views} views, PLY download ${share.allow_download ? "allowed" : "off"})`;
  if (update.results?.length) return { outcome: "revoked", share, message: `Revoked ${about} in ${database} at ${when(share.revoked_at)}. The link and its embed now return 404.` };
  return { outcome: "already-revoked", share, message: `Nothing changed. The ${about} in ${database} was already revoked at ${when(share.revoked_at)}.` };
}

/** The throwaway wrangler config. Remote has no d1_databases entry, so wrangler looks the name up in the account instead of using the placeholder id. */
export const wranglerConfig = remote => ({ name: "spatial-camera-takedown", compatibility_date: "2026-01-01", d1_databases: remote ? [] : [LOCAL_DATABASE] });

/** Arguments for `wrangler d1 execute`. */
export function wranglerArgs({ remote, database, config, persistTo, sql }) {
  const location = remote ? ["--remote"] : ["--local", "--persist-to", persistTo];
  return ["d1", "execute", remote ? database : LOCAL_DATABASE.binding, "--config", config, ...location, "--json", "--command", sql];
}

function wrangler(args) {
  const bin = join(dirname(createRequire(import.meta.url).resolve("wrangler/package.json")), "bin", "wrangler.js");
  const run = spawnSync(process.execPath, [bin, ...args], {
    cwd: ROOT, encoding: "utf8", stdio: ["inherit", "pipe", "inherit"],
    env: { WRANGLER_SEND_METRICS: "false", ...process.env },
  });
  if (run.status !== 0) throw new Error(`wrangler d1 execute failed (exit ${run.status ?? run.signal})`);
  return JSON.parse(run.stdout);
}

/** Runs the takedown against the local dev database or, with `remote`, the production database named `database`. */
export function takedown(input, { remote = false, database, persistTo = join(ROOT, ".wrangler", "state"), now = Date.now(), log = console.log } = {}) {
  const token = shareToken(input), hash = tokenHash(token);
  const label = remote ? `remote database ${database}` : "the local dev database";
  log(`Token hash: ${hash}\nDatabase:   ${remote ? label : `${label} (${persistTo})`}`);
  const dir = mkdtempSync(join(tmpdir(), "spatial-takedown-"));
  try {
    const config = join(dir, "wrangler.json");
    writeFileSync(config, JSON.stringify(wranglerConfig(remote)));
    return takedownOutcome(wrangler(wranglerArgs({ remote, database, config, persistTo, sql: takedownSql(hash, now) })), label);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const USAGE = "Usage: npm run takedown -- <share URL or token> [--remote --database <name>]";

/** `{ input, remote, database }` or `{ help }` from the command line; throws on a usage error. */
export function parseCommand(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { remote: { type: "boolean" }, database: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help) return { help: true };
  if (positionals.length !== 1) throw new Error("Give exactly one share URL or token.");
  if (values.remote && !values.database) throw new Error("--remote needs --database <name>, the production D1 database's name (docs/DEPLOY.md).");
  if (values.database && !values.remote) throw new Error("--database needs --remote.");
  return { input: positionals[0], remote: Boolean(values.remote), database: values.database };
}

function main() {
  let command;
  try { command = parseCommand(process.argv.slice(2)); } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    return 2;
  }
  if (command.help) { console.log(USAGE); return 0; }
  try {
    const result = takedown(command.input, { remote: command.remote, database: command.database });
    console.log(result.message);
    if (result.outcome === "not-found" && !command.remote) console.log("Add --remote --database <name> to revoke it in production.");
    return result.outcome === "not-found" ? 1 : 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
