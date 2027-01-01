"""S13 (PRD R3.6, spec §7.14): alignment checkpoints, so a retry of the same capture can skip COLMAP.

A checkpoint is a gzip-compressed tar of a finished alignment: `manifest.json` (format, backend,
pipeline version tag, a digest of the input frames, frame and registered counts), the sparse COLMAP
model as `model/*.bin`, and the backend's metadata (`alignment.json` for Brush, `transforms.json`
for Nerfstudio). Never images or undistorted outputs.

A downloaded checkpoint is untrusted input. `restore` extracts it member by member into a new, empty
directory, accepting only regular files whose names match a fixed allowlist (so no absolute paths,
`..`, links or devices) within member-count and size bounds, and never calls `extractall`.
Any CheckpointError means "align from scratch"; the worker never fails a capture over one.

Standard library only, so it loads on both worker hosts.
"""
import gzip
import hashlib
import io
import json
import math
from pathlib import Path
import re
import tarfile
import zlib

FORMAT = 1
MAX_ARCHIVE_BYTES = 64 * 1024 * 1024  # matches the API's cap (MAX_CHECKPOINT_BYTES)
MAX_MEMBER_BYTES = 192 * 1024 * 1024   # uncompressed, per file (images.bin is the largest, ~40 MB at 200 frames)
MAX_TOTAL_BYTES = 256 * 1024 * 1024    # uncompressed, all files
MAX_MEMBERS = 64
# The whole decompressed tar stream, headers and padding included, so nothing tarfile reads
# (a PAX header is read into memory in one piece) can exceed it.
MAX_EXPANDED_BYTES = MAX_TOTAL_BYTES + 1024 * 1024
MEMBER_NAME = re.compile(r"(manifest\.json|alignment\.json|transforms\.json|model/[A-Za-z0-9_]{1,64}\.bin)\Z")
MODEL_FILES = ("cameras.bin", "images.bin", "points3D.bin")
METADATA = {"brush": "alignment.json", "nerfstudio": "transforms.json"}
CHUNK = 1024 * 1024


class CheckpointError(Exception):
    """The checkpoint is unusable for this attempt; align from scratch."""


def frame_files(photos):
    """The input frames, in the order every stage reads them."""
    return sorted(path for path in Path(photos).iterdir() if path.is_file())


def inputs_digest(photos):
    """Lowercase hex SHA-256 over every input frame's name, size and content (sorted by name).

    Inputs are frozen once a capture is submitted (spec I5), and a video's extracted frames are
    compared byte for byte, so any change at all means a different digest and a full alignment."""
    digest = hashlib.sha256(b"spatial-camera-inputs-1\0")
    for path in frame_files(photos):
        content = hashlib.sha256()
        size = 0
        with path.open("rb") as source:
            for chunk in iter(lambda: source.read(CHUNK), b""):
                content.update(chunk)
                size += len(chunk)
        digest.update(f"{path.name}\0{size}\0{content.hexdigest()}\n".encode())
    return digest.hexdigest()


def _add(tar, name, data=None, path=None):
    """Adds one regular file with fixed metadata (never a link, whatever `path` is)."""
    info = tarfile.TarInfo(name)
    info.mode, info.mtime, info.uid, info.gid, info.uname, info.gname = 0o644, 0, 0, 0, "", ""
    if path is not None:
        data = Path(path).read_bytes()
    info.size = len(data)
    tar.addfile(info, io.BytesIO(data))


def pack(archive, *, backend, version, inputs, frames, registered, model, metadata):
    """Writes a checkpoint of the sparse model directory `model` and the backend's metadata file.
    Returns the archive's size in bytes."""
    if backend not in METADATA:
        raise CheckpointError(f"unknown backend {backend!r}")
    model = Path(model)
    files = sorted(path for path in model.iterdir() if path.suffix == ".bin" and path.is_file()) if model.is_dir() else []
    if not {path.name for path in files} >= set(MODEL_FILES):
        raise CheckpointError(f"no complete sparse model in {model}")
    manifest = {"format": FORMAT, "backend": backend, "version": version, "inputs": inputs,
                "frames": frames, "registered": registered}
    # Level 6, not tarfile's default 9: on the 64-photo set's 24 MB model, 9 took 226 s against 6's 15 s
    # (loaded host) to save 0.6% (run log 2026-12-06-s13-reuse.md).
    with tarfile.open(archive, "w:gz", format=tarfile.PAX_FORMAT, compresslevel=6) as tar:
        _add(tar, "manifest.json", json.dumps(manifest, sort_keys=True).encode())
        _add(tar, METADATA[backend], path=metadata)
        for path in files:
            name = f"model/{path.name}"
            if not MEMBER_NAME.match(name):
                raise CheckpointError(f"unexpected model file {path.name!r}")
            _add(tar, name, path=path)
    return Path(archive).stat().st_size


def expanded_size(archive):
    """Decompresses the archive once without keeping it, refusing a gzip bomb before tarfile sees it."""
    expanded = 0
    with gzip.open(archive, "rb") as stream:
        for chunk in iter(lambda: stream.read(CHUNK), b""):
            expanded += len(chunk)
            if expanded > MAX_EXPANDED_BYTES:
                raise CheckpointError("archive expands past the size limit")
    return expanded


def unpack(archive, destination):
    """Safely extracts a checkpoint into `destination`, which must not exist yet. Returns the member names."""
    archive, destination = Path(archive), Path(destination)
    size = archive.stat().st_size
    if not 0 < size <= MAX_ARCHIVE_BYTES:
        raise CheckpointError(f"archive size {size} is outside 1..{MAX_ARCHIVE_BYTES} bytes")
    destination.mkdir()  # fails if it exists: extraction only ever writes into a new, empty directory
    names, total = set(), 0
    try:
        expanded_size(archive)
        with tarfile.open(archive, "r:gz") as tar:
            for member in tar:
                name = member.name
                if name == "model" and member.isdir():
                    continue
                if len(names) >= MAX_MEMBERS:
                    raise CheckpointError("too many members")
                if not MEMBER_NAME.match(name) or name.startswith("/") or ".." in name.split("/"):
                    raise CheckpointError(f"unexpected member {name!r}")
                if not member.isreg():
                    raise CheckpointError(f"member {name!r} is not a regular file")
                if name in names:
                    raise CheckpointError(f"duplicate member {name!r}")
                if not 0 <= member.size <= MAX_MEMBER_BYTES:
                    raise CheckpointError(f"member {name!r} is too large")
                total += member.size
                if total > MAX_TOTAL_BYTES:
                    raise CheckpointError("archive expands past the size limit")
                names.add(name)
                target = destination / name
                target.parent.mkdir(exist_ok=True)
                source = tar.extractfile(member)
                written = 0
                with target.open("xb") as output:  # never follows or replaces an existing path
                    for chunk in iter(lambda: source.read(CHUNK), b""):
                        written += len(chunk)
                        output.write(chunk)
                if written != member.size:
                    raise CheckpointError(f"member {name!r} is truncated")
    except (tarfile.TarError, EOFError, OSError, ValueError, zlib.error) as exc:
        raise CheckpointError(f"corrupt archive ({type(exc).__name__}: {exc})") from exc
    return names


def restore(archive, destination, *, backend, version, inputs, frames):
    """Unpacks and verifies a checkpoint for this attempt. Returns its manifest.

    Raises CheckpointError unless it was made by the same backend and pipeline version from exactly
    these input frames, and holds a complete sparse model plus the backend's metadata."""
    names = unpack(archive, destination)
    destination = Path(destination)
    required = {"manifest.json", METADATA.get(backend, "?"), *(f"model/{name}" for name in MODEL_FILES)}
    missing = sorted(required - names)
    if missing:
        raise CheckpointError(f"missing {', '.join(missing)}")
    try:
        manifest = json.loads((destination / "manifest.json").read_text())
        json.loads((destination / METADATA[backend]).read_text())
    except (OSError, ValueError) as exc:
        raise CheckpointError(f"unreadable metadata ({type(exc).__name__})") from exc
    if not isinstance(manifest, dict) or manifest.get("format") != FORMAT:
        raise CheckpointError("unknown checkpoint format")
    for key, expected in (("backend", backend), ("version", version), ("inputs", inputs), ("frames", frames)):
        if manifest.get(key) != expected:
            raise CheckpointError(f"{key} does not match this attempt")
    registered = manifest.get("registered")
    if type(registered) is not int or not 1 <= registered <= frames:
        raise CheckpointError("registered count out of range")
    return manifest


def same_json(left, right, tolerance=1e-9):
    """True when two parsed JSON documents match, numbers to within `tolerance` (relative or absolute)."""
    if isinstance(left, bool) or isinstance(right, bool):
        return left is right
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return math.isclose(left, right, rel_tol=tolerance, abs_tol=tolerance)
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(same_json(left[key], right[key], tolerance) for key in left)
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(same_json(a, b, tolerance) for a, b in zip(left, right))
    return type(left) is type(right) and left == right
