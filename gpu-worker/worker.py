"""Pull-based Gaussian-splat worker: CUDA/Nerfstudio or Apple Silicon/Brush."""
import argparse
import fcntl
import hashlib
import http.client
import importlib.metadata
import importlib.util
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import shutil
import signal
import ssl
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request


MAX_SPZ_BYTES = 48 * 1024 * 1024  # Matches the API's cap; SPZ is typically ~1/7 of the PLY.
MAX_LOD_BYTES = 8 * 1024 * 1024  # S12: the API's cap on the coarse LOD (50,000 splats are about 0.9 MB).
# S11 (ADR-0008): the licence-clean fast preview is the same pycolmap + Brush chain on fewer, smaller frames
# and far fewer steps. No model weights, so nothing here needs a licence decision beyond the full pipeline's.
# Alignment needs more pixels than training: on the 64-photo South Building set, 40 frames registered
# 40/40 at 768 px but 24 at 512 px registered 7/24 (docs/plan/runs/2026-12-04-s11-preview.md).
PREVIEW_ALIGN_RESOLUTION = 768
PREVIEW_TRAIN_RESOLUTION = 512
PREVIEW_FRAMES = 40
PREVIEW_STEPS = 1500
PREVIEW_SPLATS = 200000
PREVIEW_STAGE_TIMEOUT = 900  # per preview step; a slower preview is skipped, never waited on
# S13 (PRD R3.6, spec §7.14): matches the API's MAX_CHECKPOINT_BYTES and checkpoint.MAX_ARCHIVE_BYTES.
MAX_CHECKPOINT_BYTES = 64 * 1024 * 1024
RESEARCH_EXPORTER = Path(__file__).resolve().with_name("research_export.py")
RESEARCH_PYCOLMAP = "3.13.0"  # Binary model version supported by scripts/verify-research.py.
# S18b (F9): a job's working directory is tempdir/spatial-capture-<random>. The job holds an exclusive
# flock on JOB_LOCK inside it for its whole life, so a worker starting up can tell a directory left by a
# dead worker (SIGKILL, power loss) from a live one's, whatever process or PID namespace runs either.
JOB_DIR_PREFIX = "spatial-capture-"
JOB_LOCK = "job.lock"
# --recovery-dir is a debugging aid, off by default: it keeps the newest RECOVERY_KEEP PLYs for at
# most RECOVERY_MAX_AGE_S, and never one whose lease was lost (the capture may have been deleted).
RECOVERY_KEEP = 10
RECOVERY_MAX_AGE_S = 7 * 24 * 3600


class _RefuseRedirects(urllib.request.HTTPRedirectHandler):
    """S18b (F10): every worker request carries the bearer token and the job lease, and urllib's default
    handler copies both onto a redirect to any host. The API never redirects, so a 3xx is an error."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, f"Refused to follow a redirect ({msg}).", headers, fp)


def _worker_https_context():
    """Use the macOS CA bundle only when this Python installation has no trust paths."""
    if sys.platform != "darwin" or "SSL_CERT_FILE" in os.environ or "SSL_CERT_DIR" in os.environ:
        return None
    try:
        paths = ssl.get_default_verify_paths()
        bundle = "/etc/ssl/cert.pem"
        if paths.cafile or paths.capath or not Path(bundle).is_file():
            return None
        return ssl.create_default_context(cafile=bundle)
    except OSError:
        # A missing or unreadable bundle must not prevent local HTTP jobs. HTTPS
        # still requires a valid chain and hostname through Python's defaults.
        return None


# Its own opener, never install_opener(): setup_mac.py downloads a release that does redirect.
# Proxies only for https, which tunnels through CONNECT and stays encrypted end to end. An http_proxy would
# receive a plain-http request whole, bearer token included, even one meant for 127.0.0.1.
OPENER = urllib.request.build_opener(
    _RefuseRedirects,
    urllib.request.HTTPSHandler(context=_worker_https_context()),
    urllib.request.ProxyHandler({scheme: url for scheme, url in urllib.request.getproxies().items() if scheme == "https"}))
# Identify the processor on both API calls and streamed downloads. The private gateway
# rejected urllib's generic default before the request reached the Worker. A configured
# User-Agent in SPATIAL_GATEWAY_HEADERS still takes precedence.
OPENER.addheaders = [("User-Agent", "SpatialCamera-Worker")]


def urlopen(request, timeout):
    return OPENER.open(request, timeout=timeout)


def _gateway_config(path):
    if path is None:
        return os.environ.get("SPATIAL_GATEWAY_HEADERS", "{}")
    if "SPATIAL_GATEWAY_HEADERS" in os.environ:
        raise ValueError("Choose either --gateway-headers-file or SPATIAL_GATEWAY_HEADERS.")
    try:
        # Inspect the open descriptor. A replacement between stat and read must
        # never cause us to read a different file or block on a FIFO.
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                    or stat.S_IMODE(info.st_mode) not in (0o400, 0o600) or info.st_size > 16 * 1024):
                raise OSError
            with os.fdopen(fd, "rb", closefd=False) as source:
                data = source.read(16 * 1024 + 1)
            if len(data) > 16 * 1024:
                raise OSError
            return data.decode("utf-8")
        finally:
            os.close(fd)
    except (OSError, UnicodeDecodeError):
        raise ValueError("Use a private UTF-8 gateway file you own, mode 0400 or 0600, at most 16 KiB.") from None


def _gateway_headers(path=None):
    """Read service credentials without allowing overrides of transport, identity or lease headers."""
    reserved = re.compile(
        r"authorization|host|x-job-lease|x-spatial-maintenance|forwarded|x-forwarded-.+|oai-authenticated-.+|"
        r"cf-access-authenticated-.+|cf-access-jwt-assertion|remote-user|x-(?:authenticated|auth-request|remote|original)-.+|"
        r"connection|content-length|content-type|transfer-encoding|proxy-authorization|upgrade", re.I)

    def from_pairs(pairs):
        headers = {}
        seen = set()
        for name, value in pairs:
            if (not re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+", name) or reserved.fullmatch(name)
                    or name.lower() in seen or not isinstance(value, str) or not re.fullmatch(r"[ -~]*", value)):
                raise ValueError
            seen.add(name.lower())
            headers[name] = value
        return headers

    raw = _gateway_config(path)
    try:
        data = json.loads(raw, object_pairs_hook=from_pairs)
        if not isinstance(data, dict):
            raise ValueError
        return data
    except (ValueError, RecursionError):
        raise ValueError("Invalid or reserved gateway headers. Use a JSON object of service headers.") from None


def _stage_environment():
    """Only the parent talks to the site. Keep its credentials out of external tools."""
    return {name: value for name, value in os.environ.items()
            if name not in ("WORKER_TOKEN", "SPATIAL_GATEWAY_HEADERS", "MAINTENANCE_TOKEN")}


def validate_base_url(url):
    """S18b (F10): the token must never cross the network in clear text. https:// anywhere; http:// only to
    this machine (localhost, 127.0.0.0/8 or ::1), which is how local development and the tests run.
    Returns an error message, or None when the URL is acceptable."""
    try:
        parts = urllib.parse.urlsplit(url)
        host = parts.hostname
        parts.port  # raises ValueError on a malformed port
    except ValueError:
        return "--url is not a valid URL."
    if parts.scheme not in ("http", "https") or not host:
        return "--url must be an https:// URL, such as https://your-deployed-site."
    if parts.username is not None or parts.password is not None or parts.query or parts.fragment:
        return "--url must omit credentials, query parameters and fragments."
    if parts.scheme == "https":
        return None
    try:
        loopback = host == "localhost" or ipaddress.ip_address(host).is_loopback
    except ValueError:
        loopback = False
    if not loopback:
        return (f"--url must use https:// for {host}; http:// is allowed only for localhost, 127.0.0.1 or ::1, "
                "because the worker token would otherwise cross the network unencrypted.")
    return None


def stage_message(report):
    """The {"error": message} a stage script wrote to `report` before exiting non-zero, or None.
    video_frames.py and mac_pipeline.py name failures the capture's owner can act on this way."""
    try:
        return json.loads(report.read_text()).get("error") or None
    except (OSError, ValueError, AttributeError):
        return None


def lock_job_dir(root):
    """Takes the job's lock on root/JOB_LOCK and returns its descriptor; the lock lasts until it is closed.
    The file is locked under a staging name first, so no sweep ever finds it unlocked."""
    staging = root / f"{JOB_LOCK}.new"
    descriptor = os.open(staging, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        os.rename(staging, root / JOB_LOCK)
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def sweep_abandoned_job_dirs(directory):
    """S18b (F9): removes job directories whose worker died without cleaning up (SIGKILL, power loss),
    with the photos, video and results in them: those whose lock nobody holds. A directory without a
    lock file is not one this worker made, and is left alone."""
    for path in Path(directory).glob(f"{JOB_DIR_PREFIX}*"):
        if path.is_symlink() or not path.is_dir():
            continue
        try:
            descriptor = os.open(path / JOB_LOCK, os.O_RDONLY | os.O_NOFOLLOW)
        except OSError:
            continue
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:  # a live job holds it
            continue
        else:
            shutil.rmtree(path, ignore_errors=True)
            print(f"Removed {path}, left by a worker that stopped mid-job.", flush=True)
        finally:
            os.close(descriptor)


def load_sibling(name):
    """A sibling module of this file, loaded by path so it works however this file is imported."""
    key = f"spatial_camera_{name}"
    module = sys.modules.get(key)
    if module is None:
        spec = importlib.util.spec_from_file_location(key, Path(__file__).with_name(f"{name}.py"))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        sys.modules[key] = module
    return module


def load_spz():
    """The spz.py converter. It needs numpy (both worker hosts have it); any import failure means PLY-only delivery."""
    return load_sibling("spz")


def load_checkpoint():
    """checkpoint.py (S13). Standard library only."""
    return load_sibling("checkpoint")


def load_mac_pipeline():
    """mac_pipeline.py, for its photo-size rule. Its top level is standard library only; pycolmap and
    Pillow load inside the functions that use them."""
    return load_sibling("mac_pipeline")


def validate_ply(path):
    types = {
        "char": "b", "int8": "b", "uchar": "B", "uint8": "B",
        "short": "h", "int16": "h", "ushort": "H", "uint16": "H",
        "int": "i", "int32": "i", "uint": "I", "uint32": "I",
        "float": "f", "float32": "f", "double": "d", "float64": "d",
    }

    def invalid(reason):
        raise RuntimeError(f"Invalid Gaussian-splat PLY: {reason}")

    with path.open("rb") as source:
        if source.readline(80).strip() != b"ply":
            invalid("missing PLY signature.")
        vertex_count = None
        element = None
        properties = []
        names = set()
        has_format = False
        while True:
            line = source.readline(65537)
            if not line or len(line) > 65536 or source.tell() > 1024 * 1024:
                invalid("missing or oversized ASCII header.")
            try:
                fields = line.decode("ascii").split()
            except UnicodeDecodeError:
                invalid("header must be ASCII.")
            if not fields:
                invalid("empty header directive.")
            if fields[0] in ("comment", "obj_info"):
                continue
            if fields == ["end_header"]:
                break
            if fields[0] == "format":
                if has_format or fields != ["format", "binary_little_endian", "1.0"]:
                    invalid("format must be binary_little_endian 1.0.")
                has_format = True
            elif fields[0] == "element" and len(fields) == 3:
                try:
                    count = int(fields[2])
                except ValueError:
                    invalid("element count must be an integer.")
                element = fields[1]
                if element == "vertex":
                    if vertex_count is not None or count <= 0:
                        invalid("expected one vertex element with N > 0.")
                    vertex_count = count
                elif count != 0:
                    invalid("only vertex payloads are supported.")
            elif fields[0] == "property":
                if element is None or len(fields) != 3 or fields[1] not in types:
                    invalid("properties must use supported scalar types; lists are not supported.")
                if element == "vertex":
                    if fields[2] in names:
                        invalid("duplicate vertex property.")
                    names.add(fields[2])
                    properties.append((fields[2], types[fields[1]]))
            else:
                invalid("unrecognized header directive.")
        if not has_format or vertex_count is None:
            invalid("missing binary format or vertex element.")
        if not all(any(name == axis and kind in "fd" for name, kind in properties)
                   for axis in ("x", "y", "z")):
            invalid("x, y and z must be float or double properties.")
        vertex = struct.Struct("<" + "".join(kind for _, kind in properties))
        header_len = source.tell()
        if header_len + vertex_count * vertex.size != os.fstat(source.fileno()).st_size:
            invalid("file size does not match header length + vertex count × stride.")
        position_indices = [i for i, (name, _) in enumerate(properties) if name in ("x", "y", "z")]
        sample_count = min(vertex_count, 1000)
        for sample in range(sample_count):
            index = sample * (vertex_count - 1) // max(1, sample_count - 1)
            source.seek(header_len + index * vertex.size)
            data = source.read(vertex.size)
            if len(data) != vertex.size:
                invalid("truncated vertex payload.")
            values = vertex.unpack(data)
            if any(not math.isfinite(values[i]) for i in position_indices):
                invalid(f"non-finite float value at vertex {index}.")


def terminate_process_group(process, timeout=10):
    def signal_group(sig):
        process.poll()  # Reap a zombie leader before killpg (required on macOS).
        try:
            os.killpg(process.pid, sig)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            # macOS can deny killpg while the leader is still exiting.
            # Keep waiting if it cannot yet be reaped, including after SIGKILL.
            return process.poll() is None

    if not signal_group(signal.SIGTERM):
        process.wait()
        return
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not signal_group(0):
            process.wait()
            return
        time.sleep(min(0.05, max(0, deadline - time.monotonic())))
    signal_group(signal.SIGKILL)
    process.wait()


class ExitSignals:
    """Turns SIGTERM/SIGHUP (and Ctrl-C) into exceptions only at safe points.

    A handler that raises at an arbitrary bytecode can escape Popen after the
    child exists (orphaning its new session) or leak Popen's waitpid lock
    between acquire() and try (so the final wait() blocks forever). While the
    main thread owns a stage's process group, signals are recorded and raised
    from sleep() or once the group has been terminated.
    """

    def __init__(self):
        self.depth = 0
        self.interruptible = False
        self.pending = None

    def install(self):
        signals = [signal.SIGTERM, signal.SIGHUP]
        if signal.getsignal(signal.SIGINT) is signal.default_int_handler:
            signals.append(signal.SIGINT)
        for signum in signals:
            signal.signal(signum, self.handle)

    @staticmethod
    def error(signum):
        return KeyboardInterrupt() if signum == signal.SIGINT else SystemExit(128 + signum)

    def handle(self, signum, frame):
        if self.depth and not self.interruptible:
            if self.pending is None:
                self.pending = signum
            return
        self.interruptible = False
        raise self.error(signum)

    def raise_pending(self):
        signum, self.pending = self.pending, None
        if signum is not None:
            raise self.error(signum)

    def deferred(self):
        return _SignalDeferral(self)

    def sleep(self, seconds):
        if not self.depth or threading.current_thread() is not threading.main_thread():
            time.sleep(seconds)
            return
        try:
            self.interruptible = True
            if self.pending is not None:
                self.interruptible = False
                self.raise_pending()
            time.sleep(seconds)
        finally:
            self.interruptible = False


class _SignalDeferral:
    def __init__(self, signals):
        self.signals = signals
        self.active = False

    def __enter__(self):
        # Handlers only run on the main thread, so only it may defer them.
        if threading.current_thread() is threading.main_thread():
            self.active = True
            self.signals.depth += 1

    def __exit__(self, exc_type, exc, tb):
        if not self.active:
            return
        self.signals.depth -= 1
        if self.signals.depth:
            return
        if exc_type is not None and issubclass(exc_type, (SystemExit, KeyboardInterrupt)):
            self.signals.pending = None  # Already exiting.
        else:
            self.signals.raise_pending()


EXIT_SIGNALS = ExitSignals()


class Worker:
    def __init__(self, base_url, token, iterations, backend="nerfstudio", brush="brush_app",
                 max_resolution=1200, max_splats=300000, *, heartbeat_interval=25,
                 retry_delays=(5, 15, 45, 120), recovery_dir=None, ffmpeg="ffmpeg", ffprobe="ffprobe",
                 preview="off", preview_frames=PREVIEW_FRAMES, gateway_headers_file=None):
        problem = validate_base_url(base_url)
        if problem:
            raise ValueError(problem)
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.iterations = iterations
        self.backend = backend
        # Explicit relative binaries are relative to launch, not the job's cwd.
        self.brush = os.path.abspath(brush) if os.path.dirname(brush) else brush  # keep symlinks: argv[0] stays as given
        self.max_resolution = max_resolution
        self.max_splats = max_splats
        self.keep_awake_warned = False
        self.heartbeat_interval = heartbeat_interval
        self.retry_delays = tuple(retry_delays)
        # S18b (F9): None (the default) keeps nothing of a capture once its job ends.
        self.recovery_dir = Path(recovery_dir).expanduser() if recovery_dir is not None else None
        # S10: video captures need both; their absence fails only video jobs, with a clear message.
        self.ffmpeg = ffmpeg
        self.ffprobe = ffprobe
        # S11: "fast" asks the server for a `previewing` stage at claim (Brush backend only).
        self.preview = preview
        self.preview_frames = preview_frames
        if preview == "fast" and not 12 <= preview_frames <= 100:
            raise ValueError("Choose 12–100 preview frames.")
        # Optional headers supplied by the chosen hosting gateway; never log them.
        self.gateway_headers = _gateway_headers(gateway_headers_file)

    def request(self, path, method="GET", payload=None, lease=None, raw=False, headers=None):
        headers = {**(headers or {}), **self.gateway_headers, "Authorization": f"Bearer {self.token}"}
        if lease:
            headers["X-Job-Lease"] = lease
        if isinstance(payload, dict):
            payload = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
        elif payload is not None:
            headers["Content-Type"] = "application/octet-stream"
            if hasattr(payload, "fileno"):
                headers["Content-Length"] = str(os.fstat(payload.fileno()).st_size)
        request = urllib.request.Request(self.base_url + "/api/worker/" + path, data=payload, headers=headers, method=method)
        with urlopen(request, timeout=180) as response:
            data = response.read()
            if raw:
                return data
            try:
                return json.loads(data)
            except json.JSONDecodeError as exc:
                raise RuntimeError("The worker endpoint returned a non-JSON response. Check hosting gateway authentication.") from exc

    def download(self, path, destination, lease, expected=None, label="video"):
        """Streams a worker GET to a file: request() buffers, and a source video can be 1 GB.
        With `expected`, reads at most one byte more, so an oversized response cannot fill the disk."""
        headers = {**self.gateway_headers, "Authorization": f"Bearer {self.token}", "X-Job-Lease": lease}
        request = urllib.request.Request(self.base_url + "/api/worker/" + path, headers=headers)
        with urlopen(request, timeout=180) as response, open(destination, "wb") as output:
            remaining = math.inf if expected is None else expected + 1
            while remaining > 0:
                chunk = response.read(int(min(1024 * 1024, remaining)))
                if not chunk:
                    break
                output.write(chunk)
                remaining -= len(chunk)
        if expected is not None and destination.stat().st_size != expected:
            raise RuntimeError(f"The {label} download was incomplete. Retry the capture.")

    def extract_frames(self, job, root, photos, run):
        """S10 (ADR-0009): downloads the job's video and selects its frames into `photos` as a stage
        (heartbeat, timeout and process-group kill apply). Returns the number of frames written."""
        missing = [os.path.basename(binary) for binary in (self.ffmpeg, self.ffprobe) if not shutil.which(binary)]
        if missing:
            raise RuntimeError(f"This capture is a video, but {' and '.join(missing)} {'is' if len(missing) == 1 else 'are'} not installed on the GPU worker. "
                               "Install ffmpeg (brew install ffmpeg on a Mac) and retry the capture.")
        video = job.get("video") or {}
        source = root / ("source.mov" if video.get("mime") == "video/quicktime" else "source.mp4")
        report = root / "frames.json"
        try:
            self.download(f"{job['id']}/video", source, job["lease"], video.get("bytes"))
            run([sys.executable, str(Path(__file__).with_name("video_frames.py")), str(source), str(photos),
                 "--work", str(root / "candidates"), "--report", str(report),
                 "--ffmpeg", self.ffmpeg, "--ffprobe", self.ffprobe], root / "frames.log", timeout=3600)
        except RuntimeError as exc:
            message = stage_message(report)
            if message:
                raise RuntimeError(message) from exc
            raise
        finally:
            source.unlink(missing_ok=True)  # the selected frames are all the later stages read
        return json.loads(report.read_text())["selected"]

    def convert_spz(self, job_id, ply_path, spz_path):
        """Best-effort SPZ conversion of the validated PLY. Returns the SPZ path, or None to deliver the PLY alone."""
        try:
            stats = load_spz().convert(ply_path, spz_path)
        except Exception as exc:  # Never fail a finished capture over the faster format.
            # Any partial file lives in the working directory, which is removed after the job.
            print(f"Capture {job_id}: SPZ conversion skipped ({type(exc).__name__}: {exc}); delivering the PLY only.", flush=True)
            return None
        if stats["spz_bytes"] > MAX_SPZ_BYTES:
            print(f"Capture {job_id}: SPZ is over the {MAX_SPZ_BYTES // (1024 * 1024)} MB limit; delivering the PLY only.", flush=True)
            return None
        print(f"Capture {job_id}: SPZ {stats['ply_bytes']} -> {stats['spz_bytes']} bytes "
              f"({stats['points']} splats, SH {stats['sh_degree']}) in {stats['seconds']:g}s.", flush=True)
        return spz_path

    def upload_spz(self, job_id, lease, path, lease_lost):
        """Uploads the SPZ before the PLY publishes the capture. Only a lost lease is fatal."""
        try:
            # A shorter retry budget: the PLY alone is still a complete delivery.
            self.upload_result(job_id, lease, path, lease_lost, endpoint="result.spz",
                               retry_delays=self.retry_delays[:2])
        except RuntimeError as exc:
            if lease_lost.is_set():
                raise
            # Includes HTTP 404 from a server that predates SPZ, and 400/413 rejections.
            print(f"Capture {job_id}: SPZ upload failed ({exc}); delivering the PLY only.", flush=True)

    def convert_lod(self, job_id, ply_path, lod_path):
        """S12 (ADR-0007): best-effort coarse LOD of the validated PLY, which viewers show while the full scene
        downloads. Returns its path, or None to deliver without one."""
        try:
            stats = load_spz().convert_lod(ply_path, lod_path)
            if stats["lod_bytes"] > MAX_LOD_BYTES:
                raise ValueError(f"{stats['lod_bytes']} bytes is over the {MAX_LOD_BYTES // (1024 * 1024)} MB limit")
        except Exception as exc:  # Never fail a finished capture over the preview tier.
            print(f"Capture {job_id}: coarse LOD skipped ({type(exc).__name__}: {exc}).", flush=True)
            return None
        print(f"Capture {job_id}: coarse LOD of {stats['points']} of {stats['source_points']} splats, "
              f"{stats['lod_bytes']} bytes, grown x{stats['growth']:g}, in {stats['seconds']:g}s.", flush=True)
        return lod_path

    def upload_lod(self, job_id, lease, path, lease_lost):
        """S12: uploads the coarse LOD before the SPZ and the publishing PLY. Only a lost lease is fatal."""
        try:
            self.upload_result(job_id, lease, path, lease_lost, endpoint="result.lod.spz",
                               retry_delays=self.retry_delays[:2])
        except RuntimeError as exc:
            if lease_lost.is_set():
                raise
            # Includes HTTP 404 from a server that predates S12, and 400/413 rejections.
            print(f"Capture {job_id}: LOD upload failed ({exc}); delivering without it.", flush=True)

    def upload_result(self, job_id, lease, path, lease_lost, *, endpoint="result", retry_delays=None,
                      probe_status="exporting", headers=None):
        label = {"result": "Result", "preview.spz": "Preview", "result.lod.spz": "LOD",
                 "checkpoint": "Checkpoint", "research.zip": "COLMAP package"}.get(endpoint, "SPZ")
        # Only some uploads describe themselves in headers (S13); the others keep request()'s plain signature.
        extra = {"headers": headers} if headers else {}
        retry_delays = self.retry_delays if retry_delays is None else tuple(retry_delays)
        if lease_lost.is_set():
            raise RuntimeError(f"The processing lease was lost before {label.lower()} upload.")
        attempt = 0
        unknown_outcome = False
        while True:
            # A ready capture rejects heartbeats, but accepts an idempotent PUT.
            # After an ambiguous response, allow exactly one confirmation even
            # if the heartbeat lost the lease or the retry budget is exhausted.
            confirming = lease_lost.is_set()
            if confirming and not unknown_outcome:
                raise RuntimeError(f"The processing lease was lost during {label.lower()} upload retries.")
            attempt += 1
            try:
                # Reopen for each attempt so retries stream from byte zero.
                with path.open("rb") as source:
                    self.request(f"{job_id}/{endpoint}", "PUT", source, lease, raw=True, **extra)
                return
            except urllib.error.HTTPError as exc:
                code = exc.code
                exc.close()
                if code == 413 and endpoint == "research.zip":
                    raise RuntimeError("The COLMAP package exceeds the storage limit. Free space before retrying.") from exc
                if code in (401, 403, 409):
                    lease_lost.set()
                    raise RuntimeError(f"{label} upload aborted: HTTP {code}; authorization or processing lease lost.") from exc
                if code != 429 and not 500 <= code < 600:
                    raise RuntimeError(f"{label} upload failed: HTTP {code}.") from exc
                detail = f"HTTP {code}"
                unknown_outcome = unknown_outcome or 500 <= code < 600
            except (OSError, urllib.error.URLError, http.client.HTTPException) as exc:
                detail = type(exc).__name__
                unknown_outcome = True
            if confirming:
                raise RuntimeError(f"The processing lease was lost; confirming {label.lower()} upload failed ({detail}).")
            if not lease_lost.is_set():
                # Servers may close an unauthorized PUT before reading its body,
                # which urllib exposes as a network error instead of HTTP 409.
                try:
                    self.request(f"{job_id}/status", "PATCH", {"status": probe_status}, lease)
                except urllib.error.HTTPError as exc:
                    exc.close()
                    if exc.code in (401, 403, 409):
                        lease_lost.set()
                except (OSError, urllib.error.URLError, http.client.HTTPException):
                    pass
            if lease_lost.is_set():
                continue
            if attempt > len(retry_delays):
                raise RuntimeError(f"{label} upload failed after {attempt} attempts ({detail}).")
            delay = retry_delays[attempt - 1]
            print(f"{label} upload failed ({detail}); retrying in {delay:g}s.", flush=True)
            lease_lost.wait(delay)

    def upload_research(self, job, dataset, ply, run, lease_lost):
        """Only on explicit request. The full-resolution Brush dataset is still available at export.
        Keep pycolmap (and its signal handlers) in a separate, lease-bounded process."""
        root = dataset.parent
        inputs, archive = root / "research-inputs.json", root / "research.zip"
        inputs.write_text(json.dumps({
            "capture_id": job["id"], "iterations": self.iterations, "max_resolution": self.max_resolution,
            "max_splats": self.max_splats,
            "images": [{"id": item["id"], "mime": item["mime"]} for item in job["images"]],
        }))
        try:
            run([sys.executable, str(RESEARCH_EXPORTER), str(dataset),
                 str(inputs), str(ply), str(archive)], root / "research.log", timeout=600)
        except RuntimeError as exc:
            if lease_lost.is_set():
                raise
            raise RuntimeError("Could not build the COLMAP package. Ask the processor operator to check the "
                               "alignment and the 90 MiB limit, or start a smaller photo capture.") from exc
        digest = hashlib.sha256()
        with archive.open("rb") as source:
            while chunk := source.read(1024 * 1024):
                digest.update(chunk)
        self.upload_result(job["id"], job["lease"], archive, lease_lost, endpoint="research.zip",
                           headers={"X-Research-SHA256": digest.hexdigest()})

    @staticmethod
    def select_preview_frames(photos, destination, count):
        """S11: links `count` evenly spaced photos (all of them, if fewer) into `destination`. Returns how many."""
        frames = sorted(path for path in photos.iterdir() if path.is_file())
        if len(frames) > count:
            frames = [frames[round(index * (len(frames) - 1) / (count - 1))] for index in range(count)]
        destination.mkdir(parents=True, exist_ok=True)
        for frame in frames:
            (destination / frame.name).symlink_to(frame)
        return len(frames)

    def make_preview(self, job_id, lease, root, photos, run, lease_lost):
        """S11 (ADR-0008, spec §7.12): a rough splat from a few small frames, uploaded while `previewing`.

        Best effort: any failure but a lost lease is logged and the full pipeline continues. The full
        pipeline never reads the preview's files, which are removed before it starts."""
        preview = root / "preview"
        try:
            frames = preview / "photos"
            selected = self.select_preview_frames(photos, frames, self.preview_frames)
            dataset, exported = preview / "dataset", preview / "export"
            run([sys.executable, str(Path(__file__).with_name("mac_pipeline.py")),
                 str(frames), str(dataset), "--max-resolution", str(PREVIEW_ALIGN_RESOLUTION)],
                preview / "alignment.log", timeout=PREVIEW_STAGE_TIMEOUT)
            exported.mkdir()
            run([self.brush, str(dataset / "undistorted"),
                 "--total-steps", str(PREVIEW_STEPS), "--max-resolution", str(PREVIEW_TRAIN_RESOLUTION),
                 "--max-splats", str(PREVIEW_SPLATS), "--sh-degree", "0",
                 "--export-every", str(PREVIEW_STEPS), "--export-path", str(exported),
                 "--export-name", "preview.ply"], preview / "training.log", cwd=preview, timeout=PREVIEW_STAGE_TIMEOUT)
            ply = exported / "preview.ply"
            if not ply.is_file():
                raise RuntimeError("no preview PLY was produced")
            validate_ply(ply)
            spz = preview / "preview.spz"
            stats = load_spz().convert(ply, spz)
            if stats["spz_bytes"] > MAX_SPZ_BYTES:
                raise RuntimeError("the preview is over the SPZ size limit")
            self.upload_result(job_id, lease, spz, lease_lost, endpoint="preview.spz",
                               retry_delays=self.retry_delays[:2], probe_status="previewing")
            print(f"Capture {job_id}: preview uploaded ({stats['spz_bytes']} bytes, {stats['points']} splats "
                  f"from {selected} frames).", flush=True)
        except Exception as exc:
            if lease_lost.is_set():
                raise
            # Includes HTTP 404 from a server that predates previews; the full scene is still coming.
            print(f"Capture {job_id}: preview skipped ({type(exc).__name__}: {exc}); building the full scene.", flush=True)
        finally:
            shutil.rmtree(preview, ignore_errors=True)

    def checkpoint_version(self):
        """S13 (spec §7.14): the tag a checkpoint must carry to be reused here. It names the aligner and its
        version, plus Brush's --max-resolution (SIFT runs at that size). None, so no checkpoints at all,
        when the aligner's version cannot be read: two unknown installs must never share alignments."""
        package = "pycolmap" if self.backend == "brush" else "nerfstudio"
        try:
            version = re.sub(r"[^A-Za-z0-9._-]", "_", importlib.metadata.version(package))[:32]
        except Exception:  # PackageNotFoundError, or broken metadata
            return None
        if not version:
            return None
        if self.backend == "brush":
            return f"mac-colmap-1@{self.max_resolution}+pycolmap{version}"
        return f"ns-process-data-1+ns{version}"

    def checkpoint_inputs(self, job, photos):
        """S13: (version tag, inputs digest) when this attempt may reuse or save a checkpoint, else (None, None).
        Only after the frames are final: downloaded photos, or a video's extracted frames."""
        if "checkpoint" not in job:  # a server that predates S13
            return None, None
        version = self.checkpoint_version()
        if version is None:
            print(f"Capture {job['id']}: aligner version unknown; alignment checkpoints are off.", flush=True)
            return None, None
        try:
            return version, load_checkpoint().inputs_digest(photos)
        except Exception as exc:  # never fail a capture over the shortcut
            print(f"Capture {job['id']}: alignment checkpoints are off ({type(exc).__name__}: {exc}).", flush=True)
            return None, None

    def restore_checkpoint(self, job, root, lease_lost, *, version, inputs, frames):
        """S13: downloads and verifies the checkpoint the claim advertised. Returns the restored directory,
        or None to align from scratch. Only a lost lease is fatal."""
        advert = job.get("checkpoint")
        if not isinstance(advert, dict):
            return None
        if (advert.get("backend"), advert.get("version"), advert.get("inputs")) != (self.backend, version, inputs):
            print(f"Capture {job['id']}: the saved alignment was made from other inputs or by another pipeline; "
                  "aligning from scratch.", flush=True)
            return None
        size = advert.get("bytes")
        archive, restored = root / "checkpoint.tar.gz", root / "checkpoint"
        try:
            if type(size) is not int or not 0 < size <= MAX_CHECKPOINT_BYTES:
                raise RuntimeError(f"advertised size {size!r} is out of range")
            if lease_lost.is_set():
                raise RuntimeError("The processing lease was lost.")
            self.download(f"{job['id']}/checkpoint", archive, job["lease"], size, label="checkpoint")
            manifest = load_checkpoint().restore(archive, restored, backend=self.backend, version=version,
                                                 inputs=inputs, frames=frames)
            print(f"Capture {job['id']}: reusing the saved alignment ({manifest['registered']}/{frames} frames).", flush=True)
            return restored
        except Exception as exc:
            if isinstance(exc, urllib.error.HTTPError):
                exc.close()
                if exc.code in (401, 403, 409):
                    lease_lost.set()
            if lease_lost.is_set():
                raise RuntimeError("The processing lease was lost.") from exc
            reason = f"HTTP {exc.code}" if isinstance(exc, urllib.error.HTTPError) else f"{type(exc).__name__}: {exc}"
        finally:
            archive.unlink(missing_ok=True)
        shutil.rmtree(restored, ignore_errors=True)
        print(f"Capture {job['id']}: the saved alignment is unusable ({reason}); aligning from scratch.", flush=True)
        return None

    def save_checkpoint(self, job_id, lease, root, lease_lost, *, version, inputs, frames, registered, model, metadata):
        """S13: best-effort upload of a fresh alignment, while `training`, so a retry can skip it.
        Only a lost lease is fatal; otherwise a retry simply aligns again."""
        archive = root / "checkpoint-upload.tar.gz"
        try:
            if not Path(model).resolve().is_relative_to(root.resolve()):
                raise RuntimeError("the sparse model is outside the working directory")
            size = load_checkpoint().pack(archive, backend=self.backend, version=version, inputs=inputs,
                                          frames=frames, registered=registered, model=model, metadata=metadata)
            if size > MAX_CHECKPOINT_BYTES:
                raise RuntimeError(f"{size} bytes is over the {MAX_CHECKPOINT_BYTES // (1024 * 1024)} MB limit")
            self.upload_result(job_id, lease, archive, lease_lost, endpoint="checkpoint",
                               retry_delays=self.retry_delays[:2], probe_status="training",
                               headers={"X-Checkpoint-Backend": self.backend, "X-Checkpoint-Version": version,
                                        "X-Checkpoint-Inputs": inputs})
            print(f"Capture {job_id}: alignment checkpoint saved ({size} bytes).", flush=True)
        except Exception as exc:
            if lease_lost.is_set():
                raise
            # Includes HTTP 404 from a server that predates checkpoints, and 400/413 rejections.
            print(f"Capture {job_id}: alignment checkpoint not saved ({type(exc).__name__}: {exc}); "
                  "a retry will align again.", flush=True)
        finally:
            archive.unlink(missing_ok=True)

    def reuse_nerfstudio_alignment(self, photos, dataset, restored, links, run):
        """S13: rebuilds ns-process-data's output from a restored COLMAP model with --skip-colmap.

        ns-process-data copies frames as frame_00001… and, under --skip-colmap, maps the model's image names
        through that renaming. The model came from a run over these same frames, so it already names the
        copies: linking the frames under those names makes the mapping the identity. The regenerated
        transforms.json must then equal the checkpoint's, or the caller aligns from scratch."""
        checkpoint = load_checkpoint()
        links.mkdir()
        for index, frame in enumerate(checkpoint.frame_files(photos)):
            (links / f"frame_{index + 1:05d}{frame.suffix}").symlink_to(frame)
        shutil.copytree(restored / "model", dataset / "colmap/sparse/0")
        run(["ns-process-data", "images", "--data", str(links), "--output-dir", str(dataset), "--skip-colmap"],
            dataset.parent / "alignment.log")
        regenerated = json.loads((dataset / "transforms.json").read_text())
        if not checkpoint.same_json(regenerated, json.loads((restored / "transforms.json").read_text())):
            raise RuntimeError("the regenerated transforms.json differs from the saved one")

    def prune_recovery(self):
        """Runs on every poll, so a copy expires on an idle worker too. Never raises: a folder it
        cannot prune must not stop the worker from claiming jobs."""
        if self.recovery_dir is None or not self.recovery_dir.is_dir():
            return
        try:
            files = sorted((path for path in self.recovery_dir.glob("*.ply") if path.is_file()),
                           key=lambda path: path.stat().st_mtime_ns, reverse=True)
            expired = time.time() - RECOVERY_MAX_AGE_S
            for index, path in enumerate(files):
                if index >= RECOVERY_KEEP or path.stat().st_mtime < expired:
                    path.unlink()
        except OSError as exc:
            print(f"Could not prune {self.recovery_dir} ({type(exc).__name__}).", flush=True)

    def recover_result(self, job_id, path):
        self.recovery_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.recovery_dir.chmod(0o700)  # S18b: private, whatever the umask or an existing folder allowed
        destination = self.recovery_dir / f"{Path(job_id).name}-{time.time_ns()}.ply"
        shutil.move(str(path), destination)
        destination.chmod(0o600)
        print(f"Capture {job_id}: recovered result PLY: {destination}", flush=True)
        self.prune_recovery()
        return destination

    def run(self, command, log_path, stage, lease_lost, timeout=7200,
            poll_interval=2, terminate_timeout=10, *, cwd=None):
        if lease_lost.is_set():
            raise RuntimeError("The processing lease was lost.")
        print(f"{stage.capitalize()}: {log_path.name}", flush=True)
        # From fork until the group is reaped, signals only raise from
        # EXIT_SIGNALS.sleep() or after terminate_process_group() returns.
        with log_path.open("wb") as log, EXIT_SIGNALS.deferred():
            process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT,
                                       start_new_session=True, cwd=cwd, env=_stage_environment())
            try:
                deadline = time.monotonic() + timeout
                while process.poll() is None:
                    # Event.wait can replace a signal's SystemExit with a lock
                    # RuntimeError while reacquiring its condition on Python 3.13.
                    EXIT_SIGNALS.sleep(poll_interval)
                    if lease_lost.is_set():
                        raise RuntimeError("The server connection or processing lease was lost.")
                    if time.monotonic() > deadline:
                        limit = "two-hour" if timeout == 7200 else f"{max(1, round(timeout / 60))}-minute"
                        raise RuntimeError(f"Processing exceeded the {limit} stage limit.")
            finally:
                # Descendants can survive even when their direct parent has exited.
                terminate_process_group(process, terminate_timeout)
        if process.returncode:
            print(log_path.read_text(errors="replace")[-6000:], flush=True)
            # Under a preview claim, frame extraction runs while `previewing`; it reads as it would without one.
            label = "aligning" if stage == "previewing" else stage
            raise RuntimeError(f"{label.capitalize()} failed. Try sharper photos with more overlap and a still subject.")

    def process(self, job):
        caffeinate = None
        try:
            # Defer signals across Popen's fork/return gap, just as for stages.
            # The job itself stays interruptible (downloads, uploads, etc.).
            with EXIT_SIGNALS.deferred():
                if sys.platform == "darwin":
                    try:
                        caffeinate = subprocess.Popen(
                            ["caffeinate", "-i", "-w", str(os.getpid())],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            start_new_session=True, env=_stage_environment())
                    except OSError as exc:
                        if not self.keep_awake_warned:
                            print(f"Mac keep-awake unavailable ({type(exc).__name__}); continuing without it.", flush=True)
                            self.keep_awake_warned = True
            self._process(job)
        finally:
            with EXIT_SIGNALS.deferred():
                if caffeinate is not None:
                    # This is our direct child, in a separate session from stages.
                    # -w also releases the assertion if the worker dies abruptly.
                    caffeinate.terminate()
                    try:
                        caffeinate.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        caffeinate.kill()
                        caffeinate.wait()

    def _process(self, job):
        job_id, lease = job["id"], job["lease"]
        # S11: the server names the first stage; servers that predate previews omit it and start `aligning`.
        stage = "previewing" if job.get("status") == "previewing" else "aligning"
        stop = threading.Event()
        lease_lost = threading.Event()
        lock = threading.Lock()
        video = job.get("source_kind") == "video"  # S10: frames come from one video, not uploaded photos
        frame_count = len(job["images"])

        def status(value, error=None, registered=None):
            nonlocal stage
            payload = {"status": value, "error": error}
            if registered is not None and frame_count:
                payload["metrics"] = {"alignment_ratio": registered / frame_count}
            if video and frame_count and (registered is not None or value == "failed"):
                payload.setdefault("metrics", {})["extracted_frame_count"] = frame_count
            with lock:
                self.request(f"{job_id}/status", "PATCH", payload, lease)
                stage = value

        def heartbeat():
            failures = 0
            while not stop.wait(self.heartbeat_interval):
                try:
                    with lock:
                        self.request(f"{job_id}/status", "PATCH", {"status": stage}, lease)
                    failures = 0
                except urllib.error.HTTPError as exc:
                    exc.close()
                    failures += 1
                    if exc.code in (401, 403, 409) or failures >= 5:
                        lease_lost.set()
                        return
                except Exception:
                    failures += 1
                    if failures >= 5:
                        lease_lost.set()
                        return

        def run(command, log_path, **kwargs):
            self.run(command, log_path, stage, lease_lost, **kwargs)

        thread = threading.Thread(target=heartbeat, daemon=True)
        root = job_lock = None
        uploaded = False
        validated_result = None
        recovered = None
        thread.start()
        try:
            try:
                research = job.get("research_export") is True
                if research and (video or self.backend != "brush"):
                    raise RuntimeError("The COLMAP package requires photos and a Mac processor running Brush.")
                directory = tempfile.mkdtemp(prefix=JOB_DIR_PREFIX)
                root = Path(directory).resolve()
                job_lock = lock_job_dir(root)
                photos = root / "photos"
                photos.mkdir()
                if video:
                    frame_count = self.extract_frames(job, root, photos, run)
                for index, image in enumerate(job["images"]):
                    if lease_lost.is_set():
                        raise RuntimeError("The processing lease was lost.")
                    extension = ".jpg" if image["mime"] == "image/jpeg" else ".png"
                    data = self.request(f"{job_id}/images/{image['id']}", lease=lease, raw=True)
                    (photos / f"frame_{index:05d}{extension}").write_bytes(data)
                if stage == "previewing":
                    if self.backend == "brush":
                        self.make_preview(job_id, lease, root, photos, run, lease_lost)
                    status("aligning")
                if self.backend != "brush":
                    # S18b (F3): ns-process-data decodes every photo whole, so the 50 MP rule mac_pipeline.py
                    # applies for Brush runs here, from headers, before the checkpoint digest or COLMAP reads them.
                    pipeline = load_mac_pipeline()
                    if not pipeline.drop_oversized_photos(photos):
                        raise RuntimeError(pipeline.NO_USABLE_PHOTOS)
                dataset, outputs, exported = root / "dataset", root / "outputs", root / "export"
                # S13 (spec §7.14): a verified checkpoint of these exact frames replaces COLMAP. The stage is
                # still `aligning` (ADR-0005), and any problem with it means a full alignment instead.
                version, inputs = self.checkpoint_inputs(job, photos)
                restored = (self.restore_checkpoint(job, root, lease_lost, version=version, inputs=inputs,
                                                    frames=frame_count) if inputs else None)

                def from_scratch(exc):
                    if lease_lost.is_set():
                        raise exc
                    print(f"Capture {job_id}: reusing the saved alignment failed ({exc}); aligning from scratch.", flush=True)
                    shutil.rmtree(dataset, ignore_errors=True)

                def save(registered, model, metadata):
                    if inputs and restored is None:  # a reused alignment is already the saved one
                        self.save_checkpoint(job_id, lease, root, lease_lost, version=version, inputs=inputs,
                                             frames=frame_count, registered=registered, model=model, metadata=metadata)

                if self.backend == "brush":
                    align = [sys.executable, str(Path(__file__).with_name("mac_pipeline.py")),
                             str(photos), str(dataset), "--max-resolution", str(self.max_resolution)]
                    if restored is not None:
                        try:
                            run([*align, "--reuse", str(restored)], root / "alignment.log")
                        except RuntimeError as exc:
                            from_scratch(exc)
                            restored = None
                    if restored is None:
                        try:
                            run(align, root / "alignment.log")
                        except RuntimeError as exc:
                            message = stage_message(dataset / "failure.json")  # S18b: e.g. every photo over 50 MP
                            if message:
                                raise RuntimeError(message) from exc
                            raise
                    alignment = json.loads((dataset / "alignment.json").read_text())
                    status("training", registered=alignment["registered"])
                    save(alignment["registered"], dataset / str(alignment.get("model") or ""), dataset / "alignment.json")
                    exported.mkdir()
                    run([self.brush, str(dataset / "undistorted"),
                         "--total-steps", str(self.iterations), "--max-resolution", str(self.max_resolution),
                         "--max-splats", str(self.max_splats), "--sh-degree", "2",
                         "--export-every", str(self.iterations), "--export-path", str(exported),
                         "--export-name", "result.ply"], root / "training.log", cwd=root)
                    status("exporting")
                else:
                    if restored is not None:
                        try:
                            self.reuse_nerfstudio_alignment(photos, dataset, restored, root / "checkpoint-frames", run)
                        except (RuntimeError, OSError, ValueError) as exc:
                            from_scratch(exc)
                            restored = None
                    if restored is None:
                        run(["ns-process-data", "images", "--data", str(photos), "--output-dir", str(dataset)], root / "alignment.log")
                    transforms = json.loads((dataset / "transforms.json").read_text())
                    registered = len(transforms.get("frames", []))
                    if registered < max(8, int(frame_count * 0.6)):
                        raise RuntimeError("Too few photos could be aligned. Add overlapping views and avoid blur, mirrors, and moving subjects.")
                    status("training", registered=registered)
                    save(registered, dataset / "colmap/sparse/0", dataset / "transforms.json")
                    run(["ns-train", "splatfacto", "--data", str(dataset), "--output-dir", str(outputs),
                         "--max-num-iterations", str(self.iterations), "--vis", "tensorboard",
                         "--viewer.quit-on-train-completion", "True"], root / "training.log")
                    configs = list(outputs.rglob("config.yml"))
                    if len(configs) != 1:
                        raise RuntimeError("The trainer did not produce one complete checkpoint.")
                    status("exporting")
                    run(["ns-export", "gaussian-splat", "--load-config", str(configs[0]), "--output-dir", str(exported)], root / "export.log")
                results = list(exported.glob("*.ply"))
                if len(results) != 1:
                    raise RuntimeError("No Gaussian-splat PLY was produced.")
                if results[0].stat().st_size > 90 * 1024 * 1024:
                    raise RuntimeError("This splat exceeds the prototype's 90 MB delivery limit. Try a smaller scene.")
                validate_ply(results[0])
                # LOD and SPZ first: the PLY PUT publishes the capture and attaches this attempt's LOD and SPZ.
                spz_path = self.convert_spz(job_id, results[0], root / "result.spz")
                lod_path = self.convert_lod(job_id, results[0], root / "result.lod.spz")  # S12
                if lod_path is not None:
                    self.upload_lod(job_id, lease, lod_path, lease_lost)
                if spz_path is not None:
                    self.upload_spz(job_id, lease, spz_path, lease_lost)
                if research:
                    self.upload_research(job, dataset, results[0], run, lease_lost)
                validated_result = results[0]
                self.upload_result(job_id, lease, results[0], lease_lost)
                uploaded = True
                print(f"Completed capture {job_id}", flush=True)
            finally:
                stop.set()
                thread.join(timeout=185)
                if root is not None:
                    try:
                        # S18b (F9): only on request, and never after a lost lease: a 409 can mean the
                        # owner deleted the capture, and then nothing of it may stay on this machine.
                        if (validated_result is not None and not uploaded and self.recovery_dir is not None
                                and not lease_lost.is_set()):
                            recovered = self.recover_result(job_id, validated_result)
                    except OSError as exc:
                        print(f"Capture {job_id}: could not recover result PLY ({type(exc).__name__}).", flush=True)
                    finally:
                        shutil.rmtree(root, ignore_errors=True)
                        if root.exists():
                            print(f"Capture {job_id}: could not remove working directory {root}.", flush=True)
                        if job_lock is not None:
                            os.close(job_lock)
        except Exception as exc:
            message = str(exc) if isinstance(exc, RuntimeError) else "Processing could not finish. Check the GPU worker and retry your capture."
            try:
                status("failed", message)
            except Exception as error:
                if isinstance(error, urllib.error.HTTPError):
                    error.close()
                    if error.code in (401, 403, 409):
                        lease_lost.set()
                print("Could not report failure; the server will expire the job lease.", flush=True)
            if recovered is not None and lease_lost.is_set():
                # S18b (F9): the lease was lost after the PLY was recovered; the capture may be deleted.
                recovered.unlink(missing_ok=True)
                print(f"Capture {job_id}: removed the recovered result PLY; the job lease was lost.", flush=True)
            print(f"Capture {job_id} failed: {message}", flush=True)
        finally:
            stop.set()

    def supports_research_export(self):
        """Use package metadata without importing native pycolmap into the lease supervisor."""
        if self.backend != "brush" or not RESEARCH_EXPORTER.is_file():
            return False
        try:
            return importlib.metadata.version("pycolmap") == RESEARCH_PYCOLMAP
        except Exception:  # Unknown or broken package metadata still permits normal captures.
            return False

    def serve(self, once=False):
        sweep_abandoned_job_dirs(tempfile.gettempdir())
        capabilities = {"preview": True} if self.preview == "fast" else {}
        if self.supports_research_export():
            capabilities["research_export"] = True
        elif self.backend == "brush":
            print(f"COLMAP packages disabled. Install pycolmap {RESEARCH_PYCOLMAP} and research_export.py.", flush=True)
        print(f"Worker started ({self.backend}). Waiting for queued captures.", flush=True)
        while True:
            try:
                self.prune_recovery()  # S18b (F9)
                result = self.request("claim", "POST", capabilities)
                if result.get("job"):
                    print(f"Claimed capture {result['job']['id']}", flush=True)
                    self.process(result["job"])
                    if once:
                        return
                else:
                    if once:
                        print("No queued captures.", flush=True)
                        return
                    time.sleep(10)
            except KeyboardInterrupt:
                return
            except Exception as exc:
                detail = f"HTTP {exc.code}" if isinstance(exc, urllib.error.HTTPError) else type(exc).__name__
                print(f"Cannot reach job queue ({detail}). Check the URL, WORKER_TOKEN and gateway access.", flush=True)
                if once:
                    raise
                time.sleep(15)


def _safe_status(data):
    """Project the status contract before printing anything supplied by the server."""
    states = ("uploading", "queued", "previewing", "aligning", "training", "exporting", "ready", "failed", "deleting")
    counts = ("stuck_deletions", "failed_last_24h", "gc_gave_up")
    ages = ("oldest_queued_age_s", "worker_seen_age_s", "cron_run_age_s")
    if not isinstance(data, dict) or not isinstance(data.get("captures"), dict):
        return None

    def count(value):
        return type(value) is int and 0 <= value <= 2**53 - 1

    if not all(count(data["captures"].get(key)) for key in states):
        return None
    if not all(count(data.get(key)) for key in counts):
        return None
    if not all(key in data and (data[key] is None or count(data[key])) for key in ages):
        return None
    return {"captures": {key: data["captures"][key] for key in states},
            **{key: data[key] for key in counts + ages}}


def check_connection(worker, show_status=False):
    """S20 (spec §7.17): one GET of /api/worker/status proves the URL, WORKER_TOKEN and the gateway's service
    access from this machine. It takes no lease, claims nothing and records no heartbeat. Returns the exit code."""
    where = f"{worker.base_url}/api/worker/status"
    try:
        status = _safe_status(worker.request("status"))
    except urllib.error.HTTPError as exc:
        try:
            error = json.loads(exc.read(4096)).get("error")
        except Exception:
            error = None
        finally:
            exc.close()
        if exc.code == 401 and error == "Unauthorized worker.":
            hint = "Unauthorized worker. WORKER_TOKEN does not match the site's."
        elif exc.code == 404 and error == "Not found.":
            hint = "Not found. The site runs a web app older than this worker; deploy the current one."
        elif exc.code == 503 and error == "GPU worker authentication is not configured.":
            hint = "GPU worker authentication is not configured."
        else:
            hint = ("not the app's answer, so the hosting gateway or another server sent it. Grant this machine service "
                    "access to /api/worker/* (with SPATIAL_GATEWAY_HEADERS if the gateway wants headers) and check --url.")
        print(f"Check failed: HTTP {exc.code} from {where}: {hint}", file=sys.stderr, flush=True)
        return 1
    except (RuntimeError, OSError, ValueError, http.client.HTTPException) as exc:
        reason = exc.reason if isinstance(exc, urllib.error.URLError) else exc
        if isinstance(reason, ssl.SSLCertVerificationError):
            hint = "TLS certificate verification failed. Check the site hostname, server chain and Python CA bundle."
        elif isinstance(exc, RuntimeError):
            hint = "The worker endpoint returned a non-JSON response. Check hosting gateway authentication."
        else:
            hint = "Request failed. Check the URL, connection and gateway headers."
        print(f"Check failed: {where}: {hint}", file=sys.stderr, flush=True)
        return 1
    if status is None:
        print(f"Check failed: {where} answered JSON that is not the status. Deploy the current web app.", file=sys.stderr, flush=True)
        return 1
    print(f"OK: {worker.base_url} accepts this WORKER_TOKEN through the gateway; "
          f"{status['captures']['queued']} captures queued.", flush=True)
    if show_status:
        print(json.dumps(status, indent=2, sort_keys=True), flush=True)
    return 0


if __name__ == "__main__":
    EXIT_SIGNALS.install()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default=os.environ.get("SPATIAL_URL", "http://localhost:3000"))
    parser.add_argument("--iterations", type=int, default=7000)
    parser.add_argument("--backend", choices=("nerfstudio", "brush"), default="nerfstudio")
    parser.add_argument("--brush", default=str(Path(__file__).resolve().parent.parent / ".local/bin/brush_app"))
    parser.add_argument("--max-resolution", type=int, default=1200)
    parser.add_argument("--max-splats", type=int, default=300000)
    parser.add_argument("--recovery-dir", type=Path,
                        help="Debugging only: keep validated PLYs whose upload failed here (newest 10, at most "
                             "7 days, never after a lost lease). Off by default, so nothing of a capture stays "
                             "on this machine after its job")
    parser.add_argument("--env-file", type=Path, help="Read WORKER_TOKEN from a local dotenv file without executing it")
    parser.add_argument("--gateway-headers-file", type=Path,
                        help="Read service headers from a private JSON file instead of SPATIAL_GATEWAY_HEADERS")
    parser.add_argument("--once", action="store_true", help="Process at most one queued capture and exit")
    parser.add_argument("--check", action="store_true",
                        help="Prove the URL, WORKER_TOKEN and gateway access with one read-only request, then exit")
    parser.add_argument("--status", action="store_true", help="Print the queue and cron status (as --check), then exit")
    parser.add_argument("--ffmpeg", default="ffmpeg", help="ffmpeg for video captures (S10)")
    parser.add_argument("--ffprobe", default="ffprobe", help="ffprobe for video captures (S10)")
    parser.add_argument("--preview", choices=("off", "fast"), default="off",
                        help="S11: build a rough preview before the full scene (Brush backend only)")
    parser.add_argument("--preview-frames", type=int, default=PREVIEW_FRAMES, help="Photos or video frames the preview uses")
    args = parser.parse_args()
    url_problem = validate_base_url(args.url)
    if url_problem:
        parser.error(url_problem)
    token = os.environ.get("WORKER_TOKEN", "")
    if not token and args.env_file:
        for line in args.env_file.read_text().splitlines():
            key, sep, value = line.strip().partition("=")
            if sep and key.strip() == "WORKER_TOKEN":
                token = value.strip().strip("\"'")
    if len(token) < 32:
        parser.error("WORKER_TOKEN must contain at least 32 characters and match the web server.")
    checking = args.check or args.status
    try:
        client = Worker(args.url, token, args.iterations, args.backend, args.brush,
                        args.max_resolution, args.max_splats, recovery_dir=args.recovery_dir,
                        ffmpeg=args.ffmpeg, ffprobe=args.ffprobe,
                        preview="off" if checking else args.preview, preview_frames=args.preview_frames,
                        gateway_headers_file=args.gateway_headers_file)
    except ValueError as exc:
        parser.error(str(exc))
    if checking:
        sys.exit(check_connection(client, show_status=args.status))
    if args.iterations < 1000 or args.iterations > 30000:
        parser.error("Choose 1000–30000 iterations.")
    if not 256 <= args.max_resolution <= 4096 or not 1000 <= args.max_splats <= 1000000:
        parser.error("Use resolution 256–4096 and 1,000–1,000,000 splats.")
    if args.preview != "off" and args.backend != "brush":
        parser.error("--preview needs --backend brush; the CUDA preview is not built yet (ADR-0008).")
    if args.backend == "brush":
        # Importing pycolmap installs signal handlers. Only the alignment
        # subprocess may import it; the worker must retain EXIT_SIGNALS.
        # find_spec proves the package exists; a throwaway interpreter proves
        # it imports (wrong-architecture wheels, missing dylibs) without
        # touching this process's signal handlers.
        if importlib.util.find_spec("pycolmap") is None:
            parser.error("Missing pycolmap. Run npm run setup:mac first.")
        try:
            probe = subprocess.run([sys.executable, "-c", "import pycolmap"], capture_output=True, text=True,
                                   timeout=120, env=_stage_environment())
        except (OSError, subprocess.TimeoutExpired) as exc:
            parser.error(f"Could not check pycolmap ({exc}). Run npm run setup:mac first.")
        if probe.returncode != 0:
            detail = (probe.stderr.strip().splitlines() or ["no error output"])[-1]
            parser.error(f"pycolmap is installed but fails to import: {detail}. Run npm run setup:mac first.")
    binaries = (args.brush,) if args.backend == "brush" else ("ns-process-data", "ns-train", "ns-export", "colmap", "ffmpeg", "nvidia-smi")
    for binary in binaries:
        if not shutil.which(binary):
            parser.error(f"Missing {binary}. Run npm run setup:mac for Brush, or use a CUDA-enabled Nerfstudio environment.")
    # Photo captures do not need ffmpeg, so its absence is a warning; video jobs then fail with a clear message.
    missing_video = [name for name in (args.ffmpeg, args.ffprobe) if not shutil.which(name)]
    if missing_video:
        print(f"Warning: {' and '.join(missing_video)} not found; video captures will fail until ffmpeg is installed "
              "(brew install ffmpeg).", flush=True)
    client.serve(args.once)
