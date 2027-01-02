# Spatial Camera

Spatial Camera turns a set of photos, or one short video, into a 3D scene you can explore in a web browser. Walk around a place or an object taking photos, upload them, and come back later to move around in the result. Each scene stays private until you share it with a link or put it on your own web page.

The 3D scene is a *splat*, short for Gaussian splat: a cloud of small, soft, coloured points that together look like the place you photographed.

**Status.** Version 0.8.1, a sandbox engineering release. It is not yet a hosted public service: the legal pages still hold owner placeholders and the repository has no licence file. [docs/LAUNCH.md](docs/LAUNCH.md) tracks what a lab pilot or public launch still needs, and [CHANGELOG.md](CHANGELOG.md) lists what each release changed.

## Contents

- For people making captures: [How to use it](#how-to-use-it), [What a capture needs](#what-a-capture-needs)
- How the system fits together: [How it works](#how-it-works), [Hosting and architecture](#hosting-and-architecture)
- For operators and labs: [Lab pilots](#lab-pilots), [Run a site or a processor](#run-a-site-or-a-processor), [GPU worker](#gpu-worker)
- Feature reference: [What works](#what-works), [Capture preparation](#capture-preparation), [Camera capture](#camera-capture), [Video captures](#video-captures), [Sharing](#sharing), [Capture stats](#capture-stats), [Privacy, terms and notices](#privacy-terms-and-notices)
- For developers: [Local development](#local-development), [Commands](#commands), [Configuration](#configuration), [Repository layout](#repository-layout), [Continuous integration](#continuous-integration), [Documentation](#documentation)

## How to use it

1. Open the site. If it asks you to sign in, sign in. Your captures belong to your account.
2. Read the **Capture guide** (top right) before your first capture.
3. Add photos. Drop them on the page or choose **browse files**. On a phone, **Take photos** opens a guided camera and **Camera app** opens the phone's own camera. To start from a video, choose **Or upload one video instead**.
4. Name the capture and choose **Create 3D splat**. Keep the page open until the upload finishes. After that you can close it.
5. The capture now waits for the *processor*: a computer with a graphics card (GPU) that the site's operator runs. The processor works out where each photo was taken, then builds the scene. If no processor is connected, the capture stays in the queue and starts on its own when one connects. **My captures** shows where each capture is.
6. When a capture says **Ready to explore**, open it. Drag to orbit, scroll or pinch to zoom, and right-drag or two-finger drag to pan. From the keyboard, Tab to the scene and use the arrow keys.
7. **Download PLY** saves the full-detail file, which other splat viewers and editors can open. **Share** makes a read-only link, or embed code to paste into your own web page. Anyone with the link sees the capture's name.

**Download capture report** appears when you open a ready or failed capture under **My captures**. The report saves the current attempt’s stage times, fraction of photos or selected video frames aligned, and private paths to its published files as JSON. A missing measurement stays null. Save a failed attempt’s report before choosing **Retry reconstruction**. Each retry replaces the previous measurements. A share link cannot open this report. [API fields and units](docs/specs/capture-pipeline.md#719-owner-capture-report-s26)

**Include registered photos and cameras** is optional when you add photos. Select it only with permission to keep the aligned images. Confirm the operator runs a compatible Mac processor first. When the scene is ready, **Download COLMAP package** saves the aligned photos, estimated camera poses and a sparse model. Your share links exclude this ZIP. The capture fails if the requested package exceeds 90 MiB. [Check your download](docs/plan/lab-pilot.md#check-a-downloaded-package)

**Open a splat** shows a splat file you already have (PLY, SPZ, SPLAT or KSPLAT) without uploading it.

## What a capture needs

- **Photos.** 12 to 200 JPG, PNG or HEIC photos, each up to 20 MB and 1 GB in all. 30 to 80 sharp photos is a good start.
- **Or one video.** An MP4 or MOV of up to 1 GB and 10 minutes. A slow, steady walk of 20 to 90 seconds around the subject works best. The processor picks up to 200 sharp frames from it.
- **Movement.** Walk an arc around an object, or slowly through a small space. Photos taken while turning on the spot show no depth.
- **Overlap.** Each photo should share 60–80% of its view with the one before.
- **A still scene.** Use even light and keep zoom and exposure the same. People walking through, mirrors, glass and blank walls come out poorly.
- **Time.** It depends on the number of photos and on the processor. On an idle M1 Pro Mac, 64 photos took about 6 minutes to align and 17 minutes to build. Ask the site's operator what to expect from theirs.

Location (GPS) is removed from JPEG photos in your browser before they upload. PNG photos and videos upload as they are. A video is deleted once its scene is ready, unless you tick **Keep the original video**.

## How it works

Three parts do the work. The **Studio** is the web page: it prepares and uploads your photos and later shows the scene. The **site** is a Cloudflare Worker that stores captures and hands out jobs. The **processor** is a separate GPU computer that pulls jobs from the site and builds the scene. The site never pushes work to a processor, so a processor can sit behind a firewall and connect whenever it is on.

### From photos to a scene

```mermaid
flowchart TD
    subgraph studio["Studio, in your browser"]
        add["Add photos or one video"]
        prep["Prepare photos in Web Workers<br/>HEIC to JPEG, remove location,<br/>warn about blur, duplicates and gaps"]
        upload["Create the capture and upload<br/>photos 4 at a time, video in 8 MiB parts"]
        submit["Submit: Create 3D splat"]
        add --> prep --> upload --> submit
    end

    subgraph site["Site: Cloudflare Worker, D1 and R2"]
        queue[("Job queue in D1<br/>accounts take turns")]
        publish["Validate and publish<br/>the attempt's files together"]
    end

    subgraph processor["Processor: GPU worker"]
        claim["Claim one job and get a lease"]
        input["Download the photos,<br/>or pick up to 200 sharp video frames"]
        preview["Optional quick preview<br/>Mac backend only"]
        align["Align: work out where<br/>each photo was taken, COLMAP"]
        train["Train the splat<br/>Splatfacto or Brush, 7000 steps"]
        export["Export PLY, convert to SPZ<br/>and a coarse 50,000-splat LOD"]
        send["Upload LOD, then SPZ, then PLY"]
        claim --> input --> preview --> align --> train --> export --> send
    end

    subgraph result["Ready to explore"]
        view["View in the Studio<br/>coarse LOD first, then the full SPZ"]
        download["Download PLY, capture report<br/>or COLMAP package"]
        share["Share link or embed<br/>read-only, revocable"]
        vr["View in VR on a WebXR headset"]
    end

    submit --> queue
    queue -- "processor polls every 10 s" --> claim
    send --> publish
    publish --> view
    view --> download
    view --> share
    view --> vr
    align -. "too few photos aligned" .-> failed["Failed, with a reason"]
    train -. "error, or no heartbeat for 10 min" .-> failed
    failed -. "Retry reconstruction" .-> queue
```

### Capture states

Every capture is in exactly one state, and the progress you see comes only from these states. Nothing is estimated or faked ([ADR-0005](docs/adr/0005-never-fake-progress.md)).

```mermaid
stateDiagram-v2
    [*] --> uploading: create capture
    uploading --> queued: submit, once every file is uploaded
    queued --> processing: a processor claims the job

    state processing {
        [*] --> previewing: claim with quick preview
        [*] --> aligning: claim
        previewing --> aligning
        aligning --> training
        training --> exporting
    }

    processing --> ready: PLY uploaded and accepted
    processing --> failed: processor reports a failure, or sends no heartbeat for 10 minutes
    failed --> queued: retry
    ready --> [*]
```

You can delete a capture while it is `uploading`, `queued`, `ready` or `failed`. It disappears at once, its files are purged, and a hidden tombstone record stays for an hour so that late uploads are still refused. Delete is refused while a processor holds the capture. The full rules and invariants are in [the capture pipeline spec](docs/specs/capture-pipeline.md), §1 and §7.10.

### One job, request by request

```mermaid
sequenceDiagram
    autonumber
    actor Owner
    participant Studio as Studio (browser)
    participant Site as Site API (Cloudflare Worker)
    participant Store as D1 and R2
    participant Proc as Processor (GPU worker)

    Owner->>Studio: Add photos and name the capture
    Studio->>Studio: Convert HEIC, remove location, run checks
    Studio->>Site: POST /api/captures with the manifest
    Studio->>Site: PUT each photo
    Site->>Store: Check and store each photo
    Studio->>Site: POST submit
    Site->>Store: Capture becomes queued

    loop Every 10 s while idle
        Proc->>Site: POST /api/worker/claim
    end
    Site-->>Proc: Job and lease
    Proc->>Site: GET photos or the video

    loop Every 25 s until the job ends
        Proc->>Site: PATCH status as a heartbeat
    end
    Proc->>Proc: Align
    Proc->>Site: PATCH status to training, with the alignment ratio
    Proc->>Site: PUT checkpoint of the alignment
    Proc->>Proc: Train, export, convert
    Proc->>Site: PATCH status to exporting
    Proc->>Site: PUT result.lod.spz, then result.spz
    Proc->>Site: PUT result, the PLY
    Site->>Store: Publish the attempt, capture becomes ready

    Studio->>Site: GET capture, polling every 2 to 20 s
    Site-->>Studio: ready
    Studio->>Site: GET scene, coarse LOD first
    Site-->>Studio: SPZ stream
    Owner->>Studio: Explore, download or share
```

A processor that stops sending heartbeats loses its lease after 10 minutes, and the capture fails with a message so you can retry it. A retry on the same processor setup with the same input frames reuses the saved alignment and skips COLMAP. A cron run every 5 minutes expires stale leases, finishes deletions and removes files that unpublished attempts left behind. The endpoints are listed under [Worker contract](#worker-contract).

## Lab pilots

The initial lab offering is a private capture and reconstruction pilot, with one dedicated deployment per lab and a trusted operator running its GPU workers. Each lab gets a separate database, bucket, gateway access list and worker secret. The operator can access uploaded photos and videos; the worker secret is deployment-wide and must never be given to capture users. Accounts remain separated in the owner API. Queued accounts take turns starting jobs, with submission order within each account; this does not guarantee equal GPU time.

The optional COLMAP package uses local reconstruction units. Its [import check](docs/plan/runs/2027-01-01-s27.md) covers a local Mac scene. A lab still needs to test its own tool, agree on rights and evaluate a representative batch. Metric scale and independent pose accuracy remain outside the [pilot scope](docs/plan/lab-pilot.md). See the [launch checklist](docs/LAUNCH.md) before inviting a lab or publishing a site.

For a fixed ten-scene evaluation, use the [offline pilot worksheet](docs/plan/pilot-review.md). Run `npm run --silent pilot:review -- --help` from the repository with Node 22.13 or later. The review uses saved reports and your recorded costs, keeps failures in the denominator and produces a printable summary without uploading anything.

## Run a site or a processor

- **Operators** host the site. [docs/DEPLOY.md](docs/DEPLOY.md) covers hosting, secrets, the sign-in gateway, database migrations and the checks after a deploy.
- **Processor owners** connect a GPU computer to a site. [docs/WORKER.md](docs/WORKER.md) sets up a Mac with Apple Silicon or a Linux computer with an NVIDIA GPU, step by step.
- **Developers** start with [Local development](#local-development). The rest of this file describes how each part works.

## What works

Photos are stored on the server, a separate GPU worker reconstructs the scene, and the browser renders the result with Spark and Three.js.

- JPG/PNG validation, previews, duplicate selection filtering, and upload progress. Photos upload four at a time, and a failed photo is retried on network errors and 5xx before the upload stops.
- HEIC/HEIF photos (the iPhone default) are converted to JPEG in the browser before upload. See "Capture preparation" below.
- Location is removed from JPEG photos in the browser before upload (S19). Orientation, focal length, make and model stay. See "Capture preparation" below.
- Phone camera capture (S9): on touch devices, **Take photos** opens a full-screen guided camera (shot counter against the 12 minimum and a 40+ goal, a faded ghost of the last photo for overlap, undo), and **Camera app** opens the system camera; every photo joins the same selection. See "Camera capture" below.
- Warn-only checks before upload: blurry or low-detail photos, near-duplicates, possible gaps between neighbouring photos, and fewer than 30 usable photos.
- Persistent capture manifests in D1, image/result storage in R2, and owner-scoped APIs.
- Resumable uploads: reselect the original files from an incomplete capture.
- One phone video (MP4/MOV, up to 1 GB) instead of photos (S10). The GPU worker picks 100–200 sharp, distinct frames from it. See "Video captures" below.
- Rename and delete captures from the library (S7). Delete asks for confirmation, removes the photos, results and records for good, and is refused while a GPU worker holds the capture. Captures are kept until deleted. A very large capture disappears at once and its files are removed by the 5-minute cron; a hidden tombstone record stays for an hour so that late uploads are still refused, then the cron removes it. The cron also sweeps up files left under a capture that no longer exists (see [spec §7.10](docs/specs/capture-pipeline.md)).
- A durable job queue with atomic claims, worker leases, real stage reporting, and stale-job recovery.
- Interactive splat viewing, orbit/pan/zoom, rotation, reset, and fullscreen. The scene also works from the keyboard: Tab to it, then arrow keys orbit, Shift+arrows pan, + and − zoom, and Home resets the view. Finished captures stream as compressed SPZ (about 7× smaller than the PLY) with real download progress, and the full-precision PLY stays available as a download. When the worker made a coarse LOD (under 1 MB), the Studio, share page and embed show it first as "a first look", then swap in the full scene once it has loaded, keeping your view if you have moved the camera. One WebGL context is reused across scenes. Where the browser can start an immersive VR session (a WebXR headset, such as Quest Browser, or PC VR in Chrome or Edge), a **View in VR** button appears beside Fullscreen in the Studio, share page and embed; it opens the scene in the headset where the desktop camera stands, facing the same point. With controllers, the left thumbstick moves, the left trigger and grip go up and down, the right thumbstick turns, and the right trigger and grip move faster and slower. **Exit VR**, the headset's own exit or a new scene returns to the desktop view as it was. Where VR is unavailable (most desktops and phones) there is no button ([spec §7.15](docs/specs/capture-pipeline.md)).
- Status polling backs off from 2 s to 20 s while nothing changes, resets on any change or action, and stops once no capture is processing.
- Read-only share links and embeds for finished captures (S8). See "Sharing" below.
- Your capture stats (S15): the library shows your success rate, time to a refined result, alignment ratio and delivered size next to the PRD targets. See "Capture stats" below.
- Privacy and Terms pages, and a footer linking them with the third-party notices (S19). See "Privacy, terms and notices" below.
- Local PLY/SPZ/SPLAT/KSPLAT viewing without uploading the file.
- A separately attributed Spark sample scene. The sample is not a reconstruction of uploaded photos.

Reconstruction needs a separate worker: a CUDA GPU host (Nerfstudio) or an Apple Silicon Mac (pycolmap + Brush), see "GPU worker" below. Without one, uploads stay queued. There is no fake progress, generated replacement scene, or automatic paid GPU provisioning.

## Capture preparation

Photos are prepared in the browser, in Web Workers, as soon as they are added. The server still accepts only JPG/PNG.

- **HEIC/HEIF** files are recognised by extension, MIME type or file signature, then converted to JPEG at quality 0.92 with the correct orientation.
  - Safari decodes them natively.
  - Other browsers download a WASM decoder the first time: [libheif-js](https://github.com/catdad-experiments/libheif-js) 1.23.5 (libheif + libde265, LGPL-3.0). It is two separate files fetched only when needed, a ~90 KB loader and a ~1.4 MB `.wasm`; the `.wasm` can be replaced without rebuilding our code. Attribution, source links, the licence text and replacement steps are in [`public/third-party-notices.txt`](public/third-party-notices.txt), linked from the page footer.
  - HEIC files over 64 MB are refused before they are read, and photos over 50 MP are refused from the file header before decoding, each with a message saying what to do. A conversion that hangs is stopped after 60 s, and the user can cancel the remaining conversions.
  - A photo that would exceed 20 MB is re-encoded at lower quality, then a smaller size.
  - Each file shows its status. A file that fails shows the reason and what to do; the other files continue.
  - Camera EXIF is carried into the converted JPEG: make, model, focal length (and its 35 mm equivalent) and capture time, with Orientation = 1 because the pixels are already upright. COLMAP uses the focal length as its starting guess. **Location (GPS) is never carried**, for privacy, and neither are other tags.
- **Location** is removed from every JPEG when it is added, before any upload (S19, spec [§8.4](docs/specs/capture-pipeline.md)).
  - The Exif GPS block is removed, in the main image, its thumbnail and the secondary images its MPF index declares, such as gain maps. Orientation, focal length, make, model and capture time stay.
  - XMP and IPTC metadata are removed entirely: every XMP, extended-XMP and Photoshop/IPTC block is blanked whole.
  - Bytes are overwritten in place, so the photo keeps its size and a resumed upload still matches it. A photo with no GPS, XMP or IPTC is uploaded unchanged.
  - PNG photos and videos are uploaded as they are; their location metadata is not removed.
  - The code is in `lib/capture-prep/location.ts`.
- **Checks** only warn; they never block an upload.
  - Blur uses the variance of the Laplacian on a 512 px grayscale copy.
  - Near-duplicates use a 64-bit difference hash; every photo in a group is within Hamming distance 6 of every other (no chaining).
  - Count guidance appears when fewer than 30 usable photos remain.
  - The low-detail or blurry photos, or the extra copies, can be removed in bulk after a confirmation that lists them.
  - Overlap gaps: the photos are put in shooting order (EXIF capture time, or file time), and each one is compared with the next by matching corner features. A pair that shares almost nothing (or little, after a long pause) is named as a possible gap, with advice to take a few photos in between. There is no remove action. If the times cannot give a shooting order (missing, or all the same after copying), the check is skipped and the panel says so.
- Thresholds and how they were calibrated are in [docs/specs/capture-pipeline.md §8](docs/specs/capture-pipeline.md).
- The code is in `lib/capture-prep/`, `components/useCapturePrep.ts` and `components/PrepWarnings.tsx`.

## Camera capture

On a phone or tablet, two buttons appear under the dropzone (spec [§8.3](docs/specs/capture-pipeline.md)).

- **Take photos** opens a full-screen viewfinder. Shoot, take a small step, and shoot again when about two-thirds of the faded last photo still lines up. The counter shows the 12 minimum and the 40+ goal. Done, the close button, Escape or the back gesture all keep the photos taken.
- **Camera app** opens the phone's own camera. iOS returns one photo per trip; each trip adds to the selection. Use it for full-quality iPhone photos with EXIF: the guided mode saves video frames on iOS.
- The live camera needs HTTPS (or `localhost`). On a plain `http://` LAN address the page says so and opens the camera app instead; if camera access is blocked, the viewfinder explains how to allow it and offers **Use camera app**. To try the guided mode on a phone during development, serve the dev server over HTTPS (for example through a tunnel).
- Guided shots are named `camera-YYYYMMDD-HHMMSS-NNN.jpg`. Camera-app photos keep their own names, so an interrupted upload can still match them; only a name already used by a different photo (same name, but a different size or time, such as iOS's `image.jpg`) becomes `image-<lastModified>-<size>.jpg`. A renamed photo can't be resumed after a reload; on iOS camera-app photos aren't saved to the library anyway. Both go through the same checks and upload as picked files.
- The shutter stops before a shot would pass the 200-photo or 1 GB limit, so Done never adds fewer photos than were taken. Guided shots live only in the open tab: upload them before you close or reload it, because they cannot be reselected to resume. The code is in `lib/camera/`, `components/CameraEntry.tsx`, `components/CameraCapture.tsx` and `components/useCamera.ts`.

## Video captures

Choose **Or upload one video instead** to start from a single MP4 or MOV (ADR-0009, spec [§7.11](docs/specs/capture-pipeline.md)). A slow, steady 20–90 second walk around the subject works best.

- The video uploads to R2 in 8 MiB parts, three at a time, each retried on network errors. The limit is 1 GB (128 parts). If the upload is interrupted, open the capture from the library and choose the same file to start again.
- The GPU worker downloads the video and uses ffmpeg to decode up to 600 candidate frames, upright and at most 1920 px on the long edge. It splits the clip into equal windows and keeps the sharpest frame in each (variance of the Laplacian), then drops frames far blurrier than the clip's median and near-duplicates (64-bit difference hash). The result is 100–200 frames when the clip allows it. Clips longer than 10 minutes, or with fewer than 12 usable frames, fail with a message. The frames then go through the normal photo pipeline.
- **Retention:** the video is deleted once the capture is `ready` unless you tick **Keep the original video** at upload. A failed capture keeps its video, so you can retry it without uploading again. Deleting the capture always deletes the video. Share links never include it.
- The worker needs `ffmpeg` and `ffprobe` (`brew install ffmpeg` on a Mac; tested with ffmpeg 8.1). Without them it warns at startup, and only video captures fail. `--ffmpeg` and `--ffprobe` select other binaries.
- **Deploy note:** an abandoned or un-abortable multipart upload is cleaned up only by R2's default lifecycle rule, which aborts incomplete multipart uploads after 7 days. Keep that rule on the production bucket.

## Sharing

Open **Share** under a finished capture to create a read-only link (ADR-0010, spec [§7.9](docs/specs/capture-pipeline.md)).

- Anyone with the link can view the scene at `/s/<token>`, without signing in. `/s/<token>/embed` is the viewer alone, for an `<iframe>` on any site; the panel gives you the snippet. The snippet allows `fullscreen` and `xr-spatial-tracking`, so the embed can offer View in VR; an iframe without `xr-spatial-tracking` shows no VR button.
- The capture's name is public (S21). The share page shows it as its heading and browser title, and chat and social apps show it in link previews; the embed uses it as its accessible name. Previews carry only the name and a fixed description, no picture. The panel says so before you create a link; rename the capture first if the name is private. The page also links home, to Privacy and Terms, and to "Report this capture" (the takedown section of the Terms).
- The link is shown **once**. Only a hash of it is stored, so copy it when it is created; if it is lost, create another and revoke the old one.
- Viewers get the compact SPZ. The full-precision PLY is served only to links where you tick "Allow PLY download", so a capture without an SPZ (older or PLY-only results) shows nothing on a link without it. Photos are never shared.
- Viewing means downloading: anyone who opens a link receives the scene their browser shows and can save it. Revoking stops new loads, not copies already made.
- Each link shows its page views. Revoking a link stops it on the next request, cached scene bytes included. A scene someone already has open stays on their screen until they reload.
- Reprocessing a capture pauses its links (404) until it is `ready` again; then they show the new result. Revoke them first if you do not want that.
- Up to 20 active links per capture. Public routes are rate-limited per IP: 120 requests a minute through the `SHARE_LIMITER` rate-limiting binding, or, without it, a best-effort per-isolate limit (`SHARE_RATE_LIMIT`, default 120 per minute). A request without `CF-Connecting-IP` is not limited (logged once per isolate), so one header-less client cannot lock out the others.

Deploy notes for sharing:

- The hosting gateway must open the share and legal pages to anonymous visitors and nothing else, strip `oai-authenticated-user-email` from every request, and forward the client IP as `CF-Connecting-IP`. The exact rules and how to check them are in [docs/DEPLOY.md](docs/DEPLOY.md) step 8.
- `vite.config.ts` declares a [Workers Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) binding, `SHARE_LIMITER` (120 requests per 60 s per client IP), and the build writes it into `dist/server/wrangler.json`. Its counts are shared across isolates in each Cloudflare location. `namespace_id` must be a positive integer that no other limiter in the account uses; change `1001` if it clashes. To set it by hand in a `wrangler.toml` instead:

  ```toml
  [[ratelimits]]
  name = "SHARE_LIMITER"
  namespace_id = "1001"
  simple = { limit = 120, period = 60 }
  ```

  If the host does not support the binding, remove the `ratelimits` entry. `worker/share.ts` then falls back to its per-isolate limiter, as it also does if the binding throws (logged once per isolate). A WAF rate-limiting rule on `/s/*` is the other option.

## Capture stats

Under **My captures**, "Your capture stats" compares your own captures with the PRD §5 targets (`GET /api/metrics`, spec [§2](docs/specs/capture-pipeline.md)):

| Measure | Target | How it is measured |
|---|---|---|
| Success rate | ≥ 80% | ready ÷ (ready + failed); captures still in progress do not count |
| Time to refined result | < 20 min median | upload complete (queued) to refined result stored (ready); the target assumes a 24 GB GPU |
| Alignment ratio | ≥ 90% median | registered ÷ submitted photos, as the GPU worker reports it |
| Delivered size | < 15 MB median | the SPZ the viewer loads, or the PLY when there is no SPZ |

It also shows how long the aligning and training stages take (no target). A figure is only judged once it has 5 samples, and until 5 captures have finished the panel shows only how many have. Each capture counts once, with its latest attempt, and deleted captures drop out. The stats come from your latest 1000 captures; `?days=1…365` narrows the window. Time to a first preview is not measured yet.

## Privacy, terms and notices

- `/privacy` and `/terms` (S19) describe what the code does: what is stored, which outside services a page loads, how long data stays and how share links work. Facts only the operator knows, such as the legal entity, contact email, jurisdiction, retention period and minimum age, are highlighted `[OWNER: …]` placeholders. Fill every one in before launch. The pages need no sign-in; the Studio and both pages link them in the footer.
- `public/third-party-notices.txt` lists every npm package the build ships to the browser, with each full licence text and its copyright lines, plus the libheif-js LGPL-3.0 section with its source offer. `npm run notices` builds and rewrites it. `npm run notices:check`, after `npm run build`, fails when the committed file is out of date; CI runs it. The libheif-js section is hand-written in `scripts/third-party-notices/libheif-js.txt` for version 1.23.5, and the script refuses another version until that text is checked.
- **Takedown.** To revoke a share link someone reported, run `npm run takedown -- <share URL or token>`. It hashes the token as `worker/share.ts` does, sets `revoked_at` through `wrangler d1 execute`, and prints the link's capture, creation time and views. It works on the local dev database (`.wrangler/state`) unless you add `--remote`, which changes production D1 and needs Cloudflare credentials (`wrangler login` or `CLOUDFLARE_API_TOKEN`). `--remote` needs `--database <name>`, the production database's name ([docs/DEPLOY.md](docs/DEPLOY.md), step 2); there is no default. It exits 0 when the link is revoked or already was, 1 when no link has that token or the command fails, and 2 on a usage error. Nothing is deleted: the owner still sees the revoked link in the Share panel.

## Local development

Node 22.13+ required (Node 24 recommended).

```sh
npm install
npm run dev -- --host 127.0.0.1 --port 3000   # predev applies pending drizzle/ migrations to the local D1 first
```

The Cloudflare development environment persists D1/R2 data under `.wrangler/`. `.dev.vars` supplies Worker bindings locally; `.env.example` documents the same keys. For a fresh checkout create `.dev.vars` with `LOCAL_DEV="true"` and optionally `WORKER_TOKEN="your-strong-random-token"`. The checked-in example token is empty. Never set LOCAL_DEV on a hosted site. Hosted requests require the trusted Sites `oai-authenticated-user-email` header.

```sh
npm run typecheck
npm run db:generate
npm run build
npm test
```

To see a capture finish on your own machine, also run a processor. On an Apple Silicon Mac, follow [Apple Silicon (local)](#apple-silicon-local): `npm run setup:mac` once, then `npm run worker:mac` in a second terminal. Without a processor, uploads stay `queued`.

API integration tests run in an isolated, temporary Miniflare environment. `npm test` also round-trips the worker's SPZ encoder through Spark's decoder; that test needs `python3` with numpy and is skipped without it. Browser tests run with `npm run test:browser` (Playwright; install its browser once with `npx playwright install chromium`, or set `PLAYWRIGHT_CHANNEL=chrome` to use an installed Chrome). They need `.dev.vars` with `LOCAL_DEV="true"` and start the development server themselves, reusing one you already run on port 3000; `PLAYWRIGHT_PORT=3116 npm run test:browser` starts a separate server on that port instead and fails if the port is taken. Before it starts the server, the suite runs `tests/browser/seed.mjs`, which puts a shared capture and its link into the local `.wrangler` state, so the share page specs need no GPU worker or token; run `node tests/browser/seed.mjs` once before a server you start yourself. `tests/browser/a11y.spec.ts` runs axe on the Studio, its guide and library, the share page, the embed, the error pages and the legal pages (the Studio and share page also at phone width), and fails on any serious or critical violation (spec §7.9). `tests/browser/share.spec.ts` checks the share page's title, preview tags, landmarks and heading order, and fails on any Content-Security-Policy violation except the `eval` that React's development build makes (spec §7.9). The tests never leave localhost: the sample scene is served from `tests/fixtures/sample-scene.spz`, the Google Fonts stylesheet is answered empty, and any other outside request fails the test. Their screenshots go to the ignored test-results directory. `UPDATE_SCREENSHOT=1 npm run test:browser` loads the real sample scene and fonts from the network and refreshes the canonical desktop preview, `public/screenshot.jpeg`. `REMOTE_SAMPLE=1 npx playwright test remote-sample` checks that the real sample scene from sparkjs.dev loads on the home page; the suite skips it otherwise, so CI never needs the network. CI runs the same suite in the `browser` job and uploads the Playwright report when it fails.

## Commands

Run these from the repository root.

| Command | What it does |
| --- | --- |
| `npm run dev` | Applies pending migrations to the local D1, then starts the development server |
| `npm run build` | Builds the Cloudflare Worker and static assets into `dist/` |
| `npm run typecheck` | Type-checks with `tsc --noEmit` |
| `npm run lint` | Runs ESLint |
| `npm test` | Runs the Node tests in `tests/*.test.mjs`, including the API tests on Miniflare |
| `npm run test:browser` | Runs the Playwright suite, including the axe accessibility checks |
| `python3 -m unittest discover -s gpu-worker/tests` | Runs the processor's unit tests |
| `npm run db:generate` | Writes a new migration to `drizzle/` after you edit `db/schema.ts` |
| `npm run db:migrate:local` | Applies pending migrations to the local D1 without starting the server |
| `npm run setup:mac` | Sets up the Mac processor: Python environment, pinned Brush, a worker token in `.dev.vars` |
| `npm run worker:mac` | Starts the Mac processor against the local site |
| `npm run notices` | Builds, then rewrites `public/third-party-notices.txt` |
| `npm run notices:check` | Fails when the committed notices differ from what the last build shipped |
| `npm run launch:check` | Offline preflight for a public launch: draft legal copy, placeholders, missing licence |
| `npm run smoke:prod -- <url>` | Checks a live public site through its gateway |
| `npm run smoke:private -- <url>` | Checks an owner-private deployment |
| `npm run maintenance -- --check <url>` | Shows the cleanup backlog when the scheduled run is missing; changes nothing |
| `npm run takedown -- <share URL or token>` | Revokes a reported share link |
| `npm run --silent pilot:review -- --help` | Starts the offline ten-scene pilot review |

## Configuration

The site reads these from its runtime environment. Locally they live in `.dev.vars`, which Git ignores; `.env.example` lists the same keys.

| Setting | Required | Purpose |
| --- | --- | --- |
| `WORKER_TOKEN` | To run a processor | Shared secret between the site and its processors, at least 32 characters. Never give it to capture users |
| `MAINTENANCE_TOKEN` | No | Separate operator secret for the maintenance command, 64 lowercase hex characters. Leave it unset to keep that feature off, and keep it off processor machines |
| `LOCAL_DEV` | Local only | `"true"` lets a localhost request act as a signed-in owner. Never set it on a hosted site |
| `SHARE_RATE_LIMIT` | No | Public share requests per client IP per minute when the `SHARE_LIMITER` binding is absent. Default 120 |
| `DB`, `BUCKET` | Yes | The D1 database and R2 bucket bindings, declared in `.openai/hosting.json` |
| `SHARE_LIMITER` | No | Workers Rate Limiting binding for the share routes, declared in `vite.config.ts` |

The processor reads these on its own machine.

| Setting | Purpose |
| --- | --- |
| `SPATIAL_URL` or `--url` | The site to take jobs from. Must be `https://` unless it is this machine. Default `http://localhost:3000` |
| `WORKER_TOKEN` | The same token the site holds. `--env-file` reads it from a file such as `.dev.vars` |
| `SPATIAL_GATEWAY_HEADERS` or `--gateway-headers-file` | Extra request headers, as JSON, for a site behind a sign-in gateway |
| `SPATIAL_COLMAP_THREADS` | Limits the CPU threads COLMAP uses on a Mac. Default: every core |
| `--backend` | `nerfstudio` (the default, CUDA) or `brush` (Apple Silicon) |
| `--iterations` | Training steps. Default 7000 |
| `--preview fast` | Makes a quick preview first. `brush` backend only |

`python3 gpu-worker/worker.py --help` lists every option.

## GPU worker

[docs/WORKER.md](docs/WORKER.md) sets up a processor step by step, including running it as a service. This section is the reference behind it.

Use a Linux NVIDIA GPU host with a compatible CUDA/PyTorch environment, Nerfstudio, COLMAP, and FFmpeg. Follow [Nerfstudio installation](https://docs.nerf.studio/quickstart/installation.html). Splatfacto's documentation estimates roughly 6 GB GPU memory for its default model; actual requirements depend on the capture. This repository does not install or rent GPU infrastructure.

Set the same random WORKER_TOKEN (at least 32 characters) in the web app runtime and GPU host environment. Start the runner:

```sh
export SPATIAL_URL=https://your-deployed-site
# Supply WORKER_TOKEN securely through your environment.
python3 gpu-worker/worker.py --iterations 7000
```

The runner claims one job at a time, downloads photos, runs `ns-process-data images`, checks registration coverage, trains `ns-train splatfacto`, exports `ns-export gaussian-splat`, converts the PLY to SPZ (`gpu-worker/spz.py`, needs numpy) and to a coarse 50,000-splat LOD, and uploads the LOD, then the SPZ, then the PLY. If SPZ conversion or upload fails, the PLY alone is delivered and the viewer loads it instead; if the LOD fails, the scene simply appears without it. After alignment, both backends send `metrics: { alignment_ratio }` on the transition to training: registered photos divided by all input photos (including unreadable inputs). It sends a heartbeat every 25 seconds. Stages time out after two hours. Jobs with no heartbeat for ten minutes become retryable failures. The heartbeat keeps running through the result upload, which is validated, streamed and retried with backoff. If the upload still fails, the job fails and its PLY is deleted with the rest of the job folder. For debugging only, `--recovery-dir DIR` keeps that PLY in DIR instead (owner-only permissions, newest 10, at most 7 days, never after a lost lease, because the capture may have been deleted). Each stage runs in its own process group, so stopping the worker (Ctrl-C, SIGTERM, SIGHUP) or a stage timeout also stops COLMAP/Brush child processes. After a fresh alignment the worker saves a small checkpoint of it (the sparse model and its metadata, not the photos) to the server. A retry of the same capture with the same backend, aligner version and byte-identical input frames downloads it, verifies it and skips COLMAP. It still reports the aligning stage and the alignment ratio. Anything unexpected means a full alignment (spec §7.14). Temporary inputs and training checkpoints are removed when the job ends, whether it succeeds, fails, loses its lease or the worker is stopped; original photos and successful PLYs remain in R2. Each job folder is named `spatial-capture-…` in the system temp directory, and the job holds a lock on a file inside it while it runs. At start-up the worker removes any such folder whose lock nobody holds (a worker killed with SIGKILL or a power cut). The worker refuses to start with an `http://` URL unless the host is `localhost`, `127.0.0.1` or `::1`, it never follows a redirect, and it never sends an `http://` request through a proxy (an `https_proxy` is still used, through an encrypted tunnel), so the worker token goes only to the host you named, encrypted unless that host is this machine. Hostile inputs fail the job with a message for the owner: both backends skip photos over 50 megapixels from their header, before anything decodes them, and video jobs refuse frames over 8K (even after a resolution change mid-clip), read at most ten minutes of input and 600 candidate frames, and stop decoding after 30 minutes. Worker tests: `python3 -m unittest discover -s gpu-worker/tests`.

### Apple Silicon (local)

On an Apple Silicon Mac (Python 3.12+, which the pinned numpy needs), the `brush` backend replaces Nerfstudio with CPU COLMAP (pycolmap) and the Metal-based Brush trainer. Nothing leaves the machine.

```sh
npm run setup:mac             # .local/venv (pycolmap, Pillow), pinned Brush v0.3.0, WORKER_TOKEN in .dev.vars
npm run dev -- --port 3000    # terminal 1: migrates the local D1, then serves the app
npm run worker:mac           # terminal 2: claims captures; keeps the Mac awake during each job
```

Video captures also need ffmpeg: `brew install ffmpeg`.

**Quick preview (optional, S11).** `npm run worker:mac -- --preview fast` makes a rough splat first, from 40 evenly spaced photos (`--preview-frames`, 12–100) aligned at 768 px and trained for 1500 Brush steps. The Studio shows it, labelled "Quick preview", until the full scene is ready. On the 64-photo South Building set it took about 2 minutes on a busy M1 Pro, and it delays the full scene by about as long. A failed preview is skipped and the full build continues. It uses no model weights (ADR-0008, amended). The Nerfstudio backend has no preview yet.

Setup verifies the Brush download and an existing `.local/bin/brush_app` against pinned SHA-256 checksums, and reinstalls on mismatch. It keeps `.dev.vars` at mode 0600. Alignment (`gpu-worker/mac_pipeline.py`) applies EXIF orientation, skips files it cannot read, matches exhaustively up to 100 photos (sequentially above that, retrying exhaustively below 90% registration for sets of up to 300 photos), and rotates the model so up is +Z for the viewer. COLMAP uses every core; set `SPATIAL_COLMAP_THREADS` to limit it. On an idle M1 Pro (16 GB), 64 photos take about 6 minutes to align and 17 minutes to train 7000 steps; a busy machine can take several times longer (see `docs/plan/runs/`). The worker automatically holds `caffeinate -i -w <worker pid>` throughout each job, including downloads and uploads, and terminates/reaps it when the job ends or the worker stops. This replaces the manual `caffeinate -i` wrapper; idle workers may sleep. If caffeinate cannot start, the worker logs once and continues. Forced sleep can still suspend heartbeats: more than 10 minutes asleep expires the lease. Brush runs in the job’s temporary directory, so its `target/` autotune cache is removed with the job. The startup pycolmap availability check does not import it; only the alignment subprocess imports pycolmap, preserving the worker’s signal handlers.

Private hosting may require gateway authentication in addition to the worker token. Configure your host's supported service access; optional JSON `SPATIAL_GATEWAY_HEADERS` are added to worker requests. A worker token does **not** bypass Sites sign-in. Do not make the site public to work around this. `python3 gpu-worker/worker.py --check` proves the URL, the token and the gateway access with one read-only request and exits; `--status` also prints the queue and cron status ([docs/DEPLOY.md](docs/DEPLOY.md) step 10). A Linux GPU and a working authenticated connection are required to validate actual reconstruction end to end.

### Worker contract

All endpoints require `Authorization: Bearer <WORKER_TOKEN>`. After claiming, send the returned `X-Job-Lease` on every job request.

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/api/worker/status` | Operator status: capture counts by status, the oldest queued capture's age, stuck deletions, failures in the last 24 hours, captures whose garbage collection gave up, and the ages of the last GPU worker call and the last cron run. Counts and ages only, no owner data; records no worker heartbeat (spec §7.17) |
| POST | `/api/worker/claim` | Atomically claim the next capture, taking turns between accounts and using submission order within each account; returns job or null. Body `{ "preview": true }` claims into `previewing` (at most 4 KB, else 413). The job's `checkpoint` is `{ backend, version, inputs, bytes }` when an earlier attempt saved its alignment, else null |
| GET | `/api/worker/:id/images/:imageId` | Download a source photo |
| GET | `/api/worker/:id/video` | Video captures (`source_kind: "video"`, `images: []`): download the source video |
| GET | `/api/worker/:id/checkpoint` | Download the capture's saved alignment (gzip tar); 404 if there is none |
| PUT | `/api/worker/:id/checkpoint` | Only while `training` or `exporting`: save this attempt's alignment (gzip tar, ≤ 64 MB) with `X-Checkpoint-Backend`, `X-Checkpoint-Version` and `X-Checkpoint-Inputs`. Replaces the previous one; kept across retries and deleted with the capture |
| PATCH | `/api/worker/:id/status` | Heartbeat/stage: (previewing →) aligning → training → exporting, or failed. Optional `metrics: { alignment_ratio }` (0–1) |
| PUT | `/api/worker/:id/preview.spz` | Only while `previewing`: upload the attempt's quick preview (SPZ). Shown to the owner until the result publishes, then deleted; never shared |
| PUT | `/api/worker/:id/result.lod.spz` | Optional, before `result`: upload the coarse LOD (an SPZ of at most 50,000 splats, 8 MB). Stored with the attempt, published by the PLY PUT |
| PUT | `/api/worker/:id/result.spz` | Optional, before `result`: upload the SPZ conversion. Stored with the attempt, published by the PLY PUT |
| PUT | `/api/worker/:id/result` | Upload a binary little-endian Gaussian PLY, exactly as long as its header implies; completes the job (and publishes the attempt's SPZ and LOD). Safe to retry: a repeat from the lease that completed the job returns 200 |

Each attempt's results are stored under their own keys and published atomically, so a stale attempt can't overwrite a finished scene. Photos can't change after submit. Stale leases are expired by a Cron Trigger every 5 minutes, by the claim path, and when the capture is read. Details are in [the capture pipeline spec](docs/specs/capture-pipeline.md) §7.

The prototype limits captures to 12–200 photos, 20 MB per image, 1 GB total, 90 MB per returned PLY, and 48 MB per SPZ. A video capture is one MP4/MOV of up to 1 GB and 10 minutes. Each owner may have 10 captures uploading or processing at once and keep 20 GB in all (photos and videos as declared, plus results, requested COLMAP packages, previews and saved alignments); past either, creating or retrying a capture is refused (409) with a message saying what to free (`MAX_ACTIVE_CAPTURES` and `MAX_OWNER_STORAGE_BYTES` in `lib/validation.ts`, spec §7.16). On upload a photo must be a whole JPEG or PNG of its declared type, at most 50 MP, read from its structure without decoding (spec §7.2); a PLY must be binary little-endian with the Gaussian float properties and exactly as long as its header implies (§7.3). The reconstruction tools decode every photo, which is the full check. JSON bodies are capped as they stream (4 KB for the claim and share settings, 128 KB otherwise). GPU jobs should run in an isolated environment. Large datasets, paged level-of-detail loading beyond the single coarse LOD (ADR-0007), and camera metadata ingestion are future work.

## Hosting and architecture

```mermaid
flowchart LR
    owner["Owner's browser<br/>Studio and viewer"]
    visitor["Anyone with a share link<br/>share page or embed"]
    gateway["Hosting gateway<br/>sign-in for owners,<br/>open for share and legal pages"]

    subgraph cloudflare["Cloudflare"]
        worker["Worker<br/>worker/index.ts"]
        api["Owner and processor API<br/>worker/api.ts"]
        sharing["Public share routes<br/>worker/share.ts"]
        pages["Pages<br/>vinext app router, app/"]
        d1[("D1<br/>captures, images, shares,<br/>turn order, heartbeats")]
        r2[("R2<br/>photos, videos, results,<br/>previews, checkpoints")]
        cron["Cron Trigger<br/>every 5 minutes"]
    end

    processor["Processor<br/>gpu-worker/worker.py<br/>Nerfstudio on CUDA, or pycolmap and Brush on a Mac"]

    owner --> gateway
    visitor --> gateway
    gateway --> worker
    worker --> api
    worker --> sharing
    worker --> pages
    api --> d1
    api --> r2
    sharing --> d1
    sharing --> r2
    cron -- "expire leases, finish deletions,<br/>collect unpublished files" --> api
    processor -- "pulls jobs with the worker token and a lease" --> gateway
```

| Layer | Built with |
| --- | --- |
| Web app | React 19 and the Next.js app router, built by [vinext](https://www.npmjs.com/package/vinext) on Vite, styled with Tailwind CSS 4 |
| Viewer | [Spark](https://sparkjs.dev/docs/) 2 on Three.js, with WebXR for View in VR |
| Server | One Cloudflare Worker: D1 through Drizzle ORM for records and the job queue, R2 for files, a Cron Trigger for cleanup |
| Photo preparation | Web Workers in the browser; libheif-js (WASM) decodes HEIC where the browser cannot |
| Processor | Python. On CUDA: Nerfstudio (COLMAP, Splatfacto). On Apple Silicon: Python 3.12+, pycolmap and Brush v0.3.0. FFmpeg for video |
| Tests | Node's test runner with Miniflare, Playwright with axe, Python `unittest` |

The Sites vinext starter produces a Cloudflare Worker. `.openai/hosting.json` declares DB (D1) and BUCKET (R2). `worker/api.ts` handles capture and worker routes; the remainder goes through vinext. The schema comes only from the Drizzle migrations in `drizzle/` (edit `db/schema.ts`, then `npm run db:generate`). The build packages them for the host, and the API never runs DDL. Locally, `npm run dev` applies them first through its `predev` hook (idempotent, and it creates `.wrangler/` on a fresh checkout); `npm run db:migrate:local` runs the same step by itself. The Worker also exports a `scheduled` handler for the 5-minute Cron Trigger (stale leases, finishing capture deletions, then attempt garbage collection), configured in `vite.config.ts`.

For an owner-private Sites deployment, run `npm run smoke:private -- https://your-site` with the processor token and service headers in the environment. This checks the private gateway, processor authentication, cleanup counts and a recent scheduled heartbeat. A missing heartbeat needs operator attention even when the queue is empty. [First private rollout](docs/plan/runs/2027-01-01-s29.md)

If scheduled cleanup is missing, a trusted operator can inspect the backlog with `npm run maintenance -- --check https://your-site`. It requires a separate maintenance credential and leaves captures untouched. See the [one-pass procedure](docs/DEPLOY.md#one-operator-pass-when-scheduled-cleanup-is-missing) before taking a cleanup action.

To deploy, follow [docs/DEPLOY.md](docs/DEPLOY.md): bindings and secrets, the gateway rules, migrations and the queue drain, D1 backup and rollback, starting the GPU worker, and `npm run smoke:prod <url>`, which checks a live site through its gateway (no forged identity gets in, the anonymous paths answer, the GPU worker's route is reachable, the cron ran in the last 10 minutes). Each cron run records itself, and `GET /api/worker/status` reports it.

Cloudflare hosts the web app, metadata, and files; Gaussian-splat training runs on the separate CUDA host. Browser requests cannot choose worker commands or file paths. User-facing responses never include worker tokens or leases.

## Repository layout

| Path | Contents |
| --- | --- |
| `app/` | Pages: the Studio (`page.tsx`), the share page and embed (`s/[token]/`), Privacy and Terms, error pages, and the stylesheets |
| `components/` | React components: `Studio.tsx`, `SplatViewer.tsx`, `SharePanel.tsx`, `CameraCapture.tsx`, `VideoUpload.tsx`, `CaptureStats.tsx`, `CaptureReport.tsx` and their hooks |
| `lib/` | Browser-side logic that is tested in Node: upload client, scene loading, viewer keys and VR, validation limits, metrics |
| `lib/capture-prep/` | Photo preparation: HEIC conversion, location removal, EXIF, blur, duplicate and overlap checks, and the Web Worker pool |
| `lib/camera/` | The guided phone camera |
| `worker/` | The Cloudflare Worker: entry point (`index.ts`), owner and processor API (`api.ts`), share routes (`share.ts`), metrics, COLMAP package checks (`research.ts`), download names, framing headers |
| `db/` | The Drizzle schema (`schema.ts`) and the local migration runner |
| `drizzle/` | Generated SQL migrations, the only source of the database schema |
| `gpu-worker/` | The processor: job runner (`worker.py`), Mac alignment (`mac_pipeline.py`), video frame selection, SPZ encoder, alignment checkpoints, COLMAP package export, Mac setup, and its tests |
| `scripts/` | Operator tools: smoke checks, maintenance, takedown, launch preflight, pilot review, third-party notices, the offline COLMAP package reader |
| `tests/` | Node tests (`*.test.mjs`), Playwright specs (`browser/`) and fixtures |
| `build/` | Vite plugins for the Sites host and for recording shipped packages |
| `docs/` | Product requirements, specs, decision records, plans, run records and runbooks |
| `public/` | Static files, including the third-party notices |
| `.github/workflows/ci.yml` | The CI pipeline |

## Continuous integration

Every push and pull request runs three jobs (`.github/workflows/ci.yml`).

```mermaid
flowchart TB
    push["Push or pull request"] --> web
    push --> browser
    push --> gpu

    subgraph web["web"]
        w1["npm ci"] --> w2["npm audit, production dependencies"] --> w3["typecheck and lint"] --> w4["npm test"] --> w5["build"] --> w6["notices:check"]
    end

    subgraph browser["browser"]
        b1["npm ci"] --> b2["Install Chromium"] --> b3["Playwright suite against the dev server"] --> b4["Upload the report if it fails"]
    end

    subgraph gpu["worker"]
        g1["Install pinned Python dependencies and FFmpeg"] --> g2["Byte-compile the sources"] --> g3["Processor unit tests"]
    end
```

CI does no reconstruction: training a scene needs a GPU, so end-to-end runs are recorded by hand in [docs/plan/runs/](docs/plan/runs/).

## Documentation

| Document | Read it for |
| --- | --- |
| [docs/PRD.md](docs/PRD.md) | Product requirements and the success targets |
| [docs/specs/capture-pipeline.md](docs/specs/capture-pipeline.md) | The capture state machine, the owner and processor APIs, storage, concurrency and client-side preparation |
| [docs/specs/pilot-review.md](docs/specs/pilot-review.md) | The offline pilot review's inputs and calculations |
| [docs/adr/](docs/adr/README.md) | Architecture decision records 0001 to 0011 |
| [docs/DEPLOY.md](docs/DEPLOY.md) | Deploying a site: bindings, secrets, gateway rules, migrations, backup, rollback |
| [docs/WORKER.md](docs/WORKER.md) | Setting up a processor on a Mac or a Linux GPU host |
| [docs/LAUNCH.md](docs/LAUNCH.md) | What a sandbox, a lab pilot and a public launch each need before they open |
| [docs/plan/M0-M1-delivery.md](docs/plan/M0-M1-delivery.md) | The delivery plan, shipment by shipment |
| [docs/plan/lab-pilot.md](docs/plan/lab-pilot.md) | Lab pilot scope and how to check a downloaded COLMAP package |
| [docs/plan/pilot-review.md](docs/plan/pilot-review.md) | The ten-scene pilot worksheet |
| [docs/plan/runs/](docs/plan/runs/) | Measured runs and rollout evidence |
| [CHANGELOG.md](CHANGELOG.md) | Changes by release |

## Sources

[Spark](https://sparkjs.dev/docs/), [Splatfacto](https://docs.nerf.studio/nerfology/methods/splat.html). The remotely loaded butterfly is Spark's documented viewer sample.
