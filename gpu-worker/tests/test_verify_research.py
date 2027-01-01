import hashlib
import importlib.util
import io
import json
from pathlib import Path
import runpy
import tempfile
import unittest
import zipfile

SCRIPT = Path(__file__).resolve().parents[2] / 'scripts/verify-research.py'
AVAILABLE = all(importlib.util.find_spec(name) for name in ('numpy', 'PIL', 'pycolmap'))


@unittest.skipUnless(AVAILABLE, "requires offline reader dependencies")
class VerifyResearchTests(unittest.TestCase):
    def setUp(self):
        import pycolmap
        from PIL import Image
        if pycolmap.__version__ != '3.13.0':
            self.skipTest("requires pycolmap 3.13.0")
        self.verify = runpy.run_path(str(SCRIPT))['verify']
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.archive = root / 'test.zip'
        self.ply = root / 'result.ply'
        self.ply.write_bytes(b'fixture PLY')
        # X=(0,0,5). Camera 1 translates +1 along x, projecting to (100,60).
        # Camera 2 translates +1 along y, projecting to (60,100).
        # Observations are offset by 3 and 4 px, respectively.
        (root / 'cameras.txt').write_text('1 PINHOLE 160 120 100 110 80 60\n2 SIMPLE_PINHOLE 120 160 100 60 80\n')
        (root / 'images.txt').write_text('1 1 0 0 0 1 0 0 1 frame_00000.jpg\n103 60 1\n'
                                         '2 1 0 0 0 0 1 0 2 frame_00002.png\n60 104 1\n')
        (root / 'points3D.txt').write_text('1 0 0 5 255 0 0 3.5 1 0 2 0\n')
        model = pycolmap.Reconstruction()
        model.read_text(str(root))
        model.write_binary(str(root))
        self.files = {'sparse/' + p.name: p.read_bytes() for p in root.glob('*.bin')}
        frames = [{'id': key, 'registered': False} for key in 'abc']
        cameras = []
        for index, camera_id in ((0, 1), (2, 2)):
            camera = model.camera(camera_id)
            image = model.image(camera_id)
            path = 'images/' + image.name
            buf = io.BytesIO()
            Image.new('RGB', (camera.width, camera.height)).save(buf, 'JPEG' if index == 0 else 'PNG')
            self.files[path] = buf.getvalue()
            cameras.append(dict(camera_id=camera_id, width=camera.width, height=camera.height,
                                model=camera.model.name, params=camera.params.tolist()))
            frames[index].update(registered=True, camera_id=camera_id, image_id=image.image_id,
                                 cam_from_world=image.cam_from_world().matrix().tolist(), path=path)
        self.meta = dict(version=1, capture_id='capture_1', pycolmap_version='3.13.0',
                         training=dict(iterations=5, max_splats=10, max_resolution=256), reused=False,
                         gravity=dict(method='none', tilt_degrees=None),
                         coordinates={k: k for k in ('world', 'scale', 'camera', 'pixels', 'pose', 'splat')},
                         ply_sha256=hashlib.sha256(self.ply.read_bytes()).hexdigest(), cameras=cameras, frames=frames)

    def save(self):
        self.meta['files'] = {name: dict(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
                              for name, data in self.files.items()}
        with zipfile.ZipFile(self.archive, 'w') as out:
            out.writestr('manifest.json', json.dumps(self.meta))
            for name, data in self.files.items():
                out.writestr(name, data)

    def test_known_nonzero_residual(self):
        self.save()
        result = self.verify(self.archive, self.ply)
        self.assertEqual((result['frames'], result['registered'], result['observations']), (3, 2, 2))
        self.assertAlmostEqual(result['reprojection_rms_px'], (12.5)**0.5)
        self.assertAlmostEqual(result['reprojection_max_px'], 4)
        self.assertTrue(result['ply_hash_checked'])
        self.assertFalse(self.verify(self.archive)['ply_hash_checked'])

    def test_inverse_pose(self):
        self.meta['frames'][0]['cam_from_world'][0][3] *= -1
        self.save()
        with self.assertRaisesRegex(ValueError, 'Pose mismatch'):
            self.verify(self.archive)

    def test_reject_undeclared_paths(self):
        self.files['../unexpected'] = b'unexpected'
        self.save()
        with self.assertRaisesRegex(ValueError, 'coverage'):
            self.verify(self.archive)

    def test_bad_ply(self):
        self.save()
        self.ply.write_bytes(b'another result')
        with self.assertRaisesRegex(ValueError, 'PLY hash'):
            self.verify(self.archive, self.ply)

    def test_report_binds_both_downloads_and_the_registration_fraction(self):
        self.save()
        def artifact(path):
            return dict(bytes=path.stat().st_size, sha256=hashlib.sha256(path.read_bytes()).hexdigest())
        report = dict(schema_version=1, scope='current_attempt', capture_id='capture_1', source_kind='photos',
                      status='ready', declared_photo_count=3, alignment_ratio=2 / 3,
                      artifacts=dict(ply=artifact(self.ply), colmap_zip=artifact(self.archive)))
        path = self.archive.with_suffix('.json')
        path.write_text(json.dumps(report))
        self.assertTrue(self.verify(self.archive, self.ply, path)['report_checked'])
        with self.assertRaisesRegex(ValueError, 'requires a PLY'):
            self.verify(self.archive, report=path)
        for key, value in [('capture_id', 'other'), ('declared_photo_count', 4), ('alignment_ratio', 0.5),
                           ('source_kind', 'video'), ('status', 'failed'), ('schema_version', True)]:
            path.write_text(json.dumps({**report, key: value}))
            with self.subTest(field=key), self.assertRaisesRegex(ValueError, 'report'):
                self.verify(self.archive, self.ply, path)
        for kind in ('ply', 'colmap_zip'):
            for key, value in [('sha256', '0' * 64), ('bytes', 1)]:
                changed = json.loads(json.dumps(report))
                changed['artifacts'][kind][key] = value
                path.write_text(json.dumps(changed))
                with self.subTest(artifact=kind, field=key), self.assertRaisesRegex(ValueError, 'report'):
                    self.verify(self.archive, self.ply, path)

    def test_swapped_pixels(self):
        self.files['images/frame_00000.jpg'] = self.files['images/frame_00002.png']
        self.save()
        with self.assertRaisesRegex(ValueError, 'Pixel mismatch'):
            self.verify(self.archive)
