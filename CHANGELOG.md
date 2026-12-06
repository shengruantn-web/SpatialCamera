# Changelog

All notable changes to Spatial Camera. Requirement IDs (R…, X…) refer to [docs/PRD.md](docs/PRD.md); shipments (S0–S11) to [docs/plan/M0-M1-delivery.md](docs/plan/M0-M1-delivery.md).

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
