"""Read a Spatial Camera v1 research ZIP locally. Requires pycolmap 3.13.0, numpy, Pillow."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import re
import struct
import tempfile
import zipfile

import numpy as np
from PIL import Image
import pycolmap


def check(ok, message):
    if not ok:
        raise ValueError(message)


def unique(pairs):
    result = dict(pairs)
    check(len(pairs) == len(result), "Duplicate JSON key")
    return result


def identifier(value):
    return isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", value)


def sha(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value)


def preflight(path):
    """Bound variable-length fields before passing binary records to native COLMAP."""
    data = path.read_bytes()
    offset = 0

    def skip(size):
        nonlocal offset
        check(size <= len(data) - offset, "Truncated sparse record")
        offset += size

    def integer(fmt):
        size = struct.calcsize('<' + fmt)
        skip(size)
        return struct.unpack_from('<' + fmt, data, offset - size)[0]

    name = path.stem
    count = integer('Q')
    check(count <= (2_000_000 if name == 'points3D' else 200), "Too many sparse records")
    for _ in range(count):
        if name == 'images':
            skip(64)
            end = data.find(b'\0', offset, offset + 32)
            check(end >= 0 and re.fullmatch(rb'frame_[0-9]{5}\.(jpg|png)', data[offset:end]), "Invalid sparse image name")
            skip(end + 1 - offset)
            skip(integer('Q') * 24)
        elif name == 'points3D':
            skip(43)
            skip(integer('Q') * 8)
        elif name == 'cameras':
            skip(4)
            model = integer('i')
            check(model in (0, 1), "Unsupported sparse camera")
            skip(16 + (3 + model) * 8)
        elif name == 'frames':
            skip(64)
            skip(integer('I') * 16)
        elif name == 'rigs':
            skip(4)
            sensors = integer('I')
            check(1 <= sensors <= 200, "Invalid rig size")
            skip(8)
            for _ in range(sensors - 1):
                skip(8)
                pose = integer('B')
                check(pose <= 1, "Invalid rig pose flag")
                skip(56 * pose)
    check(offset == len(data), "Trailing sparse data")


def unpack(archive, root):
    entries = archive.infolist()
    names = {e.filename for e in entries}
    check(len(names) == len(entries) <= 206 and 'manifest.json' in names, "Invalid archive members")
    check(sum(e.file_size for e in entries) <= 350 * 1024**2, "Archive expands beyond limit")
    check(archive.getinfo('manifest.json').file_size <= 256 * 1024, "Oversized manifest")
    m = json.loads(archive.read('manifest.json'), object_pairs_hook=unique)
    check(type(m['version']) is int and m['version'] == 1 and identifier(m['capture_id'])
          and m['pycolmap_version'] == '3.13.0' and sha(m['ply_sha256']), "Unsupported manifest")
    training = m['training']
    check(all(type(training[k]) is int and training[k] > 0 for k in ('iterations', 'max_resolution', 'max_splats'))
          and type(m['reused']) is bool, "Invalid training metadata")
    gravity = m['gravity']
    tilt = gravity['tilt_degrees']
    check((gravity['method'] == 'none' and tilt is None) or
          (gravity['method'] in ('camera-up', 'camera-right', 'centre-plane') and type(tilt) in (float, int)
           and 0 <= tilt <= 180), "Invalid gravity metadata")
    check(all(isinstance(m['coordinates'][key], str) and m['coordinates'][key].strip()
              for key in ('world', 'scale', 'pose', 'camera', 'pixels', 'splat')), "Missing coordinate metadata")
    frames = m['frames']
    check(0 < len(frames) <= 200 and all(identifier(f['id']) for f in frames)
          and len({f['id'] for f in frames}) == len(frames), "Invalid frame IDs")
    expected = {'sparse/' + s + '.bin' for s in ('images', 'cameras', 'points3D')}
    if names & {'sparse/rigs.bin', 'sparse/frames.bin'}:
        expected.update(('sparse/rigs.bin', 'sparse/frames.bin'))
    for i, frame in enumerate(frames):
        check(type(frame['registered']) is bool, "Invalid registration flag")
        if frame['registered']:
            check(frame['path'] in {f'images/frame_{i:05d}.{ext}' for ext in ('jpg', 'png')}, "Unexpected frame path")
            expected.add(frame['path'])
        else:
            check(set(frame) == {'registered', 'id'}, "Unregistered frame has model data")
    check(names == expected | {'manifest.json'} and set(m['files']) == expected, "Archive coverage mismatch")
    (root / 'sparse').mkdir()
    (root / 'images').mkdir()
    for name in expected:
        entry = archive.getinfo(name)
        spec = m['files'][name]
        check(type(spec['bytes']) is int and 0 < entry.file_size == spec['bytes'] and sha(spec['sha256']),
              "Invalid file declaration")
        digest = hashlib.sha256()
        path = root / name
        with archive.open(entry) as source, path.open('xb') as out:
            while chunk := source.read(1024**2):
                digest.update(chunk)
                out.write(chunk)
        check(path.stat().st_size == spec['bytes'] and digest.hexdigest() == spec['sha256'], f'File mismatch: {name}')
        if name.startswith('sparse/'):
            preflight(path)
    return m


def inspect_model(root, manifest):
    model = pycolmap.Reconstruction()
    model.read_binary(str(root / 'sparse'))
    cameras = {c['camera_id']: c for c in manifest['cameras']}
    check(len(cameras) == len(manifest['cameras']) and set(cameras) == set(model.cameras.keys()), "Camera coverage mismatch")
    for key, c in cameras.items():
        camera = model.camera(key)
        check(type(key) is int and c['model'] == camera.model.name and c['model'] in ('PINHOLE', 'SIMPLE_PINHOLE')
              and (c['width'], c['height']) == (camera.width, camera.height)
              and 0 < min(camera.width, camera.height) <= max(camera.width, camera.height) <= min(4096, manifest['training']['max_resolution'])
              and np.array_equal(c['params'], camera.params) and np.isfinite(camera.params).all()
              and min(camera.focal_length_x, camera.focal_length_y) > 0, "Camera mismatch")

    frames = [f for f in manifest['frames'] if f['registered']]
    check(0 < len(frames) == model.num_images() == model.num_reg_images() and
          {f['image_id'] for f in frames} == set(model.images.keys()), "Image coverage mismatch")
    point_ids = set(model.points3D.keys())
    image_sizes = {key: image.num_points2D() for key, image in model.images.items()}
    count = 0
    sum_squared = maximum = 0.
    for frame in frames:
        image = model.image(frame['image_id'])
        c = cameras[frame['camera_id']]
        check(type(frame['image_id']) is int and type(frame['camera_id']) is int and image.has_pose and
              'images/' + image.name == frame['path'] and image.camera_id == c['camera_id'], "Frame mismatch")
        path = root / frame['path']
        with Image.open(path) as pixels:
            check(pixels.size == (c['width'], c['height']) and pixels.format == ('JPEG' if path.suffix == '.jpg' else 'PNG')
                  and pixels.getexif().get(274, 1) in (0, 1), "Pixel mismatch")
            pixels.load()
        pose = np.asarray(frame['cam_from_world'], dtype=float)
        native = image.cam_from_world()
        check(pose.shape == (3, 4) and np.isfinite(pose).all() and
              np.allclose(pose, native.matrix(), atol=1e-10, rtol=0), "Pose mismatch")
        points = [p for p in image.points2D if p.has_point3D()]
        if not points:
            continue
        check(all(p.point3D_id in point_ids for p in points), "Unknown observation point")
        xyz = np.array([model.point3D(p.point3D_id).xyz for p in points])
        cam = xyz @ pose[:, :3].T + pose[:, 3]
        check(np.all(cam[:, 2] > 0), "Observation behind camera")
        params = c['params']
        focal = params[:2] if c['model'] == 'PINHOLE' else [params[0], params[0]]
        projected = cam[:, :2] / cam[:, 2:] * focal + params[-2:]
        reference = model.camera(image.camera_id).img_from_cam(native * xyz)
        check(np.isfinite(projected).all() and np.allclose(projected, reference, atol=1e-7, rtol=1e-12), "Projection mismatch")
        residual = np.linalg.norm(projected - np.array([p.xy for p in points]), axis=1)
        check(np.isfinite(residual).all(), "Nonfinite residual")
        count += len(residual)
        sum_squared += residual @ residual
        maximum = max(maximum, residual.max())
    track_count = 0
    for point_id, point in model.points3D.items():
        observations = set()
        for el in point.track.elements:
            key = el.image_id, el.point2D_idx
            check(key not in observations and 0 <= key[1] < image_sizes.get(key[0], 0) and
                  model.image(key[0]).point2D(key[1]).point3D_id == point_id,
                  "Inconsistent observation track")
            observations.add(key)
        track_count += len(observations)
    check(count > 0 and track_count == count, "Incomplete observation tracks")
    return dict(registered=len(frames), frames=len(manifest['frames']), observations=count,
                reprojection_rms_px=math.sqrt(sum_squared / count), reprojection_max_px=float(maximum))


def digest(path):
    value = hashlib.sha256()
    with path.open('rb') as stream:
        while chunk := stream.read(1024**2):
            value.update(chunk)
    return value.hexdigest()


def verify(path, ply=None, report=None):
    check(pycolmap.__version__ == '3.13.0', "Requires pycolmap 3.13.0")
    check(path.is_file() and path.stat().st_size <= 90 * 1024**2, "Invalid archive size")
    if ply is not None:
        check(ply.is_file() and 0 < ply.stat().st_size <= 90 * 1024**2, "Invalid PLY size")
        ply_hash = digest(ply)
    if report is not None:
        check(ply is not None, "Checking the report requires a PLY")
        check(report.is_file() and report.stat().st_size <= 65536, "Invalid report size")
        data = json.loads(report.read_bytes(), object_pairs_hook=unique)
        check(type(data['schema_version']) is int and data['schema_version'] == 1 and
              data['scope'] == 'current_attempt' and data['source_kind'] == 'photos' and
              data['status'] == 'ready', "Expected a ready photo report")
        # The report cannot select a file or cause a network request. Check both owner
        # downloads against the independent snapshot before parsing any native model.
        for key, file, checksum in [('ply', ply, ply_hash), ('colmap_zip', path, digest(path))]:
            entry = data['artifacts'][key]
            check(type(entry['bytes']) is int and entry['bytes'] == file.stat().st_size and
                  entry['sha256'] == checksum, f"{key} does not match the report")
    with tempfile.TemporaryDirectory() as temp, zipfile.ZipFile(path) as archive:
        root = Path(temp)
        manifest = unpack(archive, root)
        result = inspect_model(root, manifest)
    if ply is not None:
        check(ply_hash == manifest['ply_sha256'], "PLY hash mismatch")
    if report is not None:
        ratio = data['alignment_ratio']
        check(data['capture_id'] == manifest['capture_id'] and type(data['declared_photo_count']) is int
              and data['declared_photo_count'] == result['frames'] and
              (ratio is None or (type(ratio) in (float, int) and
               math.isclose(ratio, result['registered'] / result['frames'], abs_tol=1e-12, rel_tol=0))),
              "Frame measurements do not match the report")
    return dict(capture_id=manifest['capture_id'], ply_hash_checked=ply is not None,
                report_checked=report is not None, **result)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path)
    parser.add_argument('--ply', type=Path)
    parser.add_argument('--report', type=Path, help="Match both downloads to the saved owner report (requires --ply)")
    args = parser.parse_args()
    try:
        print(json.dumps(verify(args.archive, args.ply, args.report), allow_nan=False))
    except Exception as exc:
        parser.exit(1, f'Verification failed: {exc}\n')
