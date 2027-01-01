import gzip
import importlib.util
import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest import mock


spec = importlib.util.spec_from_file_location("checkpoint", Path(__file__).parents[1] / "checkpoint.py")
checkpoint = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checkpoint)

VERSION = "mac-colmap-1@1200+pycolmap3.13.0"


class CheckpointTestCase(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.photos = self.root / "photos"
        self.photos.mkdir()
        for index in range(10):
            (self.photos / f"frame_{index:05d}.jpg").write_bytes(b"jpeg %d" % index)
        self.model = self.root / "dataset/sparse/0"
        self.model.mkdir(parents=True)
        for name in ("cameras.bin", "images.bin", "points3D.bin", "rigs.bin"):
            (self.model / name).write_bytes(name.encode() * 100)
        (self.model / "project.ini").write_text("not packed")
        self.metadata = self.root / "dataset/alignment.json"
        self.metadata.write_text(json.dumps({"registered": 9, "total": 10, "model": "sparse/0"}))
        self.inputs = checkpoint.inputs_digest(self.photos)
        self.archive = self.root / "checkpoint.tar.gz"
        self.count = 0

    def pack(self, **overrides):
        options = {"backend": "brush", "version": VERSION, "inputs": self.inputs, "frames": 10, "registered": 9,
                   "model": self.model, "metadata": self.metadata, **overrides}
        return checkpoint.pack(self.archive, **options)

    def destination(self):
        self.count += 1
        return self.root / f"restored-{self.count}"

    def restore(self, archive=None, **overrides):
        options = {"backend": "brush", "version": VERSION, "inputs": self.inputs, "frames": 10, **overrides}
        return checkpoint.restore(archive or self.archive, self.destination(), **options)

    def write_tar(self, members, *, mode="w:gz"):
        """Writes an arbitrary archive: (TarInfo, bytes or None) pairs."""
        with tarfile.open(self.archive, mode) as tar:
            for info, data in members:
                tar.addfile(info, io.BytesIO(data) if data is not None else None)

    @staticmethod
    def info(name, data=b"", kind=tarfile.REGTYPE, **attributes):
        info = tarfile.TarInfo(name)
        info.type = kind
        info.size = len(data) if kind == tarfile.REGTYPE else 0
        for key, value in attributes.items():
            setattr(info, key, value)
        return info, data if kind == tarfile.REGTYPE else None

    def valid_members(self):
        manifest = json.dumps({"format": 1, "backend": "brush", "version": VERSION, "inputs": self.inputs,
                               "frames": 10, "registered": 9}).encode()
        return [self.info("manifest.json", manifest), self.info("alignment.json", b"{}"),
                self.info("model/cameras.bin", b"c"), self.info("model/images.bin", b"i"),
                self.info("model/points3D.bin", b"p")]


class DigestTests(CheckpointTestCase):
    def test_the_digest_is_stable_and_covers_names_sizes_and_content(self):
        self.assertRegex(self.inputs, r"\A[0-9a-f]{64}\Z")
        self.assertEqual(checkpoint.inputs_digest(self.photos), self.inputs)
        changes = {
            "content": lambda: (self.photos / "frame_00003.jpg").write_bytes(b"jpeg X"),  # same size
            "name": lambda: (self.photos / "frame_00003.jpg").rename(self.photos / "frame_00003.png"),
            "extra frame": lambda: (self.photos / "frame_00010.jpg").write_bytes(b"jpeg 10"),
            "missing frame": lambda: (self.photos / "frame_00009.jpg").unlink(),
        }
        for label, change in changes.items():
            with self.subTest(label):
                backup = self.root / "backup"
                os.rename(self.photos, backup)
                self.photos.mkdir()
                for path in backup.iterdir():
                    (self.photos / path.name).write_bytes(path.read_bytes())
                change()
                self.assertNotEqual(checkpoint.inputs_digest(self.photos), self.inputs)
                for path in self.photos.iterdir():
                    path.unlink()
                self.photos.rmdir()
                os.rename(backup, self.photos)
        self.assertEqual(checkpoint.inputs_digest(self.photos), self.inputs)

    def test_frames_are_listed_in_name_order_without_directories(self):
        (self.photos / "nested").mkdir()
        self.assertEqual([path.name for path in checkpoint.frame_files(self.photos)],
                         [f"frame_{index:05d}.jpg" for index in range(10)])


class RoundTripTests(CheckpointTestCase):
    def test_pack_then_restore_reproduces_the_model_and_metadata(self):
        size = self.pack()
        self.assertEqual(size, self.archive.stat().st_size)
        with tarfile.open(self.archive, "r:gz") as tar:
            self.assertEqual(sorted(tar.getnames()), ["alignment.json", "manifest.json", "model/cameras.bin",
                                                      "model/images.bin", "model/points3D.bin", "model/rigs.bin"])
            self.assertTrue(all(member.isreg() and member.mtime == 0 and member.uid == 0 for member in tar))
        destination = self.root / "restored"
        manifest = checkpoint.restore(self.archive, destination, backend="brush", version=VERSION,
                                      inputs=self.inputs, frames=10)
        self.assertEqual(manifest, {"format": 1, "backend": "brush", "version": VERSION, "inputs": self.inputs,
                                    "frames": 10, "registered": 9})
        for name in ("cameras.bin", "images.bin", "points3D.bin", "rigs.bin"):
            self.assertEqual((destination / "model" / name).read_bytes(), (self.model / name).read_bytes())
        self.assertFalse((destination / "model/project.ini").exists())
        self.assertEqual((destination / "alignment.json").read_text(), self.metadata.read_text())

    def test_nerfstudio_checkpoints_carry_transforms_json(self):
        transforms = self.root / "dataset/transforms.json"
        transforms.write_text('{"frames": []}')
        self.pack(backend="nerfstudio", metadata=transforms)
        destination = self.root / "restored"
        checkpoint.restore(self.archive, destination, backend="nerfstudio", version=VERSION, inputs=self.inputs, frames=10)
        self.assertEqual((destination / "transforms.json").read_text(), '{"frames": []}')
        self.assertFalse((destination / "alignment.json").exists())

    def test_packing_needs_a_complete_model_and_a_known_backend(self):
        (self.model / "points3D.bin").unlink()
        with self.assertRaisesRegex(checkpoint.CheckpointError, "no complete sparse model"):
            self.pack()
        with self.assertRaisesRegex(checkpoint.CheckpointError, "no complete sparse model"):
            self.pack(model=self.root / "missing")
        with self.assertRaisesRegex(checkpoint.CheckpointError, "unknown backend"):
            self.pack(backend="gsplat")

    def test_packing_refuses_model_files_outside_the_allowlist(self):
        (self.model / "bad-name.bin").write_bytes(b"x")
        with self.assertRaisesRegex(checkpoint.CheckpointError, "unexpected model file"):
            self.pack()

    def test_packing_never_stores_a_link(self):
        (self.model / "images.bin").unlink()
        (self.model / "images.bin").symlink_to(self.model / "cameras.bin")
        self.pack()
        with tarfile.open(self.archive, "r:gz") as tar:
            member = tar.getmember("model/images.bin")
            self.assertTrue(member.isreg())
            self.assertEqual(tar.extractfile(member).read(), (self.model / "cameras.bin").read_bytes())


class VerificationTests(CheckpointTestCase):
    def test_a_checkpoint_from_other_inputs_or_another_pipeline_is_refused(self):
        self.pack()
        for key, value in (("backend", "nerfstudio"), ("version", "mac-colmap-1@1600+pycolmap3.13.0"),
                           ("inputs", "0" * 64), ("frames", 11)):
            with self.subTest(key):
                with self.assertRaises(checkpoint.CheckpointError):
                    self.restore(**{key: value})

    def test_backend_mismatch_names_the_missing_metadata(self):
        self.pack()
        with self.assertRaisesRegex(checkpoint.CheckpointError, "missing transforms.json"):
            self.restore(backend="nerfstudio")

    def test_inputs_mismatch_is_reported(self):
        self.pack()
        with self.assertRaisesRegex(checkpoint.CheckpointError, "inputs does not match"):
            self.restore(inputs="0" * 64)

    def test_registered_must_be_a_count_within_the_frames(self):
        for registered in (0, 11, 9.0, "9", True, None):
            with self.subTest(registered=registered):
                self.pack(registered=registered)
                with self.assertRaisesRegex(checkpoint.CheckpointError, "registered count"):
                    self.restore()

    def test_missing_files_are_refused(self):
        members = self.valid_members()
        for index, (info, _) in enumerate(members):
            with self.subTest(info.name):
                self.write_tar(members[:index] + members[index + 1:])
                with self.assertRaisesRegex(checkpoint.CheckpointError, f"missing {info.name}"):
                    self.restore()

    def test_unknown_format_and_unreadable_metadata_are_refused(self):
        members = self.valid_members()
        manifest = json.loads(members[0][1])
        self.write_tar([self.info("manifest.json", json.dumps({**manifest, "format": 2}).encode()), *members[1:]])
        with self.assertRaisesRegex(checkpoint.CheckpointError, "unknown checkpoint format"):
            self.restore()
        self.write_tar([self.info("manifest.json", b"[1]"), *members[1:]])
        with self.assertRaisesRegex(checkpoint.CheckpointError, "unknown checkpoint format"):
            self.restore()
        self.write_tar([members[0], self.info("alignment.json", b"{not json"), *members[2:]])
        with self.assertRaisesRegex(checkpoint.CheckpointError, "unreadable metadata"):
            self.restore()

    def test_a_hand_built_valid_archive_restores(self):
        self.write_tar(self.valid_members())
        self.assertEqual(self.restore()["registered"], 9)


class TarSafetyTests(CheckpointTestCase):
    def assertRefused(self, members, pattern, **write):
        self.write_tar(self.valid_members()[:1] + members, **write)
        destination = self.destination()
        with self.assertRaisesRegex(checkpoint.CheckpointError, pattern):
            checkpoint.restore(self.archive, destination, backend="brush", version=VERSION, inputs=self.inputs, frames=10)
        outside = sorted(path.name for path in self.root.iterdir())
        self.assertNotIn("evil", outside)
        return destination

    def test_absolute_and_parent_paths_are_refused(self):
        for name in ("/tmp/evil", "../evil", "model/../../evil", "model/../alignment.json", "./manifest.json",
                     "model/sub/cameras.bin", "model\\..\\evil.bin", "evil"):
            with self.subTest(name):
                self.assertRefused([self.info(name, b"x")], "unexpected member")

    def test_links_devices_and_directories_are_refused(self):
        cases = [
            self.info("alignment.json", kind=tarfile.SYMTYPE, linkname="../../evil"),
            self.info("model/cameras.bin", kind=tarfile.LNKTYPE, linkname="manifest.json"),
            self.info("model/images.bin", kind=tarfile.CHRTYPE, devmajor=1, devminor=3),
            self.info("model/points3D.bin", kind=tarfile.FIFOTYPE),
            self.info("alignment.json", kind=tarfile.DIRTYPE),
        ]
        for info, data in cases:
            with self.subTest(name=info.name, type=info.type):
                self.assertRefused([(info, data)], "not a regular file")

    def test_a_model_directory_entry_is_tolerated(self):
        members = self.valid_members()
        self.write_tar([members[0], self.info("model", kind=tarfile.DIRTYPE), *members[1:]])
        self.assertEqual(self.restore()["registered"], 9)

    def test_duplicate_members_are_refused_without_overwriting(self):
        destination = self.assertRefused(
            [self.info("alignment.json", b"{}"), self.info("alignment.json", b'{"second": true}')], "duplicate member")
        self.assertEqual((destination / "alignment.json").read_text(), "{}")

    def test_oversized_members_and_totals_are_refused(self):
        with mock.patch.object(checkpoint, "MAX_MEMBER_BYTES", 10):
            self.assertRefused([self.info("alignment.json", b"x" * 11)], "too large")
        with mock.patch.object(checkpoint, "MAX_TOTAL_BYTES", 300):
            self.assertRefused([self.info("model/cameras.bin", b"x" * 200), self.info("model/images.bin", b"x" * 200)],
                               "past the size limit")

    def test_too_many_members_are_refused(self):
        members = [self.info(f"model/extra_{index}.bin", b"x") for index in range(checkpoint.MAX_MEMBERS)]
        self.assertRefused(members, "too many members")

    def test_a_gzip_bomb_is_refused_before_extraction(self):
        with mock.patch.object(checkpoint, "MAX_EXPANDED_BYTES", 64 * 1024):
            destination = self.assertRefused([self.info("model/cameras.bin", b"\0" * (128 * 1024))], "expands past")
        self.assertEqual(list(destination.iterdir()), [])

    def test_archives_over_the_size_cap_are_refused_unopened(self):
        self.pack()
        with mock.patch.object(checkpoint, "MAX_ARCHIVE_BYTES", self.archive.stat().st_size - 1):
            destination = self.destination()
            with self.assertRaisesRegex(checkpoint.CheckpointError, "archive size"):
                checkpoint.unpack(self.archive, destination)
            self.assertFalse(destination.exists())
        self.archive.write_bytes(b"")
        with self.assertRaisesRegex(checkpoint.CheckpointError, "archive size"):
            checkpoint.unpack(self.archive, self.destination())

    def test_corrupt_and_truncated_archives_are_refused(self):
        self.pack()
        packed = self.archive.read_bytes()
        cases = {
            "not gzip": b"PK\x03\x04 not a tar",
            "truncated": packed[: len(packed) // 2],
            "flipped": packed[:40] + bytes([packed[40] ^ 0xFF]) + packed[41:],
            "gzip of garbage": gzip.compress(b"definitely not a tar archive" * 40),
            "plain tar": None,
        }
        for label, data in cases.items():
            with self.subTest(label):
                if data is None:
                    self.write_tar(self.valid_members(), mode="w")
                else:
                    self.archive.write_bytes(data)
                with self.assertRaises(checkpoint.CheckpointError):
                    self.restore()

    def test_the_destination_must_be_new(self):
        self.pack()
        existing = self.root / "existing"
        existing.mkdir()
        (existing / "alignment.json").write_text("planted")
        with self.assertRaises(FileExistsError):
            checkpoint.unpack(self.archive, existing)
        self.assertEqual((existing / "alignment.json").read_text(), "planted")


class SameJsonTests(unittest.TestCase):
    def test_numbers_compare_within_tolerance_and_structure_exactly(self):
        same = checkpoint.same_json
        self.assertTrue(same({"a": [1, 2.0, {"b": "x"}]}, {"a": [1.0, 2.0 + 1e-12, {"b": "x"}]}))
        self.assertFalse(same({"a": 1.0}, {"a": 1.001}))
        self.assertFalse(same({"a": 1}, {"a": 1, "b": 2}))
        self.assertFalse(same([1, 2], [1, 2, 3]))
        self.assertFalse(same({"a": "1"}, {"a": 1}))
        self.assertFalse(same({"a": True}, {"a": 1}))
        self.assertTrue(same({"a": None, "b": False}, {"a": None, "b": False}))
        self.assertFalse(same({"a": None}, {"a": False}))


if __name__ == "__main__":
    unittest.main()
