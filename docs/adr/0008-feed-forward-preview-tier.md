# ADR-0008: Add a feed-forward preview tier before optimisation-based training

**Date**: 2026-11-16
**Status**: accepted (2026-11-22); amended 2026-12-04 (S11, see the end); amendment accepted for the sandbox under delegated authority, 2026-12-12
**Deciders**: project owner (accepted 2026-11-22)

## Context

COLMAP plus 7000-step training takes 10–60 minutes, and COLMAP alignment is the most common failure. Pose-free feed-forward models (e.g. the AnySplat family) predict both cameras and Gaussians in seconds on one GPU. Their quality is lower but often good enough to judge a capture.

## Decision

Add a `preview` stage after `queued`. The worker runs a feed-forward model on a subsample of frames and uploads `preview.spz`, which the UI shows labelled "Preview" (ADR-0005). It then runs the refine pipeline (ADR-0003). It may reuse the predicted poses when COLMAP fails, but only after a quality check.

## Alternatives Considered

### Faster training preset only (fewer steps, lower resolution)
- **Pros**: no new model.
- **Cons**: still needs COLMAP; still several minutes.
- **Why not**: worth doing as well, but it does not change the experience.

### Preview-only product
- **Pros**: cheap and fast.
- **Cons**: the quality limit is visible, especially on large scenes.
- **Why not**: users keeping a place expect a crisp result.

## Consequences

### Positive
- Time to first view drops from tens of minutes to about 1–2 minutes; bad captures are caught early.
- A possible fallback when COLMAP alignment fails.

### Negative
- A second model to pin, run and license-check; it needs a CUDA GPU with lots of memory.
- The state machine and UI gain a stage and a second result.

### Risks
- Model licences may restrict commercial use. Mitigation: check the licence before acceptance (PRD open question 2).

## Amendment (2026-12-04, S11): a licence-clean fast preview, not a feed-forward model

**Why.** The licence gate ([research report](../research/2026-11-22-preview-model-licences.md) §3.1) found no pose-free feed-forward 3DGS model whose weights, code and dependencies all allow commercial use. AnySplat, the best fit, is non-commercial. This amendment applies the report's recommendation (§3.4, item 1) on the owner's instruction to complete the implementation. **The owner should confirm it**, and can roll it back by leaving the worker flag off.

**What ships.**
- **State.** `previewing` sits between `queued` and `aligning`: `queued → previewing → aligning → training → exporting → ready`. A capture enters it only when the worker asked for a preview at claim (`{ "preview": true }`), so captures processed by other workers skip it and keep the old flow.
- **Preview.** The worker picks N evenly spaced photos, aligns them with pycolmap (BSD-3) at low resolution, trains Brush (Apache-2.0) for 1500 steps at SH degree 0 with at most 200k splats, converts to SPZ with our own encoder, and uploads `preview.spz` to a per-attempt key. No model weights are downloaded and no new licence is added.
- **Labelling.** The owner's Studio shows the preview labelled "Quick preview" while the capture is still processing (ADR-0005). The preview is never shared and never outlives the attempt: it is cleared at publish, on failure, on lease expiry and on resubmit.
- **Failure.** A failed preview is skipped and the full build continues. A lost lease during the preview fails the attempt, as in any other stage.
- **Flag.** The tier is behind `--preview fast` (default `off`) on the Brush (Apple Silicon) backend.

**What does not ship (gaps).**
- **No CUDA preview.** The Nerfstudio backend refuses `--preview`. A gsplat short run is future work and needs a CUDA host to validate.
- **No pose model.** MapAnything-apache and VGGT-1B-Commercial were not integrated, because neither has been validated on MPS or CUDA here. Adding one needs a further amendment that pins the exact model ID, adds a deny-list for non-commercial IDs and a `THIRD_PARTY_LICENSES` entry (report §3.2, item 4).
- **No pose seeding.** A failed full alignment is not rescued with preview poses. The pycolmap preview uses a subset of the same photos, so its poses cannot be better than the full alignment's.
- **AnySplat stays evaluation-only.** It is never bundled with the worker or wired to a flag.

**Consequence.** On the Mac the preview is bound by COLMAP time, not by a model's forward pass. It delays the full result by the preview's own run time (both share one machine). On a heavily loaded M1 Pro the preview took 85–115 s, so the PRD's under-2-minute target is met only narrowly on one test scene (South Building), and CUDA is untested ([S11 run log](../plan/runs/2026-12-04-s11-preview.md)).
