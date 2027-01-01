# Deploying Spatial Camera

This runbook takes a merged `main` to a verified live site. Each step says who does it and how to tell it worked.

**Who.**
- The **operator** has access to the Sites project and, for the database and bucket steps, Cloudflare credentials for the account that holds them (`wrangler login` or `CLOUDFLARE_API_TOKEN`).
- The **host** is OpenAI Sites. It builds and serves the Worker, binds D1 and R2, applies the migrations and runs the sign-in gateway.
- The **GPU operator** runs `gpu-worker/worker.py` on a machine with a GPU. This can be the same person as the operator.

**Verify on first deploy.** Some steps depend on what the host does, which the repository cannot show. They are marked *verify on first deploy* and come with an exact check. After the first deploy, write the result and the date into this file next to the marker.

**SQL in this file.** Run it with `npx wrangler d1 execute "$D1_NAME" --remote --command "<SQL>"`, or in the host's database console. `$D1_NAME` is the production database's name (step 2). Every query here reads only, except where a step says it writes.

## First private rollout (2027-01-01)

[The rollout record](plan/runs/2027-01-01-s29.md) covers the owner-private upgrade and its limits. The configured project matched the live origin. The Sites DB and BUCKET bindings were available. The provider's physical D1 name and Time Travel API were unavailable to this operator. Verify a private recovery copy before any migration. Keep that copy outside version control.

The operator fast-forwarded the private source checkout to the merged revision, built it and published the verified archive through Sites. Pushing to GitHub alone did not deploy this project. On macOS, set `COPYFILE_DISABLE=1` for packaging and reject AppleDouble entries such as `._*.sql`. Compare every SQL file with the checkout before publishing. The Sites version's source commit and deployment ID identify the live revision. Verify the live schema through the DB binding when the migration journal is hidden.

Store `WORKER_TOKEN` as a secret in the Sites environment for the next deployment. Keep the gateway's service authorization separate and scoped to the exact site. The private endpoint accepted the Python processor with its own product identifier. A successful status probe takes no job and leaves the processor indicator unchanged. The scheduled heartbeat remained absent past the ten-minute window. Verify the trigger separately before relying on cleanup.

## Lab isolation and scheduling (S24)

For an invited lab pilot, provision a separate Sites deployment, D1 database, R2 bucket, gateway allowlist and `WORKER_TOKEN` for that lab. All reconstruction machines belong to its trusted operator. The token can claim any account's job in that deployment; it is not an end-user or tenant-scoped credential. Do not connect an untrusted customer's GPU to a shared deployment. See [ADR-0011](adr/0011-single-operator-lab-deployments.md).

Migration `0009_owner_dispatch` creates the owner scheduling table without a backfill. Apply it before the new API runs. Claims and scheduling turns commit in a single transaction. Existing leased jobs continue; rolling back the API leaves the table harmlessly unused. Verify at least two allowlisted accounts with uneven queue lengths: each account gets a job start before a continuously queued account gets its next turn. Also verify that direct origins and any Workers preview/development aliases cannot bypass the gateway with a forged identity header. Record the proof in the release evidence. Job duration is not balanced and running jobs are not preempted.

## Every deploy, in short

1. If the release adds a migration, record a D1 bookmark (step 4). If its CHANGELOG says to drain the queue, drain it (step 3).
2. Merge to `main` and trigger the Sites deploy (step 5).
3. Confirm the migrations ran (step 6).
4. Run the appropriate profile in step 12. Use `smoke:private` for an owner-private Sites sandbox and `smoke:prod` for the public sharing configuration. Record every failure. A successful deployment can still have open operational checks.

The first deploy also needs steps 7 to 11 once.

## What gets deployed

| Item | Where it is declared | Production value |
| --- | --- | --- |
| Sites project | `.openai/hosting.json` `project_id` (`appgprj_6abcd2cb5ec88191b90720e2ef52d77b`) | The project that serves the site |
| D1 database, binding `DB` | `.openai/hosting.json`, `vite.config.ts` | Bound by the host. `site-creator-d1` and the all-zero id in `vite.config.ts` are local placeholders |
| R2 bucket, binding `BUCKET` | `.openai/hosting.json`, `vite.config.ts` | Bound by the host. `site-creator-r2` is the local placeholder |
| Migrations | `drizzle/0000…0010`, in `drizzle/meta/_journal.json` order | The build copies them to `dist/.openai/drizzle` for the host |
| Cron Trigger | `vite.config.ts` `triggers.crons` | `*/5 * * * *` |
| Rate limiter, binding `SHARE_LIMITER` | `vite.config.ts` `ratelimits` | Namespace `1001`, 120 requests per 60 s per client IP |
| `MAINTENANCE_TOKEN` | Optional host secret | 64 random lowercase hex characters for a trusted operator to perform [one cleanup pass](#one-operator-pass-when-scheduled-cleanup-is-missing) |
| `WORKER_TOKEN` secret | Host secret | At least 32 random characters, the same value on the GPU machine |
| `LOCAL_DEV` | Never | Absent |
| `SHARE_RATE_LIMIT` | Optional variable | Per-isolate fallback limit, used only without a working `SHARE_LIMITER` |

`npm run build` writes these into `dist/server/wrangler.json` (bindings, cron, rate limiter, `observability.enabled`) and copies `.openai/hosting.json` and `drizzle/` into `dist/.openai/`. The build never contains `.dev.vars`.

The app assumes the **Workers Paid** plan. Inflating a multi-megabyte SPZ on upload can take more than the 10 ms of CPU that Workers Free allows, and the cron's budgets fit in 50 subrequests with little to spare (spec §7.8).

## Before the deploy

### 1. Confirm the Sites project (operator)

`.openai/hosting.json` ties the repository to one Sites project. If you deploy to another project, change `project_id` in a commit first.

*Worked when* the Sites dashboard shows a project with that id, and it serves the URL you mean to launch.

### 2. Find the production database name (operator, verify on first deploy)

The scripts and the SQL below need the name the host gave the D1 database. It is not `site-creator-d1`, which is the local placeholder.

*Check.* `npx wrangler d1 list` lists the database, or the Sites project shows its D1 binding. Write the name here: `D1_NAME=`. If neither works, your Cloudflare credentials do not reach the host's database. Then use the host's database console for every SQL step, and ask the host how to take backups (step 4).

### 3. Drain the queue before migration 0003 (operator, only when 0003 is not yet applied)

Skip this step if `SELECT name FROM d1_migrations` already lists `0003_attempt_keys_gc.sql`, or if the database has no `captures` table yet.

A capture in flight when 0003 lands can publish its PLY without its SPZ, and its `.spz` stays in R2 for good (spec §7.8). Queued captures are safe, because they are claimed by the new code.

1. Stop the GPU worker (Ctrl-C), best while it waits for work. A job it was running stops with it. Its capture fails as retryable within about 15 minutes, once its lease expires and the cron sweeps it, and its owner can retry it after the deploy.
2. Run this until it returns no rows:

   ```sql
   SELECT status, COUNT(*) AS n FROM captures WHERE status IN ('previewing','aligning','training','exporting') GROUP BY status;
   ```

*Worked when* the query returns no rows. Keep the GPU worker stopped until step 11.

### 4. Back up D1 (operator, before every deploy that adds a migration)

```sh
npx wrangler d1 time-travel info "$D1_NAME"
```

Write down the bookmark it prints, with the commit you are about to deploy. Time Travel keeps 30 days of history on Workers Paid. For a copy outside Cloudflare, add:

```sh
npx wrangler d1 export "$D1_NAME" --remote --output "spatial-$(date +%Y%m%d).sql"
```

The export holds owner email addresses and capture names. Keep it private and delete it within the retention period in `/privacy`.

*Worked when* the command prints a bookmark. *Verify on first deploy* that your credentials reach the host's database (step 2). Restoring is in "Back up and restore D1" below.

## Deploy

### 5. Merge and deploy (operator, then host)

Merge to `main` and trigger the Sites deploy. *Verify on first deploy*: write down here how a deploy is triggered and where Sites shows which commit is live.

*Worked when* Sites shows the merged commit as live.

### 6. Confirm the migrations ran (host applies, operator checks, verify on first deploy)

The host applies `dist/.openai/drizzle` on deploy. The repository cannot show that it does.

```sql
SELECT name FROM d1_migrations ORDER BY id;
PRAGMA table_info(captures);
PRAGMA table_info(owner_dispatch);
```

*Worked when* the first query lists eleven rows, `0000_parched_spencer_smythe.sql` through `0010_registered_photos.sql`. Check `captures.checkpoint_inputs` from 0008 and both `owner_dispatch.owner` and `owner_dispatch.last_turn` from 0009. Migration 0010 adds `extracted_frame_count`, `research_export` (default 0), `research_key`, `research_bytes`, `research_ply_sha256` and `research_sha256` to `captures`. Verify the schema directly if the host keeps migration records elsewhere. A missing turn table breaks worker claims.

If the host did not apply them, the API fails on missing columns. Apply them in journal order with wrangler and a local config that is never committed:

```toml
# migrations.toml
[[d1_databases]]
binding = "DB"
database_name = "<D1_NAME>"
database_id = "<the production database id from npx wrangler d1 list>"
migrations_dir = "drizzle"
```

```sh
npx wrangler d1 migrations apply "$D1_NAME" --remote -c migrations.toml
```

wrangler records them in `d1_migrations`, the same table `db/migrate.mjs` uses locally. Migration 0000 has no `IF NOT EXISTS`, so it fails rather than touching a database that already has the tables. Then write down how the host applies migrations, here.

### 7. Set the secret (operator, first deploy and on rotation)

Generate a token on a trusted machine, for example `openssl rand -hex 32` (64 characters). Set it as the Worker secret `WORKER_TOKEN` where the host keeps Worker secrets (*verify on first deploy*: write down where). Give the same value to the GPU operator over a private channel. Never paste it into a ticket, chat or log.

Make sure `LOCAL_DEV` is not set. It only takes effect on `localhost`, `127.0.0.1` and `[::1]`, but it does not belong on a hosted site.

*Worked when* `worker.py --check` passes (step 10). `HTTP 503 … GPU worker authentication is not configured.` means the secret is missing or shorter than 32 characters. The host's list of variables shows no `LOCAL_DEV`.

### 8. Configure the gateway (operator, in the host's settings)

These rules protect every owner's data. The Worker trusts `oai-authenticated-user-email` as the signed-in owner.

- **Anonymous paths.** Let anonymous requests reach these paths and no others: `/s/*`, `/privacy`, `/terms`, `/third-party-notices.txt`, `/_next/static/*` (the scripts and styles the share and legal pages load) and `/favicon.svg`. `/api/*` and the owner pages, `/` included, stay behind sign-in.
- **Identity header.** Strip or overwrite `oai-authenticated-user-email` on every request, anonymous `/s/*` requests included, so no visitor can send their own.
- **Client IP.** Forward the real client IP as `CF-Connecting-IP`. If the gateway sends its own address, all visitors share one rate-limit budget.
- **GPU worker.** Give the GPU machine service access to `/api/worker/*` without making the site public. The worker reads gateway service headers from a [private JSON file](WORKER.md#save-service-headers) or `SPATIAL_GATEWAY_HEADERS`. It also sends `Authorization: Bearer <WORKER_TOKEN>`. The worker token does not get past Sites sign-in by itself.

*Worked when* `npm run smoke:prod` passes (step 12). It tests the anonymous paths, the identity header for anonymous requests and the worker's service access. Two checks it cannot make:

- **Identity header for signed-in requests** (*verify on first deploy*). Use two accounts. Account B creates a capture named `smoke-B`. Copy account A's session cookie from the browser's developer tools; it is a credential, so do not save or share it. Then run

  ```sh
  curl -sS https://your-site/api/captures -H "cookie: <A's cookie>" -H "oai-authenticated-user-email: <B's email>"
  ```

  The answer must not contain `smoke-B`. Delete `smoke-B` afterwards.
- **Client IP** (*verify on first deploy*). From one network, send 125 requests within a minute to `https://your-site/s/AAAAAAAAAAAAAAAAAAAAAA/info`. The last ones must answer 429. While they do, the same URL from another network (a phone off Wi-Fi) must answer 404, not 429. If the second network also gets 429, the gateway is not forwarding the client IP. The Workers Logs line `share links: request without CF-Connecting-IP` means the gateway drops the header.

### 9. Check the platform settings (operator, first deploy, verify on first deploy)

- **R2 lifecycle.** The production bucket must keep R2's default rule that aborts incomplete multipart uploads after 7 days. It is the only cleanup for an abandoned video upload. *Check*: the bucket's Settings page in the Cloudflare dashboard lists the rule, or `npx wrangler r2 bucket lifecycle list <bucket>` prints it.
- **Rate limiter.** The host must accept the `SHARE_LIMITER` binding, and namespace `1001` must not be used by another limiter in the account. *Check*: the deploy's bindings list `SHARE_LIMITER`, and the burst in step 8 gets 429. If the host does not support the binding, remove the `ratelimits` entry from `vite.config.ts`. The Worker then uses its per-isolate limit, and a WAF rate-limiting rule on `/s/*` is the stronger option. The Workers Logs line `share links: SHARE_LIMITER failed` means the binding exists but throws.
- **Workers Paid.** *Check*: the account's Workers plan in the Cloudflare dashboard. On Workers Free, large SPZ uploads can fail on CPU time.
- **Cron.** The host must run the `*/5 * * * *` Cron Trigger. Without it, large deletions never finish, deleted captures' rows and leftover files stay, and attempt garbage is never collected. *Check*: the `cron` line of `npm run smoke:prod` passes within 10 minutes of the deploy.

## Start the GPU worker

### 10. Prove the connection (GPU operator)

On the GPU machine:

```sh
read -rs WORKER_TOKEN && export WORKER_TOKEN   # paste the token: not echoed, not kept in shell history
export SPATIAL_URL=https://your-site
export SPATIAL_GATEWAY_HEADERS='{"Header-Name":"value"}'   # only if the gateway needs headers
python3 gpu-worker/worker.py --check
```

`--env-file <file>` reads `WORKER_TOKEN` from a dotenv file instead. Keep that file at mode 0600.

`--check` makes one `GET /api/worker/status` with the token and the gateway headers. It claims nothing and does not count as the worker being connected. It needs none of the training tools, so it also works before setup.

| Output | Meaning |
| --- | --- |
| `OK: https://your-site accepts this WORKER_TOKEN through the gateway; N captures queued.` | URL, token and gateway access all work |
| `HTTP 401 … Unauthorized worker. WORKER_TOKEN does not match the site's.` | The app answered, and the tokens differ |
| `HTTP 503 … GPU worker authentication is not configured.` | The site has no `WORKER_TOKEN`, or one under 32 characters (step 7) |
| `HTTP 404 … deploy the current one` | The site runs a build from before S20 |
| `HTTP 3xx …`, or any `HTTP …` ending in `not the app's answer, …` | The gateway answered, usually with its sign-in. Fix the service access (step 8) |
| `… returned a non-JSON response …` or `… JSON that is not the status …` | Something other than the app answered 200, often a gateway page. Check `SPATIAL_URL` and step 8 |
| `TLS certificate verification failed` | Check the hostname, the server’s certificate chain and the Python interpreter’s CA bundle. [Mac trust settings](WORKER.md#5-check-the-connection) |
| `Invalid or reserved gateway headers` | Check the [header format](WORKER.md#save-service-headers). Set only service credentials. |
| `Request failed` | Check the URL, connection and gateway headers |

The command exits 0 on success and 1 on any failure. It never prints the token or the gateway headers.

### 11. Run the worker (GPU operator)

[WORKER.md](WORKER.md) takes a processor owner through each step, including running the worker as a service and updating it.

- Apple Silicon: `npm run setup:mac`, then `npm run worker:mac -- --url "$SPATIAL_URL"`. The token comes from `.dev.vars` (README, "Apple Silicon"). Put the site's token there before setup, or setup writes a random one that the site rejects.
- Linux with CUDA: `python3 gpu-worker/worker.py --iterations 7000` (README, "GPU worker").

*Worked when* `python3 gpu-worker/worker.py --status` shows `worker_seen_age_s` under 30, and a signed-in owner sees "Processor connected" in the Studio.

## Verify

### 12. Run the smoke check (operator, last step of every deploy)

**Owner-private Sites.** Use the same environment variables as below and run `npm run smoke:private -- https://your-site`. The signed-out home page, unknown share, legal pages, notices, favicon and forged-identity health request must return 401. With just the service headers the processor endpoint must return the app's 401 JSON. Adding its own token must return valid queue counts and ages. A recent scheduled heartbeat, zero stuck deletions and zero abandoned cleanup attempts are required. A generic 403 or redirect is inconclusive. Check sign-in separately in the owner browser at `/api/health`, where storage must be true and processor must be a boolean. Keep the site private throughout this test.

**Public sharing configuration.** Run all the checks below before public launch. A private pass does not establish anonymous share access or two-account isolation.

From a checkout of the deployed commit, on any machine with Node:

```sh
read -rs WORKER_TOKEN && export WORKER_TOKEN   # paste the token
export SPATIAL_GATEWAY_HEADERS='{"Header-Name":"value"}'   # only if the gateway needs headers
npm run smoke:prod -- https://your-site
```

`SPATIAL_URL` works instead of the argument. The script sends only GET requests, none of which writes data. It prints one `PASS` or `FAIL` line per check and exits 1 if any failed (2 on a usage error). It never prints the token or the headers.

| Check | Passes when | A failure means |
| --- | --- | --- |
| `a forged oai-authenticated-user-email gets no access (F1)` | `GET /api/captures` with a forged header, sent without sign-in, answers 401, 403, a redirect or an HTML sign-in page, never the captures list | `with the Worker's captures list`: **stop.** Anyone can act as any owner. Fix the header rule (step 8) before anything else. `inconclusive`: an error or no answer, which proves nothing either way. Fix it and run the check again |
| `an unknown share link reaches the Worker's 404 without sign-in` | `/s/<random token>` answers the Worker's 404 page "This link is not available" | `/s/*` is not anonymous, or the request never reached the Worker |
| `/privacy`, `/terms`, `/third-party-notices.txt`, `/favicon.svg` `answers without sign-in` | 200 with the expected content type and what only the app's file holds: the page's heading, the notices' first line, an SVG | That path is not anonymous (step 8). `not the app's file`: the gateway answered with its own page, often its sign-in page |
| `a /_next/static/ asset the privacy page loads answers without sign-in` | 200 with a JavaScript or CSS content type | `/_next/static/*` is not anonymous, so shared scenes and legal pages load without scripts or styles |
| `GET /api/worker/status with WORKER_TOKEN returns JSON (gateway service access)` | 200 with the status | The detail says whether the token, the gateway or the build is at fault, as in step 10 |
| `the cron ran in the last 10 minutes` | `cron_run_age_s` is at most 600 | No heartbeat or a stale one requires checking the trigger and Worker logs in step 9 |

Then check by hand, signed in:

1. The Studio shows "Processor connected".
2. Upload 12 or more photos. The capture reaches `ready` and the scene loads.
3. Create a share link and open it in a private window. Revoke it, and the link shows "This link is not available" on reload.
4. Delete a test capture. `--status` shows it under `captures.deleting` until the cron removes the row, about an hour later. `stuck_deletions` stays 0.

## Read the status

`python3 gpu-worker/worker.py --status` prints the full status, set up as in step 10. So does curl, with the token exported:

```sh
curl -sS https://your-site/api/worker/status -H "Authorization: Bearer $WORKER_TOKEN"
```

Add the gateway headers to the curl call if the gateway needs them. The route needs the worker token. It answers 401 without it, and 503 when the site has no token. It shows counts and ages only, never an owner, capture id, name, file key or lease.

| Field | Meaning | Healthy |
| --- | --- | --- |
| `captures` | Captures in each status | `deleting` falls back to 0 about an hour after deletions stop |
| `oldest_queued_age_s` | Seconds the oldest queued capture has waited, or `null` with an empty queue | Small. Rising with a large `worker_seen_age_s` means no GPU worker is running |
| `stuck_deletions` | Deleted captures still holding files 15 minutes after their last change, or rows kept 15 minutes past their 1-hour grace | 0. More means the cron is not running or keeps failing |
| `failed_last_24h` | Captures that failed in the last 24 hours | Low. Owners see the reasons |
| `gc_gave_up` | Captures whose leftover attempt files could not be collected after 5 tries | 0. More needs manual cleanup (below) |
| `worker_seen_age_s` | Seconds since a GPU worker last called the API, or `null` if none ever did. `--check` and `--status` do not count | Under 90 while a worker runs. Owners then see "Processor connected" |
| `cron_run_age_s` | Seconds since the last cron run, or `null` if none was recorded | At most 300, plus a few seconds |

A deletion whose purge throws is moved to the back of the queue each run, so it never counts as stuck. It shows as `captures.deleting` not falling and a Workers Logs line `Capture deletion failed; the next run retries it` every 5 minutes.

## Back up and restore D1

**Back up** as in step 4 before every deploy that adds a migration, and before any SQL that writes.

**Restore** only when data is damaged, never for a code rollback:

```sh
npx wrangler d1 time-travel restore "$D1_NAME" --bookmark=<bookmark from step 4>
```

The restore replaces the whole database. Everything written after the bookmark is lost, and R2 is not restored with it:

- A capture deleted after the bookmark comes back as a row whose files are gone. Its scene fails to load, and deleting it again cleans it up.
- A capture created after the bookmark loses its row. The cron's orphan sweep then deletes its files about an hour later. Its owner has to upload again.
- Share links created after the bookmark stop working. Links revoked after it work again, so repeat any takedown made since (below).

*Verify on first deploy* that a restore works through your credentials. If it does not, ask the host for its restore procedure and write it down here.

## Roll back a bad deploy

First check `SELECT status, COUNT(*) FROM captures WHERE research_export=1 GROUP BY status;` on a database at migration 0010 or later. If any rows remain, keep S27-aware claim, publication and garbage collection. Earlier builds can claim a package job as an ordinary job or remove a published ZIP during cleanup. Pause new requests and roll forward with a fix, or revert only the affected feature with these protections in place. Retain package objects and checksums in the same backup and deletion policy as other outputs.

When no package rows exist, redeploy a compatible previous good revision through Sites and run `npm run smoke:prod`.

Keep additive migrations when rolling code back. Older code can read the original columns but can have different publication and cleanup rules. A build before S20 returns 404 for the smoke check’s status and cron requests.

## Manual cleanup

### One operator pass when scheduled cleanup is missing

Use this procedure when the scheduled heartbeat is missing or more than 600 seconds old. First check the trigger, Worker logs and storage health. A completed manual pass leaves the scheduled check open. It has no timer and never retries.

**Enable only for the trusted deployment operator.** Generate an independent 32-byte random secret in lowercase hexadecimal form, for example with `openssl rand -hex 32`. Configure it as the hosted secret `MAINTENANCE_TOKEN` on the next deploy. Keep it separate from the GPU token and the gateway's service credential. A missing, malformed or shared maintenance secret disables the endpoint. To disable it later, remove the secret and deploy again.

**Inspect first.** Use the exact site origin without a path. Provide gateway service headers through the protected `SPATIAL_GATEWAY_HEADERS` environment when required. In a private Bash shell, read the maintenance secret without echoing it.

```sh
read -rs MAINTENANCE_TOKEN && export MAINTENANCE_TOKEN
npm run --silent maintenance -- --check https://your-site
```

The check reads D1 counts and tests bucket listing. It fetches no media and writes no records. Review stale leases, due deletions, eligible collections and `gc_gave_up`. The last count needs the separate procedure below. A zero backlog cannot rule out orphaned objects. An absent or older completion than the most recent start can mean an interrupted pass. Check the logs before acting.

**Run once only when removal is intended.** Verify the target deployment, retention policy, recovery point and incomplete multipart lifecycle rule first. This deployment-wide action can permanently delete eligible objects, finalize deletions and mark expired jobs failed. A database restore cannot recover a deleted object. The pass takes no capture identifier or object key.

```sh
npm run --silent maintenance -- --run https://your-site
npm run --silent maintenance -- --check https://your-site
unset MAINTENANCE_TOKEN
```

A success reports work observed during this pass. The storage budget can leave more work for later. Compare the counts afterward. The one-hour grace period still applies. A pass can overlap a scheduled run that resumes after it starts. Do not add the two sets of counts together.

| Response | Operator action |
|---|---|
| 401 or 404 | Verify the application version, service access and distinct maintenance secret. |
| 409 | A recent scheduled heartbeat blocked the request. Verify the next scheduled run. |
| 429 | Another manual pass started within five minutes. Inspect its completion before doing anything else. |
| 503 or interrupted connection | Some work may already have happened. Check status and logs. An aborted multipart upload can leave parts for the bucket lifecycle rule. Verify removal separately. |

Never use an operator pass as proof of the five-minute trigger. Recheck the scheduler with the applicable smoke profile and verify actual removal on a disposable capture. [Rehearsal evidence](plan/runs/2027-01-01-s30.md)

### Attempt files after "need manual cleanup"

Workers Logs show `Attempt garbage collection gave up after 5 failures; objects under <id>/attempts/ need manual cleanup`, or `gc_gave_up` is above 0. The usual cause is an R2 or D1 outage. Once it is over, let the cron try again (this writes, so back up first):

```sql
SELECT id, status FROM captures WHERE gc_pending > 5 AND status IN ('ready','failed');
UPDATE captures SET gc_pending = 1 WHERE gc_pending > 5 AND status IN ('ready','failed');
```

The next cron runs collect them, keeping the published PLY, SPZ, LOD and requested COLMAP package. *Worked when* `gc_gave_up` drops to 0 and stays there.

If a capture gives up again, read the error logged before its "gave up" line (`Attempt garbage collection failed <id> …`), fix that cause and reset it again. If the cause cannot be fixed, clean up by hand:

```sql
SELECT status, updated_at, datetime(updated_at / 1000, 'unixepoch') AS updated_utc, result_key, spz_key, lod_key, research_key, source_kind, keep_video FROM captures WHERE id = '<id>';
```

If the status is no longer `ready` or `failed`, the owner has retried or deleted the capture: stop, as that cleans up on its own. Otherwise, in the R2 bucket's object browser in the Cloudflare dashboard, delete the objects under `<id>/attempts/` except these:

- `ready`: keep `result_key`, `spz_key`, `lod_key` and `research_key`. A `result_key` ending in `/result.ply` with an empty `spz_key` also keeps the `result.spz` beside it. For a `video` capture with `keep_video` 0, also delete everything under `<id>/video/`.
- `failed`: keep every object uploaded after `updated_at`, as the cron's collector does, since a retry started after you read the row may be storing it. `updated_utc` is that moment in UTC to the second, so compare in UTC and keep objects from that second too.

Then mark it collected. `<status>` and `<updated_at>` are the values you read. As in the cron's collector, the update then changes nothing if the owner retried the capture meanwhile, even if that retry has already failed again (the retry's own collection takes over):

```sql
UPDATE captures SET gc_pending = 0, video_key = CASE WHEN status = 'ready' AND source_kind = 'video' AND keep_video = 0 THEN NULL ELSE video_key END WHERE id = '<id>' AND status = '<status>' AND updated_at = <updated_at>;
```

### Deletions that do not finish

`stuck_deletions` is above 0, or `captures.deleting` does not fall. First make sure the cron runs (`cron_run_age_s`). Then read the Workers Logs for `Capture deletion failed`. The cron resumes on its own once the cause is fixed. Do not delete `captures` rows by hand: the row keeps the files' prefix in reach of the purge.

## Takedown in production

To revoke a reported share link without its owner:

```sh
npm run takedown -- <share URL or token> --remote --database "$D1_NAME"
```

It needs Cloudflare credentials and the production database name from step 2. `--remote` refuses to run without `--database`, so it never targets the local placeholder name.
