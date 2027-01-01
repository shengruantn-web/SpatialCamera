# Spatial Camera product requirements

**Working PRD · 2027-01-01.** The sandbox now targets the decision a researcher makes after reconstruction. Can they use this scene, diagnose a failure or request a reshoot? The first commercial milestone is an invitation-only evaluation for one spatial-intelligence lab. Buyer demand and paid acceptance still need direct evidence. The consumer capture and sharing experience remains part of the product. [Pilot plan and acceptance criteria](plan/lab-pilot.md)

## 1. Problem

Researchers evaluating 3D reconstruction need to decide whether to use a capture, repair their processing, or ask someone to reshoot. A viewable scene answers only part of that question. They also need to know which frames aligned, what coordinate system describes the cameras, and which assets their lab is permitted to use. Our hypothesis is that a small lab will pay to shorten the path from field capture to an independently readable evaluation set.

The same capture flow lets someone keep a place or object as an explorable scene. Contributors can shoot on a phone, see why a job is waiting or failed, and inspect its result without running reconstruction tools themselves.

## 2. Target users

| Persona | Need | Priority |
|---|---|---|
| Spatial-intelligence research engineer | Import a batch of captures, inspect failures and compare the results in an existing lab workflow | Primary evaluator for the paid pilot |
| Research lead or lab operator | Decide whether staff time saved and usable output justify paying for a dedicated deployment | Proposed buyer, to validate with the evaluator |
| Field contributor or memory keeper | Capture a static place or object on a phone and revisit it in the viewer | Primary Studio user |
| Creator / hobbyist | Produce splats to share or embed | Existing secondary audience |
| Professional (real estate, heritage, e-commerce) | Repeatable quality, sharing, branding | Out of scope for v1 |

## 3. Product principles

1. **Honest progress.** Never fake stages, progress, or results. A capture is either really processing or clearly waiting. (Already enforced; see ADR-0005.)
2. **Private by default.** Captures are owner-scoped; sharing is always explicit and opt-in.
3. **Bring your own compute.** The web app never provisions paid GPUs automatically.
4. **Fail early, explain clearly.** Tell the user why a capture will fail, preferably before upload.

## 4. User journey and requirements

✅ implemented · 🟡 partially evidenced · ❌ planned. These statuses describe software. Deployed and field acceptance have separate gates in the [delivery plan](plan/M0-M1-delivery.md) and [pilot plan](plan/lab-pilot.md).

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
| X4 | Bound resource use and support deployment, cleanup and incident handling | ✅ S17–S23 added input and storage limits, worker cleanup, owner quotas, cron/worker health, accessibility checks and runbooks. S29 separates owner-private and public gateway checks. An operator can verify processor access without taking a job and must see any missing scheduled heartbeat. [Hosted evidence](plan/runs/2027-01-01-s29.md) [Deployment guide](DEPLOY.md) |

An operator whose scheduled cleanup has stopped can [inspect and run one bounded pass](DEPLOY.md#one-operator-pass-when-scheduled-cleanup-is-missing) using a dedicated credential. The owner can rely on the same retention rules. Manual activity must never turn the scheduled health check green (S30, X4).

A trusted operator can check the processor connection using a private gateway file and an independent worker token. Service definitions contain the file path. Reconstruction tools receive neither secret through their environment. The worker reports certificate failures separately from gateway refusals. [S31 verification](plan/runs/2027-01-01-s31.md) · [X4 connection contract](specs/capture-pipeline.md#processor-configuration-s31)

### J6 Evaluate a capture in a research lab

| ID | Requirement | Evidence or next acceptance test |
|---|---|---|
| R6.1 | Tell contributors who operates the processor and which captures it can access | Dedicated deployment per lab, one trusted operator, and fair scheduling by job starts. Verify the named operator and separation of resources at deployment. [ADR-0011](adr/0011-single-operator-lab-deployments.md) |
| R6.2 | Download an owner-only record of a finished or failed capture | ✅ S26. Studio and the authenticated API provide a [v1 JSON report](specs/capture-pipeline.md#719-owner-capture-report-s26) with current-attempt times, registration fraction and available files. Save the report before retrying a failed attempt. |
| R6.3 | Open the registered images and estimated cameras in the evaluator’s tool | S27 provides a private [Mac photo export](specs/capture-pipeline.md#720-registered-photos-and-cameras-s27), hashes and a pinned reader. [Local import](plan/runs/2027-01-01-s27.md) passed. The evaluator must repeat the import in the agreed tool and assess the result. |
| R6.4 | Determine whether a second batch is worth buying | S28 provides an [offline comparison](specs/pilot-review.md) for a fixed ten-scene cohort, with measured costs per accepted scene and separate payment and reorder decisions. The lab must supply the actual evidence. |

## 5. Success metrics

These are engineering targets. Record the cohort, hardware, sample counts and failures alongside any result. The pilot adds downstream import success, hands-on time and cost per **accepted** scene. [Pilot measurement protocol](plan/lab-pilot.md)

| Metric | What we measure today | Target or missing measurement |
|---|---|---|
| Time to result | Median from queued to refined result stored. The browser’s first rendered frame needs separate instrumentation or observation. | Preview visible in < 2 min. Refined result stored in < 20 min on the reference 24 GB GPU, still unverified. |
| Capture success rate | Ready ÷ (ready + failed) in owner metrics. The fixed pilot batch also counts every submitted scene and identifies unfinished ones. | ≥ 80% |
| Alignment ratio | Worker-reported fraction of alignment input frames registered. For video the worker selects frames first. | Median ≥ 90% |
| Delivered size | Size of the full SPZ, or PLY where only that file exists. The browser may show a coarse LOD first. | Median full viewing file < 15 MiB. Measure first-render transfer separately. |
| Cost per capture | Operator records worker occupancy, compute and storage rates, and support time for the pilot batch. | Establish cost per accepted scene before quoting repeat work. |

## 6. Non-goals for v1

- Automatic GPU provisioning or billing.
- Editing, segmentation, or relighting of splats.
- Dynamic or time-varying scenes (one capture per visit).
- Public discovery feed.
- Survey-grade measurements, georeferenced poses and synchronized depth or IMU. The first lab pilot targets static monocular captures.

## 7. Constraints

- Hosting: Cloudflare Workers + D1 + R2 (ADR-0002). Worker request bodies and memory are bounded.
- Reconstruction runs on a separate, user-operated machine (ADR-0001, ADR-0004).
- Limits today: 12–200 photos, 20 MB/photo, 1 GB/capture, 90 MB/result.

## 8. Release plan and evidence

| Milestone | Scope | Exit evidence |
|---|---|---|
| M0 Prove the loop | Durable acquisition and reconstruction | A Mac photo capture reached `ready` locally in 21.9 min. The original target of ten real captures on both backends remains open. [Run log](plan/runs/2026-11-22-s4-e2e.md) |
| M1–M3 Fast viewing and easier capture | Compressed delivery, phone photos/video, preflight checks and Mac preview | One local scene demonstrates preview and size. Validate the metrics above on a declared cohort. [Preview run](plan/runs/2026-12-04-s11-preview.md) · [Size comparison](plan/runs/2026-11-22-s5-spz-size.md) |
| M4–M5 Share and maintain | Opt-in links, embeds, deletion, progress, retry checkpoints and metrics | Implemented. A retry of the same 64-photo dataset reused its alignment on Mac. [Reuse run](plan/runs/2026-12-06-s13-reuse.md) |
| M6 Release 0.4.0 in the sandbox | Operator, safety and quality work through S25 | Review the exact candidate, run the integrated checks and record a sandbox workflow with permitted test inputs. Real-world operator, legal and commercial facts are deferred to external onboarding. [Launch runbook](LAUNCH.md) |
| M7 Lab evaluation | Dedicated deployment, owner report, registered-image export and one measured batch | Evaluator independently imports a scene and signs off on agreed outputs. A repeat order is separate commercial evidence. [Pilot gates](plan/lab-pilot.md) |

## 9. Product decisions

The owner accepted ADRs 0008–0010 on 2026-11-22. The dedicated pilot deployment follows ADR-0011 and the current commercial objective.

1. **Audience.** The 2026-12-12 commercial objective prioritizes research-lab evaluation. Mobile capture (R1.4) and video (R1.5) serve field contributors and the existing consumer use case.
2. **Preview tier**: yes (ADR-0008). Before shipping, the chosen model's licence must be checked and permit our use. A model that fails the check is not shipped.
3. **Retention** (default, overridable): source photos stay until the owner deletes the capture (R5.3). A source video is deleted once frames are extracted, unless the owner chooses to keep it (ADR-0009). As built (S10), it is deleted when the capture is published, and a failed capture keeps it for a retry (ADR-0009 implementation status).
4. **Sharing.** An owner can enable PLY downloads on a revocable scene link. Source photos, video, capture reports and research packages stay outside the share surface. [ADR-0010](adr/0010-opt-in-share-links.md)
5. **Lab deployment.** Keep each pilot lab’s gateway audience, storage, database and worker secret separate. Supplier identity, support contacts, actual retention and the terms for using customer data need verified operator and customer input before accepting their material.
