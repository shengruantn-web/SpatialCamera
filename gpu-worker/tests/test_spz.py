import gzip
import importlib.util
import math
from pathlib import Path
import struct
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("spatial_camera_spz_test", Path(__file__).parents[1] / "spz.py")
spz = importlib.util.module_from_spec(spec)
spec.loader.exec_module(spz)

try:
    import numpy  # noqa: F401
    HAS_NUMPY = True
except ImportError:
    HAS_NUMPY = False

# Brush writes properties alphabetically; the converter must map them by name.
NAMES = sorted(["x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity", "scale_0", "scale_1", "scale_2",
                "rot_0", "rot_1", "rot_2", "rot_3"] + [f"f_rest_{i}" for i in range(9)])


def ply(rows, names=NAMES, types=None):
    types = types or {}
    header = ("ply\nformat binary_little_endian 1.0\n"
              f"element vertex {len(rows)}\n"
              + "".join(f"property {types.get(name, 'float')} {name}\n" for name in names)
              + "end_header\n").encode("ascii")
    codes = "".join({"float": "f", "double": "d", "uchar": "B"}[types.get(name, "float")] for name in names)
    return header + b"".join(struct.pack("<" + codes, *(row.get(name, 0.0) for name in names)) for row in rows)


def row(**values):
    base = {"rot_0": 1.0, "opacity": 0.0, "scale_0": -2.0, "scale_1": -2.0, "scale_2": -2.0}
    return {**base, **values}


@unittest.skipUnless(HAS_NUMPY, "SPZ conversion needs numpy")
class SpzTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def convert(self, data, version=3):
        source, target = self.root / "in.ply", self.root / "out.spz"
        source.write_bytes(data)
        stats = spz.convert(source, target, version)
        return stats, gzip.decompress(target.read_bytes()), target.read_bytes()

    def test_header_layout_and_exact_byte_values(self):
        stats, payload, _ = self.convert(ply([row(x=1.0, y=-2.0, z=0.5, f_dc_0=0.0, opacity=0.0, f_rest_0=0.5,
                                                  f_rest_3=-0.25)]))
        magic, version, count, degree, bits, flags, reserved = struct.unpack_from("<IIIBBBB", payload)
        self.assertEqual((magic, version, count, degree, bits, flags, reserved), (0x5053474E, 3, 1, 1, 12, 0, 0))
        self.assertEqual(stats["uncompressed_bytes"], len(payload))
        self.assertEqual(len(payload), 16 + 9 + 1 + 3 + 3 + 4 + 9)
        position = payload[16:25]
        self.assertEqual([int.from_bytes(position[i:i + 3], "little", signed=True) for i in (0, 3, 6)],
                         [4096, -8192, 2048])
        self.assertEqual(payload[25], 128)  # sigmoid(0) * 255, rounded half away from zero.
        self.assertEqual(payload[26], 128)  # f_dc 0 -> 0.5 * 255.
        self.assertEqual(payload[29], 128)  # log scale -2 -> (−2 + 10) * 16.
        # Identity quaternion (PLY w first) -> largest index 3 (w), other components 0.
        self.assertEqual(struct.unpack_from("<I", payload, 32)[0], 3 << 30)
        # SH is R, G, B per coefficient; PLY f_rest is channel-major (R0 R1 R2, G0 ...), so
        # f_rest_0 is (coeff 0, R) and f_rest_3 is (coeff 0, G).
        self.assertEqual(list(payload[36:45]), [192, 96, 128, 128, 128, 128, 128, 128, 128])

    def test_v2_header_and_rotation_bytes(self):
        _, payload, _ = self.convert(ply([row()]), version=2)
        self.assertEqual(struct.unpack_from("<I", payload, 4)[0], 2)
        self.assertEqual(list(payload[32:35]), [128, 128, 128])

    def test_output_is_deterministic(self):
        data = ply([row(x=i * 0.25, opacity=i * 0.1) for i in range(50)])
        self.assertEqual(self.convert(data)[2], self.convert(data)[2])

    def test_fractional_bits_shrink_for_large_scenes(self):
        stats, payload, _ = self.convert(ply([row(x=5000.0)]))
        self.assertEqual(stats["fractional_bits"], 10)
        self.assertEqual(int.from_bytes(payload[16:19], "little", signed=True), 5000 * 1024)

    def test_doubles_and_missing_sh_are_supported(self):
        names = [name for name in NAMES if not name.startswith("f_rest_")]
        stats, payload, _ = self.convert(ply([row(x=0.5)], names, {"x": "double"}))
        self.assertEqual(stats["sh_degree"], 0)
        self.assertEqual(len(payload), 16 + 20)

    def test_rejects_inputs_the_worker_must_deliver_as_ply_only(self):
        cases = {
            "missing": ply([{"x": 0.0}], ["x", "y", "z"]),
            "non-finite": ply([row(x=float("nan"))]),
            "huge": ply([row(x=1e9)]),
            "truncated": ply([row()])[:-1],
            "ascii": b"ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nend_header\n0\n",
        }
        for name, data in cases.items():
            with self.subTest(name), self.assertRaises(spz.SpzError):
                self.convert(data)
        self.assertFalse((self.root / "out.spz").exists())


def decode(data):
    """A minimal SPZ v3 reader for what the LOD writes (SH degree 0): the round trip the viewer relies on."""
    import numpy as np
    payload = gzip.decompress(data)
    magic, version, count, degree, bits, flags, _ = struct.unpack_from("<IIIBBBB", payload)
    offset = 16
    raw = np.frombuffer(payload, np.uint8, count * 9, offset).reshape(count, 3, 3)
    fixed = raw[:, :, 0].astype(np.int32) | raw[:, :, 1].astype(np.int32) << 8 | raw[:, :, 2].astype(np.int32) << 16
    positions = np.where(fixed >= 1 << 23, fixed - (1 << 24), fixed) / float(1 << bits)
    offset += count * 9
    alphas = np.frombuffer(payload, np.uint8, count, offset) / 255.0
    offset += count * 4  # alphas, then colors
    scales = np.frombuffer(payload, np.uint8, count * 3, offset).reshape(count, 3) / 16.0 - 10.0
    offset += count * 3 + count * 4  # scales, then smallest-three rotations
    return {"magic": magic, "version": version, "count": count, "degree": degree, "flags": flags,
            "positions": positions, "alphas": alphas, "scales": scales, "rest": payload[offset:],
            "bits": bits}


def gaussians(count, opacity, log_scales):
    import numpy as np
    return {
        "positions": np.arange(count * 3, dtype=np.float32).reshape(count, 3) * 0.01,
        "colors": np.zeros((count, 3), np.float32),
        "alphas": np.asarray(opacity, np.float32),
        "scales": np.asarray(log_scales, np.float32).reshape(count, 3),
        "rotations": np.tile(np.asarray([0, 0, 0, 1], np.float32), (count, 1)),
        "sh": np.ones((count, 9), np.float32),
    }


@unittest.skipUnless(HAS_NUMPY, "SPZ conversion needs numpy")
class LodTests(unittest.TestCase):
    """S12 (ADR-0007, spec §7.13): the coarse LOD tier."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_keeps_the_most_opaque_largest_splats_in_file_order_without_sh(self):
        import numpy as np
        # Scores (log sigmoid(opacity) + Σ log scale) put 5, 1, 7 and 2 on top; 0 is opaque but tiny, 3 big but faint.
        opacity = [6.0, 2.0, 0.0, -6.0, -1.0, 4.0, 1.0, 3.0]
        scale = [-6.0, -1.0, -1.5, 0.0, -3.0, -0.5, -4.0, -1.2]
        g = gaussians(8, opacity, np.repeat(scale, 3))
        lod, growth = spz.select_lod(g, max_points=4)
        score = -np.logaddexp(0, -np.asarray(opacity)) + 3 * np.asarray(scale)
        expected = np.sort(np.argsort(-score)[:4])
        self.assertEqual(expected.tolist(), [1, 2, 5, 7])
        np.testing.assert_array_equal(lod["positions"], g["positions"][expected])
        np.testing.assert_array_equal(lod["alphas"], g["alphas"][expected])
        np.testing.assert_allclose(lod["scales"], g["scales"][expected] + np.float32(np.log(growth)), rtol=0, atol=1e-6)
        self.assertEqual(lod["sh"].shape, (4, 0))
        self.assertGreater(growth, 1.0)

    def test_small_scenes_keep_every_splat_at_their_own_size(self):
        g = gaussians(3, [0.0, 1.0, 2.0], [-2.0] * 9)
        lod, growth = spz.select_lod(g, max_points=3)
        self.assertEqual(growth, 1.0)
        for key in ("positions", "alphas", "scales", "rotations", "colors"):
            self.assertIs(lod[key], g[key])
        self.assertEqual(lod["sh"].shape, (3, 0))

    def test_growth_restores_coverage_up_to_the_cap(self):
        # Equal splats: keeping half needs √2 more area per splat; keeping a ninth would need ×3, capped at 1.5.
        _, growth = spz.select_lod(gaussians(4, [0.0] * 4, [-2.0] * 12), max_points=2)
        self.assertAlmostEqual(growth, math.sqrt(2), places=6)
        _, growth = spz.select_lod(gaussians(9, [0.0] * 9, [-2.0] * 27), max_points=1)
        self.assertEqual(growth, spz.LOD_MAX_GROWTH)

    def test_non_finite_scores_rank_last(self):
        import numpy as np
        # An infinite scale or a NaN opacity would otherwise outrank everything, or poison the ranking.
        g = gaussians(4, [0.0, float("nan"), 0.0, 0.0], [-2.0, -2.0, -2.0, -2.0, -2.0, -2.0,
                                                         float("inf"), 0.0, 0.0, -3.0, -3.0, -3.0])
        lod, growth = spz.select_lod(g, max_points=2)
        np.testing.assert_array_equal(lod["positions"], g["positions"][[0, 3]])
        self.assertEqual(growth, 1.0)  # the dropped splats count for nothing

    def test_convert_lod_round_trips_through_a_decoder(self):
        import numpy as np
        count, keep = 300, 100
        # Distinct scores: opacity rises with i, scales follow a permutation of i.
        rows = [row(x=i * 0.01 - 1.5, y=0.25, z=-i * 0.002, opacity=i * 0.013 - 2.0, f_rest_0=0.5,
                    **{f"scale_{axis}": ((i * 37) % count) / 100.0 - 5.0 + axis * 0.1 for axis in range(3)})
                for i in range(count)]
        source, target = self.root / "in.ply", self.root / "lod.spz"
        source.write_bytes(ply(rows))
        stats = spz.convert_lod(source, target, max_points=keep)
        data = target.read_bytes()
        decoded = decode(data)
        self.assertEqual((decoded["magic"], decoded["version"], decoded["count"], decoded["degree"], decoded["flags"]),
                         (spz.MAGIC, 3, keep, 0, 0))
        self.assertEqual(decoded["rest"], b"")  # SH degree 0: nothing after the rotations
        self.assertEqual(len(gzip.decompress(data)), 16 + keep * 20)
        self.assertEqual((stats["points"], stats["source_points"], stats["sh_degree"], stats["lod_bytes"]),
                         (keep, count, 0, len(data)))

        f32 = np.float32
        opacity = np.asarray([f32(r["opacity"]) for r in rows], np.float64)
        scales = np.asarray([[f32(r[f"scale_{axis}"]) for axis in range(3)] for r in rows], np.float64)
        score = -np.logaddexp(0, -opacity) + scales.sum(axis=1)
        order = np.argsort(-score)
        self.assertGreater(score[order[keep - 1]], score[order[keep]])  # no tie at the cut
        expected = np.sort(order[:keep])
        positions = np.asarray([[f32(rows[i][axis]) for axis in "xyz"] for i in expected], np.float64)
        np.testing.assert_allclose(decoded["positions"], positions, rtol=0, atol=0.5 / (1 << decoded["bits"]))
        np.testing.assert_allclose(decoded["alphas"], 1 / (1 + np.exp(-opacity[expected])), rtol=0, atol=0.5 / 255 + 1e-9)
        grown = scales[expected] + np.log(stats["growth"])
        np.testing.assert_allclose(decoded["scales"], grown, rtol=0, atol=0.5 / 16 + 1e-4)
        self.assertGreaterEqual(stats["growth"], 1.0)
        self.assertLessEqual(stats["growth"], spz.LOD_MAX_GROWTH)
        spz.convert_lod(source, self.root / "again.spz", max_points=keep)
        self.assertEqual((self.root / "again.spz").read_bytes(), data)  # deterministic

    def test_convert_lod_refuses_what_convert_refuses(self):
        source = self.root / "in.ply"
        source.write_bytes(ply([row(x=float("nan"))]))
        with self.assertRaises(spz.SpzError):
            spz.convert_lod(source, self.root / "lod.spz")
        self.assertFalse((self.root / "lod.spz").exists())


if __name__ == "__main__":
    unittest.main()
