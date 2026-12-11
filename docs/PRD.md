# Spatial Camera — Product Requirements (DRAFT)

**Status**: draft, reconstructed from `README.md`, the code at commit `5d136af`, and the 2026-11-16 progress review. Items marked **[OPEN]** need a product owner decision.
**Last updated**: 2026-12-06

## 1. Problem

People want to keep a place or object "as it felt", not as a flat photo. Gaussian splatting can turn ordinary photos into an explorable 3D scene, but today it needs a CUDA machine, command-line tools, and expertise in capture technique. Most casual captures fail silently at camera alignment.

## 2. Target users

| Persona | Need | Priority |
|---|---|---|
| Memory keeper | Capture a room, a garden, or an heirloom and revisit it later | Primary (assumed from UI copy: "Places worth keeping") |
| Creator / hobbyist | Produce splats to share or embed | Secondary |
| Professional (real estate, heritage, e-commerce) | Repeatable quality, sharing, branding | Out of scope for v1 |

## 3. Product principles

1. **Honest progress.** Never fake stages, progress, or results. A capture is either really processing or clearly waiting. (Already enforced; see ADR-0005.)
2. **Private by default.** Captures are owner-scoped; sharing is always explicit and opt-in.
3. **Bring your own compute.** The web app never provisions paid GPUs automatically.
4. **Fail early, explain clearly.** Tell the user why a capture will fail, preferably before upload.

## 4. User journey and requirements

Status key: ✅ done · 🟡 partial · ❌ missing (as of 2026-12-07, after S0–S16; see [the delivery plan](plan/M0-M1-delivery.md))

### J1 Capture
| ID | Requirement | Status |
|---|---|---|
| R1.1 | Show capture guidance (move around, overlap, even light) | ✅ |
| R1.2 | Accept 12–200 JPG/PNG photos, ≤20 MB each, ≤1 GB total | ✅ |
| R1.3 | Accept HEIC (iPhone default) and convert automatically | ✅ in-browser JPEG conversion (S6, spec §8.1); camera make, model, capture time and focal length carried into the JPEG's EXIF (S14); location never copied |
| R1.4 | Capture directly from a phone camera | ✅ `capture` input plus a guided in-page camera with shot counter and overlap ghost (S9, spec §8.3); checked with iPhone/Pixel emulation, not on real devices |
| R1.5 | Accept video and select sharp, overlapping frames | ✅ S10: one MP4/MOV (≤ 1 GB, ≤ 10 min) via R2 multipart; the worker keeps the sharpest frame per window and drops near-duplicates, 100–200 frames (ADR-0009, spec §7.11). The video is deleted at publish unless kept |
| R1.6 | Warn about blurry or non-overlapping photos before upload | ✅ blur, near-duplicate and too-few-usable warnings (S6, spec §8.2); warn-only overlap-gap check between consecutive photos (S14), calibrated on one dataset |

### J2 Upload
| ID | Requirement | Status |
|---|---|---|
| R2.1 | Per-capture progress and resumable upload | ✅ |
| R2.2 | Concurrent uploads (target: 200 photos in < 2 min on 50 Mbps) | ✅ 4 photos at a time with retries (S5); video in 8 MiB parts, 3 at a time (S10). The 2-minute target is not measured on a real 50 Mbps link |

### J3 Reconstruct
| ID | Requirement | Status |
|---|---|---|
| R3.1 | Durable queue, atomic claim, lease, stale-job recovery | ✅ (edge cases: see spec §5) |
| R3.2 | CUDA backend (Nerfstudio splatfacto) | 🟡 not validated end to end |
| R3.3 | Apple Silicon backend (pycolmap + Brush) | ✅ end to end on an M1 Pro for photos (S4) and video (S10) |
| R3.4 | Report real stages: aligning → training → exporting | ✅ |
| R3.5 | Actionable failure messages; one-click retry | ✅ |
| R3.6 | Retries reuse completed stages and never discard a finished splat | ✅ a published splat is never discarded or overwritten (S1, S2: per-attempt keys, atomic publish, upload retry). Since S18b a splat whose upload fails after every retry is deleted with the job folder unless the worker runs with the debugging flag `--recovery-dir`, because nothing of a capture may stay on the worker after its job; the failed capture can be retried; a retry of the same frames on the same backend reuses the verified alignment checkpoint and skips COLMAP (S13, spec §7.14; about 6 min saved on the 64-photo set). Training is not checkpointed; Nerfstudio reuse tested with mocks only |
| R3.7 | Fast preview tier (feed-forward) before refined result (ADR-0008) | ✅ on the Mac backend behind `--preview fast` (S11; ADR-0008 amended to pycolmap + a short Brush run, no model weights). No Nerfstudio preview |

### J4 View
| ID | Requirement | Status |
|---|---|---|
| R4.1 | Orbit / pan / zoom / auto-rotate / reset / fullscreen | ✅ |
| R4.2 | View local PLY / SPZ / SPLAT / KSPLAT without upload | ✅ |
| R4.3 | Compressed (SPZ) and streamed LOD delivery with load progress | ✅ SPZ streamed with real byte progress, about 7× smaller than the PLY (S5); a coarse LOD (≤ 50k splats, SH 0) shows first, then the full scene swaps in (S12, ADR-0007, spec §7.13) |
| R4.4 | Keyboard navigation and screen-reader labelling | ✅ the scene canvas takes focus: arrow keys orbit, Shift+arrows pan, + / − zoom, Home resets; labelled controls and spoken load progress. Not tested with a real screen reader |

### J5 Keep and share
| ID | Requirement | Status |
|---|---|---|
| R5.1 | Library of own captures with status | ✅ |
| R5.2 | Download PLY | ✅ |
| R5.3 | Rename / delete capture; retention policy | ✅ S7: rename, delete with a bounded R2 purge, cron completion and orphan sweep; captures kept until deleted |
| R5.4 | Opt-in share link and embed | ✅ S8: hashed, revocable tokens, `/s/:token` and `/s/:token/embed`, SPZ only unless the owner allows the PLY |
| R5.5 | WebXR (headset) viewing | ✅ S16: **View in VR** through Spark's `SparkXr` in the Studio, share page and embed, shown only where `immersive-vr` is supported; controller fly-through (spec §7.15). Tested with a stubbed session in Chromium only, not on a headset |

### Cross-cutting
| ID | Requirement | Status |
|---|---|---|
| X1 | Owner-scoped auth via hosting gateway | ✅ |
| X2 | Stage timing and success metrics recorded per capture | ✅ per-stage timestamps and alignment ratio on each capture (S2, S4 follow-ups); owner metrics (`GET /api/metrics`: success rate, median alignment ratio, stage durations, delivered bytes) shown in the library (S15) |
| X3 | CI runs typecheck, lint, API and browser tests | ✅ CI runs typecheck, lint, the API/client tests, the worker tests and the build (S3), and the Playwright suite against hermetic fixtures in a `browser` job (S16) |

## 5. Success metrics (per-capture data recorded since S2; aggregated per owner by `GET /api/metrics` since S15, except time to first preview and cost)

| Metric | Definition | v1 target **[OPEN]** |
|---|---|---|
| Time to first view | Upload complete → first splats rendered | Preview < 2 min; refined < 20 min on a 24 GB GPU |
| Capture success rate | Captures reaching `ready` ÷ captures submitted | ≥ 80% |
| Alignment ratio | Registered ÷ submitted photos | Median ≥ 90% |
| Delivered size | Bytes the viewer downloads before first render | < 15 MB |
| Cost per capture | GPU-minutes × rate + storage | Measured, then budgeted |

## 6. Non-goals for v1

- Automatic GPU provisioning or billing.
- Editing, segmentation, or relighting of splats.
- Dynamic or time-varying scenes (one capture per visit).
- Public discovery feed.

## 7. Constraints

- Hosting: Cloudflare Workers + D1 + R2 (ADR-0002). Worker request bodies and memory are bounded.
- Reconstruction runs on a separate, user-operated machine (ADR-0001, ADR-0004).
- Limits today: 12–200 photos, 20 MB/photo, 1 GB/capture, 90 MB/result.

## 8. Release plan

| Milestone | Scope | Exit criterion |
|---|---|---|
| M0 Prove the loop | Fix spec §5 issues 1–3; commit Mac backend; CI | 10 real captures reach `ready` on both backends |
| M1 Fast to view | SPZ + LOD delivery (ADR-0007), concurrent uploads, adaptive polling, DB hot-path fixes | Delivered size and time-to-first-view targets met |
| M2 Easier capture | HEIC, camera capture, pre-upload checks, video input | Capture success rate ≥ 80% |
| M3 Instant preview | Feed-forward preview tier (ADR-0008) | Preview < 2 min |
| M4 Share | Delete/rename, share links, embeds | Opt-in sharing live |

## 9. Open questions (resolved 2026-11-22)

The owner accepted ADRs 0008–0010 on 2026-11-22. Q2 and Q4 follow from those ADRs. Q1 and Q3 adopt this PRD's working assumptions and can be overridden.

1. **Persona and mobile capture** (default, overridable): the memory keeper is the primary persona. Mobile capture (R1.4) and video (R1.5) are in v1 scope as part of M2.
2. **Preview tier**: yes (ADR-0008). Before shipping, the chosen model's licence must be checked and permit our use. A model that fails the check is not shipped.
3. **Retention** (default, overridable): source photos stay until the owner deletes the capture (R5.3). A source video is deleted once frames are extracted, unless the owner chooses to keep it (ADR-0009). As built (S10), it is deleted when the capture is published, and a failed capture keeps it for a retry (ADR-0009 implementation status).
4. **Sharing**: anonymous viewers via opt-in, revocable share tokens (ADR-0010). Source photos and the PLY are never served on share links unless the owner enables it.
