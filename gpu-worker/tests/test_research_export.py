import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile


WORKER = Path(__file__).parents[1]
SCRIPT = WORKER / "research_export.py"
HAVE_MAC = all(importlib.util.find_spec(dep) for dep in ("pycolmap", "PIL"))


@unittest.skipUnless(HAVE_MAC, "requires Mac worker dependencies")
class ResearchExportTests(unittest.TestCase):
    def setUp(self):
        import pycolmap
        from PIL import Image

        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.root = Path(workspace.name)
        self.sparse = self.root / "undistorted/sparse"
        self.images = self.root / "undistorted/images"
        self.sparse.mkdir(parents=True)
        self.images.mkdir()
        self.model = pycolmap.synthesize_dataset(pycolmap.SyntheticDatasetOptions(
            num_rigs=1, num_frames_per_rig=2, camera_width=160, camera_height=120,
            camera_model_id=pycolmap.CameraModelId.PINHOLE, camera_params=[200, 210, 80, 60]))
        self.first, self.last = self.model.images.values()
        self.first.name = "frame_00000.jpg"
        self.last.name = "frame_00002.png"
        for photo in (self.first, self.last):
            Image.new("RGB", (160, 120), "red").save(self.images / photo.name)
        self.model.write_binary(str(self.sparse))
        (self.images / "frame_00001.jpg").write_bytes(b"skipped")
        (self.sparse / "private.bin").write_bytes(b"secret")
        self.inputs = self.root / "job.json"
        self.inputs.write_text(json.dumps({
            "capture_id": "cap_1", "iterations": 5000, "max_resolution": 1024, "max_splats": 200000,
            "images": [{"id": "a", "mime": "image/jpeg"}, {"id": "b", "mime": "image/jpeg"},
                       {"id": "c", "mime": "image/png"}], "lease": "secret"}))
        self.alignment = self.root / "alignment.json"
        self.alignment.write_text(json.dumps({
            "total": 2, "registered": 2, "skipped": 1, "reused": True,
            "gravity": {"method": "camera-up", "tilt_degrees": 34, "extra": "secret"}}))
        self.ply = self.root / "out.ply"
        self.ply.write_bytes(b"ply\nformat binary_little_endian 1.0\nelement vertex 1\n"
                             b"property float x\nproperty float y\nproperty float z\nend_header\n" + bytes(12))
        self.output = self.root / "export.zip"
        self.args = self.root, self.inputs, self.ply, self.output
        search = patch.object(sys, "path", [str(WORKER), *sys.path])
        search.start()
        self.addCleanup(search.stop)
        import research_export
        self.exporter = research_export

    def test_reused_cli_exports_only_registered_pixels_and_matching_model(self):
        import numpy as np

        subprocess.run([sys.executable, "-B", SCRIPT, *self.args], check=True)
        with zipfile.ZipFile(self.output) as archive:
            info = archive.infolist()[0]
            self.assertEqual((info.filename, info.compress_type), ("manifest.json", zipfile.ZIP_STORED))
            raw = archive.read(info)
            self.assertNotIn(b"secret", raw)
            manifest = json.loads(raw)
            self.assertTrue(manifest["reused"])
            self.assertEqual(manifest["ply_sha256"], hashlib.sha256(self.ply.read_bytes()).hexdigest())
            self.assertEqual(manifest["cameras"][0]["params"], [200, 210, 80, 60])
            self.assertEqual(manifest["frames"][1], {"id": "b", "registered": False})
            for index, image in ((0, self.first), (2, self.last)):
                frame = manifest["frames"][index]
                self.assertEqual(frame["id"], "abc"[index])
                self.assertEqual(frame["path"], "images/" + image.name)
                self.assertEqual(frame["image_id"], image.image_id)
                np.testing.assert_allclose(frame["cam_from_world"], image.cam_from_world().matrix(), atol=1e-12)
            expected = {"images/" + photo.name for photo in (self.first, self.last)}
            expected.update(f"sparse/{name}.bin" for name in ("images", "cameras", "points3D", "rigs", "frames"))
            self.assertCountEqual(archive.namelist(), ["manifest.json", *expected])
            self.assertEqual(set(manifest["files"]), expected)
            for name in expected:
                data = archive.read(name)
                self.assertEqual(data, (self.root / "undistorted" / name).read_bytes())
                self.assertEqual(manifest["files"][name], {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()})

    def test_unknown_and_duplicate_names(self):
        for name in ("../other.jpg", self.last.name):
            self.first.name = name
            self.model.write_binary(str(self.sparse))
            with self.assertRaises(ValueError):
                self.exporter.export(*self.args)
            self.assertFalse(self.output.exists())

    def test_missing_linked_corrupt_and_mismatched_pixels(self):
        from PIL import Image

        path = self.images / self.first.name
        path.rename(self.root / "external.jpg")
        for case in ("missing", "link", "corrupt", "dimensions"):
            if case == "link":
                path.symlink_to(self.root / "external.jpg")
            elif case == "corrupt":
                path.unlink()
                path.write_bytes(b"bad photo")
            elif case == "dimensions":
                Image.new("RGB", (120, 160)).save(path)
            with self.subTest(case=case), self.assertRaises((ValueError, OSError)):
                self.exporter.export(*self.args)
            self.assertFalse(self.output.exists())

    def test_rejects_trailing_data_and_missing_model(self):
        points = self.sparse / "points3D.bin"
        with points.open("ab") as out:
            out.write(b"unrelated data")
        with self.assertRaisesRegex(ValueError, "binary model"):
            self.exporter.export(*self.args)
        points.unlink()
        with self.assertRaisesRegex(ValueError, "Missing"):
            self.exporter.export(*self.args)
        self.assertFalse(self.output.exists())

    def test_bounds_and_optional_rig_files(self):
        for name in ("frames.bin", "rigs.bin"):
            (self.sparse / name).unlink()
        self.alignment.write_text(json.dumps({"total": 3, "registered": 2, "skipped": 0,
                                              "gravity": {"method": "none", "tilt_degrees": None}}))
        self.exporter.export(*self.args)
        size = self.output.stat().st_size
        self.output.unlink()
        for key, limit in (("MAX_MANIFEST_BYTES", 1024), ("MAX_ZIP_BYTES", size - 1)):
            with patch.object(self.exporter, key, limit), self.assertRaisesRegex(ValueError, "exceeds"):
                self.exporter.export(*self.args)
            self.assertFalse(self.output.exists())
