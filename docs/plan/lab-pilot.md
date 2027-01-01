# Paid pilot for a spatial-intelligence lab

**Decision as of 2026-12-12.** Offer an invited lab a dedicated Spatial Camera deployment for evaluating static scenes it has permission to capture. The evaluator should be able to send a colleague into the field with a phone, inspect registration failures and open accepted captures in the lab’s existing 3D tools. No customer commitment, measured savings or completed production acceptance is recorded here.

Exercise each release in a private sandbox first. Use permitted test media, a disposable account and the integrated candidate to exercise the actual capture workflow. Record the revision, inputs, worker or test fixture used and resulting artifact. State which steps used fixtures. The operator details, commercial agreement and field evidence below apply when onboarding an external lab. [Release runbook](../LAUNCH.md)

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
| 3 | Registered photo and camera export (S27) | Load an exported real scene on a clean machine with the evaluator’s pinned COLMAP reader. It can resolve every registered camera and image, verify their hashes and reproject observations into the supplied image coordinates. Record command, tool version and result. |
| 4 | [Fixed evaluation batch](pilot-review.md) on the declared hardware (S28) | Record the complete cohort including failures, the evaluator’s time on both workflows, cost per accepted capture, and a written accept/decline decision. |

### Owner capture report

Choose **My captures**, open a ready or failed capture, then choose **Download capture report**. The [owner API](../specs/capture-pipeline.md#719-owner-capture-report-s26) returns the same v1 JSON snapshot at `GET /api/captures/:id/report.json`. Save each attempt in its own folder before a retry. The next attempt replaces the timestamps and the download uses the same filename. The report omits the processor’s free-text message, so record the reason for a reshoot separately.

The report includes a schema version, capture ID, source kind, final status, declared photo count where applicable, stage timestamps in epoch milliseconds, worker-reported registration fraction, and sizes and owner download paths for published files. A failed result has no published output. A video capture has no uploaded-photo count. Unrecorded measurements, including the extracted frame count on existing video rows, stay null. Never derive a pose count by multiplying a ratio by the number of uploads. The checkpoint version describes a reusable alignment and cannot identify the complete software environment of the published attempt.

Tests must cover missing stage data, legacy outputs, retry and deletion, and denial to another signed-in owner and anonymous viewers. Only allowlisted fields leave the API. Exclude owner identities, object keys, worker paths, source filenames, share tokens and lease values. Downloads use private authenticated routes. [Owner API and publication rules](../specs/capture-pipeline.md)

### Registered photos and cameras

In Studio, add the photos and choose **Include registered photos and cameras** before creating the capture. Confirm permission to keep the additional copy. Changing the selection clears the option. Resuming the same upload keeps the original choice. The site waits for an updated Mac processor with Brush and pycolmap 3.13.0. A requested package over 90 MiB fails the attempt. Start a new, smaller capture in that case.

For a ready capture, save **Download COLMAP package**, **Download PLY** and **Download capture report** together in a private folder. The [v1 package](../specs/capture-pipeline.md#720-registered-photos-and-cameras-s27) pairs undistorted pixels with their undistorted cameras. Its manifest identifies every submitted frame, including any that failed to register. Original filenames and unregistered pixels are excluded. A share never grants access to the package. Deleting a capture cannot remove previously downloaded copies.

Each pose is an estimate from structure-from-motion. In COLMAP, rotation and translation map world coordinates to camera coordinates, with camera axes right, down and forward. Translation uses reconstruction units with unknown metric scale. The Mac worker estimates an up direction from cameras when the geometry allows it. Its world origin and heading are local to the scene. The manifest records the applied alignment method. The exporter applies no splat transform. Registration to the PLY has not been independently measured. Unsupported dimensions include geographical position, independent pose accuracy, synchronized IMU/depth and cross-scene registration. [COLMAP image pose convention](https://colmap.github.io/format.html#images-txt) · [Mac backend](../../gpu-worker/mac_pipeline.py)

### Check a downloaded package

Use a clean Python 3.12 environment and a trusted export. Run these commands from the repository root with the actual local names of your files. Keep the report obtained from the signed-in site separate from third-party files.

```sh
python3.12 -m venv .local/reader
.local/reader/bin/python -m pip install -r gpu-worker/requirements-mac.txt
.local/reader/bin/python scripts/verify-research.py /path/to/research.zip \
  --ply /path/to/result.ply --report /path/to/report.json
```

The [reader](../../scripts/verify-research.py) reads only local paths. With all three inputs, a successful JSON result includes `report_checked: true` and `ply_hash_checked: true`. Check the capture ID, registered and submitted frame counts, observation count, RMS and maximum pixel residuals. A nonzero exit means a check failed. Keep those files apart from accepted scenes until the cause is understood. The ZIP alone can be inspected without verifying the PLY or owner report.

The reader checks paths, sizes, hashes, image dimensions, camera and pose correspondence, and tracks. It projects observations using the manifest and compares those coordinates to pycolmap with an absolute tolerance of 0.0000001 pixels and relative tolerance of 0.000000000001. The reported residuals compare projections to **observed** pixels, which can differ because of measurement error. Agree a quality threshold with the evaluator before processing. Record the version, result and any changes required by the lab’s tool. [Local results](runs/2027-01-01-s27.md)

Video export is deferred until selected frames can be mapped to source timestamps and the lab authorizes retaining them after the source video is deleted.

### Prepare the evaluation batch

Use the [offline worksheet](pilot-review.md) to record the hardware, backend and ten anonymous scene codes before processing. Save a fresh report for every finished attempt, including failures. Record actual worker time, staff time and storage cost. Review the first-attempt results and the separate evaluator decisions with the lab. A rejected delivery stays in the history even when a reshoot is accepted.

## Acceptance at the pilot site

| Gate | Evidence required |
|---|---|
| Permission to accept material | Named operator supplies legal and support contacts, actual storage/backup locations and retention, and confirms the distribution terms for the software and its components. The lab records capture permission, permitted processing and downstream uses, recipients and deletion date for each batch. Resolve the site’s legal placeholders before onboarding. Use a rights-cleared demonstration scene. The historical South Building run log records no stated redistribution licence. |
| Deployment | Run the production smoke checks and processor connection check, verify the gateway strips forged identity headers, exercise deletion and revocation with disposable data, and record the deployed revision, hardware, backend and outcome of one genuine end-to-end capture. Actual iOS and Android capture requires field checks before promising either device path. Each advertised backend needs its own evidence. |
| Data quality | Proposed internal qualification cohort of ten distinct authorized scenes on the offered backend, fixed before processing. Include easy and difficult scenes representative of the lab’s inputs. Record every first attempt, unfinished job, retry, registration fraction and evaluator rejection reason. Aim for ≥8/10 ready on the first attempt and median registration ≥90% among captures with a recorded ratio. Publish the ratio denominator and missing count. Agree separate downstream acceptance criteria with the lab before capture. |
| Interoperability | For each research export offered, a lab engineer imports one accepted scene outside Spatial Camera and records tool version, counts, image checks, pose test and any manual fixes. Claims about a different importer require a separate run. |
| Economics and decision | Log wall time, worker-occupied minutes including failed attempts, storage and operator/support minutes. Cost per accepted scene = attributable compute, storage and labor cost ÷ number of scenes the lab accepts. Report zero accepted as unquotable. Compare hands-on minutes against the lab’s baseline on the same inputs. Record whether it accepted the deliverables, paid, and commissioned another batch as separate outcomes. |

**Current evidence.** One documented Mac run reconstructed 64 photos locally in 21.9 minutes, with 64/64 registered in its alignment log. The same dataset underlies the preview and retry measurements. The owner API reports observed processing metrics. A diverse pilot cohort, field phone tests, production isolation, a comparable CUDA run, an import by the evaluator and buyer acceptance still need evidence. [Mac capture](runs/2026-11-22-s4-e2e.md) · [Preview](runs/2026-12-04-s11-preview.md) · [Retry](runs/2026-12-06-s13-reuse.md)
