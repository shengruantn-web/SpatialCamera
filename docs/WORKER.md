# Set up a processor

A Spatial Camera site needs a processor to turn photos into 3D scenes. The processor is a computer with a graphics card (GPU) that runs `gpu-worker/worker.py`. The worker asks the site for the next queued capture, taking turns between accounts and using submission order within each account, downloads its photos, builds the scene, uploads the result and asks for the next one. It connects out to the site, so the computer needs no open ports.

**COLMAP packages require the updated Mac processor.** The Brush worker advertises this capability at startup when `gpu-worker/research_export.py` exists and the installed pycolmap version is exactly 3.13.0. Check with `.local/venv/bin/python -c 'import importlib.metadata as m; print(m.version("pycolmap"))'`. Restart after updating. An incompatible processor can still take ordinary captures. A connected processor indicator alone does not prove package support.

Keep space for a temporary copy of the undistorted sparse model and a ZIP of up to 90 MiB. An export failure leaves the capture retryable and the requested pair unpublished. A smaller photo set needs a new capture. If you hit the owner storage limit, free space before retrying. The package is private and can contain recognizable places. [Verify the files after download](plan/lab-pilot.md#check-a-downloaded-package).

This guide takes one computer from nothing to a processor that starts by itself. You run commands in a terminal, but you do not change any code. Each setup step ends with a way to tell it worked.

The worker deletes a capture's photos and working files from the computer when its job ends. While a job runs, the photos are on the computer's disk.

The deployment's worker token gives its trusted operator access to every account's queued inputs. Do not share it with capture users or reuse it across labs. For lab pilots, use separate deployments, D1 databases, R2 buckets, gateway access lists and worker tokens (ADR-0011).

## Choose a computer

| | Mac | Linux |
| --- | --- | --- |
| Hardware | Apple Silicon (M1 or later). Intel Macs are not supported | An NVIDIA GPU with its driver installed |
| How it builds the scene | COLMAP (pycolmap) on the CPU, then the Brush trainer on the GPU | Nerfstudio: COLMAP, then the Splatfacto trainer |
| Installation | One setup script | You install Nerfstudio, COLMAP and FFmpeg |
| Tested with this worker | Yes, on an M1 Pro with 16 GB | Not end to end. The steps follow what the code checks |

Speed, measured on an idle M1 Pro with 16 GB: 64 photos took about 6 minutes to align and 17 minutes to build. A busy Mac can take several times longer. For Linux, Splatfacto's documentation estimates about 6 GB of GPU memory for its default model; the real need depends on the capture. The project's time target (under 20 minutes per capture) assumes a GPU with 24 GB. Neither Linux figure has been measured with this worker.

## What you need from the site's operator

1. **The site address**, starting with `https://`.
2. **The worker token.** A random secret of at least 32 characters, the same value as the site's `WORKER_TOKEN`. Treat it like a password: with it, anyone can take captures from the queue and download their photos.
3. **Gateway headers, if the site needs them.** Some sign-in gateways need extra headers from machines. The operator supplies a JSON object of service headers for the exact site. Most sites need none. For a gated site, follow [Save service headers](#save-service-headers).
4. **The code**, at the same version as the site. The operator tells you which commit or release to use. The site's footer shows its version, such as `Spatial Camera v0.3.0`.

### Save service headers

Skip this step if the site needs no service headers. Keep the JSON separate from the worker token. The account running the processor must own the file. Create it once in a private folder outside the checkout.

```sh
(
  umask 077
  set -C
  mkdir -p "$HOME/.spatial-camera" &&
  python3 -c 'import getpass, sys
value = getpass.getpass("Paste the one-line gateway JSON and press Return (hidden) ")
if not value:
    sys.exit("Missing gateway JSON")
print(value)' > "$HOME/.spatial-camera/gateway.json"
)
```

The command refuses to overwrite an existing file. Use a separate file per site. Check the file permissions with `ls -l "$HOME/.spatial-camera/gateway.json"`. Use mode 0600 or 0400. Paste a single JSON object of header names and printable ASCII values. The file must be UTF-8, at most 16 KiB, and a regular file. Symbolic links are refused.

Add `--gateway-headers-file "$HOME/.spatial-camera/gateway.json"` to every worker command below, including `--check` and `--status`. An existing `SPATIAL_GATEWAY_HEADERS` environment value still works on its own. Use `unset SPATIAL_GATEWAY_HEADERS` before switching to the file. Restart the processor after rotating credentials.

The worker rejects duplicate field names and reserved fields such as `Authorization`, `Host`, identity headers and lease headers. It leaves the token and service headers out of the environment of its reconstruction tools. The operator still controls the machine and can read the input media.

## Mac (Apple Silicon)

### 1. Install the prerequisites

- **Python 3.12 or newer.** Check with `python3 --version`. If it is older, or missing, install Python from [python.org](https://www.python.org/downloads/macos/) or with Homebrew (`brew install python`). After a python.org install, open its folder in Applications and run `Install Certificates.command`; without it, setup cannot download the Brush trainer (`CERTIFICATE_VERIFY_FAILED`).
- **FFmpeg**, for video captures. With [Homebrew](https://brew.sh): `brew install ffmpeg`. Photo captures work without it.
- **git**, to get the code. Run `git --version`; if git is missing, macOS offers to install it.

*Worked when* `python3 --version` prints 3.12 or later.

### 2. Get the code

Put it in your home folder. macOS can stop a background service from reading the Desktop, Documents and Downloads folders.

```sh
cd ~
git clone <repository URL from the operator> spatial-camera
cd spatial-camera
git checkout <commit or release from the operator>
```

Every command after this one runs in `~/spatial-camera`.

### 3. Save the token

```sh
read -rs WORKER_TOKEN          # paste the token and press Return; nothing is shown
(umask 077 && set -C && printf 'WORKER_TOKEN="%s"\n' "$WORKER_TOKEN" > .dev.vars)
unset WORKER_TOKEN
```

The command creates a new private `.dev.vars` file. Git ignores it. If it already exists, preserve its other entries, run `chmod 600 .dev.vars` and update `WORKER_TOKEN` in a private editor. Without this token, setup writes a random one for local development.

*Worked when* `ls -l .dev.vars` starts with `-rw-------`. Step 5 checks the token itself.

### 4. Run the setup

```sh
python3 gpu-worker/setup_mac.py
```

Setup creates `.local/venv` with pycolmap, Pillow and numpy, then downloads Brush v0.3.0 (41 MB) to `.local/bin/brush_app` and checks it against a pinned checksum. It keeps your token. Its last line, "Ready. Start npm run dev…", is for developers running the site on the same Mac; ignore it.

*Worked when* the last line starts with `Ready.` and there is no line saying "Configured a random worker token". If there is, repeat step 3.

### 5. Check the connection

```sh
.local/venv/bin/python gpu-worker/worker.py --backend brush --env-file .dev.vars --url https://your-site --check
```

For a gated site, include the [service headers file](#save-service-headers). The worker uses Python’s normal TLS settings. On macOS, when Python has no default CA file or directory and you have set neither `SSL_CERT_FILE` nor `SSL_CERT_DIR`, the worker can use `/etc/ssl/cert.pem`. It still verifies certificates and hostnames. Setup downloads use Python’s own settings.

*Worked when* it prints `OK: https://your-site accepts this WORKER_TOKEN through the gateway; N captures queued.` Any other answer is explained in [DEPLOY.md, step 10](DEPLOY.md#10-prove-the-connection-gpu-operator).

### 6. Run it once by hand

```sh
.local/venv/bin/python gpu-worker/worker.py --backend brush --env-file .dev.vars --url https://your-site
```

*Worked when* it prints `Worker started (brush). Waiting for queued captures.` and the site's Studio shows "Processor connected" after a reload. Stop it with Ctrl-C.

### 7. Start it automatically (launchd)

A LaunchAgent starts the worker when you log in and restarts it if it stops. Find your user name with `whoami`. Run `mkdir -p ~/Library/LaunchAgents`, since a new account may not have that folder, then save this as `~/Library/LaunchAgents/com.spatialcamera.worker.plist`, with your user name in place of `YOU` and your site in place of `https://your-site`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.spatialcamera.worker</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/YOU/spatial-camera/.local/venv/bin/python</string>
    <string>/Users/YOU/spatial-camera/gpu-worker/worker.py</string>
    <string>--backend</string>
    <string>brush</string>
    <string>--env-file</string>
    <string>/Users/YOU/spatial-camera/.dev.vars</string>
    <string>--url</string>
    <string>https://your-site</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/Users/YOU/spatial-camera</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>/Users/YOU/Library/Logs/spatial-camera-worker.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/YOU/Library/Logs/spatial-camera-worker.log</string>
</dict>
</plist>
```

`PATH` includes `/opt/homebrew/bin` so the worker finds FFmpeg. For a gated site, include these two arguments inside the `ProgramArguments` array, with your own absolute path. Keep the JSON itself out of the plist.

```xml
<string>--gateway-headers-file</string>
<string>/Users/YOU/.spatial-camera/gateway.json</string>
```

Start it and watch the log:

```sh
plutil -lint ~/Library/LaunchAgents/com.spatialcamera.worker.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.spatialcamera.worker.plist
tail -f ~/Library/Logs/spatial-camera-worker.log
```

| To | Run |
| --- | --- |
| Stop it until the next login | `launchctl bootout gui/$(id -u)/com.spatialcamera.worker` |
| Restart it | `launchctl kickstart -k gui/$(id -u)/com.spatialcamera.worker` |
| Remove it | Stop it, then delete the `.plist` file |

*Worked when* the log shows `Worker started (brush)` and the Studio shows "Processor connected".

A LaunchAgent runs only while you are logged in. The worker keeps the Mac awake while a job runs, but an idle Mac can sleep, and the site then shows "Processor not connected". Captures wait and start when the Mac wakes. To keep it available, stop the Mac from sleeping on its own in System Settings (the setting's name varies by Mac and macOS version).

## Linux (NVIDIA GPU)

This path has not been run end to end with this worker. The commands match what `worker.py` checks and runs.

### 1. Install the prerequisites

- **The NVIDIA driver.** `nvidia-smi` must list your GPU. The worker does not start without `nvidia-smi`.
- **Nerfstudio**, from its [installation guide](https://docs.nerf.studio/quickstart/installation.html). That guide names the Python, CUDA and PyTorch versions it supports. They change between releases, so this guide does not repeat them and has not tested any particular one. The guide installs into a conda environment, called `nerfstudio` below. The worker needs Python 3.9 or newer and is tested on 3.12, so if the guide creates the environment with an older Python, give it a newer one (for example `python=3.10`; this pairing with Nerfstudio is untested here).
- **COLMAP.** Nerfstudio's guide shows how to install it.
- **FFmpeg.** On Ubuntu or Debian: `sudo apt install ffmpeg`.

The worker runs `ns-process-data`, `ns-train`, `ns-export`, `colmap` and `ffmpeg`. The Python that runs it needs numpy, for the compressed copy of each scene, and Pillow, for video captures.

*Worked when* each of these prints a path or `ok`, in the shell you will run the worker from:

```sh
conda activate nerfstudio
which ns-process-data ns-train ns-export colmap ffmpeg ffprobe nvidia-smi
python -c "import numpy, PIL; print('ok')"
```

### 2. Get the code and save the token

Do steps 2 and 3 of the Mac section, in your home folder.

### 3. Check the connection

```sh
conda activate nerfstudio
python gpu-worker/worker.py --env-file .dev.vars --url https://your-site --check
```

*Worked when* it prints `OK: … accepts this WORKER_TOKEN through the gateway`. Other answers are explained in [DEPLOY.md, step 10](DEPLOY.md#10-prove-the-connection-gpu-operator).

### 4. Run it once by hand

```sh
python gpu-worker/worker.py --env-file .dev.vars --url https://your-site
```

*Worked when* it prints `Worker started (nerfstudio). Waiting for queued captures.` and the Studio shows "Processor connected". Stop it with Ctrl-C.

### 5. Start it automatically (systemd)

Find the paths the service needs:

```sh
conda activate nerfstudio
which python                       # for example /home/you/miniconda3/envs/nerfstudio/bin/python
dirname "$(which colmap)"          # add this folder to PATH below if it is not there already
```

Save this as `/etc/systemd/system/spatial-camera-worker.service`, with your user name, folders and site in place of the examples:

```ini
[Unit]
Description=Spatial Camera processor
Wants=network-online.target
After=network-online.target

[Service]
User=you
WorkingDirectory=/home/you/spatial-camera
Environment=PATH=/home/you/miniconda3/envs/nerfstudio/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/home/you/miniconda3/envs/nerfstudio/bin/python gpu-worker/worker.py --env-file .dev.vars --url https://your-site
Restart=on-failure
RestartSec=30
SuccessExitStatus=129 143

[Install]
WantedBy=multi-user.target
```

The worker exits with status 143 when systemd stops it, and 129 on a hangup, so `SuccessExitStatus` keeps a normal stop from counting as a failure. For a gated site, append `--gateway-headers-file /home/you/.spatial-camera/gateway.json` to `ExecStart`. Use an absolute path that the service account owns. Keep secret values out of the unit file. The Linux service setup still needs a test on the target machine.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now spatial-camera-worker
sudo journalctl -u spatial-camera-worker -f
```

| To | Run |
| --- | --- |
| Stop it | `sudo systemctl stop spatial-camera-worker` |
| Restart it | `sudo systemctl restart spatial-camera-worker` |
| Keep it from starting at boot | `sudo systemctl disable spatial-camera-worker` |

*Worked when* the journal shows `Worker started (nerfstudio)` and the Studio shows "Processor connected".

## Update the worker

Update when the operator deploys a new version of the site.

1. Wait until the processor is idle. A stopped job fails about 10 minutes later with "The processor stopped responding", and its owner has to retry it. Run the `--check` command from step 5 (Mac) or step 3 (Linux) with `--status` in its place. It counts captures across the whole site: when `previewing`, `aligning`, `training` and `exporting` under `captures` are all 0, no processor is running a job.
2. Stop the service.
3. Get the new code: `git fetch`, then `git checkout <commit or release from the operator>`. `.dev.vars` stays.
4. On a Mac, run `python3 gpu-worker/setup_mac.py` again. It keeps your token, installs the pinned Python packages, and downloads Brush again only if the copy on disk does not match the pinned checksum. On Linux, nothing else is needed unless the release notes in `CHANGELOG.md` say so.
5. Run the `--check` command, then start the service again.

## Troubleshooting

| What you see | What it means and what to do |
| --- | --- |
| The Studio says "Processor not connected" while the worker runs | The worker cannot reach the site. Its log shows `Cannot reach job queue (HTTP …)`. Run the `--check` command and follow its answer |
| `--check` prints `Check failed: …` | [DEPLOY.md, step 10](DEPLOY.md#10-prove-the-connection-gpu-operator) lists each answer. `HTTP 401` means the token differs from the site's |
| `error: WORKER_TOKEN must contain at least 32 characters and match the web server.` | `.dev.vars` has no token, or a cut-off one. Repeat "Save the token". A `WORKER_TOKEN` set in the shell takes priority over the file |
| `error: --url must use https:// for …` | Use the site's `https://` address |
| `Use Python 3.12 or newer.` | Install a newer Python. If `.local/venv` already exists, delete it, then run setup again with the new Python |
| `This setup supports Apple Silicon Macs only.` | This Mac has an Intel processor. Use an Apple Silicon Mac or a Linux computer |
| `error: Missing pycolmap. Run npm run setup:mac first.` | Start the worker with `.local/venv/bin/python`, not `python3`. If it still appears, run setup again |
| `error: Missing ns-process-data. Run npm run setup:mac for Brush, or use a CUDA-enabled Nerfstudio environment.` (or another `ns-` command, `colmap`, `ffmpeg` or `nvidia-smi`) | The worker is not running inside the Nerfstudio environment. By hand, run `conda activate nerfstudio` first. As a service, check the `PATH` line |
| `Warning: ffmpeg and ffprobe not found; video captures will fail…` | Install FFmpeg. As a Mac service, check that `PATH` includes `/opt/homebrew/bin` |
| Works by hand, fails as a Linux service | Activating the conda environment may set variables the service lacks. Compare `env` inside and outside the environment, and add what differs as `Environment=` lines |
| Captures stay on "Waiting for processor" while it is connected | Each processor builds one capture at a time. Accounts take turns starting jobs; within an account, submission order applies |
| A capture failed with "The processor stopped responding" | The worker stopped, crashed or slept for more than 10 minutes during a job. Its owner can retry it from the Studio |
| A capture failed with "Processing could not finish. Check the GPU worker and retry your capture." | Something unexpected went wrong. The lines before it in the log name the stage. If they mention memory, on a Mac `--max-resolution` (default 1200) and `--max-splats` (default 300000) lower the memory Brush needs. This worker has no memory setting for Nerfstudio |

## Options

`python3 gpu-worker/worker.py --help` lists every option. The ones a processor owner may use:

| Option | Default | What it does |
| --- | --- | --- |
| `--url` | `SPATIAL_URL`, else `http://localhost:3000` | The site's address. Always set it for a hosted site |
| `--env-file` | none | Reads `WORKER_TOKEN` from this file when the shell has none |
| `--gateway-headers-file` | none | Read service credentials from a [private JSON file](#save-service-headers) |
| `--backend` | `nerfstudio` | `brush` on a Mac |
| `--check` | | Tests the URL, token and gateway with one request, then exits |
| `--status` | | Like `--check`, and also prints the queue and cron status |
| `--once` | | Builds at most one queued capture, then exits |
| `--iterations` | 7000 | Training steps, 1000 to 30000. More steps take longer |
| `--max-resolution` | 1200 | Brush only: the longest image side used, 256 to 4096 |
| `--max-splats` | 300000 | Brush only: the most points in a scene, 1,000 to 1,000,000 |
| `--preview fast` | `off` | Brush only: builds a rough scene first, shown as "Quick preview". It delays the full scene by about as long as it takes |
| `--ffmpeg`, `--ffprobe` | from `PATH` | Where FFmpeg's programs are, if they are not on `PATH` |

Environment variables: `WORKER_TOKEN` (the token), `SPATIAL_URL` (the site, if `--url` is not given), `SPATIAL_GATEWAY_HEADERS` (JSON headers for the gateway) and, on a Mac, `SPATIAL_COLMAP_THREADS` (limits the CPU cores alignment uses).
