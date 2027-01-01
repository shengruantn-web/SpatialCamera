import builtins
import contextlib
import gzip
import http.client
import http.server
import importlib.util
import io
import json
import os
import runpy
from pathlib import Path
import shutil
import signal
import socket
import ssl
import stat
import subprocess
import struct
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
import urllib.error
import urllib.request


spec = importlib.util.spec_from_file_location("capture_worker", Path(__file__).parents[1] / "worker.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


def ply_bytes(vertices=None):
    if vertices is None:
        vertices = [(1.0, 2.0, 3.0, 255, 0.5), (4.0, 5.0, 6.0, 128, 0.25)]
    header = (
        "ply\nformat binary_little_endian 1.0\ncomment test splat\n"
        f"element vertex {len(vertices)}\n"
        "property float x\nproperty double y\nproperty float z\n"
        "property uchar red\nproperty float opacity\nend_header\n"
    ).encode("ascii")
    return header + b"".join(struct.pack("<fdfBf", *vertex) for vertex in vertices)


try:
    import numpy  # noqa: F401  # The SPZ converter needs it; both worker hosts have it.
    HAS_NUMPY = True
except ImportError:
    HAS_NUMPY = False

try:
    from PIL import Image  # mac_pipeline.py's photo-size rule needs it; both worker hosts have it.
except ImportError:
    Image = None

GAUSSIAN_PROPERTIES = ("x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity",
                       "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3")


def gaussian_ply_bytes(count=64):
    header = (
        "ply\nformat binary_little_endian 1.0\n"
        f"element vertex {count}\n"
        + "".join(f"property float {name}\n" for name in GAUSSIAN_PROPERTIES)
        + "end_header\n"
    ).encode("ascii")
    rows = (struct.pack("<14f", i * 0.1, -i * 0.05, 1.5, 0.2, -0.1, 0.3, 1.0,
                        -3.0, -2.5, -4.0, 1.0, 0.0, 0.0, 0.0) for i in range(count))
    return header + b"".join(rows)


LOD_PUT, SPZ_PUT, PLY_PUT = ("/api/worker/capture/result.lod.spz", "/api/worker/capture/result.spz",
                             "/api/worker/capture/result")


class WorkerHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code):
        data = b"{}"
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_PATCH(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.statuses.append((self.path, dict(self.headers), payload))
        if self.server.uploading.is_set() and payload == {"status": "exporting"}:
            self.server.upload_heartbeats += 1
            if self.server.upload_heartbeats >= 2:
                self.server.heartbeats_received.set()
        if self.server.ready.is_set():
            self.reply(409)
            self.server.ready_heartbeat.set()
        elif payload.get("status") == "failed":
            self.reply(self.server.failed_code)
        else:
            self.reply(200)

    def do_PUT(self):
        self.server.uploading.set()
        data = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.uploads.append((self.path, dict(self.headers), data))
        if self.server.lose_response and len(self.server.uploads) == 1:
            self.server.ready.set()
            self.server.ready_heartbeat.wait(30)
            self.connection.shutdown(socket.SHUT_RDWR)
            self.connection.close()
            return
        if self.server.slow_upload:
            self.server.heartbeats_received.wait(2)
        code = self.server.codes[min(len(self.server.uploads) - 1, len(self.server.codes) - 1)]
        self.reply(code)
        self.server.uploading.clear()


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.env = mock.patch.dict(os.environ, {"SPATIAL_GATEWAY_HEADERS": "{}"})
        self.env.start()
        self.addCleanup(self.env.stop)
        self.client = worker.Worker("http://127.0.0.1", "t" * 32, 7000, backend="brush",
                                    heartbeat_interval=0.02, retry_delays=(0.01,) * 4)
        self.client.recovery_dir = self.root / "recovered"
        self.output = io.StringIO()
        self.stdout = contextlib.redirect_stdout(self.output)
        self.stdout.__enter__()
        self.addCleanup(self.stdout.__exit__, None, None, None)

    def server(self, codes=(200,), slow=False, lose_response=False, failed_code=200):
        try:
            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), WorkerHandler)
        except PermissionError as exc:
            self.skipTest(f"sandbox denies localhost socket binding: {exc}")
        server.lose_response = lose_response
        server.failed_code = failed_code
        server.ready = threading.Event()
        server.ready_heartbeat = threading.Event()
        server.codes = codes
        server.slow_upload = slow
        server.uploads = []
        server.statuses = []
        server.uploading = threading.Event()
        server.upload_heartbeats = 0
        server.heartbeats_received = threading.Event()
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()

        def close():
            server.shutdown()
            server.server_close()
            thread.join(2)

        self.addCleanup(close)
        self.client.base_url = f"http://127.0.0.1:{server.server_port}"
        return server

    def process(self, data=None):
        if data is None:
            data = ply_bytes()
        job_root = self.root / "job"

        def directory(**kwargs):
            job_root.mkdir()
            return str(job_root)

        def stage(command, log_path, current_stage, lease_lost, **kwargs):
            if current_stage == "aligning":
                (job_root / "dataset").mkdir()
                (job_root / "dataset/alignment.json").write_text('{"registered": 0}')
            if current_stage == "training":
                (job_root / "export" / "result.ply").write_bytes(data)

        with mock.patch.object(worker.tempfile, "mkdtemp", side_effect=directory), \
                mock.patch.object(self.client, "run", side_effect=stage):
            self.client.process({"id": "capture", "lease": "lease", "images": []})
        return job_root

    def test_heartbeat_continues_during_slow_upload(self):
        server = self.server(slow=True)
        job_root = self.process()
        self.assertGreaterEqual(server.upload_heartbeats, 2)
        self.assertFalse(job_root.exists())
        self.assertIn("Completed capture capture", self.output.getvalue())
        count = len(server.statuses)
        time.sleep(0.06)
        self.assertEqual(len(server.statuses), count, "heartbeat must stop after upload")

    def test_upload_retried_on_503_then_succeeds_and_streams(self):
        server = self.server(codes=(503, 200))
        # Any accidental whole-file read in the worker should fail this test.
        with mock.patch.object(Path, "read_bytes", side_effect=AssertionError("must stream")), \
                mock.patch.object(self.client, "request", wraps=self.client.request) as request:
            job_root = self.process()
        self.assertEqual(len(server.uploads), 2)
        self.assertFalse(job_root.exists())
        for path, headers, data in server.uploads:
            self.assertEqual(path, "/api/worker/capture/result")
            self.assertEqual(headers["Authorization"], "Bearer " + "t" * 32)
            self.assertEqual(headers["X-Job-Lease"], "lease")
            self.assertEqual(headers["Content-Type"], "application/octet-stream")
            self.assertEqual(int(headers["Content-Length"]), len(ply_bytes()))
            self.assertNotIn("Transfer-Encoding", headers)
            self.assertEqual(data, ply_bytes())
        puts = [call for call in request.call_args_list if call.args[1:2] == ("PUT",)]
        self.assertEqual(len(puts), 2)
        self.assertTrue(all(hasattr(call.args[2], "read") for call in puts))

    def test_no_retry_on_409(self):
        server = self.server(codes=(409, 200))
        job_root = self.process()
        self.assertEqual(len(server.uploads), 1)
        self.assertFalse(job_root.exists())
        # S18b (F9): a 409 may mean the owner deleted the capture, so even --recovery-dir keeps nothing.
        self.assertFalse(self.client.recovery_dir.exists())
        failure = server.statuses[-1][2]
        self.assertEqual(failure["status"], "failed")
        self.assertIn("HTTP 409", failure["error"])

    def test_only_validated_ply_recovered_after_final_upload_failure(self):
        server = self.server(codes=(503,))
        job_root = self.process()
        self.assertEqual(len(server.uploads), 5)
        self.assertFalse(job_root.exists())
        recovered, = self.client.recovery_dir.glob("capture-*.ply")
        self.assertEqual(recovered.read_bytes(), ply_bytes())
        self.assertIn(str(recovered), self.output.getvalue())
        self.assertEqual(stat.S_IMODE(self.client.recovery_dir.stat().st_mode), 0o700)  # S18b (F9)
        self.assertEqual(stat.S_IMODE(recovered.stat().st_mode), 0o600)
        self.assertEqual(server.statuses[-1][2]["status"], "failed")
        self.assertIn("after 5 attempts", server.statuses[-1][2]["error"])

    def test_a_lease_lost_at_the_failure_report_leaves_nothing_recovered(self):
        """S18b (F9): the upload failed, so the PLY was recovered, then the failure report itself was refused:
        a 409 can mean the owner deleted the capture, and then nothing of it may stay on this machine."""
        for code in (401, 403, 409):
            with self.subTest(code=code):
                server = self.server(codes=(503,), failed_code=code)
                job_root = self.process()
                self.assertEqual(len(server.uploads), 5)
                self.assertEqual(server.statuses[-1][2]["status"], "failed")
                self.assertFalse(job_root.exists())
                self.assertEqual(list(self.client.recovery_dir.glob("*")), [])

    def test_without_a_recovery_dir_nothing_of_the_capture_stays_after_a_failed_upload(self):
        """S18b (F9): recovery is a debugging flag; by default the validated PLY goes with the job."""
        self.assertIsNone(worker.Worker("https://spatial.example", "t" * 32, 7000).recovery_dir)
        self.client.recovery_dir = None
        server = self.server(codes=(503,))
        job_root = self.process()
        self.assertEqual(len(server.uploads), 5)
        self.assertEqual(list(self.root.iterdir()), [], f"{job_root} and any copy are gone")
        self.assertNotIn("recovered", self.output.getvalue())
        self.assertIn("after 5 attempts", server.statuses[-1][2]["error"])

    def test_a_signal_or_interrupt_mid_job_still_removes_the_working_directory(self):
        """S18b (F9): ExitSignals turns SIGTERM/SIGHUP into SystemExit and SIGINT into KeyboardInterrupt."""
        self.server()
        for interruption in (SystemExit(128 + signal.SIGTERM), KeyboardInterrupt()):
            with self.subTest(interruption=type(interruption).__name__):
                job_root = self.root / "job"

                def stage(command, log_path, current_stage, lease_lost, **kwargs):
                    (job_root / "photos/frame_00000.jpg").write_bytes(b"photo with EXIF")
                    raise interruption

                with mock.patch.object(worker.tempfile, "mkdtemp", side_effect=lambda **kw: job_root.mkdir() or str(job_root)), \
                        mock.patch.object(self.client, "run", side_effect=stage), \
                        self.assertRaises(type(interruption)):
                    self.client.process({"id": "capture", "lease": "lease", "images": []})
                self.assertFalse(job_root.exists())

    def test_invalid_result_is_rejected_before_upload(self):
        server = self.server()
        job_root = self.process(ply_bytes()[:-1])
        self.assertFalse(job_root.exists())
        self.assertFalse(self.client.recovery_dir.exists())
        self.assertEqual(server.uploads, [])
        self.assertIn("Invalid Gaussian-splat PLY", server.statuses[-1][2]["error"])

    def test_upload_retries_429(self):
        server = self.server(codes=(429, 200))
        self.process()
        self.assertEqual(len(server.uploads), 2)

    def test_timeout_then_429_preserves_confirmation_after_heartbeat_409(self):
        path = self.root / "result.ply"
        path.write_bytes(ply_bytes())
        lost = threading.Event()
        bodies = []

        def request(route, method, payload, lease, **kwargs):
            if method == "PATCH":
                if len(bodies) == 2:
                    raise urllib.error.HTTPError(route, 409, "ready", {}, None)
                return {}
            bodies.append(payload.read())
            if len(bodies) == 1:
                raise TimeoutError()
            if len(bodies) == 2:
                raise urllib.error.HTTPError(route, 429, "retry later", {}, None)
            return b""

        with mock.patch.object(self.client, "request", side_effect=request):
            self.client.upload_result("capture", "lease", path, lost)
        self.assertTrue(lost.is_set())
        self.assertEqual(bodies, [ply_bytes()] * 3)

    def test_upload_does_not_retry_authorization_or_other_client_errors(self):
        path = self.root / "result.ply"
        path.write_bytes(ply_bytes())
        for code in (401, 403, 400):
            with self.subTest(code=code):
                lost = threading.Event()
                error = urllib.error.HTTPError("http://127.0.0.1", code, "error", {}, None)
                with mock.patch.object(self.client, "request", side_effect=error) as request:
                    with self.assertRaisesRegex(RuntimeError, f"HTTP {code}"):
                        self.client.upload_result("capture", "lease", path, lost)
                self.assertEqual(request.call_count, 1)
                self.assertEqual(lost.is_set(), code in (401, 403))

    def test_network_errors_retry_with_default_backoff_and_rewind(self):
        self.client.retry_delays = worker.Worker("http://127.0.0.1", "t" * 32, 7000).retry_delays
        path = self.root / "result.ply"
        path.write_bytes(ply_bytes())
        lost = mock.Mock()
        lost.is_set.return_value = False
        lost.wait.return_value = False
        errors = [urllib.error.URLError("offline"), ConnectionResetError(),
                  TimeoutError(), http.client.RemoteDisconnected()]
        bodies = []

        def request(route, method, source, lease, **kwargs):
            if method == "PATCH":
                return {}
            bodies.append(source.read())
            if errors:
                raise errors.pop(0)
            return {}

        with mock.patch.object(self.client, "request", side_effect=request):
            self.client.upload_result("capture", "lease", path, lost)
        self.assertEqual(bodies, [ply_bytes()] * 5)
        self.assertEqual(lost.wait.call_args_list, [mock.call(n) for n in (5, 15, 45, 120)])

    def test_lost_committed_response_is_confirmed_after_heartbeat_409(self):
        server = self.server(lose_response=True)
        job_root = self.process()
        self.assertEqual(len(server.uploads), 2)
        self.assertTrue(server.ready_heartbeat.is_set())
        self.assertFalse(job_root.exists())
        self.assertFalse(self.client.recovery_dir.exists())
        self.assertIn("Completed capture capture", self.output.getvalue())
        self.assertFalse(any(row[2]["status"] == "failed" for row in server.statuses))

    def test_successful_put_wins_over_concurrent_heartbeat_409(self):
        committed = threading.Event()
        rejected = threading.Event()

        def request(route, method="GET", payload=None, lease=None, **kwargs):
            if method == "PATCH":
                if committed.is_set():
                    rejected.set()
                    raise urllib.error.HTTPError(route, 409, "ready", {}, None)
                return {}
            self.assertEqual(method, "PUT")
            committed.set()
            self.assertTrue(rejected.wait(30), "heartbeat did not observe ready")
            return b""

        with mock.patch.object(self.client, "request", side_effect=request):
            job_root = self.process()
        self.assertFalse(job_root.exists())
        self.assertIn("Completed capture capture", self.output.getvalue())
        self.assertNotIn("failed:", self.output.getvalue())

    def test_empty_success_response_is_accepted(self):
        path = self.root / "result.ply"
        path.write_bytes(ply_bytes())
        with mock.patch.object(worker, "urlopen", return_value=io.BytesIO(b"")):
            self.client.upload_result("capture", "lease", path, threading.Event())

    def test_unknown_outcome_gets_only_one_confirmation_on_lease_loss(self):
        path = self.root / "result.ply"
        path.write_bytes(ply_bytes())
        for code in (401, 403, 409):
            for outcome in (ConnectionResetError, TimeoutError, "503"):
                with self.subTest(code=code, outcome=outcome):
                    lost = threading.Event()
                    puts = []
                    probes = []

                    def request(route, method, payload, lease, **kwargs):
                        if method == "PATCH":
                            probes.append(payload)
                            raise urllib.error.HTTPError(route, code, "lost", {}, None)
                        puts.append(payload.read())
                        if outcome == "503":
                            raise urllib.error.HTTPError(route, 503, "unknown", {}, None)
                        raise outcome()

                    with mock.patch.object(self.client, "request", side_effect=request):
                        with self.assertRaisesRegex(RuntimeError, "lease was lost"):
                            self.client.upload_result("capture", "lease", path, lost)
                    self.assertEqual(len(puts), 2)
                    self.assertEqual(probes, [{"status": "exporting"}])
                    self.assertTrue(lost.is_set())

    def test_lease_loss_during_backoff_still_confirms(self):
        path = self.root / "result.ply"
        path.write_bytes(ply_bytes())
        lost = threading.Event()
        puts = []

        def request(route, method, payload, lease, **kwargs):
            if method == "PATCH":
                return {}
            puts.append(payload.read())
            if len(puts) == 1:
                raise ConnectionResetError()
            return {}

        def wait(delay):
            lost.set()
            return True

        with mock.patch.object(self.client, "request", side_effect=request), \
                mock.patch.object(lost, "wait", side_effect=wait):
            self.client.upload_result("capture", "lease", path, lost)
        self.assertEqual(len(puts), 2)

    def test_confirmation_allowed_after_final_budgeted_attempt(self):
        self.client.retry_delays = ()
        self.test_lost_committed_response_is_confirmed_after_heartbeat_409()

    def test_startup_and_recovery_prune_to_newest_ten(self):
        recovery = self.client.recovery_dir
        recovery.mkdir()
        now = time.time()
        for i in range(13):
            path = recovery / f"old-{i}.ply"
            path.write_bytes(ply_bytes())
            os.utime(path, (now - 1000 + i, now - 1000 + i))
        with mock.patch.object(self.client, "request", return_value={"job": None}), \
                mock.patch.object(worker.tempfile, "gettempdir", return_value=str(self.root)):
            self.client.serve(once=True)
        self.assertEqual({p.name for p in recovery.glob("*.ply")},
                         {f"old-{i}.ply" for i in range(3, 13)})
        self.server(codes=(503,))  # S18b (F9): a 409 no longer recovers, so the upload fails another way
        self.process()
        self.assertEqual(len(list(recovery.glob("*.ply"))), 10)
        self.assertFalse((recovery / "old-3.ply").exists())

    def test_recovered_plys_expire_after_a_week(self):
        """S18b (F9): even the debugging copies do not outlive the week."""
        recovery = self.client.recovery_dir
        recovery.mkdir()
        fresh, stale = recovery / "fresh.ply", recovery / "stale.ply"
        for path in (fresh, stale):
            path.write_bytes(ply_bytes())
        os.utime(stale, (time.time() - worker.RECOVERY_MAX_AGE_S - 60,) * 2)
        with mock.patch.object(self.client, "request", return_value={"job": None}), \
                mock.patch.object(worker.tempfile, "gettempdir", return_value=str(self.root)):
            self.client.serve(once=True)
        self.assertEqual([path.name for path in recovery.iterdir()], ["fresh.ply"])

    def test_an_idle_worker_still_expires_recovered_plys(self):
        """S18b (F9): pruning runs on every poll, not only at start-up, so a worker that stays up and idle
        does not keep a copy past the week."""
        recovery = self.client.recovery_dir
        recovery.mkdir()
        copy = recovery / "capture.ply"
        copy.write_bytes(ply_bytes())

        waits = []

        def sleep(seconds):  # the first idle wait lasts a week; the second stops the worker
            if waits:
                raise KeyboardInterrupt
            waits.append(seconds)
            os.utime(copy, (time.time() - worker.RECOVERY_MAX_AGE_S - 60,) * 2)

        with mock.patch.object(self.client, "request", return_value={"job": None}), \
                mock.patch.object(worker.tempfile, "gettempdir", return_value=str(self.root)), \
                mock.patch.object(worker.time, "sleep", side_effect=sleep):
            self.client.serve()
        self.assertFalse(copy.exists())

    def test_startup_removes_job_directories_whose_lock_nobody_holds(self):
        """S18b (F9): SIGKILL or power loss skips every finally; the next start removes what was left. A job
        holds its directory's lock while it runs, so only a directory nobody holds is abandoned. The names
        carry this process's PID: a PID says nothing about another container's or host's job."""
        temp = self.root / "tmp"
        abandoned, live, legacy = (temp / f"spatial-capture-{os.getpid()}-{name}" for name in ("a1b2", "c3d4", "e5f6"))
        for directory in (abandoned, live, legacy):
            (directory / "photos").mkdir(parents=True)
            (directory / "photos/frame_00000.jpg").write_bytes(b"photo with EXIF")
        os.close(worker.lock_job_dir(abandoned))  # its worker died: the kernel dropped the lock
        held = worker.lock_job_dir(live)  # as a running job does; flock conflicts across opens, even in one process
        self.addCleanup(os.close, held)
        linked = temp / "spatial-capture-link"
        linked.symlink_to(abandoned, target_is_directory=True)
        with mock.patch.object(self.client, "request", return_value={"job": None}), \
                mock.patch.object(worker.tempfile, "gettempdir", return_value=str(temp)):
            self.client.serve(once=True)
        self.assertFalse(abandoned.exists())
        self.assertTrue((live / "photos/frame_00000.jpg").exists(), "a running job is left alone")
        self.assertTrue(legacy.exists(), "a directory without a lock file is not one of ours")
        self.assertTrue(linked.is_symlink())
        self.assertIn(f"Removed {abandoned}", self.output.getvalue())
        self.assertNotIn(str(live), self.output.getvalue())

    def test_a_sweep_during_a_job_leaves_it_alone(self):
        """S18b (F9): another worker starting on this host while a job runs, even this worker's own sweep."""
        self.server()
        temp = self.root / "tmp"
        temp.mkdir()
        made, seen = [], []
        real = tempfile.mkdtemp

        def mkdtemp(**kwargs):
            made.append(Path(real(dir=temp, **kwargs)))
            return str(made[-1])

        def stage(command, log_path, current_stage, lease_lost, **kwargs):
            worker.sweep_abandoned_job_dirs(temp)
            seen.append(sorted(path.name for path in made[0].iterdir()))
            raise RuntimeError("stop after the sweep")

        with mock.patch.object(worker.tempfile, "mkdtemp", side_effect=mkdtemp), \
                mock.patch.object(self.client, "run", side_effect=stage):
            self.client.process({"id": "capture", "lease": "lease", "images": []})
        self.assertTrue(made[0].name.startswith("spatial-capture-"), made)
        self.assertEqual(seen, [["job.lock", "photos"]])
        self.assertFalse(made[0].exists())
        self.assertNotIn("Removed", self.output.getvalue())

    def test_a_named_alignment_failure_reaches_the_owner(self):
        """S18b (F3): mac_pipeline.py names a failure in dataset/failure.json, e.g. every photo over 50 MP."""
        server = self.server()
        job_root = self.root / "job"
        message = "None of the uploaded files is a readable photo of at most 50 megapixels."

        def directory(**kwargs):
            job_root.mkdir()
            return str(job_root)

        def stage(command, log_path, current_stage, lease_lost, **kwargs):
            (job_root / "dataset").mkdir()
            (job_root / "dataset/failure.json").write_text(json.dumps({"error": message}))
            raise RuntimeError("Aligning failed. Try sharper photos with more overlap and a still subject.")

        with mock.patch.object(worker.tempfile, "mkdtemp", side_effect=directory), \
                mock.patch.object(self.client, "run", side_effect=stage):
            self.client.process({"id": "capture", "lease": "lease", "images": []})
        self.assertEqual(server.statuses[-1][2], {"status": "failed", "error": message})
        self.assertFalse(job_root.exists())

    def test_training_failure_removes_working_directory(self):
        self.server()
        job_root = self.root / "job"
        job_root.mkdir()
        (job_root / "checkpoint").write_bytes(b"large intermediate")
        with mock.patch.object(worker.tempfile, "mkdtemp", return_value=str(job_root)), \
                mock.patch.object(self.client, "run", side_effect=RuntimeError("training failed")):
            self.client.process({"id": "capture", "lease": "lease", "images": []})
        self.assertFalse(job_root.exists())
        self.assertFalse(self.client.recovery_dir.exists())

    def test_cleanup_error_after_upload_does_not_report_failure(self):
        with mock.patch.object(self.client, "request", return_value={}) as request, \
                mock.patch.object(worker.os, "unlink", side_effect=PermissionError("busy")):
            job_root = self.process()
        self.assertTrue(job_root.exists())
        self.assertIn("Completed capture capture", self.output.getvalue())
        self.assertIn("could not remove working directory", self.output.getvalue())
        self.assertFalse(any(call.args[1:2] == ("PATCH",) and
                             call.args[2]["status"] == "failed"
                             for call in request.call_args_list))

    @unittest.skipUnless(HAS_NUMPY, "SPZ conversion needs numpy")
    def test_spz_uploaded_before_the_publishing_ply(self):
        server = self.server()
        job_root = self.process(gaussian_ply_bytes())
        # S12: the coarse LOD goes first, then the SPZ; the PLY publishes both.
        self.assertEqual([path for path, _, _ in server.uploads], [LOD_PUT, SPZ_PUT, PLY_PUT])
        for (_, headers, body) in server.uploads[:2]:
            self.assertEqual(body[:3], b"\x1f\x8b\x08")
            self.assertEqual(int(headers["Content-Length"]), len(body))
            self.assertEqual(headers["X-Job-Lease"], "lease")
        # 64 splats are under the LOD cap: all are kept, without their SH, so the LOD is the smaller file.
        self.assertEqual(struct.unpack_from("<IB", gzip.decompress(server.uploads[0][2]), 8), (64, 0))
        self.assertEqual(server.uploads[2][2], gaussian_ply_bytes())
        self.assertIn("SPZ ", self.output.getvalue())
        self.assertIn("coarse LOD of 64 of 64 splats", self.output.getvalue())
        self.assertIn("Completed capture capture", self.output.getvalue())
        self.assertFalse(job_root.exists())

    @unittest.skipUnless(HAS_NUMPY, "SPZ conversion needs numpy")
    def test_spz_rejected_or_unknown_route_still_delivers_ply(self):
        for code in (404, 400, 413):
            with self.subTest(code=code):
                self.reset_job()
                server = self.server(codes=(200, code, 200))
                self.process(gaussian_ply_bytes())
                self.assertEqual([path for path, _, _ in server.uploads], [LOD_PUT, SPZ_PUT, PLY_PUT])
                self.assertIn(f"SPZ upload failed (SPZ upload failed: HTTP {code}.); delivering the PLY only.", self.output.getvalue())
                self.assertIn("Completed capture capture", self.output.getvalue())
                self.assertNotIn("failed", [status[2].get("status") for status in server.statuses])

    @unittest.skipUnless(HAS_NUMPY, "SPZ conversion needs numpy")
    def test_spz_transient_failures_use_a_short_budget_then_ply(self):
        server = self.server(codes=(200, 503, 503, 503, 200))
        self.process(gaussian_ply_bytes())
        self.assertEqual([path for path, _, _ in server.uploads], [LOD_PUT] + [SPZ_PUT] * 3 + [PLY_PUT])
        self.assertIn("SPZ upload failed after 3 attempts", self.output.getvalue())
        self.assertIn("Completed capture capture", self.output.getvalue())

    @unittest.skipUnless(HAS_NUMPY, "SPZ conversion needs numpy")
    def test_spz_lease_loss_stops_before_the_ply_and_keeps_nothing(self):
        server = self.server(codes=(200, 409, 200))
        self.process(gaussian_ply_bytes())
        self.assertEqual([path for path, _, _ in server.uploads], [LOD_PUT, SPZ_PUT])
        self.assertFalse(self.client.recovery_dir.exists(), "S18b (F9): the capture may have been deleted")
        self.assertEqual(server.statuses[-1][2]["status"], "failed")
        self.assertIn("SPZ upload aborted: HTTP 409", server.statuses[-1][2]["error"])

    def test_conversion_failure_or_missing_numpy_delivers_ply_only(self):
        server = self.server()
        with mock.patch.object(worker, "load_spz", side_effect=ImportError("No module named 'numpy'")):
            self.process(gaussian_ply_bytes())
        self.reset_job()
        self.process()  # Valid PLY without Gaussian attributes: the converter refuses it.
        self.assertEqual([path for path, _, _ in server.uploads], ["/api/worker/capture/result"] * 2)
        self.assertIn("SPZ conversion skipped (ImportError", self.output.getvalue())
        self.assertEqual(self.output.getvalue().count("delivering the PLY only"), 2)
        self.assertEqual(self.output.getvalue().count("Completed capture capture"), 2)

    @unittest.skipUnless(HAS_NUMPY, "SPZ conversion needs numpy")
    def test_lod_rejected_or_unknown_route_still_delivers_spz_and_ply(self):
        for code in (404, 400, 413):  # 404: a server that predates S12.
            with self.subTest(code=code):
                self.reset_job()
                server = self.server(codes=(code, 200))
                self.process(gaussian_ply_bytes())
                self.assertEqual([path for path, _, _ in server.uploads], [LOD_PUT, SPZ_PUT, PLY_PUT])
                self.assertIn(f"LOD upload failed (LOD upload failed: HTTP {code}.); delivering without it.",
                              self.output.getvalue())
                self.assertIn("Completed capture capture", self.output.getvalue())
                self.assertNotIn("failed", [status[2].get("status") for status in server.statuses])

    @unittest.skipUnless(HAS_NUMPY, "SPZ conversion needs numpy")
    def test_lod_lease_loss_stops_before_the_spz_and_keeps_nothing(self):
        server = self.server(codes=(409, 200))
        self.process(gaussian_ply_bytes())
        self.assertEqual([path for path, _, _ in server.uploads], [LOD_PUT])
        self.assertFalse(self.client.recovery_dir.exists(), "S18b (F9): the capture may have been deleted")
        self.assertEqual(server.statuses[-1][2]["status"], "failed")
        self.assertIn("LOD upload aborted: HTTP 409", server.statuses[-1][2]["error"])

    @unittest.skipUnless(HAS_NUMPY, "SPZ conversion needs numpy")
    def test_lod_conversion_failure_or_oversize_delivers_spz_and_ply(self):
        server = self.server()
        spz = worker.load_spz()
        failing = mock.Mock(convert=spz.convert, convert_lod=mock.Mock(side_effect=MemoryError("no room")))
        with mock.patch.object(worker, "load_spz", return_value=failing):
            self.process(gaussian_ply_bytes())
        self.reset_job()
        with mock.patch.object(worker, "MAX_LOD_BYTES", 16):
            self.process(gaussian_ply_bytes())
        self.assertEqual([path for path, _, _ in server.uploads], [SPZ_PUT, PLY_PUT] * 2)
        self.assertIn("coarse LOD skipped (MemoryError: no room).", self.output.getvalue())
        self.assertIn("coarse LOD skipped (ValueError: ", self.output.getvalue())
        self.assertIn("bytes is over the 0 MB limit", self.output.getvalue())
        self.assertEqual(self.output.getvalue().count("Completed capture capture"), 2)

    def reset_job(self):
        """Lets one test run process() more than once."""
        job_root = self.root / "job"
        if job_root.exists():
            shutil.rmtree(job_root)

    def test_serve_exits_on_system_exit_and_keyboard_interrupt(self):
        for exception in (SystemExit(143), KeyboardInterrupt()):
            with self.subTest(exception=type(exception).__name__), \
                    mock.patch.object(self.client, "request", side_effect=exception) as request:
                if isinstance(exception, SystemExit):
                    with self.assertRaises(SystemExit) as raised:
                        self.client.serve()
                    self.assertEqual(raised.exception.code, 143)
                else:
                    self.client.serve()
                request.assert_called_once()
                self.assertNotIn("Cannot reach job queue", self.output.getvalue())


class WorkerFollowupTests(unittest.TestCase):
    PROCESS_ENV = {
        "WORKER_TOKEN": "t" * 32, "MAINTENANCE_TOKEN": "a" * 64,
        "SPATIAL_GATEWAY_HEADERS": '{"X-Service":"private-value"}',
        "PATH": "/test/bin", "SPATIAL_COLMAP_THREADS": "3",
    }

    def assert_stage_environment(self, spawn):
        child = spawn.call_args.kwargs["env"]
        for key, value in self.PROCESS_ENV.items():
            self.assertEqual(os.environ.get(key), value)
            if key in ("PATH", "SPATIAL_COLMAP_THREADS"):
                self.assertEqual(child[key], value)
            else:
                self.assertNotIn(key, child)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.client = worker.Worker("http://localhost", "t" * 32, 7000, backend="brush")
        self.job = {"id": "capture", "lease": "lease", "images": [
            {"id": str(i), "mime": "image/jpeg"} for i in range(10)]}
        self.output = io.StringIO()
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(contextlib.redirect_stdout(self.output))
        self.stack.enter_context(mock.patch.object(worker.sys, "platform", "linux"))

    def stage(self, command, log_path, stage, lost, **kwargs):
        root = log_path.parent
        if stage == "aligning":
            dataset = root / "dataset"
            dataset.mkdir()
            # One unreadable input is excluded from total by mac_pipeline, but
            # must still count in the metric's denominator (8 / 10, not 8 / 9).
            (dataset / "alignment.json").write_text(json.dumps({"registered": 8, "total": 9, "skipped": 1}))
            (dataset / "transforms.json").write_text(json.dumps({"frames": [{}] * 8}))
        elif stage == "training" and self.client.backend == "nerfstudio":
            (root / "outputs").mkdir()
            (root / "outputs/config.yml").write_text("checkpoint")
        else:
            (root / "export").mkdir(exist_ok=True)
            (root / "export/result.ply").write_bytes(ply_bytes())

    def process(self, stage=None):
        self.root.joinpath("job").mkdir(exist_ok=True)
        with mock.patch.object(worker.tempfile, "mkdtemp", return_value=str(self.root / "job")), \
                mock.patch.object(self.client, "request", return_value=b"photo") as request, \
                mock.patch.object(self.client, "run", side_effect=stage or self.stage) as run:
            self.client.process(self.job)
        return request, run

    def test_brush_startup_checks_availability_without_importing_pycolmap(self):
        imported = []
        original_import = builtins.__import__
        def tracked_import(name, *args, **kwargs):
            if name == "pycolmap":
                imported.append(name)
                return mock.Mock()
            return original_import(name, *args, **kwargs)
        cases = ((True, 0), (False, 0), (True, 1))  # (package found, probe exit code)
        for available, probe_code in cases:
            imported.clear()
            probe = mock.Mock(return_value=subprocess.CompletedProcess([], probe_code, "", "ImportError: dlopen failed"))
            with self.subTest(available=available, probe_code=probe_code), \
                    mock.patch.object(builtins, "__import__", side_effect=tracked_import), \
                    mock.patch.object(worker.importlib.util, "find_spec", return_value=object() if available else None) as find, \
                    mock.patch.object(worker.subprocess, "run", probe), \
                    mock.patch.object(sys, "argv", [worker.__file__, "--backend", "brush", "--once", "--recovery-dir", str(self.root)]), \
                    mock.patch.dict(os.environ, self.PROCESS_ENV, clear=True), \
                    mock.patch.object(worker.signal, "signal"), \
                    mock.patch.object(worker.shutil, "which", return_value="/fake/brush"), \
                    mock.patch.object(worker.urllib.request, "build_opener",
                                      return_value=mock.Mock(open=mock.Mock(return_value=io.BytesIO(b'{"job": null}')))), \
                    contextlib.redirect_stderr(io.StringIO()):
                if available and probe_code == 0:
                    runpy.run_path(worker.__file__, run_name="__main__")
                else:
                    with self.assertRaises(SystemExit) as raised:
                        runpy.run_path(worker.__file__, run_name="__main__")
                    self.assertEqual(raised.exception.code, 2)
                self.assertEqual(imported, [])
                find.assert_called_once_with("pycolmap")
                if available:  # the import is probed in a separate interpreter, never in-process
                    self.assertEqual(probe.call_args.args[0], [sys.executable, "-c", "import pycolmap"])
                    self.assert_stage_environment(probe)
                else:
                    probe.assert_not_called()

    def test_alignment_ratio_is_sent_in_training_request_for_both_backends(self):
        for backend in ("brush", "nerfstudio"):
            with self.subTest(backend=backend):
                self.client.backend = backend
                requests = []
                def urlopen(request, timeout):
                    if request.method == "PATCH":
                        requests.append((request.full_url, request.get_header("X-job-lease"), json.loads(request.data)))
                    return io.BytesIO(b"{}")
                with mock.patch.object(worker, "urlopen", side_effect=urlopen), \
                        mock.patch.object(self.client, "run", side_effect=self.stage):
                    self.client.process(self.job)
                training = [body for _, _, body in requests if body["status"] == "training"]
                self.assertEqual(training, [{"status": "training", "error": None,
                                             "metrics": {"alignment_ratio": 0.8}}])
                self.assertTrue(all(url.endswith("/capture/status") and lease == "lease" for url, lease, _ in requests))
                self.assertEqual(requests[-1][2]["status"], "exporting")

    def test_brush_cwd_and_export_path_are_job_absolute_paths(self):
        _, run = self.process()
        training, = [call for call in run.call_args_list if call.args[2] == "training"]
        self.assertEqual(training.kwargs.get("cwd"), self.root / "job")
        command = training.args[0]
        export = Path(command[command.index("--export-path") + 1])
        self.assertTrue(export.is_absolute())
        self.assertEqual(export, self.root / "job/export")
        self.assertIn("Completed capture", self.output.getvalue())

    def test_relative_brush_binary_still_resolves_from_launch_directory(self):
        self.client = worker.Worker("http://localhost", "t" * 32, 7000,
                                    backend="brush", brush=".local/bin/brush_app")
        _, run = self.process()
        training, = [call for call in run.call_args_list if call.args[2] == "training"]
        self.assertEqual(training.args[0][0], os.path.abspath(".local/bin/brush_app"))

    @mock.patch.dict(os.environ, PROCESS_ENV, clear=True)
    def test_run_passes_cwd_to_subprocess(self):
        process = mock.Mock(returncode=0)
        process.poll.return_value = 0
        with mock.patch.object(worker.subprocess, "Popen", return_value=process) as popen, \
                mock.patch.object(worker, "terminate_process_group"):
            self.client.run(["brush"], self.root / "stage.log", "training", threading.Event(), cwd=self.root)
        self.assertEqual(popen.call_args.kwargs["cwd"], self.root)
        self.assertTrue(popen.call_args.kwargs["start_new_session"])
        self.assert_stage_environment(popen)

    @mock.patch.dict(os.environ, PROCESS_ENV, clear=True)
    def test_caffeinate_lasts_through_job_and_is_reaped_on_every_exit(self):
        for error in (None, RuntimeError("stage limit"), RuntimeError("lease lost"), SystemExit(143), KeyboardInterrupt()):
            with self.subTest(error=error):
                process = mock.Mock()
                def stage(*args, **kwargs):
                    process.terminate.assert_not_called()
                    if error:
                        raise error
                    self.stage(*args, **kwargs)
                with mock.patch.object(worker.sys, "platform", "darwin"), \
                        mock.patch.object(worker.subprocess, "Popen", return_value=process) as popen:
                    if isinstance(error, (SystemExit, KeyboardInterrupt)):
                        with self.assertRaises(type(error)):
                            self.process(stage)
                    else:
                        self.process(stage)
                popen.assert_called_once_with(["caffeinate", "-i", "-w", str(os.getpid())],
                                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                              start_new_session=True, env=mock.ANY)
                self.assert_stage_environment(popen)
                process.terminate.assert_called_once_with()
                process.wait.assert_called_once_with(timeout=5)
                self.assertFalse((self.root / "job").exists())

    def test_missing_caffeinate_logs_once_and_jobs_still_complete(self):
        with mock.patch.object(worker.sys, "platform", "darwin"), \
                mock.patch.object(worker.subprocess, "Popen", side_effect=FileNotFoundError):
            self.process()
            self.process()
        self.assertEqual(self.output.getvalue().count("keep-awake unavailable"), 1)
        self.assertEqual(self.output.getvalue().count("Completed capture"), 2)

    def test_non_macos_does_not_start_caffeinate(self):
        with mock.patch.object(worker.subprocess, "Popen") as popen:
            self.process()
        popen.assert_not_called()

    def test_caffeinate_cleanup_escalates_and_reaps(self):
        process = mock.Mock()
        process.wait.side_effect = [subprocess.TimeoutExpired("caffeinate", 5), 0]
        with mock.patch.object(worker.sys, "platform", "darwin"), \
                mock.patch.object(worker.subprocess, "Popen", return_value=process):
            self.process()
        process.kill.assert_called_once_with()
        self.assertEqual(process.wait.call_args_list, [mock.call(timeout=5), mock.call()])

    def test_signal_during_caffeinate_spawn_still_reaps_child(self):
        signals = worker.ExitSignals()
        process = mock.Mock()
        def popen(*args, **kwargs):
            signals.handle(signal.SIGTERM, None)
            return process
        with mock.patch.object(worker, "EXIT_SIGNALS", signals), \
                mock.patch.object(worker.sys, "platform", "darwin"), \
                mock.patch.object(worker.subprocess, "Popen", side_effect=popen), \
                self.assertRaises(SystemExit):
            self.process()
        process.terminate.assert_called_once_with()
        process.wait.assert_called_once_with(timeout=5)


class MockWorkerTests(WorkerTests):
    """Exercise the same lifecycle cases even in sandboxes without listening sockets."""

    def server(self, codes=(200,), slow=False, lose_response=False, failed_code=200):
        server = mock.Mock(uploads=[], statuses=[], upload_heartbeats=0)
        server.ready_heartbeat = threading.Event()
        ready = threading.Event()
        uploading = threading.Event()
        heartbeats_received = threading.Event()

        def request(path, method="GET", payload=None, lease=None, raw=False):
            headers = {"Authorization": "Bearer " + self.client.token, "X-Job-Lease": lease}
            route = "/api/worker/" + path
            if method == "PATCH":
                server.statuses.append((route, headers, payload))
                if ready.is_set():
                    server.ready_heartbeat.set()
                    raise urllib.error.HTTPError(route, 409, "ready", {}, None)
                if payload.get("status") == "failed" and failed_code != 200:
                    raise urllib.error.HTTPError(route, failed_code, "refused", {}, None)
                if uploading.is_set() and payload == {"status": "exporting"}:
                    server.upload_heartbeats += 1
                    if server.upload_heartbeats >= 2:
                        heartbeats_received.set()
                return {}
            if method != "PUT":
                raise AssertionError(f"unexpected request: {method} {path}")
            uploading.set()
            headers["Content-Type"] = "application/octet-stream"
            headers["Content-Length"] = str(os.fstat(payload.fileno()).st_size)
            server.uploads.append((route, headers, payload.read()))
            if lose_response and len(server.uploads) == 1:
                ready.set()
                if not server.ready_heartbeat.wait(30):
                    raise AssertionError("heartbeat did not observe ready")
                raise http.client.RemoteDisconnected("committed response lost")
            if slow:
                heartbeats_received.wait(2)
            uploading.clear()
            code = codes[min(len(server.uploads) - 1, len(codes) - 1)]
            if code != 200:
                raise urllib.error.HTTPError(self.client.base_url + route, code, "error", {}, None)
            return {}

        patch = mock.patch.object(self.client, "request", side_effect=request)
        patch.start()
        self.addCleanup(patch.stop)
        return server

    def test_request_passes_file_to_urllib_with_explicit_content_length(self):
        path = self.root / "result.ply"
        path.write_bytes(ply_bytes())

        def urlopen(request, timeout):
            self.assertEqual(request.full_url, "http://127.0.0.1/api/worker/capture/result")
            self.assertEqual(request.method, "PUT")
            self.assertEqual(request.get_header("Authorization"), "Bearer " + "t" * 32)
            self.assertEqual(request.get_header("X-job-lease"), "lease")
            self.assertEqual(request.get_header("Content-length"), str(len(ply_bytes())))
            self.assertEqual(request.get_header("Content-type"), "application/octet-stream")
            self.assertTrue(hasattr(request.data, "read"))
            self.assertEqual(b"".join(iter(lambda: request.data.read(16), b"")), ply_bytes())
            return io.BytesIO(b"{}")

        with path.open("rb") as source, mock.patch.object(worker, "urlopen", side_effect=urlopen):
            self.assertEqual(self.client.request("capture/result", "PUT", source, "lease"), {})


class PlyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "result.ply"

    def test_valid_binary_ply_with_mixed_scalar_types(self):
        self.path.write_bytes(ply_bytes())
        worker.validate_ply(self.path)
        data = ply_bytes([(1, 2, 3, 255, 0.5)])
        data = data.replace(b"float ", b"float32 ").replace(b"double ", b"float64 ")
        data = data.replace(b"uchar ", b"uint8 ")
        self.path.write_bytes(data)
        worker.validate_ply(self.path)

    def test_rejects_truncation_extra_bytes_ascii_and_bad_headers(self):
        data = ply_bytes()
        invalid = [
            (data[:-1], "file size"),
            (data + b"extra", "file size"),
            (data.replace(b"binary_little_endian", b"ascii"), "format"),
            (data.replace(b"binary_little_endian", b"binary_big_endian"), "format"),
            (ply_bytes([]), "N > 0"),
            (data.replace(b"vertex 2", b"vertex -1"), "N > 0"),
            (data.replace(b"vertex 2", b"vertex nope"), "integer"),
            (data.replace(b"property float x", b"property float a"), "x, y and z"),
            (data.replace(b"property float x", b"property list uchar float x"), "scalar types"),
            (data.replace(b"property uchar red", b"property unknown red"), "scalar types"),
            (data.replace(b"end_header\n", b""), "header"),
        ]
        for content, message in invalid:
            with self.subTest(message=message, content=content[:60]):
                self.path.write_bytes(content)
                with self.assertRaisesRegex(RuntimeError, message):
                    worker.validate_ply(self.path)

    def test_allows_nonfinite_non_position_properties(self):
        for value in (float("-inf"), float("inf"), float("nan")):
            self.path.write_bytes(ply_bytes([(1, 2, 3, 255, value)]))
            worker.validate_ply(self.path)

    def test_rejects_nonfinite_floats_in_first_middle_and_last_samples(self):
        for index, field, value in ((0, 0, float("nan")), (500, 1, float("inf")),
                                    (1000, 2, float("-inf"))):
            with self.subTest(index=index, field=field):
                vertices = [[1, 2, 3, 255, 0.5] for _ in range(1001)]
                vertices[index][field] = value
                self.path.write_bytes(ply_bytes(vertices))
                with self.assertRaisesRegex(RuntimeError, f"non-finite float value at vertex {index}"):
                    worker.validate_ply(self.path)


class ExitSignalsTests(unittest.TestCase):
    def setUp(self):
        self.signals = worker.ExitSignals()

    def test_signals_raise_immediately_outside_a_stage(self):
        with self.assertRaises(SystemExit) as raised:
            self.signals.handle(signal.SIGTERM, None)
        self.assertEqual(raised.exception.code, 128 + signal.SIGTERM)
        with self.assertRaises(KeyboardInterrupt):
            self.signals.handle(signal.SIGINT, None)

    def test_stage_defers_first_signal_to_sleep(self):
        with self.assertRaises(SystemExit) as raised:
            with self.signals.deferred():
                self.signals.handle(signal.SIGHUP, None)
                self.signals.handle(signal.SIGTERM, None)
                self.signals.sleep(0)
                self.fail("sleep must raise the pending signal")
        self.assertEqual(raised.exception.code, 128 + signal.SIGHUP)
        self.assertIsNone(self.signals.pending)
        self.assertFalse(self.signals.interruptible)

    def test_signal_during_sleep_raises_and_later_ones_wait_for_cleanup(self):
        def sleep(seconds):
            self.signals.handle(signal.SIGTERM, None)

        with mock.patch.object(worker.time, "sleep", side_effect=sleep), \
                self.assertRaises(SystemExit) as raised:
            with self.signals.deferred():
                try:
                    self.signals.sleep(1)
                finally:
                    self.assertFalse(self.signals.interruptible)
                    self.signals.handle(signal.SIGHUP, None)  # Deferred during cleanup.
        self.assertEqual(raised.exception.code, 128 + signal.SIGTERM)
        self.assertIsNone(self.signals.pending)

    def test_pending_signal_wins_over_stage_errors_after_cleanup(self):
        with self.assertRaises(SystemExit) as raised:
            with self.signals.deferred():
                self.signals.handle(signal.SIGTERM, None)
                raise RuntimeError("The processing lease was lost.")
        self.assertIsInstance(raised.exception.__context__, RuntimeError)
        with self.assertRaises(KeyboardInterrupt):
            with self.signals.deferred():
                self.signals.handle(signal.SIGINT, None)

    def test_other_threads_do_not_defer_main_thread_signals(self):
        def stage():
            with self.signals.deferred():
                self.signals.sleep(0)
                results.append(self.signals.depth)

        results = []
        thread = threading.Thread(target=stage)
        thread.start()
        thread.join(30)
        self.assertEqual(results, [0])
        with self.assertRaises(SystemExit):
            self.signals.handle(signal.SIGTERM, None)

    def test_install_keeps_an_ignored_sigint(self):
        saved = {signum: signal.getsignal(signum)
                 for signum in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT)}
        try:
            for previous, expected in ((signal.SIG_IGN, signal.SIG_IGN),
                                       (signal.default_int_handler, self.signals.handle)):
                signal.signal(signal.SIGINT, previous)
                self.signals.install()
                self.assertEqual(signal.getsignal(signal.SIGTERM), self.signals.handle)
                self.assertEqual(signal.getsignal(signal.SIGHUP), self.signals.handle)
                self.assertEqual(signal.getsignal(signal.SIGINT), expected)
        finally:
            for signum, handler in saved.items():
                signal.signal(signum, handler)


@unittest.skipUnless(hasattr(os, "killpg"), "requires POSIX process groups")
class ProcessGroupTests(unittest.TestCase):
    def assert_stopped(self, pid, detail=None):
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return
            except PermissionError:
                if sys.platform == "darwin":
                    return
                raise
            # Linux may retain an orphan zombie until init reaps it.
            stat = Path(f"/proc/{pid}/stat")
            try:
                if stat.read_text().rsplit(")", 1)[1].split()[0] == "Z":
                    return
            except FileNotFoundError:
                pass
            if sys.platform == "darwin":
                try:
                    state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)],
                                           capture_output=True, text=True, check=False)
                except OSError:
                    pass  # Sandboxes may prohibit ps; keep polling kill instead.
                else:
                    if state.stdout.strip().startswith("Z"):
                        return
            time.sleep(0.02)
        self.fail(f"process {pid} survived group termination" + (f"; {detail}" if detail else ""))

    def test_abort_and_timeout_kill_child_and_grandchild(self):
        for abort in (True, False):
            with self.subTest(abort=abort), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                marker = root / "pids"
                lost = threading.Event()
                client = worker.Worker("http://127.0.0.1", "t" * 32, 7000)
                # The grandchild ignores TERM, exercising the KILL fallback even
                # after the direct child has already exited on TERM.
                grandchild = (
                    "import os, signal, sys, time; "
                    "signal.signal(signal.SIGTERM, signal.SIG_IGN); "
                    "open(sys.argv[1], 'w').write(str(os.getppid()) + ' ' + str(os.getpid())); "
                    "time.sleep(60)"
                )
                parent = (
                    "import subprocess, sys, time; "
                    f"subprocess.Popen([sys.executable, '-c', {grandchild!r}, sys.argv[1]]); "
                    "time.sleep(60)"
                )
                errors = []
                clock = mock.Mock(wraps=time)
                clock.skew = 0
                clock.monotonic.side_effect = lambda: time.monotonic() + clock.skew

                def run():
                    try:
                        client.run([sys.executable, "-c", parent, str(marker)], root / "stage.log",
                                   "training", lost, timeout=3600,
                                   poll_interval=0.01, terminate_timeout=0.15)
                    except Exception as exc:
                        errors.append(exc)

                thread = threading.Thread(target=run, daemon=True)
                clock_patch = mock.patch.object(worker, "time", clock)
                clock_patch.start()
                thread.start()
                try:
                    deadline = time.monotonic() + 30
                    pids = []
                    while time.monotonic() < deadline:
                        if marker.exists():
                            pids = [int(value) for value in marker.read_text().split()]
                            if len(pids) == 2:
                                break
                        time.sleep(0.01)
                    self.assertTrue(marker.exists(), "grandchild failed to start")
                    self.assertEqual(len(pids), 2)
                    try:
                        pgid = os.getpgid(pids[1])
                    except ProcessLookupError:
                        self.fail("grandchild died before the startup handshake")
                    self.assertEqual(pgid, pids[0])
                    if abort:
                        lost.set()
                    else:
                        clock.skew = 7200
                    thread.join(30)
                    self.assertFalse(thread.is_alive())
                    self.assertEqual(len(errors), 1)
                    self.assertIsInstance(errors[0], RuntimeError)
                    self.assertIn("lease was lost" if abort else "stage limit", str(errors[0]))
                    for pid in pids:
                        self.assert_stopped(pid)
                finally:
                    lost.set()
                    if marker.exists():
                        values = marker.read_text().split()
                        if values:
                            try:
                                os.killpg(int(values[0]), signal.SIGKILL)
                            except ProcessLookupError:
                                pass
                    thread.join(30)
                    clock_patch.stop()

    # Worker scripts register this so a hung worker's stacks reach the failure.
    script_prelude = f"""
import faulthandler, os, runpy, signal, subprocess, sys, threading, traceback
from pathlib import Path
from unittest import mock
faulthandler.register(signal.SIGUSR1, all_threads=True)
sys.path.insert(0, {str(Path(worker.__file__).parent)!r})
"""

    def run_worker_script(self, script, marker, sig=None):
        """Runs a worker script that must exit with 128 + sig after its stage
        child wrote `marker`, then checks the stage's group was terminated."""
        process = subprocess.Popen([sys.executable, "-c", self.script_prelude + script],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        pid = None
        try:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                fields = marker.read_text().split() if marker.exists() else []
                if fields:
                    pid = int(fields[0])
                    break
                if process.poll() is not None:
                    self.fail(f"worker exited before handshake: {process.communicate()}")
                time.sleep(0.01)
            self.assertIsNotNone(pid, "stage failed to start")
            if sig is not None:
                process.send_signal(sig)
            try:
                output = process.communicate(timeout=30)
            except subprocess.TimeoutExpired:
                process.send_signal(signal.SIGUSR1)
                time.sleep(1)
                process.kill()
                output = process.communicate(timeout=30)
                self.fail(f"worker did not exit; stacks: {output[1].decode(errors='replace')}")
            self.assertEqual(process.returncode, 128 + (sig or signal.SIGHUP), output)
            self.assert_stopped(pid, output)
            return marker.read_text().split()
        finally:
            if process.poll() is None:
                process.kill()
                process.communicate(timeout=30)
            if pid is not None:
                try:
                    os.killpg(pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass

    def test_main_signals_unwind_and_terminate_stage_groups(self):
        for sig in (signal.SIGTERM, signal.SIGHUP):
            with self.subTest(signal=sig), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                marker = root / "pid"
                # The child reports how many signals it starts with blocked.
                child = (
                    "import os, signal, sys, time; "
                    "blocked = len(signal.pthread_sigmask(signal.SIG_BLOCK, [])); "
                    "open(sys.argv[1], 'w').write(f'{os.getpid()} {blocked}'); time.sleep(60)"
                )
                script = f"""
def claim(*args, **kwargs):
    # Use the namespace runpy is executing: it installed the signal handlers.
    sys.modules['__main__'].Worker('http://localhost', 't' * 32, 7000).run(
        [sys.executable, '-c', {child!r}, {str(marker)!r}],
        Path({str(root / 'stage.log')!r}), 'training', threading.Event(),
        poll_interval=0.01, terminate_timeout=0.1)
    raise AssertionError('stage must be interrupted')

sys.argv = [{worker.__file__!r}, '--once', '--recovery-dir', {str(root / 'recovered')!r}]
with mock.patch.dict(os.environ, {{'WORKER_TOKEN': 't' * 32, 'SPATIAL_GATEWAY_HEADERS': '{{}}'}}), \\
        mock.patch('shutil.which', return_value='/test/binary'), \\
        mock.patch('urllib.request.build_opener', return_value=mock.Mock(open=claim)):
    try:
        runpy.run_path({worker.__file__!r}, run_name='__main__')
    except BaseException:
        traceback.print_exc()  # Shows where the signal interrupted the worker.
        raise
"""
                fields = self.run_worker_script(script, marker, sig)
                self.assertEqual(fields[1], "0", "stage child must start with no blocked signals")

    def test_a_signal_mid_job_removes_the_job_directory(self):
        """S18b (F9): SIGTERM during a stage of a claimed job leaves nothing of the capture on disk."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            marker, jobs, record = root / "pid", root / "tmp", root / "job-dir"
            jobs.mkdir()
            child = "import os, sys, time; open(sys.argv[1], 'w').write(str(os.getpid())); time.sleep(60)"
            script = f"""
import io, json, tempfile
tempfile.tempdir = {str(jobs)!r}

def respond(request, timeout):
    if request.full_url.endswith('/claim'):
        main = sys.modules['__main__']
        real_run = main.Worker.run

        def run(self, command, log_path, stage, lease_lost, **kwargs):
            (log_path.parent / 'photos/frame_00000.jpg').write_bytes(b'photo with EXIF')
            Path({str(record)!r}).write_text(str(log_path.parent))
            real_run(self, [sys.executable, '-c', {child!r}, {str(marker)!r}], log_path, stage, lease_lost,
                     poll_interval=0.01, terminate_timeout=0.1)
            raise AssertionError('stage must be interrupted')

        main.Worker.run = run
        images = [{{'id': 'photo', 'mime': 'image/jpeg'}}]
        return io.BytesIO(json.dumps({{'job': {{'id': 'capture', 'lease': 'lease', 'images': images}}}}).encode())
    return io.BytesIO(b'{{}}')  # status replies, and the photo's bytes

sys.argv = [{worker.__file__!r}, '--once']
with mock.patch.dict(os.environ, {{'WORKER_TOKEN': 't' * 32, 'SPATIAL_GATEWAY_HEADERS': '{{}}'}}), \\
        mock.patch('shutil.which', return_value='/test/binary'), \\
        mock.patch('urllib.request.build_opener', return_value=mock.Mock(open=respond)):
    runpy.run_path({worker.__file__!r}, run_name='__main__')
"""
            self.run_worker_script(script, marker, signal.SIGTERM)
            job_dir = Path(record.read_text())
            self.assertEqual(job_dir.parent, jobs.resolve())
            self.assertTrue(job_dir.name.startswith("spatial-capture-"), job_dir)
            self.assertFalse(job_dir.exists())
            self.assertEqual(list(jobs.iterdir()), [])

    def test_job_signal_reaps_caffeinate_outside_stage_group(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            marker, awake = root / "stage-pid", root / "awake-pid"
            child = ("import os, sys, time; "
                     "open(sys.argv[1], 'w').write(str(os.getpid())); time.sleep(60)")
            script = f"""
import worker, time
worker.EXIT_SIGNALS.install()
real_popen = subprocess.Popen

def popen(command, **kwargs):
    if command[0] == 'caffeinate':
        process = real_popen([sys.executable, '-c', {child!r}, {str(awake)!r}], **kwargs)
        deadline = time.monotonic() + 10
        while not Path({str(awake)!r}).exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        return process
    return real_popen(command, **kwargs)

class Client(worker.Worker):
    def _process(self, job):
        self.run([sys.executable, '-c', {child!r}, {str(marker)!r}],
                 Path({str(root / 'stage.log')!r}), 'training', threading.Event(),
                 poll_interval=0.01, terminate_timeout=0.1)

with mock.patch.object(worker.sys, 'platform', 'darwin'), \\
        mock.patch.object(worker.subprocess, 'Popen', side_effect=popen):
    Client('http://localhost', 't' * 32, 7000).process({{}})
"""
            try:
                self.run_worker_script(script, marker, signal.SIGTERM)
                self.assertTrue(awake.exists(), "fake caffeinate did not start")
                self.assert_stopped(int(awake.read_text()))
            finally:
                if awake.exists():
                    try:
                        os.kill(int(awake.read_text()), signal.SIGKILL)
                    except (ProcessLookupError, PermissionError):
                        pass

    def test_signal_inside_popen_or_poll_still_terminates_stage_group(self):
        # Deterministically replays two races seen under load: a signal handled
        # inside Popen after fork (child orphaned), and one handled right after
        # Popen.poll() takes its waitpid lock (lock leaked, final wait() hangs).
        for mode in ("popen", "poll"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                marker = root / "pid"
                script = f"""
import worker
worker.EXIT_SIGNALS.install()

class SignalingLock:
    def __init__(self, lock):
        self.lock, self.fired = lock, False
    def acquire(self, blocking=True, timeout=-1):
        acquired = self.lock.acquire(blocking, timeout)
        if acquired and not blocking and not self.fired:
            self.fired = True
            signal.raise_signal(signal.SIGHUP)  # Handled before poll's try.
        return acquired
    def release(self):
        self.lock.release()
    def __enter__(self):
        return self.acquire()
    def __exit__(self, *exc):
        self.release()

class Popen(subprocess.Popen):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        Path({str(marker)!r}).write_text(str(self.pid))
        if {mode!r} == 'popen':
            signal.raise_signal(signal.SIGHUP)  # Child exists; Popen has not returned.
        else:
            self._waitpid_lock = SignalingLock(self._waitpid_lock)

subprocess.Popen = Popen
try:
    worker.Worker('http://localhost', 't' * 32, 7000).run(
        [sys.executable, '-c', 'import time; time.sleep(60)'],
        Path({str(root / 'stage.log')!r}), 'training', threading.Event(),
        poll_interval=0.01, terminate_timeout=0.1)
except BaseException:
    traceback.print_exc()
    raise
raise AssertionError('stage must be interrupted')
"""
                self.run_worker_script(script, marker)

    def test_macos_permission_error_is_harmless_while_leader_exits(self):
        for exit_code in (0, None):
            with self.subTest(exit_code=exit_code):
                process = mock.Mock(pid=1234)
                process.poll.return_value = exit_code
                def killpg(pid, sig):
                    self.assertTrue(process.poll.called, "poll must reap before killpg")
                    raise PermissionError()
                with mock.patch.object(worker.os, "killpg", side_effect=killpg):
                    worker.terminate_process_group(process, timeout=0)
                process.wait.assert_called_once_with()

    def test_permission_error_keeps_polling_until_leader_is_reaped(self):
        process = mock.Mock(pid=1234)
        process.poll.side_effect = [None, None, None, None, None, 0]
        with mock.patch.object(worker.os, "killpg", side_effect=PermissionError()) as killpg, \
                mock.patch.object(worker.time, "sleep"):
            worker.terminate_process_group(process, timeout=30)
        self.assertEqual(killpg.call_args_list,
                         [mock.call(1234, signal.SIGTERM), mock.call(1234, 0), mock.call(1234, 0)])
        process.wait.assert_called_once_with()

    def test_group_already_gone_is_harmless(self):
        process = mock.Mock(pid=1234)
        with mock.patch.object(worker.os, "killpg", side_effect=ProcessLookupError):
            worker.terminate_process_group(process, timeout=0)
        process.wait.assert_called_once_with()


class VideoJobTests(unittest.TestCase):
    """S10 (ADR-0009): a video job extracts frames as a stage, then runs the photo pipeline unchanged."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.client = worker.Worker("http://localhost", "t" * 32, 7000, backend="brush",
                                    ffmpeg="/opt/ff/ffmpeg", ffprobe="/opt/ff/ffprobe")
        self.job = {"id": "capture", "lease": "lease", "images": [], "source_kind": "video",
                    "video": {"bytes": 4, "mime": "video/quicktime"}}
        self.patches = []
        self.stages = []
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.output = self.stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self.stack.enter_context(mock.patch.object(worker.sys, "platform", "linux"))
        self.stack.enter_context(mock.patch.object(worker.tempfile, "mkdtemp", side_effect=self.mkdtemp))

    def mkdtemp(self, **kwargs):
        job = self.root / "job"
        job.mkdir()
        return str(job)

    def urlopen(self, request, timeout):
        if request.method == "PATCH":
            self.patches.append(json.loads(request.data))
        if request.method == "GET" and "/images/" in request.full_url:
            raise AssertionError("a video job has no photos to download")
        return io.BytesIO(b"{}")

    def download(self, path, destination, lease, expected=None):
        self.downloaded = (path, destination, lease, expected)
        destination.write_bytes(b"\0\0\0\x20")

    def stage(self, frames=10, registered=8, extraction_error=None):
        def run(command, log_path, stage, lost, **kwargs):
            root = log_path.parent
            self.stages.append((stage, Path(command[1]).name, kwargs))
            if Path(command[1]).name == "video_frames.py":
                self.assertEqual(stage, "aligning")
                self.assertEqual(command[command.index("--ffmpeg") + 1], "/opt/ff/ffmpeg")
                self.assertEqual(command[command.index("--ffprobe") + 1], "/opt/ff/ffprobe")
                self.assertTrue((root / "source.mov").exists())
                report = Path(command[command.index("--report") + 1])
                if extraction_error:
                    report.write_text(json.dumps({"error": extraction_error}))
                    raise RuntimeError("Aligning failed. Try sharper photos with more overlap and a still subject.")
                photos = Path(command[3])
                for index in range(frames):
                    (photos / f"frame_{index:05d}.jpg").write_bytes(b"jpg")
                report.write_text(json.dumps({"selected": frames}))
            elif stage == "aligning":
                self.assertFalse((root / "source.mov").exists(), "the video is gone once frames are extracted")
                self.assertEqual(len(list((root / "photos").iterdir())), frames)
                (root / "dataset").mkdir()
                (root / "dataset/alignment.json").write_text(json.dumps({"registered": registered}))
                (root / "dataset/transforms.json").write_text(json.dumps({"frames": [{}] * registered}))
            elif stage == "training" and self.client.backend == "nerfstudio":
                (root / "outputs").mkdir()
                (root / "outputs/config.yml").write_text("checkpoint")
            else:
                (root / "export").mkdir(exist_ok=True)
                (root / "export/result.ply").write_bytes(ply_bytes())
        return run

    def process(self, which=lambda name: f"/found/{name}", **stage):
        with mock.patch.object(worker, "urlopen", side_effect=self.urlopen), \
                mock.patch.object(worker.shutil, "which", side_effect=which), \
                mock.patch.object(self.client, "download", side_effect=self.download) as download, \
                mock.patch.object(self.client, "run", side_effect=self.stage(**stage)) as run:
            self.client.process(self.job)
        return download, run

    def test_frames_are_extracted_as_a_stage_and_the_ratio_uses_the_frame_count(self):
        download, _ = self.process(frames=10, registered=8)
        self.assertEqual(self.downloaded[0], "capture/video")
        self.assertEqual(self.downloaded[2:], ("lease", 4))
        self.assertEqual([(stage, name) for stage, name, _ in self.stages],
                         [("aligning", "video_frames.py"), ("aligning", "mac_pipeline.py"), ("training", "undistorted")])
        self.assertEqual(self.stages[0][2].get("timeout"), 3600)
        training = [body for body in self.patches if body["status"] == "training"]
        self.assertEqual(training, [{"status": "training", "error": None,
                                     "metrics": {"alignment_ratio": 0.8, "extracted_frame_count": 10}}])
        self.assertIn("Completed capture", self.output.getvalue())
        self.assertFalse((self.root / "job").exists())

    def test_missing_ffmpeg_fails_only_the_video_job_with_a_clear_message(self):
        download, run = self.process(which=lambda name: None if "/ff/" in name else name)
        download.assert_not_called()
        run.assert_not_called()
        failed = self.patches[-1]
        self.assertEqual(failed["status"], "failed")
        self.assertIn("ffmpeg and ffprobe are not installed on the GPU worker", failed["error"])

    def test_extraction_errors_reach_the_owner(self):
        self.process(extraction_error="This video is longer than ten minutes. Trim it.")
        self.assertEqual(self.patches[-1], {"status": "failed", "error": "This video is longer than ten minutes. Trim it."})
        self.assertEqual(len(self.stages), 1)

    def test_nerfstudio_threshold_counts_extracted_frames(self):
        self.client.backend = "nerfstudio"
        self.process(frames=20, registered=11)  # 11 < 60% of 20
        self.assertEqual(self.patches[-1]["status"], "failed")
        self.assertIn("Too few photos could be aligned", self.patches[-1]["error"])
        self.assertEqual(self.patches[-1]["metrics"], {"extracted_frame_count": 20})

    def test_download_streams_to_a_file_and_checks_the_size(self):
        body = b"v" * (3 * 1024 * 1024 + 5)
        seen = []
        def urlopen(request, timeout):
            seen.append(request)
            return io.BytesIO(body)
        destination = self.root / "video.mp4"
        with mock.patch.object(worker, "urlopen", side_effect=urlopen), \
                mock.patch.dict(os.environ, {"SPATIAL_GATEWAY_HEADERS": "{}"}):
            self.client.download("capture/video", destination, "lease", len(body))
            self.assertEqual(destination.read_bytes(), body)
            with self.assertRaisesRegex(RuntimeError, "incomplete"):
                self.client.download("capture/video", destination, "lease", len(body) + 1)
        self.assertEqual(seen[0].full_url, "http://localhost/api/worker/capture/video")
        self.assertEqual(seen[0].get_header("X-job-lease"), "lease")
        self.assertEqual(seen[0].get_header("Authorization"), "Bearer " + "t" * 32)

    def test_startup_only_warns_when_ffmpeg_is_missing(self):
        with mock.patch.object(worker.importlib.util, "find_spec", return_value=object()), \
                mock.patch.object(worker.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "", "")), \
                mock.patch.object(sys, "argv", [worker.__file__, "--backend", "brush", "--once", "--recovery-dir", str(self.root)]), \
                mock.patch.dict(os.environ, {"WORKER_TOKEN": "t" * 32, "SPATIAL_GATEWAY_HEADERS": "{}"}), \
                mock.patch.object(worker.signal, "signal"), \
                mock.patch.object(worker.shutil, "which", side_effect=lambda name: None if name.startswith("ff") else "/fake/brush"), \
                mock.patch.object(worker.urllib.request, "build_opener",
                                  return_value=mock.Mock(open=mock.Mock(return_value=io.BytesIO(b'{"job": null}')))):
            runpy.run_path(worker.__file__, run_name="__main__")
        self.assertIn("Warning: ffmpeg and ffprobe not found; video captures will fail", self.output.getvalue())
        self.assertIn("No queued captures.", self.output.getvalue())


class PreviewTests(unittest.TestCase):
    """S11 (ADR-0008): an optional, best-effort `previewing` stage before the full Brush pipeline."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.client = worker.Worker("http://localhost", "t" * 32, 7000, backend="brush",
                                    retry_delays=(0.01,) * 4, preview="fast", preview_frames=12,
                                    recovery_dir=self.root / "recovered")
        self.job = {"id": "capture", "lease": "lease", "status": "previewing", "source_kind": "photos",
                    "images": [{"id": index, "name": f"{index}.jpg", "mime": "image/jpeg"} for index in range(30)]}
        self.patches, self.puts, self.stages, self.preview_commands = [], [], [], []
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.output = self.stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self.stack.enter_context(mock.patch.object(worker.sys, "platform", "linux"))
        self.stack.enter_context(mock.patch.object(worker.tempfile, "mkdtemp", side_effect=self.mkdtemp))
        self.stack.enter_context(mock.patch.object(worker, "load_spz", return_value=mock.Mock(convert=self.convert)))
        self.stack.enter_context(mock.patch.dict(os.environ, {"SPATIAL_GATEWAY_HEADERS": "{}"}))

    def mkdtemp(self, **kwargs):
        job = self.root / "job"
        job.mkdir()
        return str(job)

    @staticmethod
    def convert(ply, spz):
        Path(spz).write_bytes(b"spz:" + Path(ply).name.encode())
        return {"ply_bytes": 1, "spz_bytes": 9, "points": 2, "sh_degree": 0, "seconds": 0}

    def urlopen(self, request, timeout):
        if request.method == "PATCH":
            self.patches.append(json.loads(request.data))
        if request.method == "PUT":
            self.puts.append((request.full_url.rsplit("/", 1)[1], request.data.read()))
            if request.full_url.endswith("/preview.spz"):
                code = self.preview_put_codes.pop(0) if len(self.preview_put_codes) > 1 else self.preview_put_codes[0]
                if code != 200:
                    raise urllib.error.HTTPError(request.full_url, code, "rejected", {}, io.BytesIO())
        return io.BytesIO(b"{}")

    def stage(self, fail_preview=None, fail_export=False):
        def run(command, log_path, stage, lost, **kwargs):
            base = log_path.parent
            self.stages.append((stage, Path(command[1]).name, base.name, kwargs))
            if stage == "previewing":
                if fail_preview == "lease":
                    lost.set()
                    raise RuntimeError("The server connection or processing lease was lost.")
                if fail_preview == "align":
                    raise RuntimeError("Previewing failed. Try sharper photos with more overlap and a still subject.")
                # Recorded, not asserted here: make_preview would swallow an AssertionError as a skipped preview.
                self.preview_commands.append(list(command))
                if Path(command[1]).name == "mac_pipeline.py":
                    self.preview_frames = sorted(path.name for path in Path(command[2]).iterdir())
                else:
                    (base / "export/preview.ply").write_bytes(ply_bytes())
            elif stage == "aligning":
                self.assertFalse((base / "preview").exists(), "the preview's files are gone before alignment")
                self.assertEqual(len(list((base / "photos").iterdir())), 30)
                (base / "dataset").mkdir()
                (base / "dataset/alignment.json").write_text(json.dumps({"registered": 27}))
            elif stage == "exporting":
                self.assertEqual(Path(command[1]).name, "research_export.py")
                self.assertEqual(Path(command[2]), base / "dataset")
                self.export_input = json.loads(Path(command[3]).read_text())
                self.assertEqual(Path(command[4]), base / "export/result.ply")
                if fail_export:
                    raise RuntimeError("export failed")
                Path(command[5]).write_bytes(b"test ZIP")
            else:
                (base / "export/result.ply").write_bytes(ply_bytes())
        return run

    def process(self, preview_put_code=200, **stage):
        self.preview_put_codes = list(preview_put_code) if isinstance(preview_put_code, list) else [preview_put_code]
        with mock.patch.object(worker, "urlopen", side_effect=self.urlopen), \
                mock.patch.object(self.client, "run", side_effect=self.stage(**stage)):
            self.client.process(self.job)

    def test_preview_runs_on_evenly_spaced_small_frames_then_the_full_pipeline(self):
        self.process()
        self.assertEqual([(stage, name, base) for stage, name, base, _ in self.stages],
                         [("previewing", "mac_pipeline.py", "preview"), ("previewing", "undistorted", "preview"),
                          ("aligning", "mac_pipeline.py", "job"), ("training", "undistorted", "job")])
        align, train = self.preview_commands
        self.assertEqual(align[align.index("--max-resolution") + 1], "768")
        self.assertEqual(train[train.index("--max-resolution") + 1], "512")
        self.assertEqual(train[train.index("--sh-degree") + 1], "0")
        self.assertEqual([kwargs.get("timeout") for stage, _, _, kwargs in self.stages if stage == "previewing"],
                         [worker.PREVIEW_STAGE_TIMEOUT] * 2)
        self.assertEqual(len(self.preview_frames), 12)
        self.assertEqual((self.preview_frames[0], self.preview_frames[-1]), ("frame_00000.jpg", "frame_00029.jpg"))
        self.assertEqual([name for name, _ in self.puts], ["preview.spz", "result.spz", "result"])
        self.assertEqual(self.puts[0][1], b"spz:preview.ply")
        statuses = [body["status"] for body in self.patches]
        self.assertEqual(statuses[statuses.index("aligning"):], ["aligning", "training", "exporting"])
        self.assertNotIn("previewing", statuses[statuses.index("aligning"):])
        self.assertIn("preview uploaded", self.output.getvalue())
        self.assertIn("Completed capture", self.output.getvalue())

    def test_a_failed_preview_is_skipped_and_the_full_scene_still_builds(self):
        for case in ({"fail_preview": "align"}, {"preview_put_code": 404}):
            with self.subTest(**case):
                self.patches.clear(), self.puts.clear(), self.stages.clear()
                self.output.seek(0), self.output.truncate()
                shutil.rmtree(self.root / "job", ignore_errors=True)
                self.process(**case)
                self.assertIn("preview skipped", self.output.getvalue())
                self.assertEqual([body["status"] for body in self.patches if body["status"] != "previewing"][:3],
                                 ["aligning", "training", "exporting"])
                self.assertEqual([name for name, _ in self.puts][-2:], ["result.spz", "result"])
                self.assertIn("Completed capture", self.output.getvalue())

    def test_a_lost_lease_during_the_preview_fails_the_attempt(self):
        self.process(fail_preview="lease")
        self.assertNotIn("aligning", [body["status"] for body in self.patches])
        self.assertEqual(self.patches[-1]["status"], "failed")
        self.assertEqual(self.puts, [])
        self.assertFalse((self.root / "job").exists())

    def test_a_preview_rejected_with_409_is_a_lost_lease(self):
        self.process(preview_put_code=409)
        self.assertEqual(self.patches[-1]["status"], "failed")
        self.assertEqual([name for name, _ in self.puts], ["preview.spz"])
        self.assertEqual([stage for stage, *_ in self.stages], ["previewing", "previewing"])
        self.assertNotIn("aligning", [body["status"] for body in self.patches])

    def test_jobs_without_a_previewing_status_skip_the_preview(self):
        del self.job["status"]  # a server that predates S11
        self.process()
        self.assertEqual([stage for stage, *_ in self.stages], ["aligning", "training"])
        self.assertNotIn("aligning", [body["status"] for body in self.patches])  # already aligning

    def test_frame_selection_keeps_all_frames_when_there_are_few(self):
        photos = self.root / "photos"
        photos.mkdir()
        for index in range(10):
            (photos / f"frame_{index:05d}.jpg").write_bytes(b"jpg")
        self.assertEqual(worker.Worker.select_preview_frames(photos, self.root / "few", 24), 10)
        self.assertEqual(worker.Worker.select_preview_frames(photos, self.root / "some", 4), 4)
        self.assertEqual(sorted(path.name for path in (self.root / "some").iterdir()),
                         ["frame_00000.jpg", "frame_00003.jpg", "frame_00006.jpg", "frame_00009.jpg"])
        self.assertTrue((self.root / "some/frame_00003.jpg").is_symlink())

    def test_claim_asks_for_a_preview_only_when_enabled_and_advertises_mac_export(self):
        bodies = []
        def urlopen(request, timeout):
            bodies.append(json.loads(request.data))
            return io.BytesIO(b'{"job": null}')
        with mock.patch.object(worker, "urlopen", side_effect=urlopen), \
                mock.patch.object(worker.importlib.metadata, "version", return_value="3.13.0"):
            self.client.serve(once=True)
            self.client.preview = "off"
            self.client.serve(once=True)
            self.client.backend = "nerfstudio"
            self.client.serve(once=True)
        self.assertEqual(bodies, [{"preview": True, "research_export": True}, {"research_export": True}, {}])

    def test_unverified_pycolmap_or_missing_exporter_only_claims_ordinary_jobs(self):
        self.client.preview = "off"
        with mock.patch.object(self.client, "request", return_value={"job": None}) as claim:
            for version in ("3.12.0", "3.13.0rc1", "3.14.0", ""):
                with mock.patch.object(worker.importlib.metadata, "version", return_value=version):
                    self.client.serve(once=True)
                    claim.assert_called_with("claim", "POST", {})
            with mock.patch.object(worker.importlib.metadata, "version", side_effect=ValueError("no metadata")):
                self.client.serve(once=True)
                claim.assert_called_with("claim", "POST", {})
            with mock.patch.object(worker.importlib.metadata, "version", return_value="3.13.0"), \
                    mock.patch.object(worker, "RESEARCH_EXPORTER", self.root / "missing.py"):
                self.client.serve(once=True)
                claim.assert_called_with("claim", "POST", {})

    def test_requested_export_follows_full_training_before_publish_and_excludes_free_text(self):
        self.job["research_export"] = True
        self.process()
        self.assertEqual([name for name, _ in self.puts], ["preview.spz", "result.spz", "research.zip", "result"])
        self.assertEqual(self.puts[-2][1], b"test ZIP")
        self.assertEqual(self.export_input, {
            "capture_id": "capture", "iterations": 7000, "max_resolution": 1200, "max_splats": 300000,
            "images": [{"id": i, "mime": "image/jpeg"} for i in range(30)],
        })
        self.assertFalse((self.root / "job").exists())

    def test_requested_export_failure_never_publishes_a_partial_result(self):
        self.job["research_export"] = True
        self.process(fail_export=True)
        self.assertNotIn("result", [name for name, _ in self.puts])
        self.assertEqual(self.patches[-1]["status"], "failed")
        self.assertIn("COLMAP", self.patches[-1]["error"])
        self.assertFalse((self.root / "job").exists())

    def test_misrouted_video_export_is_rejected_before_download(self):
        self.job.update(research_export=True, source_kind="video")
        with mock.patch.object(self.client, "extract_frames") as extract:
            self.process()
            extract.assert_not_called()
        self.assertEqual(self.patches[-1]["status"], "failed")
        self.assertIn("photos", self.patches[-1]["error"])
        self.assertFalse(self.puts)

    def test_a_preview_put_is_retried_twice_while_still_previewing_then_skipped(self):
        self.process(preview_put_code=503)
        self.assertEqual([name for name, _ in self.puts], ["preview.spz"] * 3 + ["result.spz", "result"])
        statuses = [body["status"] for body in self.patches]
        self.assertEqual(statuses[:statuses.index("aligning")].count("previewing"), 3)  # one probe per failed PUT
        self.assertIn("preview skipped", self.output.getvalue())

    def test_a_retried_preview_put_can_succeed(self):
        self.process(preview_put_code=[503, 200])
        self.assertEqual([name for name, _ in self.puts], ["preview.spz", "preview.spz", "result.spz", "result"])
        self.assertIn("preview uploaded", self.output.getvalue())

    def test_bad_preview_output_is_skipped_without_an_upload(self):
        cases = {
            "conversion raises a ValueError": mock.patch.object(worker, "load_spz", return_value=mock.Mock(
                convert=mock.Mock(side_effect=ValueError("not a splat")))),
            "SPZ over the size cap": mock.patch.object(worker, "load_spz", return_value=mock.Mock(
                convert=lambda ply, spz: {**self.convert(ply, spz), "spz_bytes": worker.MAX_SPZ_BYTES + 1})),
            "PLY fails validation": mock.patch.object(worker, "validate_ply", side_effect=[RuntimeError("bad PLY"), None]),
        }
        for name, patch in cases.items():
            with self.subTest(name), patch:
                self.patches.clear(), self.puts.clear(), self.stages.clear()
                self.output.seek(0), self.output.truncate()
                shutil.rmtree(self.root / "job", ignore_errors=True)
                self.process()
                self.assertIn("preview skipped", self.output.getvalue())
                self.assertNotIn("preview.spz", [put for put, _ in self.puts])
                self.assertIn("aligning", [body["status"] for body in self.patches])

    def test_the_nerfstudio_backend_never_previews_even_under_a_preview_claim(self):
        self.client.backend = "nerfstudio"
        with mock.patch.object(self.client, "make_preview") as make_preview:
            self.process()  # the stubbed stages produce no Nerfstudio outputs, so the job fails later; irrelevant here
        make_preview.assert_not_called()
        self.assertEqual(self.patches[0]["status"], "aligning")

    def test_a_worker_with_too_few_or_too_many_preview_frames_is_refused(self):
        for frames in (1, 11, 101):
            with self.subTest(frames=frames), self.assertRaises(ValueError):
                worker.Worker("http://localhost", "t" * 32, 7000, backend="brush", preview="fast", preview_frames=frames)
        worker.Worker("http://localhost", "t" * 32, 7000, backend="brush", preview="off", preview_frames=1)

    def test_cli_rejects_a_preview_without_brush_or_with_a_bad_frame_count(self):
        cases = ((["--backend", "nerfstudio", "--preview", "fast"], "--preview needs --backend brush"),
                 (["--backend", "brush", "--preview", "fast", "--preview-frames", "4"], "Choose 12–100 preview frames."))
        for argv, message in cases:
            with self.subTest(argv=argv), \
                    mock.patch.object(sys, "argv", [worker.__file__, *argv, "--url", "http://127.0.0.1:1", "--once"]), \
                    mock.patch.dict(os.environ, {"WORKER_TOKEN": "t" * 32}), \
                    mock.patch.object(worker.signal, "signal"), \
                    mock.patch("urllib.request.build_opener", return_value=mock.Mock(
                        open=mock.Mock(side_effect=AssertionError("the CLI must not reach a server")))), \
                    contextlib.redirect_stderr(io.StringIO()) as stderr, \
                    self.assertRaises(SystemExit) as raised:
                runpy.run_path(worker.__file__, run_name="__main__")
            self.assertEqual(raised.exception.code, 2)
            self.assertIn(message, stderr.getvalue())


class CheckpointTests(unittest.TestCase):
    """S13 (PRD R3.6, spec §7.14): a retry reuses a verified alignment checkpoint instead of running COLMAP."""

    VERSION = "mac-colmap-1@1200+pycolmap3.13.0"
    PHOTOS = [f"photo {index}".encode() for index in range(10)]
    RESTORED = ["alignment.json", "manifest.json", "model/cameras.bin", "model/images.bin", "model/points3D.bin"]

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.checkpoint = worker.load_checkpoint()
        self.version, self.attempts = self.VERSION, 0
        self.events, self.stages, self.uploads, self.full_alignments = [], [], {}, []
        self.served, self.get_code, self.put_code = b"", None, 200
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.output = self.stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self.stack.enter_context(mock.patch.object(worker.sys, "platform", "linux"))
        self.stack.enter_context(mock.patch.object(worker.tempfile, "mkdtemp", side_effect=self.mkdtemp))
        self.stack.enter_context(mock.patch.object(worker, "load_spz", return_value=mock.Mock(convert=PreviewTests.convert)))
        self.stack.enter_context(mock.patch.dict(os.environ, {"SPATIAL_GATEWAY_HEADERS": "{}"}))
        self.stack.enter_context(mock.patch.object(worker, "urlopen", side_effect=self.urlopen))
        self.client = self.make_client("brush")
        self.inputs = self.digest(self.PHOTOS)
        self.job = {"id": "capture", "lease": "lease", "status": "aligning", "source_kind": "photos",
                    "images": [{"id": index, "name": f"{index}.jpg", "mime": "image/jpeg"} for index in range(10)],
                    "checkpoint": None}

    def make_client(self, backend):
        client = worker.Worker("http://localhost", "t" * 32, 7000, backend=backend, retry_delays=(0.01,) * 4,
                               recovery_dir=self.root / "recovered")
        self.stack.enter_context(mock.patch.object(client, "checkpoint_version", side_effect=lambda: self.version))
        return client

    def mkdtemp(self, **kwargs):
        self.attempts += 1  # one fresh working directory per attempt, as on a real host
        job = self.root / f"attempt{self.attempts}"
        job.mkdir()
        return str(job)

    def digest(self, contents):
        photos = self.root / f"inputs{len(list(self.root.glob('inputs*')))}"
        photos.mkdir()
        for index, content in enumerate(contents):
            (photos / f"frame_{index:05d}.jpg").write_bytes(content)
        return self.checkpoint.inputs_digest(photos)

    def advertise(self, archive, **overrides):
        self.served = archive
        self.job["checkpoint"] = {"backend": self.client.backend, "version": self.version, "inputs": self.inputs,
                                  "bytes": len(archive), **overrides}

    def requests(self):
        return [event[:2] for event in self.events]

    def urlopen(self, request, timeout):
        method, url = request.get_method(), request.full_url
        name = url.rsplit("/", 1)[1]
        if method == "PATCH":
            body = json.loads(request.data)
            self.events.append(("PATCH", body["status"], body.get("metrics"), body.get("error")))
        elif method == "PUT":
            data = request.data.read()
            self.events.append(("PUT", name))
            if name == "checkpoint":
                self.uploads = {"data": data, **{key.lower(): value for key, value in request.header_items()
                                                 if key.lower().startswith("x-checkpoint-")}}
                if self.put_code != 200:
                    raise urllib.error.HTTPError(url, self.put_code, "rejected", {}, io.BytesIO())
        elif name == "checkpoint":
            self.events.append(("GET", "checkpoint"))
            if self.get_code:
                raise urllib.error.HTTPError(url, self.get_code, "rejected", {}, io.BytesIO())
            return io.BytesIO(self.served)
        elif "/images/" in url:
            return io.BytesIO(self.PHOTOS[int(name)])
        elif name == "video":
            return io.BytesIO(b"\0\0\0\x20")
        return io.BytesIO(b"{}")

    @staticmethod
    def write_model(model):
        model.mkdir(parents=True)
        for name in ("cameras.bin", "images.bin", "points3D.bin"):
            (model / name).write_bytes(name.encode() * 8)

    @staticmethod
    def transforms(registered, drift=0.0):
        return {"camera_model": "OPENCV", "frames": [
            {"file_path": f"images/frame_{index + 1:05d}.jpg", "transform_matrix": [[1.0, drift], [0.0, 1.0]]}
            for index in range(registered)]}

    def stage(self, registered=9, reuse_error=None, drift=0.0):
        def run(command, log_path, stage, lost, **kwargs):
            base = log_path.parent
            self.stages.append((stage, list(command)))
            # What an alignment starts from: restored files, a partial dataset, or nothing.
            leftovers = sorted(path.name for path in base.iterdir()
                               if path.name.startswith("checkpoint") or path.name == "dataset")
            if Path(command[1]).name == "video_frames.py":
                photos = Path(command[3])
                for index, content in enumerate(self.video_frames):
                    (photos / f"frame_{index:05d}.jpg").write_bytes(content)
                Path(command[command.index("--report") + 1]).write_text(json.dumps({"selected": len(self.video_frames)}))
            elif command[0] == "ns-process-data":
                data = Path(command[command.index("--data") + 1])
                dataset = Path(command[command.index("--output-dir") + 1])
                reuse = "--skip-colmap" in command
                if reuse:
                    self.links = {link.name: os.readlink(link) for link in data.iterdir()}
                    self.copied = sorted(path.name for path in (dataset / "colmap/sparse/0").iterdir())
                else:
                    self.full_alignments.append(leftovers)
                    self.write_model(dataset / "colmap/sparse/0")
                (dataset / "transforms.json").write_text(json.dumps(self.transforms(registered, drift if reuse else 0.0)))
            elif stage == "aligning":  # mac_pipeline.py
                dataset = Path(command[3])
                if "--reuse" in command:
                    restored = Path(command[command.index("--reuse") + 1])
                    self.reuse_seen = (restored.relative_to(base).as_posix(), leftovers,
                                       sorted(path.relative_to(restored).as_posix()
                                              for path in restored.rglob("*") if path.is_file()))
                    (dataset / "undistorted").mkdir(parents=True)
                    if reuse_error:
                        raise RuntimeError(reuse_error)
                    (dataset / "alignment.json").write_text(json.dumps({"registered": registered, "total": 10, "reused": True}))
                else:
                    self.full_alignments.append(leftovers)
                    self.write_model(dataset / "sparse/0")
                    (dataset / "undistorted").mkdir()
                    (dataset / "alignment.json").write_text(json.dumps({"registered": registered, "total": 10, "model": "sparse/0"}))
            elif command[0] == "ns-train":
                (base / "outputs").mkdir()
                (base / "outputs/config.yml").write_text("checkpoint")
            else:
                (base / "export").mkdir(exist_ok=True)
                (base / "export/result.ply").write_bytes(ply_bytes())
        return run

    def process(self, **stage):
        self.events.clear(), self.stages.clear(), self.full_alignments.clear()
        self.reuse_seen = None
        self.output.seek(0), self.output.truncate()
        with mock.patch.object(self.client, "run", side_effect=self.stage(**stage)):
            self.client.process(self.job)
        return self.output.getvalue()

    def first_attempt(self):
        """A fresh alignment; returns the checkpoint it uploaded and clears the record of it."""
        self.process()
        archive = self.uploads.pop("data")
        self.uploads.clear()
        return archive

    def test_a_fresh_alignment_uploads_a_checkpoint_while_training(self):
        output = self.process()
        self.assertIn("Completed capture capture", output)
        self.assertEqual(self.full_alignments, [[]])
        requests = self.requests()
        self.assertNotIn(("GET", "checkpoint"), requests)
        self.assertEqual(requests[requests.index(("PATCH", "training")):],
                         [("PATCH", "training"), ("PUT", "checkpoint"), ("PATCH", "exporting"),
                          ("PUT", "result.spz"), ("PUT", "result")])
        self.assertEqual({key: value for key, value in self.uploads.items() if key != "data"},
                         {"x-checkpoint-backend": "brush", "x-checkpoint-version": self.VERSION,
                          "x-checkpoint-inputs": self.inputs})
        self.assertIn(f"alignment checkpoint saved ({len(self.uploads['data'])} bytes).", output)
        archive = self.root / "uploaded.tar.gz"
        archive.write_bytes(self.uploads["data"])
        manifest = self.checkpoint.restore(archive, self.root / "restored", backend="brush", version=self.VERSION,
                                           inputs=self.inputs, frames=10)
        self.assertEqual((manifest["registered"], manifest["frames"]), (9, 10))
        self.assertEqual(sorted(path.relative_to(self.root / "restored").as_posix()
                                for path in (self.root / "restored").rglob("*") if path.is_file()), self.RESTORED)
        self.assertEqual(json.loads((self.root / "restored/alignment.json").read_text())["model"], "sparse/0")

    def test_a_retry_restores_the_checkpoint_and_skips_colmap(self):
        self.advertise(self.first_attempt())
        output = self.process()
        self.assertEqual(self.full_alignments, [])
        (stage, command), = [entry for entry in self.stages if entry[0] == "aligning"]
        self.assertEqual(command[command.index("--reuse") + 1], str(self.root / "attempt2/checkpoint"))
        self.assertEqual(command[command.index("--max-resolution") + 1], "1200")
        # The archive is gone before the cheap step runs; only the verified, restored files remain.
        self.assertEqual(self.reuse_seen, ("checkpoint", ["checkpoint"], self.RESTORED))
        requests = self.requests()
        self.assertEqual(requests.count(("GET", "checkpoint")), 1)
        self.assertNotIn(("PUT", "checkpoint"), requests)  # the saved alignment is already this one
        self.assertNotIn("alignment checkpoint", output)
        training = next(event for event in self.events if event[:2] == ("PATCH", "training"))
        self.assertEqual(training[2], {"alignment_ratio": 0.9})
        self.assertIn("reusing the saved alignment (9/10 frames).", output)
        self.assertIn("Completed capture capture", output)
        self.assertFalse((self.root / "attempt2").exists())

    def test_a_checkpoint_from_other_inputs_or_another_pipeline_is_not_downloaded(self):
        archive = self.first_attempt()
        for override in ({"backend": "nerfstudio"}, {"version": "mac-colmap-1@1600+pycolmap3.13.0"},
                         {"version": "mac-colmap-1@1200+pycolmap3.12.0"}, {"inputs": "0" * 64}):
            with self.subTest(**override):
                self.advertise(archive, **override)
                self.uploads.clear()
                output = self.process()
                self.assertIn("made from other inputs or by another pipeline; aligning from scratch.", output)
                self.assertNotIn(("GET", "checkpoint"), self.requests())
                self.assertEqual(self.full_alignments, [[]])
                self.assertEqual(self.uploads["x-checkpoint-inputs"], self.inputs)  # the fresh one replaces it
                self.assertIn("Completed capture capture", output)

    def test_an_unusable_checkpoint_falls_back_to_a_full_alignment(self):
        archive = self.first_attempt()
        foreign = self.root / "foreign"
        self.write_model(foreign / "model")
        (foreign / "alignment.json").write_text("{}")
        self.checkpoint.pack(foreign / "checkpoint.tar.gz", backend="brush", version=self.VERSION, inputs="f" * 64,
                             frames=10, registered=9, model=foreign / "model", metadata=foreign / "alignment.json")
        cases = [
            ("corrupt", b"\x1f\x8b" + bytes(98), {}, None, 1, "CheckpointError: corrupt archive"),
            ("short", archive[:-10], {"bytes": len(archive)}, None, 1, "The checkpoint download was incomplete"),
            ("long", archive + b"x", {"bytes": len(archive)}, None, 1, "The checkpoint download was incomplete"),
            ("other inputs inside", (foreign / "checkpoint.tar.gz").read_bytes(), {}, None, 1,
             "CheckpointError: inputs does not match this attempt"),
            ("missing", archive, {}, 404, 1, "(HTTP 404)"),
            ("server error", archive, {}, 503, 1, "(HTTP 503)"),
            ("empty", archive, {"bytes": 0}, None, 0, "advertised size 0 is out of range"),
            ("too large", archive, {"bytes": worker.MAX_CHECKPOINT_BYTES + 1}, None, 0, "is out of range"),
            ("not a number", archive, {"bytes": "12"}, None, 0, "advertised size '12' is out of range"),
        ]
        for name, served, override, code, gets, reason in cases:
            with self.subTest(name):
                self.advertise(served, **override)
                self.get_code = code
                self.uploads.clear()
                output = self.process()
                self.assertIn("the saved alignment is unusable (", output)
                self.assertIn(reason, output)
                self.assertEqual(self.requests().count(("GET", "checkpoint")), gets)
                self.assertEqual(self.full_alignments, [[]])  # nothing downloaded or restored is left behind
                self.assertEqual(self.uploads["x-checkpoint-inputs"], self.inputs)
                self.assertIn("Completed capture capture", output)

    def test_a_failed_reuse_step_falls_back_to_a_full_alignment(self):
        self.advertise(self.first_attempt())
        output = self.process(reuse_error="Aligning failed. Try sharper photos with more overlap and a still subject.")
        commands = [command for stage, command in self.stages if stage == "aligning"]
        self.assertEqual(["--reuse" in command for command in commands], [True, False])
        self.assertEqual(self.full_alignments, [["checkpoint"]])  # the partial dataset was removed first
        self.assertIn("reusing the saved alignment failed (Aligning failed.", output)
        self.assertEqual(self.uploads["x-checkpoint-inputs"], self.inputs)  # a fresh alignment replaces it
        self.assertIn("Completed capture capture", output)

    def test_a_lost_lease_while_downloading_the_checkpoint_fails_the_attempt(self):
        archive = self.first_attempt()
        for code in (401, 403, 409):
            with self.subTest(code=code):
                self.advertise(archive)
                self.get_code = code
                output = self.process()
                self.assertEqual(self.stages, [])
                self.assertEqual(self.events[-1], ("PATCH", "failed", None, "The processing lease was lost."))
                self.assertIn("Capture capture failed: The processing lease was lost.", output)

    def test_a_lost_lease_while_saving_the_checkpoint_fails_the_attempt(self):
        self.put_code = 409
        output = self.process()
        self.assertEqual([stage for stage, _ in self.stages], ["aligning"])
        self.assertEqual(self.events[-1], ("PATCH", "failed", None,
                                           "Checkpoint upload aborted: HTTP 409; authorization or processing lease lost."))
        self.assertNotIn(("PUT", "result"), self.requests())
        self.assertNotIn("Completed capture", output)

    def test_a_rejected_checkpoint_upload_is_logged_and_the_capture_completes(self):
        for code, puts, reason in ((404, 1, "Checkpoint upload failed: HTTP 404."),
                                   (413, 1, "Checkpoint upload failed: HTTP 413."),
                                   (503, 3, "Checkpoint upload failed after 3 attempts (HTTP 503).")):
            with self.subTest(code=code):
                self.put_code = code
                output = self.process()
                self.assertEqual(self.requests().count(("PUT", "checkpoint")), puts)
                self.assertIn(f"alignment checkpoint not saved (RuntimeError: {reason}); a retry will align again.", output)
                self.assertIn("Completed capture capture", output)

    def test_servers_without_checkpoints_and_unknown_aligners_skip_them(self):
        del self.job["checkpoint"]  # a server that predates S13
        output = self.process()
        self.assertNotIn(("PUT", "checkpoint"), self.requests())
        self.assertNotIn("checkpoint", output)
        self.assertIn("Completed capture capture", output)

        self.version = None
        self.advertise(b"x" * 100)
        output = self.process()
        self.assertIn("aligner version unknown; alignment checkpoints are off.", output)
        self.assertNotIn(("GET", "checkpoint"), self.requests())
        self.assertNotIn(("PUT", "checkpoint"), self.requests())
        self.assertEqual(self.full_alignments, [[]])
        self.assertIn("Completed capture capture", output)

    def test_video_frames_must_match_the_saved_alignment_byte_for_byte(self):
        self.job = {"id": "capture", "lease": "lease", "status": "aligning", "source_kind": "video", "images": [],
                    "video": {"bytes": 4, "mime": "video/quicktime"}, "checkpoint": None}
        self.video_frames = [f"frame {index}".encode() for index in range(10)]
        self.stack.enter_context(mock.patch.object(worker.shutil, "which", side_effect=lambda name: f"/found/{name}"))
        archive = self.first_attempt()
        inputs = self.digest(self.video_frames)
        self.advertise(archive, inputs=inputs)

        self.video_frames[4] = b"frame 4, re-extracted differently"
        output = self.process()
        self.assertIn("made from other inputs or by another pipeline", output)
        self.assertNotIn(("GET", "checkpoint"), self.requests())
        self.assertEqual(self.full_alignments, [[]])

        self.video_frames[4] = b"frame 4"
        output = self.process()
        self.assertIn("reusing the saved alignment (9/10 frames).", output)
        self.assertEqual(self.full_alignments, [])
        self.assertIn("Completed capture capture", output)

    def test_nerfstudio_saves_its_colmap_model_and_reuses_it_with_skip_colmap(self):
        self.client, self.version = self.make_client("nerfstudio"), "ns-process-data-1+ns1.1.5"
        archive = self.first_attempt()
        unpacked = self.root / "unpacked"
        (self.root / "nerfstudio.tar.gz").write_bytes(archive)
        manifest = self.checkpoint.restore(self.root / "nerfstudio.tar.gz", unpacked, backend="nerfstudio",
                                           version=self.version, inputs=self.inputs, frames=10)
        self.assertEqual(manifest["registered"], 9)
        self.assertEqual(json.loads((unpacked / "transforms.json").read_text()), self.transforms(9))

        self.advertise(archive)
        output = self.process()
        self.assertEqual(self.full_alignments, [])
        (stage, command), = [entry for entry in self.stages if entry[0] == "aligning"]
        attempt = self.root / "attempt2"
        self.assertEqual(command, ["ns-process-data", "images", "--data", str(attempt / "checkpoint-frames"),
                                   "--output-dir", str(attempt / "dataset"), "--skip-colmap"])
        # ns-process-data renames frames to frame_00001…; links under those names keep the model's names valid.
        self.assertEqual(self.links, {f"frame_{index + 1:05d}.jpg": str(attempt / f"photos/frame_{index:05d}.jpg")
                                      for index in range(10)})
        self.assertEqual(self.copied, ["cameras.bin", "images.bin", "points3D.bin"])
        self.assertNotIn(("PUT", "checkpoint"), self.requests())
        training = next(event for event in self.events if event[:2] == ("PATCH", "training"))
        self.assertEqual(training[2], {"alignment_ratio": 0.9})
        self.assertIn("reusing the saved alignment (9/10 frames).", output)
        self.assertIn("Completed capture capture", output)

    def test_nerfstudio_aligns_from_scratch_when_the_regenerated_transforms_differ(self):
        self.client, self.version = self.make_client("nerfstudio"), "ns-process-data-1+ns1.1.5"
        self.advertise(self.first_attempt())
        output = self.process(drift=1e-3)
        commands = [command for stage, command in self.stages if stage == "aligning"]
        self.assertEqual(["--skip-colmap" in command for command in commands], [True, False])
        self.assertEqual(self.full_alignments, [["checkpoint", "checkpoint-frames"]])
        self.assertIn("reusing the saved alignment failed (the regenerated transforms.json differs from the saved one)", output)
        self.assertEqual(self.uploads["x-checkpoint-backend"], "nerfstudio")
        self.assertIn("Completed capture capture", output)

    def test_the_version_tag_names_the_aligner_and_its_settings(self):
        brush = worker.Worker("http://localhost", "t" * 32, 7000, backend="brush", max_resolution=1600)
        nerfstudio = worker.Worker("http://localhost", "t" * 32, 7000)
        server = r"[A-Za-z0-9._@+-]{1,64}"  # the API's X-Checkpoint-Version pattern
        with mock.patch.object(worker.importlib.metadata, "version", return_value="3.13.0") as version:
            self.assertEqual(brush.checkpoint_version(), "mac-colmap-1@1600+pycolmap3.13.0")
            version.assert_called_with("pycolmap")
            self.assertEqual(nerfstudio.checkpoint_version(), "ns-process-data-1+ns3.13.0")
            version.assert_called_with("nerfstudio")
        with mock.patch.object(worker.importlib.metadata, "version", return_value="1.0+local build/x" + "9" * 40):
            tag = brush.checkpoint_version()
        self.assertEqual(tag, "mac-colmap-1@1600+pycolmap1.0_local_build_x" + "9" * 15)
        self.assertRegex(tag, rf"\A{server}\Z")
        for error in (worker.importlib.metadata.PackageNotFoundError("pycolmap"), ValueError("broken metadata")):
            with mock.patch.object(worker.importlib.metadata, "version", side_effect=error):
                self.assertIsNone(brush.checkpoint_version())
        with mock.patch.object(worker.importlib.metadata, "version", return_value=""):
            self.assertIsNone(brush.checkpoint_version())

    def test_downloads_stop_one_byte_past_the_expected_size(self):
        destination = self.root / "download"
        with mock.patch.object(worker, "urlopen", return_value=io.BytesIO(b"x" * (3 * 1024 * 1024))):
            with self.assertRaisesRegex(RuntimeError, r"\AThe checkpoint download was incomplete\. Retry the capture\.\Z"):
                self.client.download("capture/checkpoint", destination, "lease", 10, label="checkpoint")
        self.assertEqual(destination.stat().st_size, 11)
        with mock.patch.object(worker, "urlopen", return_value=io.BytesIO(b"x" * 10)):
            self.client.download("capture/checkpoint", destination, "lease", 10, label="checkpoint")
        self.assertEqual(destination.stat().st_size, 10)
        with mock.patch.object(worker, "urlopen", return_value=io.BytesIO(b"x" * (3 * 1024 * 1024))):
            self.client.download("capture/video", destination, "lease")
        self.assertEqual(destination.stat().st_size, 3 * 1024 * 1024)


def jpeg_claiming(width, height):
    """A real 16x16 JPEG whose frame header claims width x height, as in test_mac_pipeline.py."""
    buffer = io.BytesIO()
    Image.new("RGB", (16, 16), (90, 140, 200)).save(buffer, "JPEG")
    data = bytearray(buffer.getvalue())
    frame = data.index(b"\xff\xc0")  # SOF0: marker, length, precision, then height and width
    data[frame + 5:frame + 9] = struct.pack(">HH", height, width)
    return bytes(data)


@unittest.skipUnless(Image is not None, "Pillow is not installed")
class NerfstudioPhotoSizeTests(unittest.TestCase):
    """S18b (F3): ns-process-data decodes every photo whole, so the CUDA backend applies the 50 MP rule
    from each photo's header before it runs, as mac_pipeline.py does for Brush."""

    def setUp(self):
        self.addCleanup(setattr, Image, "MAX_IMAGE_PIXELS", Image.MAX_IMAGE_PIXELS)
        self.client = worker.Worker("http://localhost", "t" * 32, 7000, backend="nerfstudio", heartbeat_interval=60)
        self.patches, self.aligned = [], []
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.output = self.stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self.stack.enter_context(mock.patch.object(worker, "urlopen", side_effect=self.urlopen))
        self.stack.enter_context(mock.patch.object(self.client, "run", side_effect=self.stage))

    def urlopen(self, request, timeout):
        if request.method == "PATCH":
            self.patches.append(json.loads(request.data))
            return io.BytesIO(b"{}")
        return io.BytesIO(self.photos[request.full_url.rpartition("/")[2]])

    def stage(self, command, log_path, stage, lost, **kwargs):
        self.assertEqual(command[:2], ["ns-process-data", "images"])
        self.aligned = sorted(path.name for path in Path(command[command.index("--data") + 1]).iterdir())
        raise RuntimeError("stop after alignment")

    def process(self, **photos):
        self.photos = photos
        images = [{"id": name, "mime": "image/jpeg"} for name in photos]
        self.client.process({"id": "capture", "lease": "lease", "images": images})

    def test_photos_over_fifty_megapixels_never_reach_ns_process_data(self):
        self.process(phone=jpeg_claiming(8064, 6048), warned=jpeg_claiming(8000, 7000), refused=jpeg_claiming(10000, 10000))
        self.assertEqual(self.aligned, ["frame_00000.jpg"])  # the 48.8 MP phone photo
        self.assertEqual(self.patches[-1], {"status": "failed", "error": "stop after alignment"})
        for name in ("frame_00001.jpg", "frame_00002.jpg"):
            self.assertIn(f"Warning: skipping {name}; it is larger than 50 megapixels", self.output.getvalue())

    def test_a_capture_of_only_oversized_photos_fails_with_the_owner_message(self):
        self.process(huge=jpeg_claiming(10000, 10000), wide=jpeg_claiming(8000, 7000))
        self.assertEqual(self.aligned, [])
        self.assertEqual(self.patches[-1], {
            "status": "failed", "error": "None of the uploaded files is a readable photo of at most 50 megapixels."})


class RecordingHandler(http.server.BaseHTTPRequestHandler):
    """S18b (F10): a host that must never see a worker request. Records whatever reaches it."""

    def log_message(self, *args):
        pass

    def answer(self):
        self.server.seen.append((self.command, self.path, self.headers.get("Authorization"), self.headers.get("X-Job-Lease")))
        data = b'{"job": null}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = do_PUT = do_PATCH = answer

    def do_CONNECT(self):
        """As a proxy: records the tunnel request, then refuses it."""
        self.server.seen.append((self.command, self.path, self.headers.get("Authorization"), self.headers.get("X-Job-Lease")))
        self.send_response(403)
        self.send_header("Content-Length", "0")
        self.end_headers()


class RedirectHandler(http.server.BaseHTTPRequestHandler):
    """Answers every request with the server's redirect code, pointing at the other host."""

    def log_message(self, *args):
        pass

    def answer(self):
        length = int(self.headers.get("Content-Length") or 0)
        self.rfile.read(length)
        self.send_response(self.server.code)
        self.send_header("Location", self.server.target + self.path)
        self.send_header("Content-Length", "0")
        self.end_headers()

    do_GET = do_POST = do_PUT = do_PATCH = answer


class WorkerHttpsContextTests(unittest.TestCase):
    def resolve(self, *, platform="darwin", cafile=None, capath=None, environment=None, available=True):
        paths = ssl.get_default_verify_paths()._replace(cafile=cafile, capath=capath)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        with mock.patch.object(sys, "platform", platform), \
                mock.patch.dict(os.environ, environment or {}, clear=True), \
                mock.patch.object(ssl, "get_default_verify_paths", return_value=paths), \
                mock.patch.object(Path, "is_file", return_value=available), \
                mock.patch.object(ssl, "create_default_context", return_value=context) as create:
            result = worker._worker_https_context()
            self.assertEqual(dict(os.environ), environment or {})
        return result, create

    def test_mac_without_default_roots_uses_verified_system_context(self):
        context, create = self.resolve()
        create.assert_called_once_with(cafile="/etc/ssl/cert.pem")
        self.assertIs(context, create.return_value)
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(context.check_hostname)

    def test_opener_uses_selected_context_and_survives_unreadable_bundle(self):
        paths = ssl.get_default_verify_paths()._replace(cafile=None, capath=None)
        selected = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        for failure in (None, OSError("unreadable bundle")):
            with self.subTest(failure=failure), mock.patch.object(sys, "platform", "darwin"), \
                    mock.patch.dict(os.environ, {}, clear=True), \
                    mock.patch.object(ssl, "get_default_verify_paths", return_value=paths), \
                    mock.patch.object(Path, "is_file", return_value=True), \
                    mock.patch.object(ssl, "create_default_context", return_value=selected, side_effect=failure) as create:
                handlers = runpy.run_path(worker.__file__)["OPENER"].handlers
                create.assert_called_once_with(cafile="/etc/ssl/cert.pem")
                self.assertTrue(any(isinstance(h, urllib.request.HTTPHandler) for h in handlers))
                https, = [h for h in handlers if isinstance(h, urllib.request.HTTPSHandler)]
                if failure is None:
                    self.assertIs(https._context, selected)
                elif https._context is not None:  # Older Python versions defer default SSL context creation.
                    self.assertIsNot(https._context, selected)
                    self.assertEqual(https._context.verify_mode, ssl.CERT_REQUIRED)
                    self.assertTrue(https._context.check_hostname)

    def test_fallback_respects_platform_defaults_overrides_and_missing_bundle(self):
        cases = [{"platform": "linux"}, {"cafile": "/default/cert.pem"}, {"capath": "/default/certs"},
                 {"available": False}]
        cases.extend({"environment": {name: value}} for name in ("SSL_CERT_FILE", "SSL_CERT_DIR")
                     for value in ("", "/explicit"))
        for case in cases:
            with self.subTest(case=case):
                context, create = self.resolve(**case)
                self.assertIsNone(context)
                create.assert_not_called()

    def test_check_distinguishes_certificate_failures_without_printing_transport_details(self):
        cert = ssl.SSLCertVerificationError("private-detail")
        for error, expected in [(cert, True), (urllib.error.URLError(cert), True),
                                (urllib.error.URLError(OSError("private-detail")), False)]:
            client = mock.Mock(base_url="https://example.invalid")
            client.request.side_effect = error
            with self.subTest(reason=type(error)), contextlib.redirect_stdout(io.StringIO()) as stdout, \
                    contextlib.redirect_stderr(io.StringIO()) as stderr:
                self.assertEqual(worker.check_connection(client), 1)
                self.assertNotIn("private-detail", stdout.getvalue() + stderr.getvalue())
                self.assertEqual("certificate" in stderr.getvalue().lower(), expected)


class TransportSecurityTests(unittest.TestCase):
    """S18b (F10): the worker token never follows a redirect and never crosses the network in clear text."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.env = mock.patch.dict(os.environ, {"SPATIAL_GATEWAY_HEADERS": "{}"})
        self.env.start()
        self.addCleanup(self.env.stop)

    def start(self, handler):
        try:
            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        except PermissionError as exc:
            self.skipTest(f"sandbox denies localhost socket binding: {exc}")
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()

        def close():
            server.shutdown()
            server.server_close()
            thread.join(2)

        self.addCleanup(close)
        return server

    def test_a_redirect_is_refused_and_the_token_never_reaches_the_other_host(self):
        other = self.start(RecordingHandler)
        other.seen = []
        api = self.start(RedirectHandler)
        api.target = f"http://127.0.0.1:{other.server_port}"
        client = worker.Worker(f"http://127.0.0.1:{api.server_port}", "t" * 32, 7000)
        calls = {
            "claim": lambda: client.request("claim", "POST", {}),
            "status": lambda: client.request("capture/status", "PATCH", {"status": "training"}, "lease"),
            "photo": lambda: client.request("capture/photos/0", "GET", lease="lease", raw=True),
            "download": lambda: client.download("capture/video", self.root / "video.mp4", "lease"),
        }
        for code in (301, 302, 303, 307, 308):
            api.code = code
            for name, call in calls.items():
                with self.subTest(code=code, call=name), self.assertRaises(urllib.error.HTTPError) as raised:
                    call()
                raised.exception.close()
                self.assertEqual(raised.exception.code, code)
        self.assertEqual(other.seen, [])

    def test_a_proxy_never_receives_a_plain_http_request_and_only_tunnels_https(self):
        """A plain-http request through http_proxy reaches the proxy whole, bearer token included. https
        goes through a CONNECT tunnel, whose request carries neither the token nor the lease."""
        proxy = self.start(RecordingHandler)
        proxy.seen = []
        api = self.start(RecordingHandler)
        api.seen = []
        address = f"http://127.0.0.1:{proxy.server_port}"
        environment = {"http_proxy": address, "HTTP_PROXY": address, "https_proxy": address, "HTTPS_PROXY": address}
        for name in ("no_proxy", "NO_PROXY", "all_proxy", "ALL_PROXY"):
            environment[name] = ""
        with mock.patch.dict(os.environ, environment):
            fresh = importlib.util.module_from_spec(spec)  # the opener reads the proxies when the module loads
            spec.loader.exec_module(fresh)
        client = fresh.Worker(f"http://127.0.0.1:{api.server_port}", "t" * 32, 7000)
        self.assertEqual(client.request("claim", "POST", {}), {"job": None})
        self.assertEqual(client.request("capture/photos/0", "GET", lease="lease", raw=True), b'{"job": null}')
        self.assertEqual([(method, token) for method, _, token, _ in api.seen],
                         [("POST", "Bearer " + "t" * 32), ("GET", "Bearer " + "t" * 32)])
        self.assertEqual(proxy.seen, [])

        remote = fresh.Worker("https://spatial.example", "t" * 32, 7000)
        with self.assertRaises(OSError):
            remote.request("claim", "POST", {})
        self.assertEqual(proxy.seen, [("CONNECT", "spatial.example:443", None, None)])

    def test_an_http_url_to_another_host_is_refused_at_construction(self):
        for url in ("http://example.com", "http://spatial.example:3000/", "http://10.0.0.5:3000",
                    "http://192.168.1.20", "http://localhost.example.com", "http://127.0.0.1.nip.io",
                    "ftp://example.com", "file:///tmp/queue", "localhost:3000", "https://", "http://[::1"):
            with self.subTest(url=url), self.assertRaises(ValueError) as raised:
                worker.Worker(url, "t" * 32, 7000)
            self.assertIn("--url", str(raised.exception))
        for url in ("https://example.com", "https://spatial.example/base/", "http://localhost:3000",
                    "HTTP://LOCALHOST", "http://127.0.0.1", "http://127.8.9.10:8787", "http://[::1]:8787"):
            with self.subTest(url=url):
                worker.Worker(url, "t" * 32, 7000)

    def test_site_urls_reject_credentials_query_strings_and_fragments_without_echoing_them(self):
        for url in ("https://private@site.invalid", "https://site.invalid/?key=private", "https://site.invalid/#private"):
            with self.subTest(url=url), self.assertRaises(ValueError) as raised:
                worker.Worker(url, "t" * 32, 7000)
            self.assertNotIn("private", str(raised.exception))

    def test_the_cli_refuses_an_http_url_before_any_request(self):
        with mock.patch.object(sys, "argv", [worker.__file__, "--url", "http://spatial.example", "--once"]), \
                mock.patch.dict(os.environ, {"WORKER_TOKEN": "t" * 32}), \
                mock.patch.object(worker.signal, "signal"), \
                mock.patch.object(worker.shutil, "which", return_value="/fake/binary"), \
                mock.patch("urllib.request.build_opener", return_value=mock.Mock(
                    open=mock.Mock(side_effect=AssertionError("the CLI must not reach a server")))), \
                contextlib.redirect_stderr(io.StringIO()) as stderr, \
                self.assertRaises(SystemExit) as raised:
            runpy.run_path(worker.__file__, run_name="__main__")
        self.assertEqual(raised.exception.code, 2)
        self.assertIn("--url must use https:// for spatial.example", stderr.getvalue())


STATUS = {"captures": {"uploading": 0, "queued": 2, "previewing": 0, "aligning": 0, "training": 1, "exporting": 0,
                       "ready": 5, "failed": 1, "deleting": 0},
          "oldest_queued_age_s": 42, "stuck_deletions": 0, "failed_last_24h": 1, "gc_gave_up": 0,
          "worker_seen_age_s": 7, "cron_run_age_s": 120}


class SiteHandler(http.server.BaseHTTPRequestHandler):
    """Answers every request with the server's `answer` (code, content type, body) and records it."""

    def log_message(self, *args):
        pass

    def respond(self):
        self.server.user_agents.append(self.headers.get_all("User-Agent"))
        self.server.seen.append((self.command, self.path, self.headers.get("Authorization"),
                                 self.headers.get("X-Gateway-Service"), self.headers.get("X-Job-Lease")))
        code, content_type, body = self.server.answer
        self.send_response(code)
        if 300 <= code < 400:
            self.send_header("Location", "/sign-in")
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = respond


class ConnectionCheckTests(unittest.TestCase):
    """S20 (spec §7.17): --check and --status prove the URL, the token and the gateway's service access with one
    read-only GET, before and without the training tools, and never print the token or the gateway headers."""

    TOKEN = "t" * 32
    GATEWAY_SECRET = "gateway-service-secret"
    start = TransportSecurityTests.start

    def test_private_gateway_file_authenticates_without_exporting_headers(self):
        site = self.site(200, "application/json", STATUS)
        with tempfile.TemporaryDirectory() as root, mock.patch.dict(os.environ, {"WORKER_TOKEN": self.TOKEN}, clear=True):
            path = Path(root, "gateway.json")
            path.write_text(json.dumps({"X-Gateway-Service": self.GATEWAY_SECRET}))
            path.chmod(0o400)
            argv = [worker.__file__, "--url", f"http://127.0.0.1:{site.server_port}",
                    "--gateway-headers-file", str(path), "--check"]
            with mock.patch.object(sys, "argv", argv), mock.patch.object(worker.signal, "signal"), \
                    contextlib.redirect_stdout(io.StringIO()) as stdout, contextlib.redirect_stderr(io.StringIO()) as stderr, \
                    self.assertRaises(SystemExit) as raised:
                runpy.run_path(worker.__file__, run_name="__main__")
            self.assertEqual(raised.exception.code, 0)
            self.assertNotIn("SPATIAL_GATEWAY_HEADERS", os.environ)
            self.assertNotIn(self.GATEWAY_SECRET, stdout.getvalue() + stderr.getvalue())
        self.assertEqual(site.seen, [("GET", "/api/worker/status", "Bearer " + self.TOKEN, self.GATEWAY_SECRET, None)])

    def test_gateway_file_rejects_conflicts_unsafe_inputs_and_invalid_headers(self):
        with tempfile.TemporaryDirectory() as root, mock.patch.dict(os.environ, {}, clear=True):
            path = Path(root, "gateway.json")
            link = Path(root, "link")
            link.symlink_to(path)
            path.write_text(json.dumps({"X-Gateway-Service": self.GATEWAY_SECRET}))
            path.chmod(0o600)
            with mock.patch.dict(os.environ, {"SPATIAL_GATEWAY_HEADERS": "{}"}), self.assertRaises(ValueError):
                worker._gateway_headers(path)
            with mock.patch.object(os, "geteuid", return_value=os.geteuid() + 1), self.assertRaises(ValueError):
                worker._gateway_headers(path)
            path.chmod(0o640)
            for candidate in (path, Path(root), Path(root, "missing")):
                with self.subTest(candidate=candidate), self.assertRaises(ValueError):
                    worker._gateway_headers(candidate)
            path.chmod(0o600)
            with self.assertRaises(ValueError):
                worker._gateway_headers(link)
            self.assertEqual(worker._gateway_headers(path)["X-Gateway-Service"], self.GATEWAY_SECRET)
            for invalid in (b"{}" + b" " * 16384, b"\xff", b'{"Host":"reserved"}', b'{"Key":"a","Key":"b"}'):
                path.write_bytes(invalid)
                with self.subTest(length=len(invalid)), self.assertRaises(ValueError):
                    worker._gateway_headers(path)

    def test_check_rejects_malformed_gateway_headers_before_http_without_disclosure(self):
        secret = self.GATEWAY_SECRET
        cases = [
            '{"X-Service":"' + secret, json.dumps([secret]), json.dumps({"X-Service": [secret]}),
            json.dumps({"X-Service": secret + "\r\nInjected: yes"}),
            json.dumps({"X-Service": secret, "x-service": "duplicate"}),
        ]
        cases.extend(json.dumps({name: secret}) for name in
                     ("Host", "authorization", "X-Job-Lease", "Content-Length", "OAI-Authenticated-User-Email",
                      "X-Forwarded-User"))
        for index, raw in enumerate(cases):
            env = {"WORKER_TOKEN": self.TOKEN, "SPATIAL_GATEWAY_HEADERS": raw}
            with self.subTest(case=index), mock.patch.dict(os.environ, env, clear=True), \
                    mock.patch.object(sys, "argv", [worker.__file__, "--check"]), \
                    mock.patch.object(worker.signal, "signal"), \
                    mock.patch.object(urllib.request.OpenerDirector, "open") as request, \
                    contextlib.redirect_stdout(io.StringIO()) as stdout, \
                    contextlib.redirect_stderr(io.StringIO()) as stderr:
                with self.assertRaises(SystemExit) as raised:
                    runpy.run_path(worker.__file__, run_name="__main__")
                request.assert_not_called()
                self.assertEqual(raised.exception.code, 2)
                for value in (secret, self.TOKEN, "Traceback"):
                    self.assertNotIn(value, stdout.getvalue() + stderr.getvalue())

    def site(self, code, content_type, body):
        server = self.start(SiteHandler)
        server.seen = []
        server.user_agents = []
        server.answer = (code, content_type, body if isinstance(body, bytes) else json.dumps(body).encode())
        return server

    def test_processor_identifies_itself_on_api_calls_and_streamed_downloads(self):
        site = self.site(200, "application/json", STATUS)
        url = f"http://127.0.0.1:{site.server_port}"
        with mock.patch.dict(os.environ, {"SPATIAL_GATEWAY_HEADERS": "{}"}):
            client = worker.Worker(url, self.TOKEN, 7000)
        self.assertEqual(client.request("status"), STATUS)
        with tempfile.TemporaryDirectory() as folder:
            client.download("job/video", Path(folder) / "movie", "lease")
        self.assertEqual(site.user_agents, [["SpatialCamera-Worker"], ["SpatialCamera-Worker"]])

    def test_operator_can_supply_a_single_explicit_agent(self):
        site = self.site(200, "application/json", STATUS)
        with mock.patch.dict(os.environ, {"SPATIAL_GATEWAY_HEADERS": json.dumps({"User-Agent": "TestLab/3"})}):
            client = worker.Worker(f"http://127.0.0.1:{site.server_port}", self.TOKEN, 7000)
        self.assertEqual(client.request("status"), STATUS)
        self.assertEqual(site.user_agents, [["TestLab/3"]])

    def run_cli(self, port, *flags):
        environment = {"WORKER_TOKEN": self.TOKEN,
                       "SPATIAL_GATEWAY_HEADERS": json.dumps({"X-Gateway-Service": self.GATEWAY_SECRET})}
        with mock.patch.object(sys, "argv", [worker.__file__, "--url", f"http://127.0.0.1:{port}", *flags]), \
                mock.patch.dict(os.environ, environment), \
                mock.patch.object(worker.signal, "signal"), \
                mock.patch.object(worker.shutil, "which", return_value=None), \
                contextlib.redirect_stdout(io.StringIO()) as stdout, \
                contextlib.redirect_stderr(io.StringIO()) as stderr, \
                self.assertRaises(SystemExit) as raised:
            runpy.run_path(worker.__file__, run_name="__main__")
        output = stdout.getvalue() + stderr.getvalue()
        self.assertNotIn(self.TOKEN, output)
        self.assertNotIn(self.GATEWAY_SECRET, output)
        return raised.exception.code, stdout.getvalue(), stderr.getvalue()

    def test_check_is_one_authenticated_get_of_the_status_route(self):
        site = self.site(200, "application/json", STATUS)
        code, stdout, stderr = self.run_cli(site.server_port, "--check")
        self.assertEqual((code, stderr), (0, ""))
        self.assertEqual(site.seen, [("GET", "/api/worker/status", "Bearer " + self.TOKEN, self.GATEWAY_SECRET, None)])
        self.assertIn("accepts this WORKER_TOKEN through the gateway; 2 captures queued", stdout)
        self.assertNotIn("cron_run_age_s", stdout)

    def test_status_prints_the_whole_status(self):
        site = self.site(200, "application/json", STATUS)
        code, stdout, _ = self.run_cli(site.server_port, "--status")
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(stdout[stdout.index("{"):]), STATUS)
        self.assertEqual([method for method, *_ in site.seen], ["GET"])

    def test_status_prints_only_validated_counts_and_ages(self):
        counts = {**STATUS["captures"], "extra": self.GATEWAY_SECRET}
        body = {**STATUS, "captures": counts, "extra": self.TOKEN, "worker_seen_age_s": None, "cron_run_age_s": None}
        site = self.site(200, "application/json", body)
        code, stdout, _ = self.run_cli(site.server_port, "--status")
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(stdout[stdout.index("{"):]), {**STATUS, "worker_seen_age_s": None, "cron_run_age_s": None})

    def test_bad_status_is_never_reported_as_connected(self):
        for change in ({"captures": {}}, {"captures": {"queued": 0}},
                       {"captures": {**STATUS["captures"], "queued": self.GATEWAY_SECRET}},
                       {"captures": {**STATUS["captures"], "uploading": True}},
                       {"gc_gave_up": -1}, {"stuck_deletions": False}, {"failed_last_24h": 1.5},
                       {"cron_run_age_s": "0"}, {"worker_seen_age_s": self.TOKEN}, {"oldest_queued_age_s": -1}):
            with self.subTest(field=next(iter(change))):
                site = self.site(200, "application/json", {**STATUS, **change})
                code, stdout, stderr = self.run_cli(site.server_port, "--status")
                self.assertEqual((code, stdout), (1, ""))
                self.assertIn("JSON that is not the status", stderr)

    def test_unknown_gateway_errors_are_never_printed_or_mistaken_for_a_token_mismatch(self):
        for code in (401, 403, 404, 503):
            site = self.site(code, "application/json", {"error": self.GATEWAY_SECRET + self.TOKEN})
            result, stdout, stderr = self.run_cli(site.server_port, "--check")
            self.assertEqual((result, stdout), (1, ""))
            self.assertNotIn("WORKER_TOKEN does not match", stderr)
            self.assertIn("gateway", stderr)

    def test_each_failure_exits_1_and_names_its_cause(self):
        cases = [
            (401, "application/json", {"error": "Unauthorized worker."},
             "HTTP 401 from http://127.0.0.1:{port}/api/worker/status: Unauthorized worker. WORKER_TOKEN does not match"),
            (503, "application/json", {"error": "GPU worker authentication is not configured."},
             "HTTP 503 from http://127.0.0.1:{port}/api/worker/status: GPU worker authentication is not configured."),
            (404, "application/json", {"error": "Not found."}, "older than this worker; deploy the current one"),
            (302, "text/html", b"", "HTTP 302 from http://127.0.0.1:{port}/api/worker/status: not the app's answer"),
            (403, "text/html", b"<html>Sign in to continue</html>", "Grant this machine service access to /api/worker/*"),
            (200, "text/html", b"<html>Sign in to continue</html>", "non-JSON response"),
            (200, "application/json", {"ok": True}, "JSON that is not the status"),
        ]
        for status, content_type, body, message in cases:
            with self.subTest(status=status, message=message):
                site = self.site(status, content_type, body)
                code, stdout, stderr = self.run_cli(site.server_port, "--check")
                self.assertEqual((code, stdout), (1, ""))
                self.assertIn(message.format(port=site.server_port), stderr)
                self.assertEqual([path for _, path, *_ in site.seen], ["/api/worker/status"])

    def test_an_unreachable_site_exits_1(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        code, _, stderr = self.run_cli(port, "--check")
        self.assertEqual(code, 1)
        self.assertIn(f"Check failed: http://127.0.0.1:{port}/api/worker/status:", stderr)


if __name__ == "__main__":
    unittest.main()
