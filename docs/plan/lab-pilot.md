# Paid pilot for a spatial-intelligence lab

**Decision as of 2026-12-12.** Offer an invited lab a dedicated Spatial Camera deployment for evaluating static scenes it has permission to capture. The evaluator should be able to send a colleague into the field with a phone, inspect registration failures and open accepted captures in the lab’s existing 3D tools. No customer commitment, measured savings or completed production acceptance is recorded here.

The 0.4.0 sandbox milestone comes first. Use permitted test media, a disposable account and the integrated candidate to exercise the actual capture workflow. Record the revision, inputs, worker or test fixture used and resulting artifact. State which steps used fixtures. The operator details, commercial agreement and field evidence below apply when onboarding an external lab. [Release runbook](../LAUNCH.md)

## What to sell and what to learn

Propose one fixed-fee evaluation batch with a named research engineer, a budget owner, a trusted processor operator and a downstream tool. Agree the capture count, rights, accepted files, delivery window, cleanup date, support allowance and fee in writing before taking customer material. Quote from measured worker and staff time. Keep recurring hosting, any use for model training, and additional collection as explicit commercial decisions.

The lab supplies or authorizes the scenes. Spatial Camera returns the accepted scene files, a report for each attempted capture, and an explanation or recapture request for failures. Specify up front whether the evaluator needs a viewable splat or registered images and cameras. A pose-dependent pilot requires the import gate below. The same Studio continues to support everyday capture and optional sharing.

## Why test this offer

| Published evidence | Implication for this pilot |
|---|---|
| The DL3DV project distributes real-scene images with camera poses and describes a novel-view synthesis benchmark. [Project](https://dl3dv-10k.github.io/DL3DV-10K/) · [Authors’ benchmark data description](https://huggingface.co/datasets/DL3DV/DL3DV-Benchmark) | Ask a lab to name a scene it recently rejected, its rejection criteria and the import format it used. |
| The VGGT authors’ example stores images alongside a COLMAP sparse reconstruction. COLMAP documents its camera models and its world-to-camera image poses. [VGGT export](https://github.com/facebookresearch/vggt#exporting-to-colmap-format) · [COLMAP format](https://colmap.github.io/format.html) | Choose COLMAP as the first interchange fixture. Make image/pose correspondence verifiable on another machine. |
| Nerfstudio uses OpenGL/Blender camera axes, which differ from COLMAP’s axes. [Nerfstudio data conventions](https://docs.nerf.studio/quickstart/data_conventions.html) | Record the frame and matrix direction in the export. Test any later Nerfstudio adapter with known projections. |

These sources describe technical workflows. To establish demand, ask an evaluator to run the same scene through its current workflow, share the hands-on processing and recapture time, and propose an acceptance threshold. Record the reason if a lab declines, including whether it needs synchronized sensor data, ground-truth scale, more scenes, or simply has a lower-cost workflow. Commit to the next batch only when the evaluator identifies a budget and accepts the written scope.

## Delivery order

| Order | Deliverable | Acceptance |
|---|---|---|
| 1 | Dedicated deployment and trusted operator (S24), followed by M6 release checks (S25) | Each lab has separate gateway access, storage, database and processor secret. Contributors see who can process their inputs. Deployment checks cover isolation, owner access, fair starts and the gateway. A known hardware configuration processes a real authorized scene through that URL. [ADR-0011](../adr/0011-single-operator-lab-deployments.md) · [Deployment guide](../DEPLOY.md) |
| 2 | Owner capture report (S26) | Download the v1 JSON report from Studio and read it from the owner API. A ready photo capture, a failed capture, a video and a legacy PLY-only capture all satisfy the contract below. |
| 3 | Registered photo and camera export | Load an exported real scene on a clean machine with the evaluator’s pinned COLMAP reader. It can resolve every registered camera and image, verify their hashes and reproject observations into the supplied image coordinates. Record command, tool version and result. |
| 4 | Fixed evaluation batch on the declared hardware | Record the complete cohort including failures, the evaluator’s time on both workflows, cost per accepted capture, and a written accept/decline decision. |

### Owner capture report

Choose **My captures**, open a ready or failed capture, then choose **Download capture report**. The [owner API](../specs/capture-pipeline.md#719-owner-capture-report-s26) returns the same v1 JSON snapshot at `GET /api/captures/:id/report.json`. Save each attempt in its own folder before a retry. The next attempt replaces the timestamps and the download uses the same filename. The report omits the processor’s free-text message, so record the reason for a reshoot separately.

The report includes a schema version, capture ID, source kind, final status, declared photo count where applicable, stage timestamps in epoch milliseconds, worker-reported registration fraction, and sizes and owner download paths for published files. A failed result has no published output. A video capture has no uploaded-photo count. Unrecorded measurements, including the extracted frame count on existing video rows, stay null. Never derive a pose count by multiplying a ratio by the number of uploads. The checkpoint version describes a reusable alignment and cannot identify the complete software environment of the published attempt.

Tests must cover missing stage data, legacy outputs, retry and deletion, and denial to another signed-in owner and anonymous viewers. Only allowlisted fields leave the API. Exclude owner identities, object keys, worker paths, source filenames, share tokens and lease values. Downloads use private authenticated routes. [Owner API and publication rules](../specs/capture-pipeline.md)

### Registered photos and cameras

Start with consented photo sets and the Mac backend. Bundle the exact images corresponding to the exported COLMAP cameras with stable frame IDs, hashes, image dimensions, camera models and distortion parameters. Pair the undistorted pixels with the undistorted camera model if exporting that representation. For each submitted frame, record whether it registered. Associate the package with the winning attempt and its assets. Account for package storage in quotas, retry cleanup, capture deletion and backup retention. Keep the owner’s existing share link limited to its approved viewing assets.

Each pose is an estimate from structure-from-motion. In COLMAP, rotation and translation map world coordinates to camera coordinates, with camera axes right, down and forward. Translation uses reconstruction units with unknown metric scale. The Mac worker estimates an up direction from cameras when the geometry allows it. Its world origin and heading are local to the scene. Include the applied alignment method and make any conversion into the splat’s frame explicit. Unsupported dimensions include geographical position, independent pose accuracy, synchronized IMU/depth and cross-scene registration. [COLMAP image pose convention](https://colmap.github.io/format.html#images-txt) · [Mac backend](../../gpu-worker/mac_pipeline.py)

Verify on a fixture containing a rotated portrait, a landscape image and a frame that failed registration. Have the independent reader resolve each registered frame exactly once and reproduce the exported model’s pixel observations and residuals within the numerical tolerance documented for the fixture. File counts or an attractive viewer image alone cannot reveal an inverted pose. The retry checkpoint carries a sparse model and backend metadata but omits the associated image pixels. Video needs an explicit selected-frame-to-source timestamp map and permission to retain those frames after the source video is deleted. Defer a video research export until both are tested.

## Acceptance at the pilot site

| Gate | Evidence required |
|---|---|
| Permission to accept material | Named operator supplies legal and support contacts, actual storage/backup locations and retention, and confirms the distribution terms for the software and its components. The lab records capture permission, permitted processing and downstream uses, recipients and deletion date for each batch. Resolve the site’s legal placeholders before onboarding. Use a rights-cleared demonstration scene. The historical South Building run log records no stated redistribution licence. |
| Deployment | Run the production smoke checks and processor connection check, verify the gateway strips forged identity headers, exercise deletion and revocation with disposable data, and record the deployed revision, hardware, backend and outcome of one genuine end-to-end capture. Actual iOS and Android capture requires field checks before promising either device path. Each advertised backend needs its own evidence. |
| Data quality | Proposed internal qualification cohort of ten distinct authorized scenes on the offered backend, fixed before processing. Include easy and difficult scenes representative of the lab’s inputs. Record every first attempt, unfinished job, retry, registration fraction and evaluator rejection reason. Aim for ≥8/10 ready on the first attempt and median registration ≥90% among captures with a recorded ratio. Publish the ratio denominator and missing count. Agree separate downstream acceptance criteria with the lab before capture. |
| Interoperability | For each research export offered, a lab engineer imports one accepted scene outside Spatial Camera and records tool version, counts, image checks, pose test and any manual fixes. Claims about a different importer require a separate run. |
| Economics and decision | Log wall time, worker-occupied minutes including failed attempts, storage and operator/support minutes. Cost per accepted scene = attributable compute, storage and labor cost ÷ number of scenes the lab accepts. Report zero accepted as unquotable. Compare hands-on minutes against the lab’s baseline on the same inputs. Record whether it accepted the deliverables, paid, and commissioned another batch as separate outcomes. |

**Current evidence.** One documented Mac run reconstructed 64 photos locally in 21.9 minutes, with 64/64 registered in its alignment log. The same dataset underlies the preview and retry measurements. The owner API reports observed processing metrics. A diverse pilot cohort, field phone tests, production isolation, a comparable CUDA run, a research export import and buyer acceptance still need evidence. [Mac capture](runs/2026-11-22-s4-e2e.md) · [Preview](runs/2026-12-04-s11-preview.md) · [Retry](runs/2026-12-06-s13-reuse.md)
