# Spec: Capture state machine and worker protocol

**Status** S27 adds [registered photos and cameras](#720-registered-photos-and-cameras-s27). S26 adds the [owner report](#719-owner-capture-report-s26). This specification tracks behaviour from commit `5d136af` plus the Brush backend, updated for shipment S2 (API integrity + hot path: T2, T3, T6, T7 and the API half of T1), S5 (SPZ delivery, §7.6), S8 (share links and embeds, §7.9), S7 (rename, delete and retention, §7.10), S10 (video input, §7.11), S11 (fast preview, §7.12), S12 (progressive LOD, §7.13), S13 (retries reuse the alignment, §7.14), S14 (overlap gaps and EXIF, §8), S15 (owner metrics and the share rate-limit binding, §2 and §7.9), S16 (View in VR, §7.15), S18a (API hardening: photo and PLY checks, quotas and request bodies, share CSP, §7.2, §7.3, §7.9 and §7.16), S18b (GPU worker hardening: transport, cleanup and input caps, §3, §4 and §7.11) S19 (legal pages, gateway paths and takedown, §7.9; third-party notices, §8.1; location removal, §8.4), S21 (share page title, link previews, footer and error pages, §7.9) S20 (operator status, cron heartbeat and production smoke checks, §7.17) S22 (signed-out sessions and download names, §2) S22b (viewer teardown during a load, and hand cleanup that keeps a retry's files) and S23 (first-run copy, one product name, the version in the footer, a user-first README and `docs/WORKER.md`). §5 lists known defects; §6 lists the target changes; §7 describes storage and concurrency as implemented.
**Related**: PRD R1.5, R2–R3, R3.6, R3.7, ADR-0001, ADR-0003, ADR-0005, ADR-0007, ADR-0008, ADR-0009

## 1. Capture states

```
uploading ──submit──▶ queued ──claim──▶ aligning ──▶ training ──▶ exporting ──result──▶ ready
    ▲                   ▲                  │             │             │
    │                   └──── submit ──── failed ◀───────┴─────────────┘
    │                                      ▲   (worker reports failure, or no update for 10 min)
    └── (new capture)

uploading / queued / ready / failed ──owner DELETE──▶ deleting ──purge, then grace──▶ (rows removed)     [S7, §7.10]

queued ──claim { preview: true }──▶ previewing ──▶ aligning ──▶ …   (S11, only for a worker run with --preview fast; §7.12)
```

| State | Entered when | Left when |
|---|---|---|
| `uploading` | `POST /api/captures` creates manifest | All images uploaded and owner submits |
| `queued` | Owner submits (from `uploading` or `failed`) | A worker claims it in owner turn order, then by submission time (§7.18) |
| `previewing` (S11) | Worker claim with `{ "preview": true }` (§7.12) | `PATCH status` to `aligning`, `failed`, or lease expiry |
| `aligning` / `training` / `exporting` | Worker claim (without a preview) / `PATCH status` (forward by exactly one step, or same step as heartbeat). S13: a retry that reuses a saved alignment still enters `aligning` and leaves it the same way (§7.14) | Next stage, `failed`, or lease expiry |
| `ready` | Worker `PUT result` while `exporting` with a valid lease; the same conditional UPDATE sets `result_key` and, if the attempt stored an SPZ, `spz_bytes` | Terminal |
| `failed` | Worker reports `failed`, or `updated_at` older than 10 min in an active state (lease expiry, see §7.4) | Owner resubmits |
| `deleting` (S7) | Owner `DELETE` on a capture with no live lease (`uploading`, `queued`, `ready`, `failed`) | Its objects are purged by the same request or by the cron; the row stays as a tombstone for `PURGE_GRACE_MS` (1 h) and is removed by the cron after a final empty listing (§7.10). Hidden from the owner (404 everywhere), never claimed, resubmitted, renamed or uploaded to |

Each transition records its entry time in `queued_at`, `previewing_at` (S11), `aligning_at`, `training_at`, `exporting_at`, `ready_at` or `failed_at` (ms). A same-stage heartbeat does not move the timestamp. Resubmitting resets `previewing_at`…`failed_at` and `alignment_ratio`, so the columns always describe the current attempt (PRD X2). It keeps the capture's alignment checkpoint (S13, §7.14), which belongs to the capture, not to an attempt.

Invariants:
- I1. A capture in an active state has exactly one non-null `lease`; `uploading`, `queued`, `ready` and `failed` have none. (Before S2 a worker-reported `failed` kept its lease until resubmit; it is now cleared in the same UPDATE, and the stale-lease sweep clears any lease left on a `failed` row by older code, §7.4.)
- I2. A capture is never `queued` unless every manifest image has `uploaded=1`. Submit enforces this in a single conditional UPDATE.
- I3. `ready` implies `result_bytes > 0` and the object at `result_key` exists in R2 (rows finished before S2 have a NULL `result_key`, which is read as the legacy key `{id}/result.ply`; no migration backfills it). A non-null `spz_bytes` implies the SPZ beside `result_key` exists, from the same attempt (§7.6).
- I4. Progress shown to the user is derived only from these states (ADR-0005).
- I5. From submit onwards, the image objects a capture references (`images.object_key`) never change (§7.2).
- I6. The published result object is written only by the attempt that published it; a stale or losing attempt can never overwrite it (§7.3).
- I7. (S7) No write stored after the flip to `deleting` is ever committed, and every object under `{id}/` is eventually deleted. The `captures` row is removed only after a listing of `{id}/` that started more than `PURGE_GRACE_MS` after the flip came back empty, and a request admitted before the flip stops writing at `REQUEST_DEADLINE_MS`; that is the fast path. R2 does not bound when a put already under way completes, so an object can still land after the row is gone; the cron's orphan sweep deletes objects older than `ORPHAN_MIN_AGE_MS` under any `{id}/` with no row, within about that age plus the time its random start takes to cover the bucket (§7.10).
- I8. (S13) A capture has at most one recorded alignment checkpoint. Only an attempt that ran its own alignment records one, under its live lease, while `training` or `exporting`. A worker reuses it only when the backend, the pipeline version tag and the digest of the attempt's own input frames all match, and when the archive passes every check in §7.14. I5 makes the inputs fixed from submit, so a checkpoint never describes photos other than the capture's; for a video the digest covers the extracted frames, which must match byte for byte.

## 2. Owner API (browser)

All routes require the `oai-authenticated-user-email` header (or `LOCAL_DEV` on localhost). Mutations reject cross-origin requests.

S22: without an identity the API answers 401 JSON. The sign-in gateway in front of it may instead redirect or serve its sign-in page. The Studio fetches with `redirect: "manual"` and reads all three as signed out (`isSignedOut`). It then shows "You’re signed out" with a **Sign in** link, a full page load of `/` that the gateway's sign-in handles. It stops polling fast and checks again only at the idle interval.

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/health` | `{ storage, processor }`; processor = worker seen in last 90 s |
| GET | `/api/captures` | Owner's latest 100 captures |
| POST | `/api/captures` | Create manifest `{ name, images[{name,bytes,mime}] }` → `{ id, images[{id,…}] }`. S10: or one video, `{ name, source: "video", keep_video?, video: {name,bytes,mime} }` → `{ id, video: { part_bytes, parts } }` (§7.11). S18a: 409 when the owner already has 10 captures uploading, queued or processing, or when the declared bytes would take what they store past 20 GB (§7.16) |
| GET | `/api/captures/:id` | Capture + image upload flags. The capture includes `uploaded_count` (the stored counter while `uploading`; `image_count` in every later state, which I2 and I5 make exact), the stage timestamps (`queued_at` … `failed_at`, ms or null), `alignment_ratio` (0–1 or null), `result_bytes` (the PLY) and `spz_bytes` (the SPZ, or null when the result is PLY-only). Never includes `lease`, `result_key` or object keys. S10 adds `source_kind` (`photos`\|`video`), `video_bytes`, `video_uploaded`, `keep_video` and `video_stored`, which is 1 while the source video exists. `video_stored` is derived, so the key never leaves the server. S11 adds `previewing_at` and `preview_bytes` (null unless a preview can be loaded now). S12 adds `lod_bytes`, the coarse LOD's size, null unless `ready` with one (§7.13) |
| PUT | `/api/captures/:id/images/:imageId` | Upload bytes; must match the manifest size and be a whole JPEG or PNG of the declared type, at most 50 MP (S18a, §7.2), else 400. Only while `uploading`; a PUT that loses a race with submit returns 409 and changes nothing, and of two concurrent PUTs of one photo exactly one object is kept (§7.2) |
| POST | `/api/captures/:id/submit` | `uploading`/`failed` → `queued`. A video capture needs a completed video upload (§7.11). S18a: resubmitting a `failed` capture is 409 while the owner already has 10 captures uploading, queued or processing (§7.16) |
| POST | `/api/captures/:id/video/upload` | S10: start (or restart) the video's R2 multipart upload → 201 `{ upload, part_bytes, parts }`. Only while `uploading` and before an upload has completed. A restart aborts the upload it replaces |
| PUT | `/api/captures/:id/video/parts/:n?upload=` | S10: part `n` (1…`parts`), exactly `part_bytes` long (the last part is the remainder) → `{ part_number, etag }`. Part 1 must start with an MP4/MOV box. 409 if `upload` is not the row's current upload |
| POST | `/api/captures/:id/video/complete?upload=` | S10: `{ parts: [{ part_number, etag }] }` for every part, in order → `{ ok }`. Commits the video (I5). A retry after success returns 200 |
| DELETE | `/api/captures/:id/video/upload?upload=` | S10: abort the current upload → `{ ok }` |
| GET | `/api/captures/:id/video[?download]` | S10: the stored video, for its owner only. 404 once it has been deleted (§7.11) |
| GET | `/api/captures/:id/scene?v=<ready_at>` | What the viewer loads when `ready`: the SPZ if the attempt published one, otherwise the PLY. `X-Splat-Format: spz\|ply`. S18a: always `private, no-cache` with the object's ETag; a matching `If-None-Match` gets a bodiless 304 after the owner check (§7.6). `v` only keeps each result's URL distinct. S12: `&lod=0` serves the coarse LOD published with the scene instead (SPZ, same caching), 404 when the attempt sent none; any other `lod` is 400 (§7.13) |
| GET | `/api/captures/:id/result.ply[?download]` | The PLY archive (full precision) when `ready`, read from `result_key`; `?download` adds `Content-Disposition: attachment`, named after the capture (S22) |
| GET | `/api/captures/:id/report.json` | Owner-only current-attempt JSON attachment for ready or failed captures (§7.19). Other visible states return 409. |
| GET | `/api/captures/:id/preview?v=` | S11: the attempt's fast preview (SPZ, `X-Splat-Format: spz`) while the capture is `previewing`…`exporting` and the worker stored one; otherwise 404. Always `private, no-store`. `preview_bytes` on the capture says whether it exists (§7.12) |
| PATCH | `/api/captures/:id` | (S7) Rename: `{ name }`, trimmed, 1–80 characters (the create rule, `validateName`), else 400 → `{ capture }`. Any state but `deleting`; `updated_at` is not changed (it is the lease clock) |
| DELETE | `/api/captures/:id` | (S7) Delete the capture, its photos and its results (§7.10). 409 while `aligning`/`training`/`exporting` hold a live lease; 200 `{ deleted: true }` once every object is gone (the hidden tombstone row stays until the grace window ends); 202 `{ deleted: true, pending: true }` when the cron finishes a large capture (it is already hidden) |
| GET | `/api/captures/:id/shares` | S8: the capture's share links, newest first (at most 100): `{ id, created_at, revoked_at, views, allow_download }`. Never a token or its hash (§7.9) |
| POST | `/api/captures/:id/shares` | S8: create a link `{ allow_download?: boolean }` → 201 `{ share, token, path }`. The only response that ever contains the token. 409 unless `ready`, or when the capture already has 20 active links. S18a: a body over 4 KB is 400, refused as it streams |
| PATCH | `/api/captures/:id/shares/:shareId` | S8: `{ allow_download: boolean }` → `{ share }`; 409 if the link is revoked. S18a: a body over 4 KB is 400, refused as it streams |
| POST | `/api/captures/:id/shares/:shareId/revoke` | S8: revoke → `{ share }`. Idempotent; the first `revoked_at` is kept |
| GET | `/api/metrics[?days=N]` | S15: the owner's capture metrics against the PRD §5 targets (below). `days` is a whole number 1–365 (else 400); without it, all time. Always `no-store`; any other method is 405 |

S15 capture metrics (PRD X2, `lib/metrics.ts`). The route reads the owner's latest 1000 captures (`created_at` inside the window, `deleting` excluded) and computes every figure from that one sample. `truncated` is true when there were more. The response has `captures`, `status_counts` (each visible status, zeros included) and these metrics:

- `success_rate`: ready ÷ (ready + failed). Captures still uploading, queued or processing are not counted. Target ≥ 80%.
- `time_to_refined_ms`: `queued_at` → `ready_at` for ready captures, so it excludes browser download and rendering. Target < 20 min (on the 24 GB GPU the PRD assumes).
- `aligning_ms` (`aligning_at` → `training_at`) and `training_ms` (`training_at` → `exporting_at`): any capture that got past the stage. The PRD sets no target, so the verdict is `no_target`.
- `alignment_ratio`: the GPU worker's registered ÷ submitted photos, for every capture that reported one (failed ones included). Target ≥ 90%.
- `delivered_bytes`: what the viewer loads for a ready capture, `spz_bytes` or else `result_bytes`. Target < 15 MB (1024² bytes).

Each distribution has `samples`, `median` and `p90` (linear interpolation), and each metric has its `target`, a `definition` and a `verdict`. The verdict judges the median (or the rate): `met`, `not_met`, or `insufficient_data` below 5 samples. A span is skipped when either timestamp is missing or the end precedes the start. Stage timestamps belong to the current attempt (§1), so a resubmitted capture counts once, with its latest attempt; a deleted capture no longer counts. Time to a first preview is not reported: no column records when a preview became available (`previewing_at` is when the worker claimed the job, §7.12).

S8 public share routes (ADR-0010, §7.9). These carry no gateway identity: the token in the path is the only credential. A revoked, unknown or malformed token, or a capture that is not `ready`, gets the same 404 on every route. Only `GET` and `HEAD`; rate-limited per client IP.

| Method | Route | Purpose |
|---|---|---|
| GET | `/s/:token` | Read-only viewer page. Counts a view. Cannot be framed |
| GET | `/s/:token/embed` | The viewer alone, for an `<iframe>` on any site. Counts a view |
| GET | `/s/:token/info` | `{ name, format, scene_bytes, lod_bytes, download, download_bytes }` for those pages (S12: `lod_bytes` is null without a coarse LOD). S18a: `format`, `scene_bytes` and `lod_bytes` are null when the link has no scene to show (a PLY-only capture on a link without the download) |
| GET | `/s/:token/scene` | The SPZ, or the PLY only when the capture has no SPZ **and** the link allows the download (S18a); otherwise 404. `X-Splat-Format: spz\|ply`; `private, no-cache` + ETag. S12: `?lod=0` serves the coarse LOD (SPZ, same caching); 404 when there is none, when the link has no scene (S18a), or for any other `lod` (§7.13) |
| GET | `/s/:token/download` | The PLY as an attachment named after the capture (S22), only when the owner allowed downloads on this link; otherwise 404 |

## 3. Worker API

All routes require `Authorization: Bearer <WORKER_TOKEN>` (≥ 32 chars, compared via SHA-256 digests). After claim, every call sends `X-Job-Lease`.

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/worker/status` | S20: operator status, counts and ages only, no lease (§7.17). The one worker route that records no `'gpu'` heartbeat |
| POST | `/api/worker/claim` | Atomically claim the least recently served queued owner, FIFO by submission within that owner (§7.18), from `queued` → `{ job: { id, status, image_count, source_kind, lease, images[], video? } \| null }`. S10: a video job has `images: []` and `video: { bytes, mime }`. S11: a body of `{ "preview": true }` claims into `previewing` instead of `aligning`; any other body (or none) keeps the old behaviour. S13: every job carries `checkpoint: { backend, version, inputs, bytes }` when the capture has a saved alignment, else `checkpoint: null` (never the R2 key; §7.14). S18a: the body is read under a 4 KB cap as it streams; past it the claim answers 413 `File is too large.` and claims nothing |
| GET | `/api/worker/:id/video` | S10: download the source video (lease holder only) |
| GET | `/api/worker/:id/checkpoint` | S13: download the capture's alignment checkpoint (lease holder, any active state); 404 when there is none (§7.14) |
| PUT | `/api/worker/:id/checkpoint` | S13: record an alignment checkpoint, a gzip tar of 1 B–64 MB, described by `X-Checkpoint-Backend` (`brush`\|`nerfstudio`), `X-Checkpoint-Version` (`[A-Za-z0-9._@+-]{1,64}`) and `X-Checkpoint-Inputs` (64 lowercase hex), else 400. Only while `training` or `exporting` under a live lease, else 409. A repeat replaces the previous checkpoint and deletes it (§7.14) |
| GET | `/api/worker/:id/images/:imageId` | Download a source photo |
| PATCH | `/api/worker/:id/status` | `{ status, error?, metrics? }` — heartbeat (same stage), advance one stage, or `failed`. Optional `metrics: { alignment_ratio }` (number 0–1, else 400; unknown keys ignored; a missing value keeps the stored one) |
| PUT | `/api/worker/:id/preview.spz` | S11: the attempt's fast preview, an SPZ (`Content-Length` 1 B–48 MB, fully validated like `result.spz`). Only while `previewing` under a live lease, else 409; a repeat replaces the previous preview (§7.12) |
| PUT | `/api/worker/:id/result.spz` | Optional, before `result`: SPZ, `Content-Length` 1 B–48 MB, stored under its own key in the attempt's folder and recorded on the row, but **not** published. Same lease, freshness and 409 rules as `result`; a repeat after `ready` returns 200 and changes nothing; 400 for a body that is not a complete, valid SPZ (§7.6) |
| PUT | `/api/worker/:id/result.lod.spz` | S12, optional, before `result`: the coarse LOD, an SPZ of at most 50,000 splats, `Content-Length` 1 B–8 MB, fully validated, stored under its own key in the attempt's folder and recorded on the row but **not** published. Same lease, `exporting`, freshness, 409 and idempotency rules as `result.spz`; a repeat replaces the attempt's previous LOD (§7.13) |
| PUT | `/api/worker/:id/result` | Gaussian PLY, `Content-Length` 1 B–90 MB, streamed to R2. S18a: binary little-endian, the 14 Gaussian properties as floats, and exactly as long as its header implies, else 400 (§7.3); completes the job and publishes the attempt's SPZ and (S12) LOD, if stored, in the same UPDATE. Idempotent: a repeat from the lease that already made the capture `ready` returns 200 and changes nothing (its upload is deleted); any other lease gets 409 |

Any job request whose lease is stale (`updated_at` older than 10 min) expires the capture and gets 409. Freshness is checked again when the write lands, not only when the request starts: the status PATCH and the result publication both carry `updated_at >= now - 10 min` in their conditional UPDATE, with `now` taken after the body has been read (§7.3). A worker that stops heartbeating while it uploads therefore loses the job (D1 / T1 worker side), even if no sweep has run yet.

`updated_at` only moves forward (`updated_at = MAX(updated_at, ?)`), so a delayed heartbeat cannot make a live job look older than it is and get it swept.

Worker behaviour: heartbeat every 25 s, kept running through the result upload; stage timeout 2 h; poll every 10 s when idle; abort the stage after 5 consecutive heartbeat failures or any 401/403/409. Since S1:

- Each stage runs in its own session/process group (`start_new_session=True`); stop, timeout or worker exit terminates the whole group (`os.killpg` SIGTERM, then SIGKILL after 10 s), so COLMAP/Brush grandchildren cannot survive. SIGTERM/SIGHUP are deferred while a stage's group is live and raised only at safe points (poll sleep, or after the group is reaped), so a signal can't orphan a stage or deadlock `Popen`'s wait lock.
- On macOS, a separate `caffeinate -i -w <worker pid>` child prevents idle sleep from claim processing through upload and cleanup. It is terminated and reaped on completion, failure, stop, lease loss or timeout; spawn/cleanup defer signals at unsafe points. Missing caffeinate logs once per worker and does not fail jobs. The child is outside stage process groups, and `-w` also releases its assertion if the worker dies.
- On the aligning → training PATCH, both backends send `metrics: { alignment_ratio: registered / input_count }`. Brush reads the selected reconstruction’s `registered` count from `alignment.json`; Nerfstudio counts registered `frames` in `transforms.json` from `ns-process-data`. The denominator is all downloaded input images, including any Brush skips as unreadable. Later heartbeats omit metrics, retaining the stored ratio (§7.5).
- The PLY is validated in full before upload: header, vertex count × stride equals the payload length, and finite x/y/z.
- The result upload is streamed and retried with backoff (5, 15, 45, 120 s) on network errors, 429 and 5xx (the server returns 503 for transient failures). A 2xx PUT wins over a concurrent heartbeat 409. If an attempt's outcome is unknown (timeout mid-response), one confirming PUT is sent; the server's idempotent finalisation makes that safe.
- Since S5, after validation the worker converts the PLY to SPZ (`gpu-worker/spz.py`, numpy) and uploads it to `result.spz` (same backoff, but only the first two retries, since the PLY alone is still a complete delivery), then uploads the PLY to `result`. SPZ is best effort: a conversion error (including missing numpy), an SPZ over 48 MB, or any SPZ upload failure other than a lost lease (e.g. 404 from a server that predates SPZ, or a 400 rejection) is logged and the job delivers the PLY alone. Workers that predate S5 never call `result.spz` and keep working unchanged.
- Since S12, once the SPZ is converted the worker also makes a coarse LOD from the same PLY (`convert_lod`, §7.13) and uploads it to `result.lod.spz` first, then the SPZ, then the PLY. The LOD is best effort in the same way: a conversion error, or any upload failure other than a lost lease (including 404 from a server that predates S12), is logged and the job carries on. It does not depend on the SPZ: a PLY-only delivery still gets a LOD, which is shown while the larger PLY downloads.
- Since S13, a retry of a capture reuses a saved alignment when the claim offers one for the same backend, version and input frames: the worker downloads and verifies it, skips COLMAP, still reports `aligning` and still sends `alignment_ratio`. After a fresh alignment it uploads a checkpoint right after the PATCH to `training`. Both are best effort: any mismatch, a corrupt archive or a failed step means a full alignment, and a failed upload is logged. Only a lost lease (401/403/409) fails the attempt (§7.14).
- If the upload finally fails, the job fails and the temp dir, PLY included, is removed. Since S18b (F9) the recovery folder is a debugging opt-in with no default: only with `--recovery-dir DIR` is the validated PLY moved there (folder `0700`, file `0600`) and its path logged. Nothing is kept after a lost lease (401/403/409), because a 409 can mean the owner deleted the capture. That includes a lease lost only at the final `failed` report: the recovered copy is then deleted. Copies past the newest 10 or older than 7 days are removed before every claim, so an idle worker expires them too, and after each recovery.
- S18b (F9): every job folder is `<system temp>/spatial-capture-<random>`, and it is removed in a `finally` on success, failure, lost lease, timeout, SIGTERM/SIGHUP and Ctrl-C. For its whole life the job holds an exclusive `flock` on `job.lock` inside the folder (locked under a staging name, then renamed, so it never appears unlocked). At start-up the worker removes any `spatial-capture-*` folder whose `job.lock` it can lock without waiting, which covers SIGKILL and power loss: the kernel drops a dead process's lock. A PID would not do, because workers in other containers have their own PID namespaces. Folders whose lock is held, folders without a `job.lock`, and symlinks are left alone.
- S18b (F10): `--url` must be `https://`, except for `localhost`, `127.0.0.1` and `::1`, or the worker exits at start-up with a message. The HTTP client never follows a redirect: a 3xx fails the request, so the `Authorization: Bearer` header goes only to the configured host. It ignores `http_proxy`, because a proxy receives a plain-http request whole, token included. It still honours `https_proxy`: that is a `CONNECT` tunnel, whose request carries neither the token nor the lease.

## 4. Reconstruction backends

| Backend | Align | Train | Export |
|---|---|---|---|
| `nerfstudio` (CUDA) | photos over 50 MP deleted from their header before any decode (S18b, F3); `ns-process-data images` (COLMAP); require ≥ max(8, 60%) frames registered | `ns-train splatfacto`, 7000 iterations | `ns-export gaussian-splat` |
| `brush` (Apple Silicon) | `mac_pipeline.py`: photos over 50 MP skipped from their header before any decode (S18b, F3), EXIF orientation applied, pycolmap CPU SIFT (8192 features, all cores), exhaustive matching ≤ 100 photos else sequential with exhaustive fallback (≤ 300 photos), incremental mapping, same 60% rule, gravity alignment to +Z, undistort | `brush_app`, 7000 steps, ≤ 300k splats, SH degree 2 | Brush exports PLY at final step |

S18b (F3): the 50 MP limit matches the client's `MAX_DECODE_PIXELS` (§8). `mac_pipeline.py` sets Pillow's `MAX_IMAGE_PIXELS` to it and treats Pillow's decompression-bomb warning as an error, so an oversize photo is refused from its header and never reaches pycolmap or Brush. A skipped photo still counts in the `alignment_ratio` denominator, like an unreadable one. When no photo is usable, the stage writes `failure.json` and the job fails with "None of the uploaded files is a readable photo of at most 50 megapixels." `ns-process-data` decodes every photo whole, so for the Nerfstudio backend the worker applies the same rule (`mac_pipeline.drop_oversized_photos`) before the frames are final: oversize photos are deleted, and if none remain the job fails with the same message. Unreadable files are left for `ns-process-data` to report.

Alignment reuse (S13, §7.14). With a verified checkpoint, the align step shrinks:
- **Brush.** `mac_pipeline.py photos dataset --reuse <checkpoint>` applies EXIF orientation as usual, checks the saved model against the photos and undistorts from it. Feature extraction, matching, mapping and gravity alignment are skipped, because the saved model is already gravity-aligned. A fresh run records the selected model's path in `alignment.json` (`model`, e.g. `sparse/0`); that directory is what the worker checkpoints.
- **Nerfstudio.** `ns-process-data images --skip-colmap` over the restored `colmap/sparse/0`; the `transforms.json` it writes must equal the saved one.
- **Version tags.** Brush uses `mac-colmap-1@<max resolution>+pycolmap<version>`. Nerfstudio uses `ns-process-data-1+ns<version>`. A worker that cannot read its aligner's version neither saves nor reuses checkpoints.

Mac backend notes (S4; measured in `docs/plan/runs/2026-11-22-mac-dryrun.md` and `2026-11-22-s4-e2e.md`):

- **Frames.** Brush writes the PLY in the COLMAP world frame unchanged. COLMAP's frame is arbitrary (usually the first camera's: up = −Y), but the viewer rotates server results by −π/2 about X, which assumes Nerfstudio's Z-up. `mac_pipeline.py` therefore rotates the sparse model before undistortion so world up is +Z (D7). The rows of `cam_from_world` are the camera's right, down and forward axes. Methods, in order: (1) `camera-right`: photos are held without roll, so each camera's right axis is horizontal whatever its pitch; up is the smallest singular vector of the stacked right axes, signed to agree with the mean camera up. It needs the right axes to span a plane (cameras facing more than one way) and to lie close to it (thinnest singular value < 30% of the middle one, i.e. consistent rolls). (2) `camera-up`: the normalised mean camera up, if |mean| ≥ 0.5. This is biased by the mean pitch on paths that are not a closed orbit (about 20° for a half arc pitched 30° down), so it is only the fallback for sets where every camera faces the same way. (3) `centre-plane`: the normal of the plane through the camera centres, signed by the mean up (rolls disagree, e.g. mixed sideways shots). Otherwise the model is left unrotated and the alignment log warns. The method and tilt are recorded in `alignment.json`. On the South Building set (a near-full orbit looking up about 16°) `camera-right` and the earlier mean-up estimate differ by 1.9°.
- **EXIF orientation.** COLMAP ignores the orientation tag. Photos with orientation ≠ 1 are re-encoded upright (JPEG q95, source chroma subsampling kept) with the tag removed and other EXIF kept for the focal-length prior (including FocalLengthIn35mmFilm); upright photos are hard-linked unchanged. `images/` is cleared first. Files Pillow cannot open are skipped with a warning and counted in `alignment.json` (`skipped`). Because COLMAP groups images into cameras by image size and EXIF focal length, a mixed portrait/landscape set now produces two COLMAP cameras (expected; not yet exercised end to end with Brush).
- **Matching.** Exhaustive matching is O(n²). Up to 100 photos it is used directly (64 photos: 156 s at 8 threads). Above that, sequential matching (overlap 20, quadratic) runs in upload order, with an exhaustive retry if fewer than 90% of photos register. The retry maps into `sparse-exhaustive/`, and whichever model registered more photos is kept (`alignment.json`: `matcher`, `retry_registered`). Above 300 photos the retry is skipped, because quadratic matching would outlast the job. Threads default to `os.cpu_count()`; override with `SPATIAL_COLMAP_THREADS`.
- **Working directory.** Brush runs with `cwd` set to the job’s absolute temporary directory. Dataset and export paths are absolute; its Burn autotune cache (`<cwd>/target/`) is removed with the job, rather than written under the worker’s launch directory.
- **Signal isolation.** The Brush startup check uses `importlib.util.find_spec("pycolmap")` without importing the module, which installs its own SIGTERM handler. `mac_pipeline.py` runs in a stage subprocess and imports pycolmap lazily inside stage functions; the worker process retains its own handlers.
- **Setup.** `setup_mac.py` checks an existing `brush_app` against the pinned sha256 and reinstalls on mismatch, and always sets `.dev.vars` to mode 0600. A new token is written to a 0600 temp file in the same directory and moved into place with `os.replace`, so an existing 0644 file never holds it. The Brush archive is deleted on every path (including an interrupted download), and the extracted files are removed if `brush_app` fails its checksum.
- **Sleep.** macOS idle sleep suspends the worker and its heartbeat. A sleep longer than `LEASE_TTL_MS` (10 min) expires the lease. The S4 e2e first attempt failed this way after 17 min asleep mid-training. The worker now holds a per-job caffeinate idle-sleep assertion (§3), replacing the README’s manual wrapper. Forced sleep still suspends heartbeats.

## 5. Known defects (2026-11-16 review)

| # | Defect | Location | Severity |
|---|---|---|---|
| D1 | Heartbeat stops before result upload; a > 10 min upload expires the job and the splat is lost | `worker.py:148-151`, `api.ts:112` | High — **fixed in S1** (T1) |
| D2 | Any error deletes the temp dir; the result upload is never retried | `worker.py:106,153` | High — **fixed in S1** (retry + recovery folder) |
| D3 | All attempts write the same `result.ply` key; a stale attempt can overwrite the winner (breaks I3) | `api.ts:141` | High — **fixed in S2** (T2) |
| D4 | An image PUT that started before submit can land after claim, mutating inputs | `api.ts:182-186` | Medium — **fixed in S2** (T3) |
| D5 | Only the direct child is killed; COLMAP grandchildren survive | `worker.py:94-101` | Medium — **fixed in S1** (T4) |
| D6 | Only the PLY header is validated; truncated payloads can become `ready` | `validation.ts:29` | Medium — **fixed worker-side in S1** (T5); the server still checks header + declared size |
| D7 | Brush results rendered tilted: the PLY is in COLMAP's frame (−Y up on the dry-run set, 72° off after the viewer's −π/2) while the viewer assumes Z-up | `SplatViewer.tsx:50`, `mac_pipeline.py` | Medium — **fixed in S4** (gravity alignment to +Z in `mac_pipeline.py`; no viewer change; §4) |
| D8 | DDL + global stale-lease UPDATE run on every request, including polls | `api.ts:108-112` | Medium (perf) — **fixed in S2** (T6) |
| D9 | Worker-reported `failed` left the lease set (breaks I1); list/detail reads ran a COUNT subquery per row | `api.ts:135`, `api.ts:12` | Low — **fixed in S2** |

## 6. Target changes

- **T1 (D1, D2)** Heartbeat continues through upload; result upload retried with backoff before cleanup; finalisation idempotent (a repeated `PUT result` for an already-`ready` attempt returns 200).
- **T2 (D3)** Results written to `{id}/attempts/{lease}/result.{ply,spz}`; `captures.result_key` set in the same conditional UPDATE that marks `ready`; unpublished attempt objects garbage-collected. *Done in S2 for PLY:* the key segment is a digest of the lease, not the lease (§7.3); losing attempts delete their object immediately (best effort, no background GC yet). *SPZ done in S5* (§7.6): the attempt's `result.spz` sits beside its PLY, is published by the same UPDATE, and is deleted with it when the attempt loses.
- **T3 (D4)** Submit freezes the manifest; image PUT re-checks `status='uploading'` in a conditional UPDATE after the R2 write and deletes the object if it lost. *Done in S2*, with each upload written to a fresh key so the R2 write itself can't mutate frozen inputs (§7.2).
- **T4 (D5)** Start stage processes with `start_new_session=True`; terminate with `os.killpg`.
- **T5 (D6)** Worker validates vertex count × stride == payload length and finite values before upload.
- **T6 (D8)** DDL moves to Drizzle migrations; stale-lease sweep moves to a Cron Trigger; add indexes `images(capture_id,uploaded)`, `captures(owner,created_at)`, `captures(status,created_at)`, `captures(status,updated_at)`. *Done in S2* (migration `0001_api_integrity_hot_path`; §7.4–7.5).
- **T7** Record per-stage timestamps and alignment ratio on the capture row (PRD X2). *Done in S2 (server side)*: columns and the optional `metrics.alignment_ratio` PATCH field (§3). The worker now sends it on the transition to training for both backends (§3).
- **T1 (server half)** *Done in S2*: repeated `PUT result` from the publishing lease returns 200.

## 7. Storage and concurrency (as of S5)

### 7.1 R2 layout

| Key | Written by | Read via |
|---|---|---|
| `{id}/uploads/{imageId}/{uuid}` | Owner image PUT, a fresh key per request | `images.object_key` |
| `{id}/images/{imageId}` | Pre-S2 uploads only | Fallback when `object_key` is NULL |
| `{id}/attempts/{attempt}/result.{uuid}.ply` | Worker result PUT, a fresh key per request; `attempt` = first 32 hex chars of SHA-256(lease) | `captures.result_key` |
| `{id}/attempts/{attempt}/result.{uuid}.spz` | Worker `result.spz` PUT, a fresh key per request | `captures.spz_key`, served only when the capture is `ready` and `spz_bytes` is non-null |
| `{id}/attempts/{attempt}/lod.{uuid}.spz` | S12: worker `result.lod.spz` PUT, a fresh key per request | `captures.lod_key`, served only when the capture is `ready` and `lod_bytes` is non-null (§7.13) |
| `{id}/attempts/{attempt}/result.ply`, `result.spz` | Results published before per-request keys | `result_key`; the SPZ beside it when `spz_key` is NULL and `spz_bytes` is not |
| `{id}/result.ply` | Pre-S2 results only | Fallback when `result_key` is NULL |
| `{id}/video/{uuid}.mp4\|mov` | S10: owner multipart upload, with a fresh key each time an upload starts | `captures.video_key` once `video_uploaded=1` (§7.11) |
| `{id}/checkpoints/alignment.{uuid}.tar.gz` | S13: worker checkpoint PUT, a fresh key per request. Capture-level, outside `attempts/` | `captures.checkpoint_key` (§7.14) |

Leases are bearer secrets, so they never appear in object keys. No key under `attempts/` is ever written twice, so a key, once referenced by the row, names fixed bytes (C2). Unreferenced keys left by failed or superseded attempts are collected (§7.7).

### 7.2 Image upload (I5, T3)

Overwriting one shared key would itself be the mutation: a late PUT could replace bytes a worker is already reading. So:

1. Reject unless the capture is `uploading` (fast path), then validate the size and the content (below).
2. Write the bytes to a new key `{id}/uploads/{imageId}/{uuid}`. Nothing reads this key yet.
3. In one D1 batch: `UPDATE images SET uploaded=1, object_key=? … WHERE … AND EXISTS (capture is 'uploading')`, then set `captures.uploaded_count` to a fresh indexed `COUNT(*)` of uploaded images (not `+1`), so a counter left stale by pre-S2 code corrects itself on the next upload. Submit never trusts the counter: it compares `image_count` with the same `COUNT(*)` (I2).
4. If step 3 changed no row, submit got there first: delete the new object and return 409. Otherwise delete the object this upload replaced, if any.

S18a (audit F4): step 3's UPDATE also requires `object_key IS ?`, the key read before the bytes were written. Of two concurrent PUTs of the same photo, only the first to commit records its key; the other changed no row, so it deletes its own object and reads the row again. It answers 409 if the capture has left `uploading`, 200 if the photo is uploaded (by the winner), and otherwise 503, which the client retries. Exactly one object under `{id}/uploads/{imageId}/` is referenced, and the replaced one is deleted by the request that replaced it. Objects orphaned by earlier code are not swept.

**Content** (S18a, audit F3; `photoSize` in `lib/validation.ts`). The declared type decides the parser, and nothing is decoded:
- **JPEG**: SOI, then length-checked marker segments up to the first scan (SOS). Exactly one frame header (SOF0–SOF15 except DHT, JPG and DAC) with nonzero width and height and room for its components; no second SOI, EOI, restart marker or stray byte before the scan; and entropy-coded data after the SOS segment. EOI is not required, because motion photos append data after it.
- **PNG**: the signature, a 13-byte IHDR first with nonzero width and height, then whole chunks up to a non-empty IDAT (an IEND first is refused).
- **Size**: at most `MAX_DECODE_PIXELS` (50 MP), the same cap the browser applies before it decodes a HEIC (§8.1), so a photo the client accepts is never refused here.

Anything else is 400: `This file is not a readable JPEG photo.` (or PNG), or `It is W × H pixels (N MP), over the 50 MP limit. Reduce its size and add it again.`. Nothing is stored. The GPU worker still decodes every photo before alignment (COLMAP), which is the full check.

Submit and step 3 serialise in D1, so after submit `object_key` can't change, and the objects it points to are never written again. Re-upload is still allowed only while `uploading`. A `failed` capture keeps its inputs, and resubmitting reuses them.

### 7.3 Result publication (I3, I6, T1, T2)

1. The lease must match and the capture must be `exporting` and not stale; otherwise 409 before any write.
2. Stream the PLY to a new key `{id}/attempts/{attempt}/result.{uuid}.ply` (R2 puts are atomic, and `FixedLengthStream` rejects short bodies). Nothing reads that key until step 3 records it.
3. Take `done = now` after the upload completes, then `UPDATE captures SET status='ready', result_key=?, result_bytes=?, ready_at=done, updated_at=MAX(updated_at,done), lease=NULL … WHERE id=? AND lease=? AND status='exporting' AND updated_at >= done - 10 min`. `spz_key`/`spz_bytes` were recorded earlier by this attempt's own `result.spz` PUT (claim clears them), so the same UPDATE publishes the SPZ too. The freshness clause means an attempt whose lease expired during the upload cannot publish even if no sweep has failed it yet. The worker heartbeats throughout the upload, so a live long upload stays fresh.
4. If it changed no row: when the row is already `ready` with a `result_key` in this attempt's folder (a duplicate or late PUT from the attempt that published), delete the object just written and return 200; the published bytes are untouched. Otherwise delete everything under the attempt's folder (it can no longer publish), expire the capture if it is stale, and return 409 (the same code as any lost lease).
5. On success, collect the capture's other attempts at once (§7.7); a failure there is logged and left to the cron.

**PLY rules** (S18a, audit F6; `parsePlyHeader` in `lib/validation.ts`). Before anything is stored, the first 16 KB must hold the whole header:
- printable ASCII lines (LF or CRLF), the first exactly `ply`, ending at `end_header`;
- `format binary_little_endian 1.0` exactly once;
- one `element vertex N` with N a plain decimal, 1 ≤ N ≤ 10,000,000 (`MAX_SPLAT_POINTS`); any other element must have count 0;
- scalar properties only (a `list` property is refused) of a known type, with unique names in the vertex element;
- `x y z opacity scale_0..2 rot_0..3 f_dc_0..2` present, each `float` or `float32`.

`Content-Length` must then equal the header length plus N × the vertex stride (the sum of the property sizes), and `FixedLengthStream` holds the body to that length. A file that is shorter, longer or padded is refused. The GPU worker checks the same layout, and finite positions, before it uploads (§3). The server's rules are a little stricter and keep out anything that did not come from it.

Status codes: 400 means the payload itself is invalid (bad PLY header, wrong size) and must not be retried. A broken request stream, short body or R2 write error returns **503**, which the worker retries; the row is untouched, so a retry under the same lease simply publishes. Image PUT uses the same split: a failed R2 put returns 503, and the image stays not uploaded.

A stale attempt writes only under its own `attempt` prefix, so it can't touch the published object. A repeated PUT after `ready` is recognised by comparing the folder of `result_key` with the one derived from the presented lease, so no lease needs to stay on the row (I1). Two *concurrent* PUTs from the same attempt write different keys; the conditional UPDATE lets exactly one publish, and the other is deleted as a duplicate.

### 7.4 Lease expiry (D8)

No global sweep runs per request. A capture is expired (`failed`, lease cleared, `failed_at` set) when its `updated_at` is more than 10 min old in an active state, at one of these points:
- the Cron Trigger every 5 min (`scheduled` in `worker/index.ts`, `triggers.crons` in `vite.config.ts`), which since S20 also records each run (§7.17);
- the claim path, before it picks a job;
- lazily on read: owner detail and job requests expire just that row. The owner list runs the sweep only when a returned row is stale, so ordinary polling does no writes.

The same sweep also clears `lease` on up to 100 `failed` rows that still hold one (left by pre-S2 code, I1), using the `status` index. This replaces a data backfill. `ready` rows never kept a lease, so they are not scanned.

### 7.5 Schema and migrations (T6)

The API runs no DDL. The schema lives in `db/schema.ts`; `npm run db:generate` emits SQL into `drizzle/`, which the build packages into `dist/.openai/drizzle` for the host to apply. Locally, `node db/migrate.mjs` (run automatically as `predev`, or as `npm run db:migrate:local`) applies pending migrations to the `vinext dev` database (`.wrangler/state/v3`), recording them in `d1_migrations` (the table `wrangler d1 migrations apply` uses). Before applying a pending migration it checks whether the tables, columns and indexes it creates already exist (`sqlite_master`, `PRAGMA table_info`). If all of them do, as in a pre-migration database whose tables came from the old runtime DDL, or one where the SQL was run with `wrangler d1 execute --file`, it records the migration as applied without running it. If only some exist, it stops with a message that lists what is present and what is missing. Migration `0001_api_integrity_hot_path` adds `uploaded_count`, `result_key`, the stage timestamps, `alignment_ratio`, `images.object_key` and the four indexes.

Migrations are schema-only, as the host requires: no `UPDATE` backfills or seed data, and an added column's default is a constant. The code is correct on un-backfilled legacy rows instead: a NULL `result_key` on a `ready` row reads `{id}/result.ply` (§7.1); `uploaded_count` is recounted on every image upload (§7.2) and reported as `image_count` once past `uploading`; and the sweep clears leftover leases (§7.4). `uploaded_count` is maintained on upload, so list and detail reads need no per-row COUNT. Migration `0002_spz_result` (S5) adds the nullable `captures.spz_bytes`; existing rows read NULL, meaning "PLY only", which is exactly what they are. Migration `0003_attempt_keys_gc` (S5 review) adds the nullable `captures.spz_key` (NULL on older rows, which then read the SPZ beside their PLY, §7.1), `gc_pending` (integer, default 0) and the index `captures_gc_pending_idx (gc_pending, updated_at)`. Rows that predate it are never marked, so their leftover attempts, if any, stay until a later claim of the same capture. Migration `0005_video_source` (S10) adds these columns to `captures` (§7.11): `source_kind` (text, default `'photos'`, so every existing row is a photo capture); the nullable `video_key`, `video_upload_id`, `video_bytes` and `video_mime`; and `video_uploaded` and `keep_video` (integer, default 0). Migration `0008_stage_checkpoints` (S13) adds the nullable `checkpoint_key`, `checkpoint_bytes`, `checkpoint_backend`, `checkpoint_version` and `checkpoint_inputs` (§7.14); existing rows read NULL, meaning "no saved alignment", so their next retry aligns in full.

The worker’s alignment ratio is persisted by the status PATCH using `alignment_ratio=COALESCE(?,alignment_ratio)`. The training transition supplies it for both backends; heartbeat and exporting requests omit it and preserve the value. A new submission clears it (§3).

### 7.6 SPZ delivery (S5, ADR-0007)

**Format.** The worker writes the gzip "legacy" SPZ container that Spark and Niantic's reference library read, version 3 by default (v2 supported). It starts with a 16-byte little-endian header `<IIIBBBB>`: magic `NGSP` (0x5053474e), version, point count, SH degree, fractional bits, flags (0), reserved (0). Then come the attribute streams: 24-bit fixed-point positions (12 fractional bits, fewer for scenes too large to fit), 8-bit opacity, 8-bit colour (scale 0.15), 8-bit log scale (stored range −10…5.94), rotation (v3 smallest-three in 32 bits: a 2-bit index plus three signed 9-bit components; v2 three bytes, w rebuilt) and SH coefficients (degree 1 keeps 5 bits, higher degrees 4). Quantisation follows the reference encoder (`packGaussians`). On the S4 Brush scene the SPZ is 7.1× smaller than the PLY (35.5 MB → 5.0 MB; [run log](../plan/runs/2026-11-22-s5-spz-size.md)).

**Frame.** The SPZ keeps the PLY's own coordinate frame; positions and rotations are copied, not converted. The SPZ specification defines its axes as RUB and the reference tools convert from PLY's RDF on save, but this encoder deliberately does not. The viewer applies one orientation to every captured result regardless of format, so a scene must have identical axes as PLY and as SPZ. Whether that orientation is right for Brush results is D7, which owns any frame change; if D7 adopts RUB, the conversion and the viewer rotation must change together.

**Server validation.** `result.spz` is checked in two passes. Before anything is stored: a gzip signature, then the first 16 KB are inflated to read the header. Version must be 2–3, points 1–10,000,000, SH degree ≤ 3, fractional bits ≤ 23, reserved 0, and no flag other than antialiasing (0x1; 0x2 would announce unvetted extensions). The declared `Content-Length` must also be plausible for the header's decompressed size, which is fixed by the point count and SH degree (at most 1032:1 gzip expansion, and no bigger than the raw payload plus 1%). Then, while the body streams to R2, the whole upload is inflated as it passes through (C1): it must decompress to **exactly** the size the header implies. A truncated stream, a bad CRC or length trailer, bytes after the gzip member, or a stream that decompresses to more or less than that size is rejected with 400 and the object is deleted, so nothing referenced is ever an SPZ Spark cannot read in full. Decompressed bytes are counted and dropped, never held, and counting stops past the expected size, so a zip bomb costs no memory. The server does not decode splats beyond that; the worker validates the PLY in full before converting it (S1, T5).

**Publication.** `result.spz` is stored under a fresh key in the attempt's folder, then recorded with `UPDATE captures SET spz_key=?, spz_bytes=? WHERE id=? AND lease=? AND status='exporting' AND updated_at >= now - 10 min`, batched with a read of the `spz_key` it replaces (a retry of the same attempt), which is then deleted. Because the UPDATE requires `exporting`, nothing can change `spz_key` once the capture is `ready`: **the published SPZ is immutable** (C2). A late or duplicate `result.spz` PUT from the publishing lease returns 200 and its own new object is deleted; from any other lease, or after the lease lapsed, the attempt's folder is deleted and 409 is returned. The PLY `result` PUT publishes both formats in its one conditional UPDATE (§7.3), so a capture is never `ready` with the PLY of one attempt and the SPZ of another, and an SPZ never becomes visible without its PLY archive.

**Serving.** `GET /scene` returns the SPZ when `spz_bytes` is non-null, otherwise the PLY (pre-S5 results and PLY-only deliveries), with `Content-Type: application/x-spz` or `application/octet-stream` and the bytes as stored (an SPZ's gzip is its own container, not a `Content-Encoding`). Spark identifies the format from the content, so the extension-less URL works for both. S18a (audit F8): the response is `private, no-cache` with the object's ETag, whatever `v` says. The browser may keep the bytes but revalidates before each use, and the revalidation runs the owner check, so a scene is never reused from the cache after sign-out, an account switch, a deletion or a resubmit; an unchanged scene answers 304 with no body, so a reload costs one request and no download. The audit asked for authenticated scenes to have no long-lived cache, so the earlier `immutable` year for a matching `v` was removed rather than kept for that case. `v=<ready_at>` stays in the URL so each result has its own. The PLY stays at `result.ply` as the full-precision archive and download.

**Viewer.** `SplatViewer` fetches the scene on the main thread (`lib/scene.ts`, `openScene`) with an `AbortController` that the effect's cleanup aborts, so leaving the page or switching scenes stops the download. The body is handed to Spark as `new SplatMesh({ stream, streamLength, fileName })`; `fileName` (`scene.spz` or `scene.ply`, from the `X-Splat-Format` header or the URL) tells Spark's decoder the format. Progress counts the bytes as they pass through that stream: real bytes and, when `Content-Length` is present and the body is not content-encoded, the total, with no estimated or fake progress (ADR-0005). A stream that breaks, ends short or is aborted is closed cleanly (an erroring stream would hang Spark's worker) and recorded as a download failure, which the viewer reports as such, with a "Reload scene" button, never as a bad file and never as a partial scene. Screen readers hear a static loading line or 25% steps, not every byte update; the canvas is `role="img"`.

**PLY fallback.** When a `ready` capture has an SPZ, the viewer is also given `result.ply`. If the SPZ downloads in full but Spark cannot decode it, the viewer discards that mesh, says "The compressed copy (SPZ) could not be opened, so the full-detail file (PLY) is loading instead. It is a larger download", loads the PLY once, and notes under the scene that the PLY is shown. If the PLY fails too, or there is no PLY to fall back to, it reports that the scene could not be decoded. The decision is `sceneOutcome` in `lib/scene.ts`.

**Context loss.** One WebGL renderer, Spark renderer, camera and controls live for the component's lifetime. A scene change disposes only the old `SplatMesh`, and unmount disposes the renderer and releases its context. On `webglcontextlost` the viewer calls `preventDefault` (so the browser may restore the context), stops rendering and shows a recoverable error with a "Reload scene" button. Either that button or `webglcontextrestored` bumps a generation counter that rebuilds the whole engine and reloads the scene; GPU state from before the loss is never reused.

### 7.7 Attempt garbage collection (C3)

Per-request keys (§7.1) mean an attempt that dies between its SPZ and its PLY, a superseded attempt after a resubmit, or a duplicate PUT that lost can leave objects nothing references. They are collected, not just tolerated:

- **Marking.** Every claim sets `captures.gc_pending = 1` in the same UPDATE that hands out the lease, so any capture that ever had an attempt is marked. The column is 0 when clean, otherwise 1 plus the number of failed collections (it stays truthy wherever it is read as a flag).
- **When.** A successful `result` PUT collects its own capture immediately after publishing (§7.3 step 5). The 5-minute Cron Trigger (`handleScheduled`) runs the lease sweep and then `collectAttemptGarbage`, which takes up to 10 marked captures in a terminal state (`ready` or `failed`) ordered by `gc_pending, updated_at` (those that never failed first, then oldest), using `captures_gc_pending_idx`. Captures still in flight are not touched.
- **Budget.** Every D1 query and R2 call counts against a subrequest budget per run, shared across captures: 40 for the cron, less what that run's deletions used and the orphan sweep's fixed 5 (Workers Free allows 50 per invocation; the lease sweep uses 1; §7.10) and 12 for the collection inline after a publish, which has already used about 8. A capture is started only with at least 5 left (its row read, a list, a delete, the mark update, one to record a failure), and another page is listed only with at least 4 left. When the budget runs out part-way, the capture keeps its mark and the next cron tick carries on where the listing left off, since what was deleted is gone.
- **What.** Everything under `{id}/attempts/` is deleted except, for a `ready` capture, the published `result_key`, SPZ and (S12) coarse LOD. For a `failed` capture, objects uploaded after its `updated_at` are kept, because the owner may have resubmitted and a new attempt may be uploading; that attempt's own checks (§7.3 step 4) or a later collection remove them. R2 is listed 100 keys per page, at most 5 pages per capture per run.
- **Clearing the mark.** Only when the listing is exhausted, with `UPDATE captures SET gc_pending=0 WHERE id=? AND status=? AND updated_at=?`. If the row changed meanwhile (resubmitted, claimed again), the mark stays and a later run looks again. A capture with more than 500 leftover keys keeps its mark and is finished over several runs.
- **Errors** are logged per capture and never fail the publish or the cron. A collection that throws (R2 or D1 unavailable) records `gc_pending = gc_pending + 1`, so the capture sinks behind the others instead of filling every batch. After 5 failures (`gc_pending` reaches 6) it is no longer selected, a "gave up" line names its `attempts/` prefix for manual cleanup, and its mark stays truthy. A new claim resets it to 1; a successful collection clears it to 0.

Image uploads (§7.2) are not covered here: they replace their predecessor in the same request, and a 409 after submit deletes its own object. Neither are alignment checkpoints (S13): they live under `{id}/checkpoints/`, which collection never lists, and the checkpoint PUT deletes the one it replaces (§7.14).

### 7.8 Platform limits and the 0003 deploy

- Full SPZ inflation on upload (§7.6) and attempt collection assume Workers Paid CPU and subrequest limits: inflating a multi-megabyte SPZ can exceed Workers Free's 10 ms of CPU, and the budgets above fit in 50 subrequests with little to spare. Drain the job queue before deploying migration 0003: a capture that was `exporting` with a legacy fixed `attempts/{attempt}/result.spz` when 0003 ships publishes its PLY only, and that `.spz` is orphaned, since its claim predates `gc_pending` and nothing marks the capture for collection.

### 7.9 Share links and embeds (S8, ADR-0010, PRD R5.4)

**Schema.** Migration `0004_share_links` adds `shares`: `id` (UUID, primary key), `capture_id` (FK → `captures.id`, `ON DELETE CASCADE`, so deleting a capture deletes its links), `token_hash` (text, unique index `shares_token_hash_idx`), `created_at`, `revoked_at` (nullable), `views` (integer, default 0) and `allow_download` (integer, default 0: the PLY download is opt-in per link). The index `shares_capture_created_idx (capture_id, created_at)` serves the owner's list. It is schema-only, like every migration (§7.5).

**Tokens.** A token is 16 bytes from `crypto.getRandomValues`, base64url without padding (22 characters). Only its SHA-256 (lowercase hex) is stored. The token is returned once, by the create call, and the Share panel shows it once with a warning; it cannot be shown again, so a lost link is replaced by creating another. Each public request checks the shape (`^[A-Za-z0-9_-]{22}$`), hashes the token and looks it up through the unique index (no table scan; a test checks the query plan). A plain hash is enough: the input has 128 bits of entropy, so there is nothing for a slow hash or salt to protect. A capture can have at most 20 active links, and links can be created only for a `ready` capture. Both rules are in the INSERT itself (`INSERT … SELECT … WHERE EXISTS (ready capture) AND (SELECT COUNT(*) FROM shares WHERE capture_id=? AND revoked_at IS NULL) < 20`), so concurrent creates cannot overshoot the cap: a test fires 25 at once and gets exactly 20 links and 5 × 409. When nothing is inserted the handler re-reads the capture only to pick the 409 message.

**Owner routes** (§2) run inside `handleApi` after it has loaded the capture for the signed-in owner and rejected cross-origin mutations, so another owner's capture or link is a 404, the same as a capture that does not exist.

**What is public.** The public routes join `shares` to `captures` and select only the name, status, the published result, SPZ and (S12) LOD keys and their sizes. They never read the owner, the photos, the lease, errors or ids other than the link's. `/info` returns the capture name, the format and the sizes. `/scene` returns the published SPZ (§7.6). S18a (audit F7): a capture without one (pre-S5 or PLY-only) returns its PLY only on a link that allows the download, because the PLY is the full-precision archive the owner did not agree to hand out; on any other link `/scene` and `/scene?lod=0` are 404, `/info` reports `format`, `scene_bytes` and `lod_bytes` as null, and the page says "This scene is not viewable right now. The owner has not allowed the full scene to be shared." `/download` returns the PLY only when `allow_download` is set. Viewing is downloading: whatever scene a link shows, its viewer receives the bytes and can save them, so the download switch decides which file leaves, not whether one does. The Share panel says so. No other path under `/s/` exists: everything else, including image, `result.ply` and RSC variants, is 404. `worker/index.ts` sends every path whose first segment decodes to `s` in any case (`/s/`, `/S/`, `/%73/`, `//s/`) to the share handler, so the app router cannot render the share page without the token check.

**Revocation and readiness are checked on every request**, scene bytes included. A revoked link, a capture that is no longer `ready` (resubmitted, failed, deleting) or a deleted capture (its links cascade away) answers 404 on the next request. The page and embed are rendered by the app router only after that check passes. A resubmit pauses links rather than revoking them: when the capture returns to `ready`, its unrevoked links work again and show the new result. The Share panel says so, and an owner who does not want that revokes first (ADR-0010, Risks). Links are not revoked on resubmit.

**Errors.** `handleSharePublic` wraps the whole public path in `try/catch`. A D1 or R2 error is logged and answers 503 with `Retry-After: 30` and `no-store`: `{"error":"Sharing is not available right now."}` on data routes, an HTML page on page and embed routes (S21: in the app's style, see Pages for strangers below). The error text is never sent to the client.

**Caching.**
- Page and embed: `no-store`. Every load reaches the worker, so it is checked and counted.
- `/info`, 404s and 429s: `no-store`.
- `/scene`, and (S12) `/scene?lod=0`: `private, no-cache` with the R2 object's ETag. The browser may keep the bytes but must revalidate before each use; revalidation runs the full token check and answers 304 with no body while the link is live, or 404 once it is revoked. Repeat views cost no download, and revocation still takes effect at once. Shared caches never store it. A failed `If-Match` or `If-Unmodified-Since` answers 412 (RFC 9110 §13.2.2: `If-Match` first, strong comparison), not 304.
- `/download`: `private, no-store`.

**Headers.** Every public response sends `Referrer-Policy: no-referrer` (the token is in the URL), `X-Robots-Tag: noindex, nofollow` and `X-Content-Type-Options: nosniff`; the pages also set `noindex` and `no-referrer` in their metadata. S18a (audit F12): the page and the embed send a full policy (`pagePolicy` in `worker/share.ts`), which replaces whatever the renderer set:

```
default-src 'self'; script-src 'self' 'nonce-<fresh>' 'wasm-unsafe-eval'; worker-src 'self' blob: data:;
connect-src 'self' blob: data:; img-src 'self' data: blob:;
style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com;
object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none' (the embed: *)
```

The nonce is 16 random bytes in base64, new on every response. The same policy is put on the request handed to the renderer, where vinext reads the nonce and stamps it on the scripts it emits, so inline bootstrap scripts run and injected ones do not. `'wasm-unsafe-eval'` lets the viewer compile its WebAssembly, `blob:`/`data:` workers and fetches are how Spark decodes, and the inline styles and Google Fonts are the app's own. The page also sends `X-Frame-Options: DENY`. The embed sends `frame-ancestors *` and no `X-Frame-Options`, so any site can frame it. Data responses send `default-src 'none'; frame-ancestors 'none'; sandbox`. HTML errors (404, 503) follow their route: on `/s/:token/embed` they send `frame-ancestors *`, so a revoked embed shows "This link is not available" inside the host page instead of a browser error; on every other route they send `frame-ancestors 'none'` and `X-Frame-Options: DENY`. Owner pages: `worker/index.ts` passes every app-router response through `refuseFraming` (`worker/framing.ts`), which adds `frame-ancestors 'none'` and `X-Frame-Options: DENY` to HTML. An existing CSP is extended, never replaced, and an existing `frame-ancestors` or `X-Frame-Options` is kept. `/s/*` never reaches the app router directly, so `/s/:token/embed` is the only frameable HTML.

**Views** count page and embed loads only: a `GET` that is not a prefetch (`Sec-Purpose` or `Purpose` naming prefetch or prerender, or `Next-Router-Prefetch`) and whose `User-Agent` does not match `bot|crawler|spider|preview|facebookexternalhit|slackbot|discordbot|twitterbot|whatsapp|telegrambot` (case-insensitive; link unfurlers and crawlers). Uncounted loads are still checked and still get the page; only the count is skipped. User agents can be anything, so this is best effort. The check and the count are one statement, `UPDATE shares SET views=views+1 WHERE token_hash=? AND revoked_at IS NULL AND EXISTS (…ready…) RETURNING id`. `HEAD`, prefetches, `/info`, `/scene`, `/download` and revalidations are not counted. A count is page loads, not unique visitors.

**Rate limiting** is keyed by `CF-Connecting-IP`. S15: when the Worker has a `SHARE_LIMITER` [Workers Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) binding, it decides. `vite.config.ts` declares it (120 requests per 60 s), so the build output carries it. Its counts are shared by every isolate in a Cloudflare location, though they are still per location and eventually consistent. A refusal is 429 with `Retry-After: 60`, the binding's period, because the binding does not say when the window resets. If the binding throws, the request fails open to the per-isolate limiter below; the first failure per isolate is logged. Without the binding (or after such a failure), `takeRateLimit` keeps a fixed one-minute window per client in module memory: 120 public requests per minute by default (`SHARE_RATE_LIMIT` overrides it; it does not apply while the binding works), then 429 with `Retry-After`. At most 10,000 clients are tracked; past that the oldest windows are dropped. It is per isolate, so the effective global limit is that figure times the number of isolates a client reaches, and an evicted isolate forgets its counts. Clients behind one NAT share a budget. It bounds what one client can make one isolate do (scraping, refresh loops); it is not what protects the tokens, which cannot be guessed. A request without `CF-Connecting-IP` is not limited, and the first one per isolate logs a warning. Cloudflare's edge always sets the header, so its absence means the request did not come through the edge (a local tool or a misconfigured gateway); putting all such requests in one shared "unknown" bucket would let one client use up the budget of everyone else without the header. A deployment whose host drops the binding is back to this per-isolate limit, and can add a WAF rate-limiting rule on `/s/*` instead. The gateway must forward a trustworthy client IP: if it overwrites `CF-Connecting-IP` with its own address, every visitor shares one budget.

**Gateway.** Anonymous access must be opened for these paths only: `/s/*`; (S19) `/privacy`, `/terms` and `/third-party-notices.txt`; `/_next/static/*`, the hashed scripts and styles those pages load; and `/favicon.svg`. `/api/*` and the owner pages, `/` included, stay behind sign-in. `/privacy` and `/terms` are app-router pages that read no data and render the same for everyone; their links are plain `<a>` elements, so a signed-out visitor who follows one to `/` gets the gateway's sign-in rather than a refused RSC fetch. The gateway must strip or overwrite `oai-authenticated-user-email` on every request, anonymous ones included, so a visitor cannot present an owner's address to `/api/*`. S20: `npm run smoke:prod` checks the anonymous paths and the header for a request without a session on a live site (§7.17); docs/DEPLOY.md step 8 has the signed-in check.

**Takedown** (S19). `npm run takedown -- <share URL or token>` (`scripts/takedown.mjs`) revokes a reported link without the owner. It takes a link, any `/s/<token>/…` path or a bare 22-character token, hashes it as `hashShareToken` does, and runs `UPDATE shares SET revoked_at=<now> WHERE token_hash=? AND revoked_at IS NULL RETURNING id`, then reads the row back, through `wrangler d1 execute --json`. The default target is the local dev database under `.wrangler/state`; `--remote` targets production D1 by the name given with `--database <name>`, which it requires, and needs Cloudflare credentials. S20: there is no default, because production's name is the one the host gave it, never the dev placeholder `site-creator-d1` (docs/DEPLOY.md step 2). It prints the hash, the database, and the link's capture, creation time and views, It says so when the link was already revoked (exit 0) or does not exist (exit 1). Revocation takes effect on the next request, as above. Nothing is deleted, so the owner still sees the link as revoked in the Share panel.

**Router smoke test** (S8 review, 2026-11-23). `npm run build`, then the built worker (`wrangler dev -c dist/server/wrangler.json`) on a local port, against a **seeded local D1 and R2** (`--persist-to`): two owners' ready captures with marker strings in the owner, name, photo name and photo bytes, plus a live link, a revoked link (both on the first capture) and a live link on the other owner's capture. Paths were sent raw, without client-side normalisation. "Leak" means any marker for an owner, a photo, an internal id or the other capture appeared in the body.

| Request | Status | Share page rendered | Leak | Notes |
|---|---|---|---|---|
| `/s/<live>` (control) | 200 | yes, after the check | none | `frame-ancestors 'none'`, DENY, `no-store` |
| `/s/<live>/embed` (control) | 200 | yes, after the check | none | `frame-ancestors *`, no XFO |
| `/S/<live>` | 404 | no | none | share handler (HTML 404, DENY) |
| `/%73/<live>`, `/%53/<live>` | 404 | no | none | share handler |
| `//s/<live>` | 404 | no | none | share handler |
| `/s%2F<live>` | 404 | no | none | share handler |
| `/s/<live>/` | 404 | no | none | share handler |
| `/s;x/<live>` | 404 | no | none | app router's plain-text 404; not a share route |
| `/s/<live>.rsc`, `/s/<live>/embed.rsc` | 404 | no | none | share handler (token shape fails) |
| `/s/<live>` + `RSC: 1` | 200 | yes, after the check | none | the check and the count run as for HTML |
| `/s/<live>?_rsc=x` (with and without `RSC: 1`) | 200 | yes, after the check | none | same |
| `/_next/data/x/s/<live>.json`, `…/embed.json` | 404 | no | none | app router's plain-text 404 |
| `/s/<live>/info` | 200 | no (JSON) | none | name, format, sizes only |
| `/s/<revoked>` (also with `RSC: 1`), `/S/<revoked>` | 404 | no | none | |
| `/s/<revoked>/embed` | 404 | no | none | frameable 404 (`frame-ancestors *`) |
| `/s/<revoked>/scene` | 404 | no | none | JSON 404 |
| `/s/<bogus>`, `/s/<bogus>/embed`, `/s/not-a-token` | 404 | no | none | |
| `/s/<live>/images/<image id>` | 404 | no | none | |
| `/` (owner page) | 200 | no | none | `frame-ancestors 'none'`, DENY (`refuseFraming`) |
| `/api/captures` without identity | 401 | no | none | |

No spelling reached the app router's share page without the token check, so `worker/index.ts` routing was not changed. `tests/share.test.mjs` ("every spelling of /s is routed through the token check") covers the share-handler spellings.

**UI.** The Share panel (`components/SharePanel.tsx`) appears under a `ready` capture in the Studio. It is a disclosure button (`aria-expanded`); opening it fetches the list, so view counts are current. Create has an "Allow PLY download" option. The new link and an `<iframe>` snippet are shown once, each with a Copy button, and copy failures are announced. The snippet has `allow="fullscreen; xr-spatial-tracking"` (S16, §7.15): without `xr-spatial-tracking` a cross-origin frame gets no WebXR, and the embed shows no VR button. Each link shows its creation time, views and status, a per-link download toggle and Revoke, which asks for confirmation. Changes are announced through a polite live region. The public page and embed are `components/SharedScene.tsx` over the same `SplatViewer`, captioned "Shared scene · view only". S21: above Create, the panel warns that the capture's name becomes public, on the page and in link previews, and suggests renaming a private name in My captures first.

**Pages for strangers** (S21). What a visitor who opens a link sees, and what they can learn from it.
- *The name.* After the token check, `servePublic` reads the capture's name (the counted path through `RETURNING (SELECT name FROM captures …)`, so it is still one statement) and sends it to the renderer, percent-encoded, in the `x-share-name` request header (`SHARE_NAME_HEADER`, `lib/share-page.ts`). It replaces any header the client sent, the same way the policy does, so the name always comes from the database. A rename shows on the next load.
- *Metadata.* `app/s/[token]/page.tsx` and `…/embed/page.tsx` build their metadata with `shareMetadata`: the title `<name> · Spatial Camera`, a fixed description, `og:title` and `twitter:title` set to the name, `og:site_name`, `og:type` `website` and a `summary` card. No image, no URL, no owner and no counts, so a link preview shows the name and nothing else. `noindex, nofollow` and `no-referrer` stay. The Share panel warns the owner that the name becomes public.
- *Page.* A brand link to `/` (`BrandHomeLink`, `components/Brand.tsx`; a plain `<a>`, so a signed-out visitor reaches the gateway's sign-in), the name as the `h1`, a visually hidden `h2` "3D scene" so the viewer's `h3` keeps the heading order, and the site footer with "Report this capture" (`/terms#report`, the terms' "Reporting a shared scene" section and its abuse contact), Privacy, Terms and Third-party notices. The embed stays bare: no header or footer, and its `<main>` is labelled with the capture's name.
- *Error pages.* `htmlError` renders 404s and 503s in the app's colours with system fonts, `lang="en"` and the title `<title> · Spatial Camera`. On the page route it adds the brand link and Privacy and Terms; the embed's shows only the message. They run no script. Their one stylesheet is inline under a fresh nonce: `default-src 'none'; style-src 'nonce-<fresh>'; base-uri 'none'; form-action 'none'` and the route's `frame-ancestors`, with no `'unsafe-inline'`.
- *App pages.* `app/not-found.tsx` (title "Page not found · Spatial Camera", a link to the Studio) and `app/error.tsx` (a Try again button) use the legal pages' layout: brand link, message, footer.
- *New public paths.* None: the gateway list above is unchanged. A signed-out visitor who follows the brand or a 404's Studio link gets the sign-in.

**Accessibility** (S21). `tests/browser/a11y.spec.ts` runs axe (`@axe-core/playwright`) on the Studio (also at 390 px), the capture guide, My captures, a share page (also at 390 px), its embed, both share error pages, the 404 page, `/privacy` and `/terms`. Any serious or critical violation fails it. Turning `--muted` back to its old grey, or removing the guide button's label, makes it fail. `tests/browser/share.spec.ts` checks the stranger's view: title and preview tags, the brand link, the heading order (h1, h2, h3), the report link, the embed's name, the styled error and 404 pages, no horizontal scroll at 390 px, and no CSP violation on any of them. The share page needs a link, so `tests/browser/seed.mjs` writes a ready capture ("Courtyard fountain", owned by `a11y-fixture@example.invalid`, so the Studio never lists it) and the link `/s/a11yFixtureShareLink00` straight into the dev server's local D1 and R2. `playwright.config.ts` runs it before starting the server. It needs no GPU worker or token, and is safe to repeat. A reused `npm run dev` needs `node tests/browser/seed.mjs` run once by hand.
- *Contrast.* Text is at least 4.5:1 on its background. `--muted` went from `#7b7e74` (3.86:1 on the paper) to `#666a5f` (5.17:1; 4.68:1 on `#eeece2`), and the one-off greys for intro, drop zone, field labels, placeholders, notes, captions, tips, stage list, empty library, revoked links and the footer now use it. Status pills, share status and the viewer's overlay text are darker shades of their own hue, checked against the darkest stop of the viewer gradient. axe cannot judge text over the live canvas, so it reports those as incomplete rather than passing them. Icons are held to the 3:1 non-text rule, and disabled buttons are exempt.
- *Names.* The brand has no `aria-label`: its name is what it shows ("spatial camera", "LAB" when visible) followed by a hidden "home". The guide button is labelled "Capture guide", because on a phone only its icon shows. The guide dialog is named by its heading. The hidden file inputs are out of the tab order (`tabIndex={-1}`); their visible buttons open them.
- *Policy in development.* Under `npm run dev`, React's development Flight client calls `eval` to rebuild server stack frames. The policy refuses it, and React catches the refusal and logs a warning. Production React never calls `eval`. `share.spec.ts` ignores exactly that violation (script-src, `eval`, from `react-server-dom-webpack_client`). Production check, 2026-12-12: after `npm run build`, `npx vite preview` served the seeded state, and Chromium reported no violation of any kind on the share page, the embed, both share error pages or the 404 page. The axe and share specs passed against it.

### 7.10 Capture deletion and retention (S7, PRD R5.3)

Captures are kept until their owner deletes them; nothing expires on its own. No migration: `deleting` is a new value of the free-text `captures.status`.

**Request.** `DELETE /api/captures/:id`, after the usual owner lookup (which expires a stale lease, §7.4), runs one conditional UPDATE: `SET status='deleting', lease=NULL, gc_pending=1, updated_at=now WHERE id=? AND owner=? AND status IN ('uploading','queued','ready','failed')`. If it changes no row, a capture that is `aligning`/`training`/`exporting` gets 409 and anything else 404. The request then purges inline within a budget of 30 subrequests (it has made at most 4 before); if that finishes it returns 200, otherwise (or if R2/D1 fails) 202, and the cron finishes it.

**Purge** (`purgeCapture`). Repeatedly list `{id}/` with `limit: 1000` and no cursor (what was deleted is gone, so each listing starts at what is left), deleting each page in one call (R2 takes ≤ 1000 keys). When a listing is not truncated, one D1 batch runs `DELETE FROM images WHERE capture_id=? AND EXISTS (capture is 'deleting')` and then either `UPDATE captures SET gc_pending=0` (the prefix is empty, the tombstone stays) or, if that listing started more than `PURGE_GRACE_MS` (1 h) after the flip, `DELETE FROM captures WHERE id=? AND status='deleting'`.

**Tombstone.** For a `deleting` row, `gc_pending=1` means objects may remain, `gc_pending=0` means the prefix was emptied, and `updated_at` is when the grace window began (the flip; a failed purge moves it later, which only lengthens it). The row is what keeps every late writer failing its commit, so it stays until no request admitted before the flip can still be running. Every request takes a deadline of `REQUEST_DEADLINE_MS` (30 min) when it starts: the image PUT refuses to store after it, and `storeSplat` checks it before each chunk and before closing the stream that completes the object (503 to the caller, who retries and gets 409/404). The 30 minutes between the deadline and the grace window cover an R2 put that was already completing at its deadline. Shares (S8) cascade on the capture's foreign key and their public routes require `ready`, so a lingering tombstone exposes nothing. A page needs a list and a delete and the final batch one more, so a pass starts only with ≥ 3 calls left. The prefix covers every layout in §7.1, including pre-S2 images and results.

**Cron** (`purgeDeletedCaptures`). Each 5-minute run purges first: up to 5 `deleting` captures that still hold objects (`gc_pending>0`) or whose grace window has ended (`updated_at < now − PURGE_GRACE_MS`), oldest `updated_at` first, within 20 subrequests (1 for the query). A tombstone inside its window costs nothing; one past it costs a list and a batch (3 calls with the query). Attempt collection (§7.7) gets the rest of the run's 40 less 5 kept for the orphan sweep, which runs last (even if the collection throws). A run therefore makes at most 1 (lease sweep) + 20 (purge) + (35 − purge used) (collection) + 5 (orphan sweep) = 41 calls. A purge that throws is logged and its `updated_at` moved to now, so it goes behind the others. A capture with more objects than one run can delete (about 9,000 at 1000 per page) takes several runs and stays `deleting`, hidden, meanwhile. The 30 inline calls cover about 14,000 objects; a full capture (200 photos plus a few attempts) needs 3.

**Why it is race-free.** Every writer stores its object first and then commits with a conditional UPDATE that `deleting` fails, and a writer whose UPDATE fails deletes what it stored. If the commit itself throws (D1 unavailable), `committing()` deletes the stored object before the error propagates:
- *Image PUT* (§7.2): `deleting` is not `uploading`, so the batch marks nothing and the new object is deleted (409). After the rows are gone, the image lookup or the UPDATE fails the same way.
- *Worker `result`/`result.spz` PUT and heartbeat*: a `deleting` row is not in an active state, so the job route answers 409 and deletes the attempt's folder before storing anything. A PUT that passed its checks before the flip stores its object, then its conditional UPDATE (lease, `exporting`, freshness) fails, and `unpublished` deletes its own key by name first, then the attempt's folder (§7.3 step 4), so a folder with more than one listing page cannot hide the rejected object. Once the rows are gone, the job lookup finds nothing, no attempt folder is derived, and nothing is stored.
- *Worker checkpoint PUT* (S13, §7.14): the same pattern. A `deleting` row fails the job route's lease check before anything is stored. A PUT admitted earlier stores under `{id}/checkpoints/`, and its conditional UPDATE (lease, `training`/`exporting`, freshness) then fails, so it deletes its own key. The recorded checkpoint is under `{id}/`, so the purge lists and deletes it with everything else.
- *Claim vs delete*: a claim moves only `queued` rows and the delete only lease-free states, and both are single conditional UPDATEs, so D1 serialises them: a claimed capture can't be deleted (409), and a deleted one is never claimed.
- *Owner routes*: every owner lookup filters `status != 'deleting'`, so submit, rename, uploads and reads see 404; the list hides it.

So an object under `{id}/` either belongs to a write that committed before the flip (and is listed and deleted) or is deleted by its own writer. If that writer's own cleanup also fails (D1 and R2 both failing), the object is still under the prefix while the tombstone lives, and the final listing after the grace window deletes it: every writer admitted before the flip has passed its deadline by then, and later ones fail on the tombstone before they store. The row goes only after that empty listing.

That covers every write R2 completes within the 30 minutes between the deadline and the end of the grace window. R2 promises no such bound: a put called before the deadline can complete after the row is gone, and if its commit and its cleanup then both fail, the object has no row. The orphan sweep below is the backstop that makes I7 hold whatever the write latency; the tombstone and grace window stay the fast path, so the sweep normally finds nothing.

**Orphan sweep** (`sweepOrphanedPrefixes`, last in each cron run). A capture row is always inserted before anything is written under `{id}/`, and ids are random UUIDs that are never reused, so a top-level prefix with no row exists only after a deletion. Each run:
1. lists up to 1000 top-level prefixes (`delimiter: '/'`) with `startAfter` a fresh random UUID; if that listing reaches the end of the key space it lists once more from the start and keeps the prefixes up to the random start (1 or 2 calls);
2. keeps the UUID-shaped ones and looks them all up in one D1 query, `SELECT id FROM captures WHERE id IN (SELECT value FROM json_each(?))` with the ids as one JSON parameter, which avoids D1's 100-parameter limit (1 call);
3. for each prefix with no row, in key order, lists `{id}/` (1000 keys) and deletes the objects whose `uploaded` is older than `ORPHAN_MIN_AGE_MS` (= `PURGE_GRACE_MS`, 1 h) in one call (2 calls).

The budget is a fixed `ORPHAN_SWEEP_SUBREQUESTS` = 5, so one orphaned prefix (≤ 1000 objects) is cleaned per run; more objects, or more prefixes, take further runs. A prefix whose row exists is never touched, in any status: a `deleting` tombstone is the purge's job, and an in-flight capture's objects are its own. The age floor keeps the sweep away from a capture whose row and first object are both brand new (the row is inserted first, but the listing and the lookup are not atomic), and from a writer still under way.

*Bound.* An orphan is deleted at the first run, after it is `ORPHAN_MIN_AGE_MS` old, whose 1000-prefix window covers it and that is not spent on an earlier orphan. With at most 1000 top-level prefixes every run covers the whole bucket, so the orphan goes within about 1 h + 5 min (one more run per orphan ahead of it, and one more per further page: each run deletes one listing page of up to 1000 objects, and R2 may return shorter truncated pages, so an orphan of 2,500 objects takes at least three runs). These figures are expectations, not a deadline: cleanup is certain only while cron runs keep succeeding. With N > 1000 prefixes a run covers a random window of 1000, about 1000/N of the bucket, so the expected wait is about 1 h + 5 min × N/1000 (for example 50 min more at 10,000 captures), with a long tail since the windows are random rather than consecutive. A cursor persisted between runs would make that deterministic (at most 5 min × ⌈N/1000⌉) at 2 more calls per run; with no migration it could live in a single R2 object (for example `_sweep/cursor`, which the UUID filter already skips). The random start is enough while orphans are rare and only cost storage, so it is what ships; switch to the R2 cursor if the bucket grows past a few tens of thousands of captures.

**Rename** is `UPDATE captures SET name=? WHERE id=? AND owner=? AND status!='deleting' RETURNING …`; it is not progress, so `updated_at` is unchanged and polling picks it up through the name in `pollSignature`.

**UI.** Each library row has rename and delete buttons (`aria-label` naming the capture). While the capture is processed (`aligning`/`training`/`exporting`), or this tab is uploading it, they are `aria-disabled` and say "Available once processing finishes" (or "…the upload finishes"); they stay focusable so the reason is announced. Rename opens a modal dialog with a labelled input (Enter saves, Esc cancels); delete opens a confirmation that names the capture and says it cannot be undone, with Cancel focused. Focus returns to the triggering button, or to the list heading after a delete; outcomes are announced in a polite status region.

### 7.11 Video input (S10, ADR-0009, PRD R1.5)

A capture is either photos or one video, recorded in `captures.source_kind`. A video capture has no `images` rows (`image_count` is 0). The GPU worker turns the video into frames and then runs the unchanged photo pipeline.

**Bounds.**
- Formats: MP4 (`video/mp4`) or MOV (`video/quicktime`), from 16 B to 1 GiB (`MAX_VIDEO_BYTES`).
- MIME types: when the file type is empty, the browser sends `video/quicktime` for a `.mov` name and `video/mp4` for `.mp4` or `.m4v`.
- Parts: `VIDEO_PART_BYTES` is 8 MiB, because R2 needs at least 5 MiB for every part but the last. A capture therefore has at most 128 parts, and the last part is the remainder.
- Contents: the server checks only part 1's first box type (`ftyp`, `moov`, `mdat`, `wide`, `free`, `skip` or `pnot`), not the codec. A file ffmpeg cannot decode fails the job with a message instead.
- Length: clips over ten minutes fail at extraction.
- Frame size (S18b, F3): frames over 8K (7680 × 4320 pixels) fail at extraction. ffprobe reads only the first frame's size, so ffmpeg also gets `-max_pixels` (before `-i`): its decoder refuses any larger frame, even after a resolution change mid-clip, and the refusal fails the job with a message for the owner. Because a header can lie, ffmpeg itself also reads at most ten minutes of input (`-t 600`, before `-i`), writes at most 600 candidates (`-frames:v 600`) and is stopped after 30 minutes; ffprobe is stopped after 2 minutes. Each limit fails the job with a message for the owner.

**Upload.** Workers cannot hold a 1 GB request body (ADR-0002), so the video goes through R2 multipart. Each part passes through the API. There are no presigned URLs, so no R2 credentials or CORS rules are needed.
1. `POST /api/captures` with `source: "video"` stores `video_bytes`, `video_mime` and `keep_video`. The part count follows from the size and is fixed from then on.
2. `POST video/upload` creates a multipart upload under a fresh key `{id}/video/{uuid}.{ext}`. It records `video_key` and `video_upload_id` with a compare-and-swap on the upload id this request read (`video_upload_id IS ?`, `status='uploading'`, `video_uploaded=0`).
   - Of two concurrent starts, exactly one wins. The loser aborts its own upload and gets 409.
   - The winner aborts the upload it replaced, from another tab or before a reload. That upload's later parts and its completion get 409.
3. `PUT video/parts/:n?upload=` checks the part's size exactly, against both `Content-Length` and the body it read. It stores nothing past the request deadline (§7.10). The client sends 3 parts at a time and retries each with backoff. A part may be sent again, and R2 keeps the last copy.
4. `POST video/complete?upload=` requires every part's etag, in order. R2's `complete` creates the object.
   - The object's size is checked against `video_bytes`. If it differs, the object is deleted.
   - Otherwise one conditional UPDATE (`status='uploading' AND video_upload_id=? AND video_key=?`) sets `video_uploaded=1` and clears the upload id.
   - If that UPDATE loses or throws, the object is deleted (`committing()`, §7.10).
   - If the first response was lost, a retried complete sees `video_uploaded=1` and returns 200.
5. `POST submit` accepts a video capture only when `video_uploaded=1`, `video_key` is set and no upload is open; this is I2's counterpart. Every write requires `uploading`, so no route writes the video after submit, and I5 holds for videos.

The upload id lives only on the row, because a Worker cannot list a bucket's open multipart uploads in R2. To resume an interrupted upload, the owner opens the capture from the library and picks the same file again. The UI checks the size, then starts a new upload that replaces the old one. A completed upload that was never submitted only needs submit.

The client never re-uploads a video the server already holds. Before uploading into an existing capture (a retry, or a capture reopened from the library), `uploadVideoCapture` re-reads it and, if `video_uploaded=1`, only submits. A 409 from `POST video/upload` is re-checked the same way: if the capture says the video is uploaded, it submits instead of failing. When the completion's response is lost, the same call re-reads the capture and continues to submit if the completion committed. `pollSignature` includes `video_uploaded`, so a reopened capture's panel switches to submit-only as soon as a poll sees the finished upload. In the Studio, a new upload keeps one `VideoUpload` instance (React key `"new"`, `videoPanel()`) for its whole life. The poll that reveals its capture therefore cannot remount the component, which would cancel the upload and drop the chosen file. Only a capture reopened from the library is keyed by its id.

**Abandoned uploads.** Parts are not objects, so the prefix listings in §7.7 and §7.10 cannot see them. A restart and a delete each abort the open upload; a failed abort is logged and never retried. **The bucket relies on R2's default lifecycle rule, which aborts incomplete multipart uploads after 7 days.** That rule is the backstop for failed aborts and for uploads that were simply abandoned. Keep it (or an equivalent) on the production bucket. Without it, abandoned parts accumulate and are billed as storage, with no other path to clean them up.

**Deletion (S7).** The delete's flip returns `video_key` and `video_upload_id` (`RETURNING`). `purgeCapture` aborts that upload before its first listing, at a cost of one subrequest, and only starts when 4 remain. No route completes an upload once the row is `deleting`, so that listing sees every object the upload could still produce. The cron's purge reads the same columns, and emptying a tombstone clears `video_upload_id`. The completed video lives under `{id}/`, so the purge and the orphan sweep already cover it.

**Worker stage.** Claim returns a video job as `{ …, source_kind: "video", images: [], video: { bytes, mime } }`. While the capture is `aligning`, the worker's `extract_frames` (`gpu-worker/worker.py`) does three things:
1. It streams `GET /api/worker/:id/video` to `source.mov` or `source.mp4` in the job folder and checks its size.
2. It runs `gpu-worker/video_frames.py` as a stage subprocess: in its own process group, with the heartbeat, a 1 h timeout, and output in `frames.log`. The script:
   - reads the duration, frame rate and frame size with ffprobe;
   - decodes candidates with ffmpeg at min(source fps, 600 / duration) fps, auto-rotated to the display orientation and scaled to at most 1920 px on the long edge;
   - scores each candidate for sharpness (variance of the Laplacian on a grayscale copy at most 640 px wide) and computes a 64-bit dHash;
   - cuts the clip into equal windows and keeps the sharpest candidate of each, then drops picks blurrier than a fraction of the median and near-duplicates of the previous pick;
   - runs three passes, strictest first: (150 windows, 0.35 × median, Hamming distance ≤ 4), then (200, 0.2, ≤ 2), then (200, 0, identical frames only). It stops at the first pass that keeps at least 100 frames; otherwise it uses the pass that kept the most.

   The output is therefore 100–200 frames when the clip allows it, and never more than 200. Fewer than 12 frames fails the job with a message for the owner.
3. It deletes the downloaded video and aligns `photos/frame_00000.jpg…` exactly as for a photo capture. `alignment_ratio` and the registration floor (`max(8, 0.6 × n)`) count the selected frames.

A worker without ffmpeg or ffprobe warns at start-up and fails only video jobs ("…not installed on the GPU worker. Install ffmpeg…"); photo jobs are unaffected. `--ffmpeg` and `--ffprobe` choose the binaries.

**Retention (deviation from ADR-0009).** ADR-0009 says the video is deleted once frames are extracted. Instead, it is deleted when the capture is published:
- Attempt collection (§7.7) deletes everything under `{id}/video/` for a `ready` video capture, or everything but `video_key` when `keep_video=1`. It runs right after the `result` PUT, or otherwise from the cron. It clears `video_key` in the same statement as `gc_pending` and reserves 2 more subrequests for this.
- A failed capture keeps its video, so the owner can retry without uploading it again.
- A capture the owner deletes loses its video along with everything else.

Deleting at extraction would need a new call from the worker to the API, and a failed alignment or training run would then need a fresh upload. `video_stored` tells the UI whether the video still exists. The owner chooses `keep_video` at upload ("Keep the original video") and cannot change it afterwards in this shipment.

**Shares.** No share route serves the video. The public routes (§7.9) serve only the scene, the PLY download and `info`, and the share query (`SHARED_SELECT`) reads no video column. Only two routes read `video_key`: the owner's `GET video`, behind the owner lookup, and the worker's `GET :id/video`, for the lease holder.

### 7.12 Fast preview (S11, ADR-0008 as amended, PRD R3.7)

A worker run with `--preview fast` makes a rough splat from a few small frames and uploads it before the full build. The owner's Studio shows it, labelled as a preview, until the full scene is ready. It is built from the same licence-clean parts as the full pipeline (pycolmap and Brush) and uses no model weights (ADR-0008 amendment).

**State.** `previewing` is an active state between `queued` and `aligning`. A capture enters it only when the claiming worker sends `{ "preview": true }`. Any other claim body, or none, claims into `aligning` as before, so old workers and the Nerfstudio backend are unaffected. Everything that holds for an active state holds for `previewing`: one live lease (I1), heartbeats, lease expiry (§7.4), and a 409 for an owner `DELETE` (§7.10). The worker leaves it with `PATCH status` → `aligning`, which is the usual one-step advance and stamps `aligning_at`. `previewing_at` records the claim.

**Storage.** Migration `0006_preview_tier` (schema-only) adds `previewing_at`, `preview_key` and `preview_bytes`.
- `PUT /api/worker/:id/preview.spz` streams the body to a fresh key `{id}/attempts/{lease hash}/preview.{uuid}.spz`. It is validated exactly like `result.spz` (§7.6: a full streaming inflate with an exact size check, 48 MB at most).
- One `committing()` batch reads the previous `preview_key` and records the new key and size. The update is conditional on `id`, `lease`, `status='previewing'` and a fresh `updated_at`.
- If that update matches no row, the request deletes its object, expires the capture if its lease is stale, and returns 409. The worker treats 409 as a lost lease.
- A repeat PUT replaces the preview and deletes the object it replaced.
- The capture must be `previewing` when the request starts and when it commits, so a preview can never be attached to a later stage.

**Lifetime.** The preview belongs to the attempt and is never published.
- `preview_key` and `preview_bytes` are cleared together with the attempt's unpublished SPZ (`UNPUBLISHED_CLEARED`) by:
  - every claim;
  - a worker-reported `failed`;
  - the stale-lease sweep and per-row expiry;
  - publication, in the same conditional UPDATE that sets `ready`.
- The object itself lives under `attempts/`, so attempt collection (§7.7) deletes it once nothing references it: right after publish, or from the cron. Resubmitting a failed capture changes nothing extra, because the failure has already cleared the columns.
- `GET /api/captures/:id/preview` serves the object only while the capture is in an active state and `preview_key` is set. Otherwise it returns 404. It is always `private, no-store`, because the route serves whichever preview the current attempt holds.
- The owner API reports `preview_bytes` as null outside active states, so the client only asks for a preview that can exist.
- Shares (§7.9) read only `ready` captures and never read `preview_key`, so a preview cannot be shared.

**Worker** (`Worker.make_preview` in `gpu-worker/worker.py`). Brush backend only; `--preview` with `--backend nerfstudio` is a usage error ("the CUDA preview is not built yet").
1. After the photos are downloaded (or a video's frames are extracted; §7.11), it links `--preview-frames` (default 40, 12–100) evenly spaced photos into `preview/photos`. With fewer photos it uses them all.
2. `mac_pipeline.py` aligns them at 768 px. Brush then trains 1500 steps at 512 px, SH degree 0, at most 200,000 splats. Each step runs as a stage subprocess (process group, heartbeat, `previewing` status) with a 15-minute timeout.
3. It validates the PLY, converts it to SPZ (§7.6), and uploads it to `preview.spz` with the first two retry delays. The upload's confirming probe is a `previewing` heartbeat.
4. It deletes `preview/` and sends `PATCH status` → `aligning`. The full pipeline then runs unchanged on all the photos.

A preview failure is never fatal. This covers a failed or timed-out step, an SPZ over 48 MB, a 404 from a server without the route, and any HTTP error but 409. The worker logs "preview skipped (…); building the full scene." and continues. A lost lease (409, 401/403, or five failed heartbeats) fails the attempt as in any stage. The defaults come from the South Building set: 24 frames at 512 px registered only 7/24 and the preview was skipped, while 40 frames at 768 px registered 40/40 (`docs/plan/runs/2026-12-04-s11-preview.md`).

**Client.**
- `processingStatuses` (`lib/types.ts`) lists `previewing`, so polling, the lock on deleting and the stage list treat it like any processing state.
- `stagesFor(capture)` shows the "Making a quick preview" step only for captures that entered it.
- `pollSignature` includes `previewing_at` and `preview_bytes`, so a newly stored preview re-renders the Studio.
- While processing, and when `preview_bytes` is set, the viewer loads `/api/captures/:id/preview?v=<previewing_at>-<preview_bytes>`. The URL stays the same across the processing stages, so the viewer does not reload the preview or reset the camera when the stage changes. Each new attempt gets a new URL, because the claim stamps a new `previewing_at`. A repeated PUT within one attempt keeps the URL if the size is unchanged. The worker repeats a PUT only to retry identical bytes, so the viewer never shows a stale preview. The viewer shows the label "QUICK PREVIEW" and the caption "a rough draft while the full scene is built" (ADR-0005).
- Once the capture is `ready`, the viewer switches to the scene.

**Not built.** A CUDA (gsplat) preview, a pose-model preview (MapAnything-apache or VGGT-Commercial), and seeding a failed full alignment with preview poses (ADR-0008 amendment).

**Retries (S13).** The preview is not checkpointed, and a retry rebuilds it in full. It aligns a 40-frame subset at 768 px, a different input set and resolution from the full alignment, so the saved full model cannot stand in for it without a second, preview-specific checkpoint. The preview takes about 2 minutes, so that is left out. A retry that reuses the full alignment (§7.14) still runs the preview first, then skips COLMAP.

### 7.13 Progressive LOD (S12, ADR-0007, PRD R4.3)

A `ready` scene can carry a coarse level of detail (LOD): at most 50,000 splats at SH degree 0, under 1 MB. The viewer shows it within a second or two, then replaces it with the full scene once that has downloaded. The LOD is optional at every step. Without one, everything behaves as before S12.

**Worker** (`convert_lod` in `gpu-worker/spz.py`, called from `Worker.process` for both backends).
- It ranks splats by sigmoid(opacity) × exp(Σ log scale) (opacity times volume, computed in log space). This keeps the large, solid splats that carry the shape and drops the small or faint ones that add detail. Non-finite scores rank last.
- It keeps the top 50,000 in file order and drops the higher-order spherical harmonics (SH degree 0). A scene that already has no more than 50,000 splats is kept whole.
- Thinning leaves gaps, so the kept splats' scales grow by one factor: sqrt(Σ coverage of all splats / Σ coverage of the kept ones), where coverage is sigmoid(opacity) × the product of the two largest scales. The factor is capped at 1.5.
- The result is encoded like the full SPZ (§7.6) and written atomically. A LOD over 8 MB is skipped.
- Upload order is LOD, SPZ, PLY (§3). The LOD upload gets the first two retry delays. Any failure except a lost lease is logged and the job continues.

**Storage and publication.** Migration `0007_lod_tier` (schema-only, §7.5) adds the nullable `captures.lod_key` and `lod_bytes`.
- `PUT /api/worker/:id/result.lod.spz` streams the body to a fresh key `{id}/attempts/{attempt}/lod.{uuid}.spz`. It is validated like `result.spz` (§7.6, a full streaming inflate with an exact size check), but with an 8 MB size cap and a 50,000-point cap.
- It is recorded exactly as `result.spz` records the SPZ: one `committing()` batch reads the previous `lod_key` and sets `lod_key` and `lod_bytes`. The update is conditional on `id`, `lease`, `status='exporting'` and a fresh `updated_at`.
- Late, duplicate and losing PUTs are handled as for the SPZ (§7.6). From the attempt that published, the PUT returns 200 and writes nothing. From any other lease, or after the lease lapsed, the attempt's folder is deleted and 409 is returned. While the attempt is still exporting, a repeat PUT replaces its LOD and deletes the one it replaced.
- The PLY `result` PUT publishes the LOD in its one conditional UPDATE (§7.3), so a capture is never `ready` with one attempt's scene and another's LOD. The UPDATE keeps `lod_key` and `lod_bytes` only when `lod_key` lies in the publishing attempt's own folder (`substr(lod_key,1,n) = '{id}/attempts/{attempt}/'`); otherwise it sets them to NULL. Claim, failure and expiry already clear them (`UNPUBLISHED_CLEARED`), so this is a second guard.
- Once `ready`, `lod_key` never changes, because the recording UPDATE requires `exporting`. Attempt collection (§7.7) keeps the published LOD and deletes every other one.

**Serving.** The owner API reports `lod_bytes`, which is null unless the capture is `ready`; no key is ever returned.
- The owner Studio loads `GET /api/captures/:id/scene?lod=0&v=<ready_at>`. It is cached like the scene (S18a: `private, no-cache` with an ETag, §7.6), with `X-Splat-Format: spz`.
- Shares (§7.9) report `lod_bytes` in `/info` and serve `/s/:token/scene?lod=0`, under the same token check and `private, no-cache` + ETag as `/scene`. S18a: only when the link has a scene to show; a PLY-only capture on a link without the download gets neither.
- Without a published LOD both routes return 404. The owner route returns 400 for any `lod` other than `0`; the share route returns its uniform 404.

**Viewer** (`SplatViewer`; Studio, share page and embed). Local files are opened as before, without a LOD.
1. When the source has a `lodUrl`, the viewer downloads it with real byte progress, labelled "Downloading a first look · x MB of y MB". It then shows the LOD and frames the camera on it. The orbit, rotate and reset controls work at once.
2. The full scene then downloads behind the LOD. A badge at the top of the canvas reads "Loading full detail… x MB of y MB" with a progress bar, then "Preparing full detail…". Screen readers hear the same words, in 25% steps. Nothing claims the LOD is the finished scene (ADR-0005).
3. When the full scene has decoded, it replaces the LOD on the same renderer (one WebGL context; the engine's `show()` disposes the LOD mesh). The camera is reframed only if it still sits where the LOD's framing left it. If the user has moved it (drag, zoom, pan, keys) or turned on rotation, their view is kept. The reset button frames the full scene.
4. If the LOD fails to download or decode, the viewer logs a warning and loads the full scene exactly as without a LOD. The LOD has no PLY fallback of its own.
5. If the full SPZ downloads but will not decode, the PLY fallback (§7.6) loads behind the LOD and the badge shows the fallback notice. If the full scene fails for good, the LOD is removed and rotation stops. The usual error (with "Reload scene" for a download failure) is then shown alone.
6. One `AbortController` covers both downloads. Unmount, a source change or an engine rebuild aborts them, and every mesh not yet on screen is disposed once its load settles.

**Measured** (2026-12-07, the S4 Brush scene, 233,586 splats): the full SPZ is 4.98 MB and the LOD is 862,748 bytes, 5.8× smaller. The scale factor was 1.010, conversion took 0.14 s, and the LOD's bounding box frames the same view as the full scene. A second Brush scene gave a LOD of 857,049 bytes (factor 1.012).

**Not built.** Several LOD levels or tiling, a LOD for the S11 preview, and Spark's own paged LOD formats.

### 7.14 Alignment checkpoints (S13, PRD R3.6)

A retry used to rerun every stage. Alignment (COLMAP) is the expensive one, 6–11 minutes for 64 photos on the Mac, and its inputs cannot change after submit (I5). So after a fresh alignment the worker saves it, and a later attempt of the same capture reuses it and starts at undistortion (Brush) or at `transforms.json` (Nerfstudio).

**Archive.** A gzip tar (PAX) written by `gpu-worker/checkpoint.py`, standard library only:
- `manifest.json`: `{ format: 1, backend, version, inputs, frames, registered }`.
- The backend's metadata: `alignment.json` for Brush, or `transforms.json` as `ns-process-data` wrote it for Nerfstudio.
- The selected sparse model as `model/*.bin`. `cameras.bin`, `images.bin` and `points3D.bin` are required; pycolmap's `rigs.bin` and `frames.bin` come along. For Brush this is the gravity-aligned model that `alignment.json` names under `model`.

It never holds images or undistorted outputs. Members have fixed metadata (mode 0644, mtime 0, no owner), and gzip runs at level 6, because level 9 was 15 times slower for 0.6% less. The 64-photo South Building set packs to 9.0 MB, from 23.9 MB of model files ([run log](../plan/runs/2026-12-06-s13-reuse.md)).

**Inputs digest.** SHA-256 seeded with `spatial-camera-inputs-1\0`, then `name\0size\0sha256(content)\n` for every file in the job's `photos/` folder, sorted by name. It is computed after the frames are final: downloaded photos are named `frame_NNNNN` in manifest order, and a video's frames come out of extraction (§7.11). A photo capture's inputs are frozen (I5). A video is re-extracted on every attempt, so its frames must come out byte-identical (same ffmpeg build, same selection), or the digest differs and the attempt aligns in full. That is the "frames must match exactly" rule, and it errs towards a full alignment.

**Version tag.** The checkpoint names the aligner that made it:
- Brush: `mac-colmap-1@<--max-resolution>+pycolmap<version>`. SIFT runs at the undistortion size, so a different resolution is a different alignment.
- Nerfstudio: `ns-process-data-1+ns<version>`.

The package version is read with `importlib.metadata`, limited to `[A-Za-z0-9._-]` and 32 characters. If it cannot be read, the worker neither saves nor reuses checkpoints: two unknown installs must not share an alignment. Bumping the `-1` retires every existing checkpoint, which is how a change to the alignment code itself is handled. The tag does not include the COLMAP binary that Nerfstudio calls, or pycolmap's own build options.

**Save** (`Worker.save_checkpoint`). After a fresh alignment, right after the PATCH to `training` (which sends `alignment_ratio`), the worker:
1. packs the checkpoint into the job folder;
2. checks that the model directory is inside the job folder and the archive is at most 64 MB;
3. sends `PUT /api/worker/:id/checkpoint` with `X-Checkpoint-Backend`, `X-Checkpoint-Version` and `X-Checkpoint-Inputs`. This goes through `upload_result` with the first two retry delays and a `training` heartbeat as the confirming probe.

It is best effort. A 404 from a server without the route, a 400 or 413, a pack error or a failed retry is logged ("alignment checkpoint not saved …; a retry will align again"), and training goes on. Only a lost lease (409, 401/403, or the heartbeat's own lease loss) fails the attempt, as in any stage. An attempt that reused a checkpoint does not upload it again.

**Server** (`worker/api.ts`). The PUT is a job route, so the lease must match and be fresh before anything is read. Then:
1. The status must be `training` or `exporting`, so the attempt's own alignment has finished; otherwise 409 "Alignment has not finished for this attempt." The three headers must be well formed, else 400.
2. The body is streamed to a fresh key `{id}/checkpoints/alignment.{uuid}.tar.gz` by `storeSplat`, with `Content-Length` 1 B–64 MB (`MAX_CHECKPOINT_BYTES`; 413 above) and a gzip signature (400 otherwise). The API checks nothing else: the archive is opaque to it, and the worker that downloads it validates every member.
3. One `committing()` batch reads the current `checkpoint_key` and runs `UPDATE captures SET checkpoint_key=?, checkpoint_bytes=?, checkpoint_backend=?, checkpoint_version=?, checkpoint_inputs=? WHERE id=? AND lease=? AND status IN ('training','exporting') AND updated_at >= done − 10 min`.
4. If that UPDATE matches no row (the lease was lost or went stale, the capture failed, or it is being deleted), the new object is deleted, a stale lease expires the capture, and the PUT returns 409. The capture keeps whatever checkpoint it had.
5. Otherwise the replaced object, if any, is deleted. The newest recorded checkpoint wins. Because the read and the UPDATE run in one batch, two PUTs that commit in either order each delete exactly the key they replaced.

The columns are not in `UNPUBLISHED_CLEARED`, so no claim, failure, expiry, publication or resubmit clears them. The key lives outside `attempts/`, so attempt collection never lists it (§7.7). It is removed with the capture: `{id}/` is purged, and the orphan sweep covers it (§7.10).

**Offer.** The claim's `RETURNING` reads the five columns, and every job carries `checkpoint: { backend, version, inputs, bytes }` or `checkpoint: null`. The R2 key is never sent. `GET /api/worker/:id/checkpoint` streams the object to the lease holder in any active state, or returns 404 when there is none. No owner or share route reads these columns. The owner's capture JSON lists named fields only, and `SHARED_SELECT` names its columns, so the checkpoint is not even exposed as a flag.

**Reuse** (`Worker._process`). After the photos are downloaded (or the frames extracted) and after any fast preview (§7.12), the capture is `aligning`. The worker then:
1. Computes its version tag and inputs digest. It skips reuse when the job has no `checkpoint` key (a server that predates S13), when the version is unknown, or when the advert's `(backend, version, inputs)` differs from its own. It downloads nothing in those cases.
2. Checks the advertised size (an integer, 1 B–64 MB), then downloads into `checkpoint.tar.gz`. The download stops one byte past the advertised size, so an oversized body cannot fill the disk, and any size other than the advertised one is refused.
3. Runs `checkpoint.restore` into a new directory `checkpoint/`:
   - The archive must be 1 B–64 MB and decompress to at most 257 MB. A first pass inflates and discards it, so a gzip bomb is refused before `tarfile` parses a header.
   - Members are read one by one, never with `extractall`. Each must be a regular file whose name matches `manifest.json | alignment.json | transforms.json | model/[A-Za-z0-9_]{1,64}.bin`, so there are no absolute paths, no `..`, and no links, devices or directories. There are at most 64 members, each at most 192 MB and 256 MB in total, with no duplicates. Each is written with `open("xb")`, so nothing existing is followed or replaced, and must be exactly its declared size.
   - The manifest must have `format` 1, the attempt's backend, version, inputs and frame count, and a `registered` count of 1…frames. The metadata must parse, and the three model files must be present.
4. Runs the shortened align step (§4). Brush runs `mac_pipeline.py --reuse checkpoint`, which re-checks the model: every image it names must be one of the photos, the 60% registration rule must hold, and the model must have 3D points. It then undistorts and writes `alignment.json` with `reused: true`. Nerfstudio links the frames as `checkpoint-frames/frame_00001…` (the names `ns-process-data` gives its copies, which the saved model already uses), copies the model to `dataset/colmap/sparse/0`, runs `ns-process-data images --skip-colmap`, and requires the regenerated `transforms.json` to equal the saved one (numbers to 1e−9).
5. Sends the PATCH to `training` with `alignment_ratio` = registered / frames, exactly as after a fresh alignment (ADR-0005). The ratio comes from the reused `alignment.json` or `transforms.json`.

Any failure in steps 2–4 is logged ("the saved alignment is unusable (…)" or "reusing the saved alignment failed (…)"). This covers HTTP 404 or 5xx, a short or long body, a corrupt or hostile archive, a manifest that does not match, and a failed `--reuse` or `--skip-colmap` step. The worker deletes the archive and any partial `dataset/`, and aligns from scratch in the same attempt. That fresh alignment then uploads a new checkpoint, which replaces the unusable one. A 401, 403 or 409 on the download means the lease is lost, and the attempt fails with "The processing lease was lost." as in any stage.

**Interactions.**
- *Preview* (§7.12): unchanged and not checkpointed. A retry rebuilds it before reusing the full alignment.
- *Resubmit*: keeps the checkpoint. That is its purpose.
- *Owner delete*: `{id}/` is purged, checkpoint included (§7.10).
- *A capture that becomes `ready`*: keeps its checkpoint until the owner deletes it. `ready` is terminal, so nothing reads it again. It is at most 64 MB per capture, and about 9 MB for 64 photos.

**Risks.**
- The Nerfstudio path is covered by unit tests with a mocked `ns-process-data`, but has not been run against real Nerfstudio (no CUDA host). If `--skip-colmap` rewrites `transforms.json` differently, the equality check fails and the worker aligns in full, so the cost is a wasted minute, not a wrong scene.
- If deleting a replaced checkpoint fails, it is logged and the object stays under `{id}/checkpoints/` until the capture is deleted.

### 7.15 View in VR (S16, PRD R5.5)

Where the browser can start an `immersive-vr` WebXR session, the viewer (Studio, share page and embed) offers **View in VR** through Spark's `SparkXr`. The pure parts (detection, the button's state machine, the start pose and speed) are in `lib/viewer-xr.ts`, tested by `tests/viewer-xr.test.mjs`. The session itself is in `components/SplatViewer.tsx`. `tests/browser/webxr.spec.ts` drives the button against a stubbed `navigator.xr`.

**Detection.**
- `createEngine` asks `navigator.xr.isSessionSupported("immersive-vr")` while the 3D modules download. No `navigator.xr` (most desktop browsers), a rejection (a cross-origin iframe without `xr-spatial-tracking`) or any answer but `true` means unsupported. The check never throws.
- When it says yes, the engine creates `SparkXr` with a detached button element, so Spark adds nothing to the page. Spark checks again and reports phones (`isLikelyMobilePhone`) as unsupported; its `onReady` sets the state. Spark reports its own errors with `alert()`, so a rejected check is stopped before it reaches Spark.
- If the answer is yes within 1 s, the engine creates the WebGL2 context itself, with three's default attributes plus `xrCompatible: true`. Entering VR then skips `makeXRCompatible`, which on a multi-GPU machine can lose the context. A slower answer only loses this head start; the viewer never waits longer.

**Button and status.**
- The button is shown only when support is confirmed and a scene or its LOD is on screen. It is hidden while loading, after an error and while the context is lost. Once a session is starting or running, it stays, so the way out never disappears.
- It is a real `<button>` after Fullscreen, named "View in VR", or "Exit VR" while presenting, with `aria-disabled` while starting.
- A `role="status"` paragraph announces "Entering VR…", "Viewing in VR. Use the headset, or press Exit VR here, to leave.", "Left VR." and, on failure, "VR could not start. Check that the headset is connected and that the browser may use it, then try again." It is shown on the canvas, in place of the controls hint, while VR starts or runs and after a failure; "Left VR." is only read out. A new scene clears a stale message, and a new engine starts detection over.

**Entering.**
- The click calls `SparkXr.toggleXr()` synchronously, because a browser grants a session only to a user gesture. Just before, the viewer installs its VR loop with `renderer.setAnimationLoop`; until the session starts, the loop gets no `XRFrame` and draws nothing.
- Spark requests the session (`local` reference space, framebuffer scale 0.5, `renderer.xr.enabled`) and hands it to three. three then runs the loop at the headset's frame rate and stops its window loop.
- Spark logs every failure (refused, no device, a lost context) with `console.error` and resolves. The viewer reads "no `sessionstart` by the time `toggleXr` resolves" as a failure: it ends any session that was granted anyway, clears the loop and shows the failure.

**In VR.**
- The headset drives its own camera inside a rig group. On `sessionstart` the rig is placed at the desktop camera, level, facing the orbit target (`vrStartYaw`); `local` space puts the head at the rig's origin.
- The rig is never scaled, because SparkRenderer ignores a camera parent's scale, so the scene is seen at its reconstruction scale. Each frame copies the desktop camera's near and far planes, which `place()` sets for the scene.
- The desktop camera and OrbitControls are not touched. While presenting, on-demand desktop renders and resizes are skipped, because three sizes the canvas for the headset.
- **Controls** are Spark's default mapping with `moveDirection`, so movement follows the head's heading but stays level:

  | Input | Action |
  |---|---|
  | Left thumbstick | Move. Speed is a quarter of the desktop framing distance per second (`vrMoveSpeed`), since a reconstruction has no fixed scale. |
  | Left trigger / left grip | Up / down |
  | Right thumbstick (left-right) | Smooth turn, 4 rad/s, about the head |
  | Right trigger / right grip | Move ×5 / ×0.2 |

  Hand tracking is not requested, and tracked hands give no locomotion, so a hands-only headset (Vision Pro) gets head-tracked viewing. If controller input throws, one warning is logged and head tracking carries on.

**Leaving.**
- A session ends on any of these:
  - Exit VR.
  - The headset's own exit.
  - The session becoming `visible-blurred`, for example the Quest system menu. Spark ends it.
  - A new scene, including a Studio preview update.
  - A scene that fails to load.
  - Unmount, or an engine rebuild.
  - A lost WebGL context. The lost-context UI follows, and the rebuilt engine starts without a session.
- Exit while the session is still starting ends it the moment it starts.
- On `sessionend`, three restores the canvas size and pixel ratio it saved, then restarts its window loop. The viewer clears that loop, because the desktop renders on demand. It sets the pixel ratio and size again, for a window resized meanwhile or a session that ended during setup, and renders the desktop view as it was. Keyboard control never changed.
- Disposal ends the session while the context still exists and removes the viewer's `sessionstart`/`sessionend` listeners. `renderer.dispose()` removes three's, so a session that ends late restarts no loop.

**A LOD swap during VR** (§7.13) replaces the mesh on the same renderer and scene, within the same load. The session continues and the rig stays where it is. The desktop camera may be reframed, and the next VR frame uses the full scene's near and far planes.

**Embeds.** The Share panel's snippet allows `xr-spatial-tracking` (§7.9). An embed copied before S16 has no VR button until the host page adds it. The app sends no `Permissions-Policy` header, so the default allowlist (`self`) applies to the page and embed.

**Verified** without a headset:
- Unit tests for detection and the state machine.
- The stubbed browser test.
- `npm run build`.

The session code follows three 0.186 and Spark 2.3 as read from their source. It has **not** been run on a headset.

**Not built.**
- Snap turn and teleport.
- Locomotion with tracked hands.
- `immersive-ar`.
- Scaling the scene to room size.
- Phone VR. Spark turns phones down, so phones show no button.
- A framebuffer scale above Spark's 0.5.

### 7.16 Owner quotas and request bodies (S18a, audit F2 and F5)

**Quotas.** Two per-owner caps, constants in `lib/validation.ts`:

| Constant | Value | Counts |
|---|---|---|
| `MAX_ACTIVE_CAPTURES` | 10 | The owner's captures in `uploading`, `queued`, `previewing`, `aligning`, `training` or `exporting` |
| `MAX_OWNER_STORAGE_BYTES` | 20 GiB (shown as "20 GB") | Over the owner's captures that are not `deleting`: the declared bytes of every photo, the declared video bytes while the video exists or is still uploading, and the stored result, SPZ, LOD, preview and checkpoint bytes |

- **Create** (`POST /api/captures`, photos or video) is one `INSERT … SELECT … WHERE active < 10 AND stored + declared ≤ 20 GiB`, so concurrent creates cannot overshoot either cap (a test fires three at nine active and gets one 201 and two 409s). When it inserts nothing, one read picks the message: `You already have 10 captures uploading or processing. Wait for one to finish, or delete one that is still uploading, then try again.` or `This capture would take your storage past 20 GB (X GB used). Delete captures you no longer need, then try again.`. Both are 409, which the Studio shows as it shows any create error.
- **Resubmit** of a `failed` capture carries `AND (status='uploading' OR active < 10)` in its conditional UPDATE and answers 409 with the first message when the owner is at the cap. Submitting an `uploading` capture never trips it, because that capture is already counted.
- A ready, failed or deleted capture frees its active slot; deleting a capture frees its bytes.
- Not covered. Storage is checked when bytes are declared, so a result that lands later (a PLY of up to 90 MB, its SPZ, LOD and checkpoint) can take an owner slightly past the cap; the next create is then refused. Since S24 claims rotate between queued owners (§7.18); this balances job starts, not GPU time.

**Request bodies.** Every JSON body is read as it streams and refused once it passes its cap, before more is buffered (`boundedBody` in `worker/api.ts`), whether or not it declares a `Content-Length`:
- the worker claim, 4 KB (`CLAIM_BODY_BYTES`), else 413 `File is too large.` and nothing is claimed;
- share create and settings, 4 KB, else 400 `Invalid share settings.`;
- every other JSON body (manifests, rename, status, video completion), 128 KB, else 413.

### 7.17 Operations status and cron heartbeat (S20)

**Cron heartbeat.** `handleScheduled` adds `INSERT INTO worker_health (id,last_seen) VALUES ('cron',now) ON CONFLICT(id) DO UPDATE SET last_seen=excluded.last_seen` to the lease sweep's batch, the run's first subrequest. The heartbeat therefore costs no subrequest (the budgets in §7.7 and §7.10 are unchanged), and it records that a run started: a run that fails after the sweep still counts. `worker_health` needs no migration. The GPU worker keeps its `'gpu'` row, and `/api/health` reads only that row for "Processor connected", so the cron row cannot fake a worker.

**`GET /api/worker/status`.** Behind `verifyWorker` like every worker route (401 on a wrong token, 503 with none configured), without a lease. It is matched before the `'gpu'` heartbeat, so polling it never makes the Studio show "Processor connected". It answers from one D1 batch of two statements:

| Field | Meaning |
|---|---|
| `captures` | `COUNT(*)` per status, every status listed, 0 when none |
| `oldest_queued_age_s` | Seconds since `MIN(COALESCE(queued_at, updated_at))` over `queued` rows; null with none |
| `stuck_deletions` | `deleting` rows with `gc_pending>0` and `updated_at` more than 15 min old (three missed runs), or tombstones (`gc_pending=0`) more than 15 min past the 1-hour grace (§7.10) |
| `failed_last_24h` | `failed` rows with `failed_at` in the last 24 hours |
| `gc_gave_up` | `ready` or `failed` rows with `gc_pending > GC_MAX_FAILURES` (5), which collection no longer selects (§7.7) |
| `worker_seen_age_s` | Seconds since the `'gpu'` row's `last_seen`; null with none |
| `cron_run_age_s` | Seconds since the `'cron'` row's `last_seen`; null with none |

It never returns a capture id, owner, name, object key, lease or error text; a test plants such values in every capture state and checks the body for them. Not covered: a purge that throws moves `updated_at` forward (§7.10), so a deletion that keeps failing never counts as stuck. It shows only as `captures.deleting` not falling and a logged error every run.

**`gpu-worker/worker.py --check`.** One GET of the status route with the worker's token and `SPATIAL_GATEWAY_HEADERS`, under the client rules of §3 (no redirects, no `http_proxy`). It claims nothing and takes no lease. On success it prints `OK: <url> accepts this WORKER_TOKEN through the gateway; N captures queued.` and exits 0. Otherwise it exits 1 with the cause: a JSON `error` is the app's answer (401 the token differs, 503 the site has none, 404 the site predates S20); any other status, a 3xx included, is the gateway's; a 200 that is not the status JSON means something other than the app answered. The check runs before the backend's tool checks, so it works on a machine that cannot train yet. `--status` also prints the status JSON.

**`npm run smoke:prod <url>`** (`scripts/smoke-prod.mjs`). GET requests only, none of which writes. It passes when `/api/captures` with a forged `oai-authenticated-user-email` and no session answers 401, 403, a redirect or an HTML sign-in page and never the captures list (F1; any other answer fails as inconclusive); `/s/<random token>` answers the Worker's 404 page; `/privacy`, `/terms`, `/third-party-notices.txt` and `/favicon.svg` answer 200 without a redirect, with their type and what only the app's file holds (the page's heading, the notices' first line, an SVG); one `.js` or `.css` file under `/_next/static/` that the privacy page references answers 200 with a JavaScript or CSS type; the status route answers its JSON to the token and gateway headers; and `cron_run_age_s` is at most 600. It prints `PASS` or `FAIL` per check, exits 1 if any failed (2 on a usage error) and never prints the token or the headers. Not covered: the forged header is checked only without a session; the signed-in case needs two accounts (docs/DEPLOY.md step 8).

**Private operations (S29).** `npm run smoke:private -- <origin>` uses signed-out GET requests to the home page, unknown share link, legal pages, notices, favicon and `/api/health` with a forged identity on the health request only. The fully gated Sites profile expects 401 on each. It uses service headers only on `/api/worker/status`. With no processor token, this must be the API's 401 response. With the token, check the expected per-state counts and age fields, a scheduled heartbeat at most 600 seconds old and zero stuck deletions or abandoned cleanups. Missing, negative or malformed measurements fail the check. The fully gated profile makes no claim about public sharing or signed-in permissions.

The Python transport sends `SpatialCamera-Worker` as the default User-Agent on both API calls and downloads. A gateway-specific User-Agent configured by the operator takes precedence. The Python probe displays only the counts and nullable ages listed above. Both clients distinguish the known API errors from arbitrary gateway responses and omit redirect destinations and unknown error payloads.

#### Processor configuration (S31)

The processor accepts one of `--gateway-headers-file` and `SPATIAL_GATEWAY_HEADERS`, or neither. The file must be a UTF-8 regular file of at most 16 KiB owned by the effective user, mode 0400 or 0600. The last path component cannot be a symbolic link. The worker checks the open descriptor. Both inputs use a JSON object whose keys are unique HTTP header names ignoring case and whose values are printable ASCII strings. Reject transport headers, owner identity assertions, forwarding headers, worker authentication and job leases. A configuration error exits 2 before making a request. Diagnostics omit header contents.

The worker excludes `WORKER_TOKEN`, `SPATIAL_GATEWAY_HEADERS` and `MAINTENANCE_TOKEN` from the environments of the startup probe, Mac keep-awake utility and processing stages. These tools still run as the same trusted operating-system user. File permissions and operator access controls remain necessary.

HTTPS requires certificate and hostname verification. On macOS only, if Python has neither a default CA file nor directory and both trust override variables are absent, the worker can use `/etc/ssl/cert.pem`. An unavailable bundle leaves Python’s default verification in effect. The worker never retries a failed verification against a different trust store. The [setup guide](../WORKER.md#save-service-headers) covers explicit settings and service files.

### 7.18 Trusted operator and fair starts (S24)

ADR-0011 selects one dedicated deployment per invited lab, with its own D1, R2, gateway allowlist and worker token. `WORKER_TOKEN` remains deployment-wide: its holder can claim and process every account's inputs. This is trusted operator access, not tenant-scoped compute. Owner HTTP authorization, lease validation and opt-in sharing are unchanged.

Migration `0009_owner_dispatch` adds `owner_dispatch(owner PRIMARY KEY, last_turn INTEGER NOT NULL)`. A claim chooses the queued row ordered by `COALESCE(last_turn,0)`, `COALESCE(queued_at,created_at)`, `created_at`, then `id`. New owners get their first turn before previously served owners. For a fixed set of continuously queued owners this rotates starts; jobs are non-preemptive, with no equal-GPU-time or maximum-wait guarantee. Fresh account creation is controlled by the lab gateway allowlist.

The guarded claim UPDATE and an upsert assigning the selected owner `MAX(last_turn)+1` execute in one D1 batch transaction. The upsert selects only the newly leased row; an empty queue records no turn. Concurrent claims see committed turns, so one owner's backlog cannot monopolize starts. Retries use their new submission time. Wall-clock ties do not collapse turn order. Final tombstone removal deletes the scheduling record in the same transaction only if that owner's last capture is being removed; deletion of one of several captures retains it. A returning owner with no retained captures starts as new.

Validation: `tests/scheduling.test.mjs` checks unequal backlogs, submission order and legacy timestamps, concurrent unique claims, rollback after a scheduling write failure, empty claims and cleanup after the final tombstone. This is fairness by number of starts only; it is not a security isolation mechanism.

### 7.19 Owner capture report (S26)

`GET /api/captures/:id/report.json` reads one owner-authorized capture after the usual stale-lease check. No stored report or extra query is needed. An unauthenticated request receives 401. Another owner, a missing capture or a deleting capture receives 404. A visible nonterminal capture returns 409. Other methods return 405 for a visible capture. A share link grants no access.

A successful response is an `application/json` attachment named `capture-<id>-report.json` with `Cache-Control: private, no-store`. This is the complete v1 allowlist. A consumer should ignore new artifact names it does not use.

| Field | Meaning |
|---|---|
| `schema_version`, `scope` | Integer `1` and literal `current_attempt`. Re-submission replaces the measurements. |
| `capture_id`, `source_kind`, `status` | Capture identifier, `photos` or `video`, and `ready` or `failed`. |
| `declared_photo_count`, `extracted_frame_count` | Count from the photo manifest, null for video. Extracted frame count is null when unrecorded. |
| `alignment_ratio` | Worker-reported fraction in [0, 1] or null. A zero is a measurement. A fraction alone cannot determine which frames registered. |
| `timestamps_ms` | Keys `queued`, `previewing`, `aligning`, `training`, `exporting`, `ready`, `failed`. Each is the stage entry time in Unix epoch milliseconds or null. No substitution from creation or last-update time. |
| `artifacts` | Empty object on failure. Ready reports list `ply` at `/api/captures/:id/result.ply?download` even for legacy PLYs. Published `spz` and `lod_spz` use `/scene` and `/scene?lod=0` under the same capture. Each entry contains `bytes` (null if unrecorded) and a same-origin `path` requiring owner sign-in. Requested photo packages add the ZIP and paired hashes in [§7.20](#720-registered-photos-and-cameras-s27). |

Only published results qualify. Exclude original inputs, capture and file names, identities, free-text errors, storage keys, machine paths, checkpoint data, preview files, leases and share tokens. The Studio warns the owner to save the report before a retry and checks the capture, status and submission time again before saving. Deletion stops subsequent downloads. It cannot recall a local copy.

### 7.20 Registered photos and cameras (S27)

**Request and scheduling.** A new photo manifest may include the boolean `research_export`. It defaults to false. A true video request or an invalid type receives 400. The owner cannot change this choice by renaming, resuming or retrying. Migration 0010 leaves all existing captures opted out. Studio clears the choice when the photo selection changes. Opening another capture cancels an outstanding lookup. Before uploading, the client checks the latest capture ID, upload state and stored choice.

Only a processor sending `research_export: true` to `POST /api/worker/claim` is eligible for these jobs. The Brush processor advertises support with the exporter installed and pycolmap 3.13.0. All others may continue taking normal jobs. The fair queue selects the least recently served eligible account and its oldest eligible submission. Unsupported jobs keep their place for a compatible processor. A heartbeat on its own says nothing about this capability.

**Producer.** After full training, the Mac processor builds a ZIP from the undistorted model and its corresponding pixels. The maximum file size is 90 MiB. This is a required artifact when requested. Export failure fails the attempt. Checkpoint reuse regenerates undistorted pixels from the frozen inputs. The checkpoint and the original photo files never go into the ZIP.

| Member | v1 contract |
|---|---|
| `manifest.json` | First, stored, at most 256 KiB. Includes version 1, capture ID, PLY SHA-256, pycolmap version, training limits, gravity method and tilt, checkpoint reuse, coordinate conventions, cameras, frames and a file map. File entries give byte counts and SHA-256 for every other member. |
| `images/frame_NNNNN.jpg` or `.png` | Exactly the registered pixels used with the undistorted model. The zero-based index follows the ordered claim images. Every submitted ID occurs once in `frames`. Unregistered entries carry just ID and registration flag. Registered entries add path, image and camera IDs and a 3×4 `cam_from_world` matrix. |
| `sparse/*.bin` | COLMAP binary cameras, images and points3D, plus rigs and frames together when present. No other paths. The sparse members may be deflated. |

Each camera carries its model, dimensions and ordered parameters. Pinhole intrinsics describe the supplied pixels. Camera coordinates follow the [COLMAP convention](https://colmap.github.io/format.html#images-txt), X right, Y down and Z forward. Multiply a homogeneous world point by the exported matrix to get camera coordinates. Scale is unknown. Origin and heading are local, with an estimated up direction only when reported. Export applies no splat transform. Alignment to the PLY has not been independently measured.

**Transfer and publication.** The processor sends `PUT /api/worker/:id/research.zip` during `exporting` with its lease, length and `X-Research-SHA256` (lowercase hex) before the final PLY. The API checks the stored first member, capture and ordered frame IDs, path and size allowlist, ZIP directory and a [streaming checksum](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/#constructors). Member hashes, camera data, decoded pixels and projections are checked by the offline reader. Only a trusted operator may produce packages.

D1 conditionally records a fresh attempt key, size and both hashes while the lease remains live. The owner storage check subtracts the superseded package before adding its replacement. A size or remaining quota violation returns 413. The PLY is validated and hashed while streaming. Its final transaction requires the same lease, attempt prefix, package hash and PLY hash. An identical retry at a different attempt-local key is harmless. A missing or changed package cannot make the capture ready. Failed, expired or superseded attempts lose their package references. The collector keeps the winning package beside the published scene. Deletion purges the entire capture prefix.

**Access.** The owner sees `research_export` as 0 or 1, and `research_bytes` only after publication. `GET /api/captures/:id/research.zip` serves the ready ZIP as a private, non-cacheable attachment. Missing or unpublished packages and other accounts receive 404. Share pages and embeds never expose the report, ZIP or cameras, even when PLY download is enabled. The v1 report adds `artifacts.colmap_zip` with `bytes`, `path`, `sha256` and adds `sha256` to `artifacts.ply` for this pair. Keep copies and backups within the lab’s agreed retention period.

**Video measurement.** A status PATCH may include `metrics.extracted_frame_count` for a video, an integer from 1 to 200. The processor reports the actual number selected for alignment when known, including on failure. A retry clears it. Photo reports and unmeasured videos retain null. No video frames are exported.

**Acceptance.** Use the [independent import procedure](../plan/lab-pilot.md#check-a-downloaded-package) and record image and observation counts, missing frames, residuals, corrections and importer version. [Local evidence](../plan/runs/2027-01-01-s27.md) covers one Mac scene and synthetic negative controls.

### 7.21 One-time operator maintenance (S30, X4 and R5.3)

The optional `MAINTENANCE_TOKEN` must contain 64 lowercase hex digits and differ from `WORKER_TOKEN`. Disabled routes return 404. The client sends a Bearer token using the deployment operator's service access. A visitor identity, processor token or share token grants no maintenance access. Neither route claims work or records a processor or scheduled heartbeat.

**GET `/api/maintenance/status`.** A single D1 query and an R2 list limited to one entry check both bindings without writes. The response contains counts for stale active leases, deletions due for a pass, collectible terminal attempts and abandoned collections. It also contains ages in whole seconds for the last cron start, manual start and manual completion. An unseen event has a null age. It returns no capture records, filenames, storage keys, user identities or credentials. This check does not enumerate orphan objects.

**POST `/api/maintenance/run`.** Require the exact path, an empty body, no query parameters and `X-Spatial-Maintenance: run`. Reject cross-site writes. One conditional D1 statement uses the existing `worker_health` table to admit a start. A scheduled age through 600 seconds blocks admission (409). Only one manual start can win per five minutes across isolates (429 for a competing request). Failure retains the cooldown.

An admitted run expires stale leases, then uses the same bounded purge, attempt collection and orphan sweep as §7.10. The pass uses up to 43 storage calls including admission, the lease sweep and completion. A failure in one cleanup phase still permits the next phase to run. A failed phase, capture operation or multipart cancellation prevents a clean completion marker and yields 503. Cleanup that already happened is permanent. A successful response counts expired leases, removed capture rows, captures whose collection mark cleared, and orphan objects deleted. Unfinished work stays eligible according to existing limits and retention rules. A late completion cannot mark a newer start complete. Scheduled execution can resume independently.

The CLI requires an explicit origin and either `--check` or `--run`. It refuses redirects, sends one request and outputs only validated aggregate fields. See the [operator procedure](../DEPLOY.md#one-operator-pass-when-scheduled-cleanup-is-missing).

## 8. Client-side preparation (S6, S9, S14, S19; R1.3, R1.4, R1.6)

Everything here runs in the browser before upload. The server contract is unchanged: it accepts JPG/PNG only (§7.2).

### 8.1 HEIC/HEIF → JPEG

1. **Detection** (`lib/capture-prep/heic.ts`): by extension (`.heic`, `.heif`, `.hif`) or MIME type (`image/heic`, `image/heif` and the `-sequence` forms). iPhone files often arrive with an empty `type`; when neither the name nor the type decides, the first 64 bytes are sniffed for an ISO-BMFF `ftyp` box with a HEVC brand (`heic`, `heix`, `heim`, `heis`, `hevc`, `hevx`, …). The generic `mif1`/`msf1` brands count only when a HEVC brand is also listed, so AVIF is not treated as HEIC.
2. **Size check**. S18a (audit F11): a HEIC file over `MAX_HEIC_SOURCE_BYTES` (64 MB) is refused before any byte is read, by the worker and by `useCapturePrep`, with "Not converted: this HEIC file is over 64 MB. Export it as a JPEG and add it again." It takes no slot under the 200-photo limit. Then (`dimensions.ts`): before any decode the worker reads the first 256 KB and takes the largest `ispe` box. Photos over `MAX_DECODE_PIXELS` (50 MP; a 48 MP iPhone photo fits) are refused with their size in the message, so the worker never allocates their pixels. `decodeHeif` repeats the check on libheif's reported size before it allocates the RGBA buffer. When the header has no `ispe` and the browser decodes the file natively, the bitmap's size is checked too (`withinDecodeLimit`): an oversized bitmap is closed and refused rather than drawn to a canvas.
3. **Decode** (`heic.worker.ts`, a module worker; pool of `min(2, cores − 1)`, 60 s watchdog per photo): native `createImageBitmap(file)` first (Safari decodes HEIC itself). If that fails, the worker lazily `import()`s `libheif-loader.ts`, which loads **libheif-js 1.23.5** (libheif 1.23.5 and libde265 1.0.15 compiled to WebAssembly, **LGPL-3.0**). The build emits two files, fetched only when the first HEIC needs them: `_next/static/workers/<id>-<hash>.js` (~90 KB, the Emscripten glue with its `/*! @license` banner kept) and `_next/static/libheif-<hash>.wasm` (~1.4 MB), which the loader fetches by URL and passes in as `wasmBinary`. Neither the main bundle nor Studio contains them. The `.wasm` file is the library itself and can be swapped without touching our code; `public/third-party-notices.txt` (linked from the page footer as "Third-party notices") carries the attribution, exact source links, the licence text and replacement steps. S19: `npm run notices` generates that file from the npm packages the build ships to the browser (`build/third-party-vite-plugin.ts` records them), with each package's full licence files; the libheif-js section comes from `scripts/third-party-notices/libheif-js.txt`, written for 1.23.5, and the script stops on any other version. CI runs `npm run notices:check`, which fails when the committed file is stale. libheif applies the `irot`/`imir`/`clap` transforms, so the decoded pixels are already upright, and the JPEG's EXIF (below) says Orientation = 1.
4. **Encode**: `OffscreenCanvas.convertToBlob({ type: "image/jpeg", quality: 0.92 })` on a white background. If the result exceeds `MAX_IMAGE_BYTES` (20 MB), `nextEncodeAttempt` steps through quality 0.85 → 0.75 → 0.65, then downscales by `min(0.9, √(limit / bytes) × 0.95)` per step. Below 25 % of the original size it gives up with a message. **Name**: the original extension is kept before `.jpg` (`IMG_0001.HEIC` → `IMG_0001.heic.jpg`), so a converted photo never takes the name of a real `IMG_0001.jpg` in the same set. If a *different* photo (other size) already has that name in the selection or the batch, ` (2)`, ` (3)`, … is added (`convertedNames`). The name is deterministic, so adding the same HEIC again is still dropped by Studio's name + size check, and the upload/resume matcher (name, size) finds exactly one file per manifest row. The server does not reject duplicate names within a capture (`validateManifest` has no such check): each image is stored under its own id (`{captureId}/uploads/{imageId}/{nonce}` in R2), and the GPU worker names frames by index, so a clash never overwrites data. It only made the rows ambiguous to people and to the resume prompt.
5. **UI**: one status per file (`queued → loading decoder → decoding → encoding → done/failed/cancelled`), a progress bar, a **Cancel conversion** button, and a note while the decoder downloads. A failure lists the file with a specific action, for example "This HEIC file could not be read; it may be damaged or use an unsupported variant. Export it as JPEG instead (iPhone: Settings › Camera › Formats › Most Compatible …)". A failed file is left out; the others continue. The pool tells apart a worker that failed to load ("the converter could not be downloaded") from one that crashed mid-photo (usually out of memory); either fails only that photo, and a crashed worker is discarded rather than reused. Only as many HEICs as there are free slots under the 200-photo limit are converted; the rest are reported as skipped. A slot is used only by a HEIC that will actually be added (`heicOverLimit`): a repeat of a HEIC earlier in the same add, or one whose converted copy is already selected, takes none. Converted files are cached by the *source* key (name, size and mtime of the HEIC) and store the final, renamed JPEG, so re-picking the same folder does not re-decode. A `WeakMap` links each converted file back to its source; after every selection change the cache keeps only sources whose JPEG is still selected or whose conversion is still running, so the entry goes when the photo leaves the selection.
6. **Lifecycle** (`components/useCapturePrep.ts`): one add at a time. The dropzone and the upload button stay disabled from the drop until conversion *and* validation finish; Studio re-reads the live selection after every await, so a Clear, a thumbnail removal or an upload in the meantime is never undone. Clear, removing a photo and leaving the page abort the queued and running worker jobs for it, and results that arrive afterwards are ignored. Studio checks the add's abort signal again after its validation loop (and on the error path), so a Clear during validation brings back neither photos nor a stale error. While an add runs, a window-level guard (`components/useDropGuard.ts`) cancels the browser's default for file drops anywhere on the page, so a drop cannot navigate the tab away; it shows "Wait for the photos being added to finish." `WorkerPool.run` never rejects: every outcome, including a timeout, a crash or a cancellation, resolves to a typed result.

**EXIF (S14).** The converted JPEG keeps the camera fields that alignment uses, whichever decoder ran: they are read from the HEIC file itself, not from the decoder (`lib/capture-prep/exif.ts`, pure functions; `heic.worker.ts` wires them in). COLMAP takes its focal-length prior from FocalLengthIn35mmFilm, or from FocalLength plus the sensor width it looks up by Make and Model; without them it falls back to a default prior. DateTimeOriginal also lets the gap check (§8.2) put converted photos in shooting order.

1. **Find.** The worker reads the first 256 KB once and uses it for both the size check (step 2 above) and this. In the top-level `meta` box, `iinf` names the item of type `Exif` (`infe` versions 2–3), and `iloc` (versions 0–2; offset, length, base-offset and index fields of 0, 4 or 8 bytes) says where its bytes are: file offsets (construction method 0) or the `idat` box (method 1), in one or more extents. Then only those ranges are sliced from the file. Not read: data in another file, item-based construction (method 2), "rest of file" extents, ranges outside the file, and items over 1 MB (`MAX_EXIF_ITEM_BYTES`). The item is a 4-byte offset followed by a TIFF structure, the same structure a JPEG APP1 "Exif" segment holds.
2. **Read** (`readCameraExif`, either byte order). IFD0: Make and Model (printable ASCII only, trimmed, at most 64 characters). Exif IFD: FocalLength (a positive RATIONAL, at most 10 000 mm), FocalLengthIn35mmFilm (1–65 535), DateTimeOriginal (only a real calendar time; "0000:00:00 00:00:00" and 31 February are dropped) and SubSecTimeOriginal (only with a valid DateTimeOriginal). Each invalid value, or one whose offset points outside the structure, is dropped on its own.
3. **Write** (`exifApp1`). A minimal big-endian APP1 "Exif" segment: IFD0 with Make, Model, Orientation = 1 (the pixels are already upright, step 3 above) and a pointer to an Exif IFD with ExifVersion 0232 and the fields above. Only the fields that were read are written. It goes after SOI and the JFIF APP0 segment (`exifInsertionPoint`); a JPEG that somehow already has an Exif segment is left alone. The segment's bytes count toward the 20 MB limit in `nextEncodeAttempt` (step 4 above), so the final file still fits.
4. **Never carried: location.** For privacy, the GPS IFD (tag 0x8825) is never followed and no GPS tag is written, so a converted photo reaches the server with no position even when the HEIC had one. A JPEG picked directly keeps its own EXIF, less its location (§8.4). Also dropped: MakerNotes, lens, exposure, time-zone offsets, thumbnails, and the colour profile (below).
5. **No Exif item.** When the file has no Exif item, the item cannot be read, or the `meta` box lies beyond the first 256 KB, the JPEG is exactly the encoder's output with no EXIF, as before S14. COLMAP then falls back to its default focal-length prior, as it does for any photo without EXIF. The test fixture (`rotated-90cw.heic`) has an Exif item with no camera fields, so its JPEG gets an APP1 with Orientation = 1 only.

Known limitation, colour: there is no colour management on the libheif path. iPhone HEICs are Display P3 (an nclx and/or ICC `colr` box); libheif's RGB values are drawn to an sRGB canvas and the JPEG carries no ICC profile, so converted photos look slightly desaturated next to Safari's native decode (which is colour-managed). This does not affect geometry: alignment and training use the pixel structure, not absolute colour, and only the splat's colours come out a little duller. libheif-js 1.23.5 has no JS wrapper for the profile; `heif-decode.ts` notes where it would be read and `heic.worker.ts` where it would be applied.

libheif-js internals: `decodeHeif` frees the native context through `decoder.decoder` and `heif_context_free`, which are not public API. The dependency is pinned to exactly 1.23.5, and a test fails if an upgrade removes or retypes them.

### 8.2 Warn-only checks

`lib/capture-prep/analysis.worker.ts` (pool of `min(4, cores − 1)`, idle workers terminated after 20 s) measures each selected photo: the upright size is read from the JPEG/PNG header (SOF + EXIF orientation, or IHDR), then `createImageBitmap(blob, { resizeWidth, resizeHeight, resizeQuality: "high" })` decodes straight to ≤512 px, so a 48 MP photo never becomes a ~190 MB bitmap (a full decode plus a canvas downscale is the fallback when the header is unreadable) → `OffscreenCanvas` on a white background → Rec. 601 grayscale → the pure functions in `lib/capture-prep/metrics.ts`. In Chromium the resized decode is pixel-identical to the previous full decode plus "high" canvas downscale, so the calibration below still holds. Results are batched into React state every 120 ms. Nothing is blocked: the user can remove the flagged photos, or upload anyway. Removal always asks first: it lists how many photos and which ones, with **Remove** and **Keep them** buttons. The confirmation is a focusable group named by its question and takes focus when it opens. **Keep them** or Escape closes it and returns focus to the button that opened it; **Remove** moves focus to the "Photo checks" heading. The open confirmation follows the selection (`standingConfirmation` in `lib/capture-prep/confirm.ts`): photos removed elsewhere drop out of its list, and it closes when none remain, when the checks rerun, or when the panel is disabled; if focus was inside it, focus goes to the heading.

| Check | Metric | Rule | Constant |
|---|---|---|---|
| Blurry or low detail | Variance of the 4-neighbour Laplacian on the ≤512 px grayscale copy | `< 50`, or `< 0.3 ×` the selection median when ≥ 8 photos are measured | `BLUR_VARIANCE_MIN`, `BLUR_RELATIVE_FRACTION`, `BLUR_RELATIVE_MIN_PHOTOS` |
| Near-duplicates | 64-bit dHash (9×8 area-average, horizontal gradient) | Hamming ≤ 6 between *every* pair in a group (greedy complete linkage, in selection order), so a slow pan of distinct photos that differ by ≤ 6 bits from one to the next is not chained into one big group. The sharpest photo of each group is kept; the others count as extra copies (`PrepReport.extraCopies`) | `NEAR_DUPLICATE_MAX_DISTANCE` |
| Too few | Photos minus blurry minus extra copies | `< 30` usable (shown once the 12-photo minimum is met) | `RECOMMENDED_MIN_PHOTOS` |
| Overlap gaps (S14) | Support between neighbouring photos in shooting order: matched corner features that agree with one shift/zoom/small roll (see below) | Support `≤ 2`, or `≤ 6` when the pause before the later photo is `≥ 5 ×` the typical interval. Only the photos the other checks keep are compared; no remove action | `GAP_SUPPORT_MAX`, `GAP_WEAK_SUPPORT_MAX`, `GAP_TIME_RATIO` |

**Calibration** (headless Chromium, the same browser path):

- Blur score on COLMAP "south-building", 64 photos at 3072×2304:
  - Sharp: 688–2602 (median 1390).
  - With a full-resolution Gaussian blur of σ = 1: 608–1671. σ = 2: 355–988. σ = 4: 97–274. σ = 8: 13–34.
  - Relative to the set median: sharp 0.50–1.87×, σ = 2 0.26–0.71×, σ = 4 0.07–0.20×.
  - Sharp but featureless photos (macOS desert wallpapers) score 24–63, so the absolute floor sits just above the σ = 8 band. The warning therefore reads "low detail or blurry".
  - With these rules the 64 sharp photos produce no warnings. In a 176-photo mix of sharp, blurred, re-encoded and shifted copies, exactly the 32 copies with σ ≥ 4 were flagged. The σ ≤ 2 copies were not: at 512 px a 2 px blur is under a pixel, so it does little harm to alignment either.
- dHash Hamming distance:
  - Half-size re-encode at JPEG quality 60: 0–2 bits.
  - 1 % shift or zoom (hand-shake burst): 0–6. 3 %: 3–12.
  - Consecutive frames of the real walk-around: 12–43 (median 25). The closest of all 2016 distinct pairs is 11.
- Cost:
  - Median ~42 ms per 12 MP photo per worker.
  - 176 photos checked in ~2.6 s with 4 workers, and no main-thread task over 100 ms during the checks.
- The unit tests (`tests/capture-prep.test.mjs`) repeat the separation on a deterministic synthetic scene: sharp 1834, σ = 1 at 512 px 59, σ = 2 7.6.

**Overlap gaps (S14, R1.6).** Camera alignment links photos through the scene points they share. A stretch nobody photographed (walking on to the next side of a building without bridging shots) splits the capture into pieces or loses the photos after the gap. The check warns about neighbouring photos, in shooting order, that probably share too little. It never blocks and offers no removal: the fix is to take more photos. The pure functions are in `lib/capture-prep/overlap.ts`; the worker, the page and the calibration all run the same code.

1. **Features** (analysis worker, on the ≤512 px grayscale image the blur check already makes). Shi–Tomasi corners: the smaller eigenvalue of the Sobel structure tensor after a σ = 1 blur, summed with a σ = 1.5 window; local maxima in 5 × 5; corners under 1 % of the strongest are ignored. They are spread over an 8 × 6 grid, at two scales: full size, at most 300 corners and 8 per cell; and 0.7×, at most 120 and 4 per cell. Each corner gets a 256-bit BRIEF descriptor: fixed, seeded Gaussian test pairs in a 25 × 25 patch of the σ = 2-blurred image. Positions are stored as fractions of the long side. That gives about 420 features, 16.8 KB per photo, posted with the blur score and hash (`PhotoFeatures`, structured-cloned). The worker also reads DateTimeOriginal (+ SubSecTimeOriginal) from the JPEG header (`jpegCaptureTime`). A photo whose features or time cannot be read only drops out of this check.
2. **Shooting order** (`planGapCheck`). If *every* compared photo has an EXIF capture time, the photos are ordered by it: the camera clock is not changed by copying, and converted HEICs carry it too (§8.1). Otherwise they are ordered by the files' `lastModified`. The two are never mixed, because EXIF times have no time zone. Equal times keep the selection order. If the median interval between consecutive times is under 500 ms (`MIN_MEDIAN_INTERVAL_MS`: all times equal, or stamped by a copy or download), the times give no shooting order. The check is then **skipped**, and the panel says so: "Gap check skipped: capture times are missing or identical (for example after copying), so the shooting order is unknown." Fewer than two comparable photos gives no warning.
3. **Which photos.** Only once every photo is measured, and only photos that are readable, have features, and are not set aside by the other checks (blurry photos and extra near-duplicate copies, `report.redundant`). Removing a duplicate therefore cannot create a false gap, and a removed photo's neighbours are compared directly.
4. **Support per neighbouring pair** (`overlapSupport`; n − 1 pairs for n photos, never all pairs). First, putative matches: mutual best Hamming matches with distance ≤ 80 bits and ≤ 0.9 × the second best, keeping the 80 closest. Then every pair of matches at least 5 % of the long side apart defines a similarity transform (zoom 0.6–1.67, roll ≤ 0.2 rad). Support is the most matches any such transform maps to within 1.2 % of the long side (≈ 6 px at 512), not counting its own two. The search is exhaustive and deterministic, and stops at `SUPPORT_CAP` = 7. A similarity rather than a homography is enough here: neighbours in a walk-around differ mainly by a shift and a little zoom, and the inlier tolerance absorbs the rest.
5. **Rule** (`isGap`). A gap is support ≤ 2 (`GAP_SUPPORT_MAX`), or support ≤ 6 (`GAP_WEAK_SUPPORT_MAX`) when the pause before the later photo is at least 5 × (`GAP_TIME_RATIO`) the typical interval. The typical interval is the median interval, but at least 2 s, so a burst does not make normal pauses look long. Pictures alone cannot tell a weak but real overlap from a repeated façade on another side. A long pause plus weak support usually means the photographer moved on.
6. **Main thread.** Matching needs every photo's features at once, so the comparison runs on the page in `setTimeout` slices of at most 8 ms (`GAP_SLICE_MS`) and is published once when done. Supports are cached per (earlier, later) `File` pair and pruned to the photos still selected. After a removal or an add, only the new neighbour pairs are compared: up to 3 directly during render (`GAP_INLINE_PAIRS`, so the result does not flicker back to "checking"), more in slices. Unmounting, Clear and selection changes cancel the pending slice. Clear also drops the cache.

**UI.** One warning item with a decorative `Unlink` icon: "Warning: possible gap between A and B — take a few photos in between", or "Warning: N possible gaps between photos — take a few photos in between each pair", naming up to 6 pairs ("; and N more"). Each also explains that neighbouring photos that do not overlap often leave the capture in pieces. While the comparison runs, the panel shows "Comparing neighbouring photos for gaps…" with an indeterminate `<progress aria-label="Gap check progress">`. The blur and duplicate warnings are already shown by then, and an open removal confirmation stays open. The live-region summary includes the gaps ("possible gap between A and B", or "N possible gaps between photos"), "no blur, duplicates or gaps found", or the skipped note.

**Calibration** (south-building, the 64 photos in filename order, which is shooting order: EXIF intervals 7–21 s, median 13 s). The production `overlap.ts` ran in node on ≤512 px grayscale copies resampled in node, not by the browser decoder:

- **Features.** 358–420 per photo (median 420); 16.8 KB.
- **Consecutive pairs (63).** Support is at the cap (7) for 52 pairs. The others are: 1 at 42→43, 3 at 9→10 and 56→57, 4 at 21→22 and 30→31, 5 at 54→55, 57→58 and 60→61, and 6 for three more. 42→43 is a real gap: the photos are 1 h 40 min apart (time ratio 460) and show another side of the building. It is the only warning on the full set, so there are **0 false warnings**.
- **Gap pairs.** Photos 9 apart (55 pairs): support 0 ×4, 1 ×27, 2 ×17, 3 ×4, 5 ×2, 6 ×1, so 48/55 are gaps on the pictures alone. Opposite sides (i, i + 32; 32 pairs): 0 ×5, 1 ×15, 2 ×8, 3 ×4, so 28/32 are gaps on the pictures alone.
- **Artificial gaps, with the real rule and real EXIF times, selection order reversed.**
  - Drop every other run of 8 photos, at all 16 phases: **55/55** gaps flagged, 0 false warnings inside the runs.
  - 8 photos, then 8 from half-way round (25 placements): **25/25** flagged, 0 false warnings.
- **Margin is thin.** 2 genuine neighbour pairs have support 3 and would be flagged after a long pause, and 10 have support ≤ 6. Only one data set (a brick building with repeated windows) was calibrated, so treat the warning as a prompt to check, not a verdict.
- **Cost.** Features take ~150–190 ms CPU per photo in the worker. Each pair takes ~5.4 ms CPU on the main thread: 63 pairs in 346 ms, matching ~4.6 ms of it and verification ~0.1 ms. That was measured in node on a heavily loaded machine (load average ≈ 500), so it is borderline against the 5 ms target and should be faster on an idle machine. The slices keep every main-thread task near 8 ms plus one pair.
- **Unit tests** (`tests/capture-prep.test.mjs`) repeat the separation on deterministic synthetic scenes: shifted crops of one scene reach the cap, another scene gives ≤ 2, and a blank gives 0. A synthetic walk with one jump is flagged at the jump only. The ordering, skip and time-ratio rules are covered too.

Accessibility: warnings are text that starts "Warning:"; the icons are decorative (`aria-hidden`). A visually hidden `role="status" aria-live="polite"` region announces conversion and check summaries once each, including the names of up to three photos that could not be added and why, possible gaps, and a confirmation after a removal. Both progress bars are labelled ("Photo check progress", "Gap check progress"). Link and note colours meet WCAG AA on the panel background (links #a63e1f, 6.0:1; notes #666a5e, 5.3:1; footer links #666a5e, 5.2:1).

### 8.3 Camera capture (S9, R1.4)

Phones can shoot straight into the selection. There are no API changes: every photo taken here goes through Studio's normal add path (`addFiles`: dedupe by name + size, JPEG/PNG and 20 MB validation, the §8.1/§8.2 preparation, then the usual upload).

**Entry** (`components/CameraEntry.tsx`). Shown below the dropzone only on touch-first devices (`showCameraEntry`: `(pointer: coarse)`, or `(hover: none)` with `maxTouchPoints > 0`); desktops keep drag and drop. Two buttons:

- **Take photos** (guided camera) opens the in-page viewfinder below.
- **Camera app** clicks a hidden `<input type="file" accept="image/*" capture="environment" multiple>`. iOS ignores `multiple` together with `capture` and returns one photo per trip; every trip adds to the same selection. Files keep their original names, because the resume matcher (§8.1) pairs reselected files with the manifest by exact name + size (`cameraAppFileName`). A file counts as *the same photo* as one in the selection (or in the add queue) only when its name, size **and** `lastModified` all match; it keeps the name and Studio drops the repeat. Any other use of the name is changed, because Studio's name + size dedupe would otherwise discard a different photo: iOS names every camera photo `image.jpg`, and two of them can have the same byte size. The new name is `<stem>-<lastModified>-<size>.<ext>` (then `-2`, `-3`, … if a different photo has that too). It depends only on the file and the selection, so picking the same file again gives the same name and is dropped as a repeat. The extension is kept, so HEIC from the camera app is still converted (§8.1).

Calls to `addFiles` are queued (a promise chain plus a `setTimeout(0)`), because Studio runs one add at a time and reads the selection from a ref that updates after render. Files in the queue count as part of the selection for naming and for the guided budget. While Studio is busy or adding photos, the two buttons are `aria-disabled` (not `disabled`), so they keep focus, including the focus that returns to **Take photos** after the guided mode while its shots are checked.

**Guided mode** (`components/CameraCapture.tsx`, `components/useCamera.ts`, pure logic in `lib/camera/camera.ts`):

1. **Viewfinder.** A full-screen modal `<dialog>` (top layer, page behind is inert). `getUserMedia({ video: VIDEO_CONSTRAINTS, audio: false })` with `facingMode`, `width` and `height` all as `ideal` (back camera, up to 4032 × 3024, 4:3), so the request never fails on constraints. The `<video>` is `muted playsInline autoPlay` (iOS needs all three to play inline). Landscape phones (`max-height: 540px`) move the hints and controls into a side column so the stage keeps the height.
2. **Shutter.** `ImageCapture.takePhoto()` where it exists (Chrome on Android: full sensor resolution, with EXIF), used only when the result is a JPEG within 20 MB whose orientation matches the preview (`photoMatchesPreview`; some Android builds return a landscape sensor image while the phone is upright, and Chrome's fake camera returns a PNG). Otherwise, and for the rest of the session once it has failed once, so a set never mixes sources: the current video frame drawn to a canvas at its native size (capped at 4096 × 4096 = 16.7 MP, iOS Safari's canvas limit; `frameSize`) and encoded as JPEG 0.92, stepped down with the §8.1 ladder if over 20 MB. A second tap while a photo is being taken is ignored. Each shot shows a short flash, vibrates 15 ms where supported (not iOS), and is announced.
3. **Counter.** Shots taken plus photos already selected, against "min 12 · goal 40+" with a meter (`shotGuidance`). Messages step through the 12 minimum, the 30 recommended (§8.2) and the 40 goal. **Budget:** guided shots exist only in memory, so a shot Studio would refuse at Done would be lost. The shutter stops (`aria-disabled`, with the reason in the guidance line and the live region) as soon as the next shot *could* break a Studio limit (`shotBudget`, with the limits imported from `lib/validation.ts`): 200 photos, or 1 GB total, counting the photos already selected or queued, the real sizes of the shots taken so far and a worst-case next shot of 20 MB, which is the most the shutter produces (larger `takePhoto` results are not used and frames are encoded under it). For example, with 100 photos of 10 MiB selected, one more shot is allowed, and then the shutter stops with "14 MB left". Done and **Use camera app** hand Studio only `shotsThatFit`: Studio's own rule (stop at the first photo over the photo or byte limit, skip empty or oversized ones). With the shutter held that is every shot, and a shot that would not fit is never kept. The same bound caps what the dialog holds in memory: at most 1 GB minus the selection.
4. **Overlap hint.** A ghost of the last shot (≤480 px, taken from the video frame at the moment of the tap so it lines up with the viewfinder) at 35 % opacity, on by default, toggled by a pressed-state button; plus the text "Take a small step, then shoot when about two-thirds of the faded last photo still lines up (60–70 % overlap)." **Undo** deletes the last shot.
5. **Motion cue (optional).** Where `deviceorientation` events arrive without a permission prompt (Android Chrome), a rotation of more than 25° since the last shot (`rotationBetween`, quaternion angle between the two Euler orientations) replaces the overlap text with "Big turn since the last photo. Turn back a little so the photos overlap." iOS needs `DeviceOrientationEvent.requestPermission()`, a second prompt this mode does not add, so iOS gets no motion cue.
6. **Closing.** Done, the close button, Escape and the Android back gesture all close the dialog and **keep** the shots: they are handed to `addFiles` as `camera-<session start>-NNN.jpg`. Focus returns to the Take photos button. Shots are held in memory (one JPEG each, typically 1–4 MB) until the dialog closes, and after that only as `File`s in the selection: unlike picked photos, they cannot be reselected after a reload, so an interrupted upload of guided shots cannot be resumed. The dialog says so once a shot is taken ("These photos are kept only in this tab. Upload them before you close or reload it."). A renamed (clashing) camera-app photo cannot be resumed either: Studio's resume matcher compares the original name, and its recovery matching is unchanged. That is accepted, because on iOS `capture` photos are not saved to the Photos library (so they could not be reselected anyway), and Android gallery names are unique (so they are rarely renamed). A note under the entry buttons says so while the selection holds a guided shot or a renamed camera-app photo ("Guided-camera photos, and camera photos renamed because the name was taken, can’t be recovered after a reload. Upload before you close this tab.").

**Camera lifecycle.** A reducer (`cameraReducer`: `closed → starting → live ⇄ capturing`, `paused`, `error`) decides; one effect owns the `MediaStream` and exists exactly while `wantsStream(state)`. Every way out (Done, close, an error, the page hidden, unmounting) stops every track, so the camera indicator goes off. A stream that resolves after the user already closed (permission prompt still up) is stopped at once. When the page is hidden the stream is stopped (`paused`) and restarts when the page is visible again, with a **Resume** button as a fallback; a track that ends on its own (another app took the camera) shows "The camera stopped. Try again to continue where you left off."

**Errors and fallbacks.** `classifyCameraError` maps `getUserMedia` failures to one message each (`problemMessages`):

| Problem | Cause | Actions |
|---|---|---|
| `insecure` | Not a secure context (plain `http://` on a LAN IP) | No dialog: an inline note under the buttons, and the camera-app input opens in the same tap |
| `unsupported` | No `navigator.mediaDevices.getUserMedia` | Same as `insecure` |
| `denied` | `NotAllowedError` / `SecurityError` | "Camera access is blocked for this site. Allow it in your browser's site settings…", **Try again**, **Use camera app** |
| `no-camera` | `NotFoundError`, `OverconstrainedError` | Try again, Use camera app |
| `busy` | `NotReadableError`, `AbortError` | Try again, Use camera app |
| `interrupted` | Track ended mid-session | Try again, Use camera app |
| `failed` | Anything else | Try again, Use camera app |

**Use camera app** stops the camera, closes the dialog, adds the shots already taken and opens the `capture` input inside the same tap (a file chooser needs a user gesture). The error panel says how many shots are kept.

**Accessibility.** Every control has a name: "Close camera and keep N photos", "Take photo, N taken" ("Capture limit reached, N taken" when the budget stops it), "Delete the last photo", "Done, add N photos", the ghost toggle with `aria-pressed`. The shutter uses `aria-disabled` while the camera starts or the budget stops it, so focus stays on it. The dialog is labelled "Camera" and described by the guidance text. Opening focuses the shutter; an error focuses its first action; when an error clears, lost focus goes back to the shutter. A polite live region announces each shot ("Photo 3 taken. 9 more photos to reach the minimum of 12."), undo and failures; the error panel is `role="alert"`. Buttons are at least 44 px, safe-area insets are respected, and the flash animation is shortened under `prefers-reduced-motion`.

**Verified** in headless Chromium with a fake camera (`--use-fake-device-for-media-stream`), emulating iPhone 15 (393 × 659, iOS Safari user agent, touch) and Pixel 7 (412 × 839, portrait and landscape): entry visibility (and none on a 1280 × 800 desktop), the input's `accept`/`capture`/`multiple`, modal and focus, shots, counter, ghost and announcements, Escape and Done keeping shots with zero live tracks afterwards, numbering continuing across sessions, undo, two one-photo camera-app trips accumulating, 12 shots uploaded and submitted through the unchanged API (201/200/200), the denied, no-camera and insecure paths, no console errors. Review rounds 1–2 added: an iOS-style second `image.jpg` (different size) and a third with the same byte size but a different `lastModified` both renamed `image-<lastModified>-<size>.jpg` and kept, while `IMG_0001.jpg` and the first `image.jpg` keep their names; the same file picked again not added twice; the reload note shown for a selection holding only renamed camera-app photos; and `document.activeElement` on **Take photos** both right after Done and after the 12 shots are validated. **Not verified**: real iOS Safari and Android Chrome hardware (WebKit itself was not run: the iPhone profile is Chromium with an iOS user agent), real-camera orientation and `takePhoto` EXIF, the motion cue (no orientation events in emulation), memory on long sessions near 200 shots.

Known limitations: frames grabbed from the video carry no EXIF, so COLMAP uses its default focal-length prior for them (as for a converted HEIC without an Exif item, §8.1). With no EXIF time either, a selection holding them is ordered by `lastModified` for the gap check (§8.2); on iOS this is every guided shot, and the frame has the video resolution the browser grants, which may be below the camera app's. Use **Camera app** for full-quality iPhone photos with EXIF.

### 8.4 Location removal (S19)

Every JPEG loses its location when it is added to the selection, before any upload (`withoutLocation` in `lib/capture-prep/location.ts`, called from Studio's `addFiles`, so picked, dropped, camera-app and guided photos all pass through it). Alignment still gets what it uses.

1. **Find.** Each image is read segment by segment: from its SOI marker, the marker and length of one segment give the start of the next, up to the first SOS marker. No payload, comment or compressed image data is searched for markers, so bytes inside them that look like a segment are never written. The images read are the photo; its Exif thumbnail, at the offset and length IFD1 gives (tags 0x0201 and 0x0202), read only inside its Exif segment; and the secondary images of a multi-picture file (gain maps, previews). Those are found from the photo's MPF APP2 index: each MP Entry's offset counts from the MPF header's TIFF start, offset 0 is the photo itself, and an offset that does not land on an SOI marker after the photo's segments is skipped. Images appended without an MPF entry are not read.
2. **Exif.** IFD0, the IFDs chained after it, the Exif IFD (tag 0x8769) and the Interop IFD (tag 0xA005) are searched for the GPS IFD pointer (tag 0x8825), with bounds checks and each IFD read once. The entry is removed, the later entries move up, the count drops by one, and the freed slot is zeroed. The GPS IFD and the out-of-line values it points to are zeroed. A GPS IFD with more than 64 entries, or one that does not fit the segment, is left alone and only its pointer is removed. Orientation, Make, Model, FocalLength, FocalLengthIn35mmFilm and DateTimeOriginal are untouched.
3. **XMP and IPTC.** XMP and IPTC metadata are removed entirely. Every APP1 standard XMP segment, every APP1 extended-XMP segment and every APP13 `Photoshop 3.0` segment (which holds IPTC) is zeroed whole, marker and length kept, whether or not it names a place. Parsing them to look for a place missed default-namespace properties and extended XMP split across chunks, and nothing in alignment reads them.
4. **In place.** Every change overwrites bytes; nothing is inserted or removed. The file keeps its size, so the upload and resume matcher (name, size) still finds it, and every offset inside it (MakerNotes, multi-picture offsets) stays valid. A photo with no GPS IFD, XMP or Photoshop segment is returned as the same `File`, byte for byte. Otherwise the result is a new `File` with the same name, type and time whose unchanged spans are slices of the original, so a large photo is not copied into memory twice. The output depends only on the input bytes, and a second pass changes nothing.
5. **Robustness.** Truncated segments, pointer loops and offsets outside the segment stop the walk for that segment without throwing. Every write lies inside a segment found by the walk, so image data is never written.

Not covered: PNG (`eXIf` and `iTXt` chunks) and videos (MP4/MOV location atoms) are uploaded as they are, and photos uploaded before S19 keep their location. HEIC conversion never carried it (§8.1).

**Tests** (`tests/location.test.mjs`) use four real JPEGs whose metadata ExifTool wrote: `gps-little-endian.jpg` (little-endian Exif with a GPS IFD, a thumbnail with its own GPS IFD, and XMP and IPTC naming a place), `gps-big-endian.jpg` (big-endian Exif with a GPS IFD), `no-location.jpg` (camera EXIF, XMP and IPTC without a place) and `rotated-exif6.jpg` (only Orientation). Hand-built segments spliced into them add a GPS pointer in the Exif IFD and in the Interop IFD, an XMP packet with a default-namespace `GPSLatitude`, extended XMP split across chunks of two GUIDs, a comment holding bytes shaped like an XMP APP1, and an MPF index with a secondary image (and one whose offset misses it). They check both byte orders, that the camera fields survive, that every XMP and Photoshop segment is blanked and nothing else is, that the comment and the compressed image data are unchanged, that a photo with no GPS, XMP or IPTC is unchanged, determinism and idempotence, truncation, and that the result keeps its name, type, size and date. When `sharp` is installed it decodes every case before and after to the same pixels; when `exiftool` is installed, an independent reader confirms no location remains, in the thumbnail and the MPF secondary image too, and reports no new error or warning.
