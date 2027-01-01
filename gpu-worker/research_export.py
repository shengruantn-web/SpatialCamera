"""Package the Mac aligner's undistorted COLMAP dataset in a separate process.

Usage: python research_export.py DATASET INPUT_JSON PLY OUTPUT_ZIP
Only the worker's ordered IDs and MIME types determine eligible image names.
"""
import hashlib
import json
import math
from pathlib import Path
import re
import sys
import tempfile
import zipfile

MAX_ZIP_BYTES = 90 * 1024 * 1024
MAX_MANIFEST_BYTES = 256 * 1024
EXTENSIONS = {"image/jpeg": "jpg", "image/png": "png"}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def regular(path):
    require(not path.is_symlink() and path.is_file() and path.stat().st_size, "Missing or invalid file")
    return path


def metadata(path):
    require(regular(path).stat().st_size <= MAX_MANIFEST_BYTES, "Oversized metadata")
    return json.loads(path.read_bytes())


def identifier(value):
    require(isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", value), "Invalid ID")
    return value


def digest(path, destination=None):
    checksum = hashlib.sha256()
    with path.open("rb") as source:
        while chunk := source.read(1024 * 1024):
            checksum.update(chunk)
            if destination is not None:
                destination.write(chunk)
    return checksum.hexdigest()


def model_files(root):
    for directory in (root.parent, root, root / "images", root / "sparse"):
        require(directory.is_dir() and not directory.is_symlink(), "Invalid dataset directory")
    sparse = root / "sparse"
    names = ["cameras.bin", "images.bin", "points3D.bin"]
    if any((sparse / name).exists() or (sparse / name).is_symlink() for name in ("rigs.bin", "frames.bin")):
        names.extend(["rigs.bin", "frames.bin"])
    paths = [regular(sparse / name) for name in names]
    require(sum(path.stat().st_size for path in paths) <= 256 * 1024 * 1024, "Oversized model")
    return paths


def check_pixels(path, camera):
    from PIL import Image

    require(regular(path).stat().st_size <= MAX_ZIP_BYTES, "Oversized image")
    with Image.open(path) as pixels:
        require(pixels.format == ("JPEG" if path.suffix == ".jpg" else "PNG")
                and pixels.size == (camera.width, camera.height)
                and pixels.getexif().get(274, 1) in (0, 1), "Image does not match camera")
        pixels.load()


def describe(root, job, alignment, model, pixels):
    import pycolmap

    settings = {key: job[key] for key in ("iterations", "max_resolution", "max_splats")}
    require(all(type(value) is int and value > 0 for value in settings.values()), "Invalid training settings")
    frames = {}
    for index, item in enumerate(job["images"]):
        name = f"frame_{index:05d}.{EXTENSIONS[item['mime']]}"
        frames[name] = {"id": identifier(item["id"]), "registered": False}
    require(len({frame["id"] for frame in frames.values()}) == len(frames), "Duplicate frame ID")
    require(len(frames) == alignment["total"] + alignment["skipped"]
            and 0 < model.num_images() == model.num_reg_images() == alignment["registered"] <= alignment["total"]
            and model.num_points3D() > 0, "Inconsistent registration counts")

    cameras = []
    for camera in model.cameras.values():
        require(camera.model.name in ("PINHOLE", "SIMPLE_PINHOLE")
                and 0 < min(camera.width, camera.height) <= max(camera.width, camera.height)
                <= min(settings["max_resolution"], 4096)
                and camera.verify_params() and camera.focal_length_x > 0 and camera.focal_length_y > 0,
                "Invalid undistorted camera")
        cameras.append({"camera_id": camera.camera_id, "model": camera.model.name,
                        "width": camera.width, "height": camera.height, "params": camera.params.tolist()})

    # Never resolve a path supplied by the model. Match exactly, even on case-insensitive hosts.
    for image in model.images.values():
        require(image.name in frames and not frames[image.name]["registered"] and image.has_pose,
                "Unknown or duplicate registered image")
        path = root / "images" / image.name
        check_pixels(path, model.camera(image.camera_id))
        pixels.append(path)
        frames[image.name].update(registered=True, path="images/" + image.name, image_id=image.image_id,
                                  camera_id=image.camera_id, cam_from_world=image.cam_from_world().matrix().tolist())

    gravity = alignment["gravity"]
    method, tilt = gravity["method"], gravity["tilt_degrees"]
    require((method == "none" and tilt is None) or
            (method in ("camera-up", "camera-right", "centre-plane") and
             type(tilt) in (int, float) and math.isfinite(tilt) and 0 <= tilt <= 180), "Invalid gravity estimate")
    return {
        "version": 1, "capture_id": identifier(job["capture_id"]), "pycolmap_version": pycolmap.__version__,
        "training": settings, "gravity": {"method": method, "tilt_degrees": tilt},
        "reused": alignment.get("reused") is True,
        "coordinates": {
            "world": "Local origin and heading. Estimated up is +Z unless gravity method is none.",
            "scale": "Unknown metric scale. Translation in reconstruction units.",
            "pose": "Estimated by SfM. X_camera = cam_from_world @ [X_world, Y_world, Z_world, 1]^T (3 rows).",
            "camera": "+X right, +Y down, +Z forward",
            "pixels": "Undistorted. COLMAP parameter order, no distortion. Top left pixel center (0.5, 0.5).",
            "splat": "No transform applied for export. Alignment to the published PLY is unverified.",
        },
        "frames": list(frames.values()), "cameras": cameras,
    }


def export(dataset, inputs, ply, output):
    import pycolmap
    from worker import RESEARCH_PYCOLMAP, validate_ply

    require(pycolmap.__version__ == RESEARCH_PYCOLMAP, "Unsupported pycolmap version")
    root = dataset / "undistorted"
    sparse = model_files(root)
    validate_ply(regular(ply))
    model = pycolmap.Reconstruction()
    model.read_binary(str(root / "sparse"))
    pixels = []
    manifest = describe(root, metadata(inputs), metadata(dataset / "alignment.json"), model, pixels)
    # COLMAP may silently accept trailing data. Compare lengths after a native
    # round trip (record order can change), then export the original bytes.
    with tempfile.TemporaryDirectory(dir=dataset) as scratch:
        model.write_binary(scratch)
        require(all(path.stat().st_size == (Path(scratch) / path.name).stat().st_size for path in sparse),
                "Inconsistent binary model size")
    manifest["ply_sha256"] = digest(ply)
    members = {path.relative_to(root).as_posix(): path for path in pixels + sparse}
    files = manifest["files"] = {name: {"bytes": path.stat().st_size, "sha256": digest(path)}
                                 for name, path in members.items()}
    raw = json.dumps(manifest, separators=(",", ":"), allow_nan=False).encode()
    require(len(raw) <= MAX_MANIFEST_BYTES, "Manifest exceeds limit")

    with output.open("xb") as stream:
        try:
            with zipfile.ZipFile(stream, "w") as archive:
                archive.writestr("manifest.json", raw, compress_type=zipfile.ZIP_STORED)
                for name, path in members.items():
                    entry = zipfile.ZipInfo(name)
                    if name.startswith("sparse/"):
                        entry.compress_type = zipfile.ZIP_DEFLATED
                    with archive.open(entry, "w") as dest:
                        require(digest(path, dest) == files[name]["sha256"], "Export input changed")
                    require(stream.tell() <= MAX_ZIP_BYTES, "Export exceeds limit")
            require(stream.tell() <= MAX_ZIP_BYTES, "Export exceeds limit")
            stream.flush()
        except BaseException:
            output.unlink(missing_ok=True)
            raise


if __name__ == "__main__":
    export(*map(Path, sys.argv[1:]))
