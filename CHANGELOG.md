# Changelog

All notable changes to Spatial Camera. Requirement IDs (R…, X…) refer to [docs/PRD.md](docs/PRD.md); shipments to [docs/plan/M0-M1-delivery.md](docs/plan/M0-M1-delivery.md).

## 0.8.1 — 2027-01-01 — Processor connection and build fixes (S31)

- A Mac processor whose Python installation lacks a CA file and directory can use the macOS bundle with full certificate checks. Connection errors now distinguish a certificate failure from a gateway refusal.
- Operators can supply a [private gateway file](docs/WORKER.md#save-service-headers). Remove inline service secrets when switching. Existing environment settings still work by themselves. Duplicate, reserved or malformed headers stop the worker before a request. Processing tools no longer inherit deployment credentials.
- Ready captures keep the report and share controls separate when Studio updates.
- Scoped development dependency updates cleared the full npm audit. The [compatibility checks](docs/plan/runs/2027-01-01-s31.md) cover schema generation, TypeScript transforms and WOFF rendering.
- Run `npm ci` for the site. Restart processors when idle and repeat `--check`. The database, published files, credential values and access policy need no changes. Scheduled cleanup still requires independent verification.

## 0.8.0 — 2027-01-01 — Operator maintenance (S30)

- When a scheduled run is missing, the trusted operator can [inspect the backlog](docs/DEPLOY.md#one-operator-pass-when-scheduled-cleanup-is-missing) and request one bounded cleanup pass. The optional `MAINTENANCE_TOKEN` is independent of processor access.
- Each deployment accepts at most one operator start per five minutes. A current scheduled heartbeat blocks manual starts. Any failed storage phase withholds a clean completion record.
- Manual runs leave both the processor indicator and scheduled heartbeat unchanged. Keep the scheduled cleanup check open until the host runs it. [Rehearsal](docs/plan/runs/2027-01-01-s30.md)
- Existing migrations through 0010 suffice. Omit the maintenance secret to keep the feature disabled.

## 0.7.1 — 2027-01-01 — Private deployment checks (S29)

- The processor identifies itself on API calls and streamed downloads. The hosted gateway now accepts the authenticated Python status check.
- Run `npm run smoke:private -- https://your-site` on an owner-private Sites installation. Check public launch separately with `smoke:prod`. Both commands fail when scheduled cleanup has no recent heartbeat.
- Operator checks reject incomplete queue responses, avoid echoing gateway error text and display only documented status fields. [Deployment evidence](docs/plan/runs/2027-01-01-s29.md)

## 0.7.0 — 2027-01-01 — Offline pilot review (S28)

- Declare ten scenes before processing and evaluate every first attempt, retry and reshoot. The [pilot worksheet](docs/plan/pilot-review.md) keeps missing measurements visible and computes costs only with sufficient evidence.
- Run `npm run --silent pilot:review -- --help` to start. Reports stay on the operator’s computer. Text, JSON and printable HTML summaries omit capture IDs, filenames and evaluator notes.
- This release adds local tooling. The site still requires migrations through 0010 and the S27-compatible Mac processor for registered photos. Actual lab acceptance, payment and repeat demand require independent evidence.

## 0.6.0 — 2027-01-01 — Registered photos and cameras (S27)

- Choose **Include registered photos and cameras** for a new photo capture. The owner can download a private COLMAP ZIP alongside the matching PLY and use the [offline reader](docs/plan/lab-pilot.md#check-a-downloaded-package). Camera poses are estimates. Metric scale and alignment to the PLY remain unverified.
- The report includes file checksums for that pair. Updated processors also report the selected video frame count when available. Video research exports remain out of scope.
- Fixed a race where a slow upload lookup could overwrite a different selection after changing captures.
- **Upgrade in order.** Apply `0010_registered_photos.sql`, deploy the API and Studio, then update the Mac processor to the matching source and pinned dependencies. Existing captures default to no package. Older processors continue taking ordinary jobs. Keep package-aware claim and cleanup code when rolling back. [Upgrade and rollback](docs/DEPLOY.md#roll-back-a-bad-deploy)

## 0.5.0 — 2027-01-01 — Owner capture reports (S26)

- Open a ready or failed capture to see measured alignment and elapsed time when available. **Download capture report** saves a private JSON record of the current attempt. Save it before a retry. See the [v1 contract](docs/specs/capture-pipeline.md#719-owner-capture-report-s26).
- Updated the development dependency lockfile. An override selects `ws` 8.23.4 where the Cloudflare tools pin 8.23.1. Fixed the deployment checklist to verify the owner dispatch table.
- No new migration or processor update. Apply through 0009 when upgrading an older site. This sandbox version leaves unrecorded frame counts null. It does not export source media or establish pilot acceptance.

## 0.4.0 — 2026-12-12 — sandbox engineering release

M6 software delivery through S25. This version prepares the product for sandbox testing; it does not claim a hosted production deployment, calibrated research exports or validated lab demand. Public-launch business facts and physical hardware checks remain tracked in [docs/LAUNCH.md](docs/LAUNCH.md).

### Added
- Fair starts between accounts, with submission order within each account, persistent turns and atomic claims (S24). Dedicated deployments per invited lab keep databases, storage and worker secrets separate. The UI discloses the trusted operator's access to uploaded inputs.
- Offline public-launch preflight, `npm run launch:check`, which flags draft legal copy and missing repository licence and lists outstanding evidence. Public gates can remain deferred for sandbox testing (S25).
- Lab-pilot PRD, acceptance criteria and deployment decision (ADR-0011). Owner reports and registered-camera exports are specified as future work.
- Production runbook, token-protected worker status, cron/processor heartbeat monitoring and smoke checks (S20).
- Draft legal pages, JPEG location metadata removal, generated third-party notices and takedown command (S19).

### Fixed
- Encoded sample-scene responses load correctly (S17); dependencies upgraded and production audit added to CI (S18c).
- Bounded media parsing, resource quotas, lease and upload races, sharing restrictions and CSP (S18a); worker URL/proxy handling, decoding limits and optional recovery retention (S18b).
- Public page metadata, accessibility, mobile layout and fullscreen, signed-out sessions, safe download filenames, viewer cleanup and processor setup documentation (S21–S23).
- Privacy copy now accurately describes default-off recovery and operator access.

### Deploy notes
Apply schema-only migration `0009_owner_dispatch` before starting this API. Existing leases continue. Rollback can leave the table in place. Queue fairness is by job starts, not GPU time; use an invited roster. Do not give the deployment-wide worker token to individual capture users. Before any real customer onboarding, complete the public gates in the launch runbook.

## 0.3.0 — 2026-12-07

M5 release readiness: every PRD gap that software alone can close. Not yet tested on hardware this machine lacks (a CUDA GPU, a VR headset).

### Added
- **Progressive LOD**: the worker uploads a coarse `result.lod.spz` (≤ 50,000 splats, SH 0, under 1 MB on the S4 scene) before the SPZ; the Studio, share page and embed show it first as "a first look", then swap in the full scene in the same WebGL context, keeping the camera (S12, R4.3, ADR-0007).
- **Retries reuse the alignment**: after a fresh alignment the worker saves a verified checkpoint of the sparse model; a retry of the same capture on the same backend and inputs skips COLMAP (about 6 minutes saved on the 64-photo set) and falls back to a full run on any mismatch (S13, R3.6).
- **Overlap-gap warning**: consecutive photos that do not appear to overlap are named before upload, with a suggestion to take a few in between; warn-only (S14, R1.6).
- **Camera EXIF in HEIC conversions**: make, model, focal length and capture time are copied into converted JPEGs so COLMAP keeps its focal prior; location is never copied (S14, R1.3).
- **Capture stats**: owner `GET /api/metrics` (success rate, time to ready, stage durations, alignment ratio, delivered size) against the PRD §5 targets, shown under My captures (S15, X2).
- **View in VR**: on browsers that support immersive VR, a button beside Fullscreen opens the scene in the headset through Spark's `SparkXr`, with controller movement (S16, R5.5).
- **Browser tests in CI**: a `browser` job runs the Playwright suite against hermetic fixtures (S16, X3).

### Changed
- Share routes use a Workers Rate Limiting binding (`SHARE_LIMITER`, 120 per minute per IP) when one is bound, and the per-isolate limiter otherwise (S15, ADR-0010).
- The share embed snippet allows `xr-spatial-tracking` (S16).
- The Playwright Studio test no longer rewrites `public/screenshot.jpeg`; `UPDATE_SCREENSHOT=1 npm run test:browser` does (S16).

### Database migrations
`0007_lod_tier` (`lod_key`, `lod_bytes`) and `0008_stage_checkpoints` (five `checkpoint_*` columns) are schema-only `ALTER TABLE … ADD` migrations. Workers older than 0.3.0 keep working: they upload no LOD or checkpoint.

### Deploy notes
- Declare the `SHARE_LIMITER` rate-limiting binding with a `namespace_id` unique in the account (README, Sharing). If the host does not support the binding, remove it; the per-isolate limiter takes over.
- Embeds copied before 0.3.0 lack `xr-spatial-tracking` and show no VR button until the snippet is copied again.

### Known limitations
- CUDA/Nerfstudio backend not validated end to end; checkpoint reuse on Nerfstudio is tested with mocks only; no Nerfstudio preview tier.
- M0 exit (10 real captures on both backends) and the PRD §5 targets are not yet measured; time to first preview is not recorded.
- View in VR has not been run on a headset; it is tested in Chromium with a stubbed session. A Quest system overlay ends the session, the scene shows at reconstruction scale, and there is no snap turn or teleport.
- The overlap-gap check is calibrated on one dataset. Training is not checkpointed (R3.6 reuses alignment only). A scene under 50,000 splats still gets a LOD.
- The ADR-0008 amendment and ADR-0007's LOD tier await owner acceptance.

## 0.2.0 — 2026-12-06

The M0–M4 delivery: a reliable capture-to-splat loop on two backends, faster viewing, easier capture, a quick preview and opt-in sharing.

### Added
- **Apple Silicon backend** (pycolmap + Brush) alongside Nerfstudio, with gravity alignment, keep-awake and alignment-ratio reporting (S0, S4, R3.3).
- **CI**: typecheck, lint, API/client tests, build and worker tests on every push (S3, X3).
- **SPZ delivery**: the worker exports SPZ next to the PLY (about 7× smaller); the viewer streams it with real byte progress and falls back to the PLY (S5, R4.3).
- **Concurrent, resumable uploads**: 4 photos at a time with retries; adaptive polling (S5, R2.2).
- **HEIC conversion and pre-upload checks**: in-browser HEIC → JPEG, blur, near-duplicate and too-few-usable warnings (S6, R1.3, R1.6).
- **Rename and delete** with a bounded R2 purge, cron completion and orphan sweep (S7, R5.3).
- **Share links and embeds**: hashed, revocable tokens at `/s/:token` and `/s/:token/embed`, SPZ only unless the owner allows the PLY (S8, R5.4).
- **Phone capture**: camera-app input and a guided in-page camera with shot counter and overlap ghost (S9, R1.4).
- **Video input**: one MP4/MOV via R2 multipart; the worker picks 100–200 sharp, distinct frames (S10, R1.5).
- **Quick preview** on the Mac backend behind `worker.py --preview fast`: a rough splat in about 2 minutes while the full result trains (S11, R3.7, ADR-0008 as amended).
- **Keyboard viewer**: arrow keys orbit, Shift+arrows pan, + / − zoom, Home resets; screen-reader labelling (R4.4).

### Changed
- Worker reliability: safe-point signal handling, process-group kills, per-attempt result keys and atomic publish, so a finished splat is never discarded (S1, S2, R3.6).
- API integrity and hot-path fixes; per-stage timestamps recorded on each capture (S2, X2).

### Database migrations
`0002`–`0006` are schema-only. **Drain the job queue before applying `0003`.**

### Deploy notes
- The gateway must allow anonymous access to `/s/*` only, strip `oai-authenticated-user-email` from every request, and forward `CF-Connecting-IP`.
- Keep R2's 7-day lifecycle rule for incomplete multipart uploads.
- Add a Workers Rate Limiting binding or WAF rule for share routes in production.

### Known limitations
- CUDA/Nerfstudio backend not validated end to end; no Nerfstudio preview tier.
- M0 exit (10 real captures on both backends) and the PRD §5 metric targets are not yet measured.
- Retries rerun every stage (R3.6); no level-of-detail tiers (R4.3); overlap between photos is not checked (R1.6); WebXR (R5.5) undecided.
- Phone capture checked in emulation only; keyboard viewer not tested with a real screen reader; Playwright browser tests run locally, not in CI.
- The ADR-0008 amendment (preview without model weights) awaits owner confirmation.

## 0.1.0

Initial prototype: photo upload, pull-based GPU worker with leases, Nerfstudio reconstruction and a PLY viewer.
