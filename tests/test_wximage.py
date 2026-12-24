"""No socket or Docker access. Run python3 -B -m unittest discover -s tests -p test_wximage.py."""

import http.client
import io
import json
import sys
import threading
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "fpk" / "cmd"))
import wximage as wx

sys.path.pop(0)
IMAGE_ID = "sha256:" + "d" * 64
EXPECTED = "linuxserver/weixin@sha256:ea34aa80f04c4ca9849e42869ab23099c5bb2dad38009f11c07ad934a1175ab0"
REFS = {"system": EXPECTED, "hub": "registry-1.docker.io/" + EXPECTED, "ghcr": "ghcr.io/" + EXPECTED}
FIELDS = {"phase", "downloaded", "total", "speed", "layersDone", "layersTotal", "message", "stalled"}


class Reply(io.BytesIO):
    def __init__(self, status, body=b""):
        super().__init__(body if isinstance(body, bytes) else json.dumps(body).encode())
        self.status = status


class FakeConnection:
    def __init__(self, reply, requests):
        self.reply = reply
        self.requests = requests
        self.closed = False

    def request(self, method, path, body=None):
        self.requests.append((method, path, body))

    def getresponse(self):
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply

    def close(self):
        self.closed = True


def inspect_request(source):
    return "GET", "/v1.41/images/" + REFS[source] + "/json", None


def inspected(source="system", **changes):
    data = dict(Id=IMAGE_ID, RepoDigests=[REFS[source]], Architecture="amd64", Os="linux")
    return Reply(200, {**data, **changes})


def event(key, status, current=0, total=0):
    return dict(id=key, status=status, progressDetail=dict(current=current, total=total))


@contextmanager
def delayed_first_event(seconds):
    # Advance time once when the first event arrives, not on every clock read.
    # Queue waits, thread joins and subsequent routes keep their normal timing.
    receive = wx._Progress.receive
    with patch.object(wx, "time") as clock:
        clock.monotonic.return_value = 0

        def delayed(progress, item):
            clock.monotonic.return_value = seconds
            receive(progress, item)

        with patch.object(wx._Progress, "receive", delayed):
            yield


def chunked(*events):
    # Real HTTPResponse parses chunk boundaries, but receives only in-memory bytes.
    payload = b"\r\n".join(json.dumps(v).encode() for v in events)
    chunks = [payload[i:i + 13] for i in range(0, len(payload), 13)]
    data = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"
    data += b"".join(b"%x\r\n%s\r\n" % (len(c), c) for c in chunks) + b"0\r\n\r\n"

    class Buffer:
        def makefile(self, mode):
            return io.BytesIO(data)

    response = http.client.HTTPResponse(Buffer())
    response.begin()
    return response


class ImageTests(unittest.TestCase):
    def setUp(self):
        self.reports, self.requests, self.connections = [], [], []

    def run_image(self, *replies, arch="x86_64", stopping=lambda: False, source="auto"):
        self.requests.clear()
        self.reports.clear()
        pending = iter(replies)

        def connect(timeout):
            self.assertGreater(timeout, 0)
            # Even an unexpected retry must show up in the recorded requests.
            conn = FakeConnection(next(pending, AssertionError("Unexpected request")), self.requests)
            self.connections.append(conn)
            return conn

        def publish(report):
            self.assertEqual(set(report), FIELDS)
            self.assertIn(report["phase"], {"checking", "downloading", "extracting"})
            self.assertNotIn("PRIVATE", report["message"])
            self.assertIsInstance(report["stalled"], bool)
            self.reports.append(report)

        with patch.object(wx.platform, "machine", return_value=arch):
            if source == "auto":
                return wx.ensure_image(connect, publish, stopping)
            return wx.ensure_image(connect, publish, stopping, source=source)

    def uncached(self, *replies, **options):
        return self.run_image(*(Reply(404) for _ in REFS), *replies, **options)

    def assert_routes(self, *routes, reinspect=False, arch="amd64"):
        """Expect three cache checks, exact pinned pulls, then optional reinspection."""
        self.assertEqual(self.requests[:3], [inspect_request(key) for key in REFS])
        self.assertEqual(len(self.requests), 3 + len(routes) + int(reinspect))
        for (method, path, body), route in zip(self.requests[3:], routes):
            parsed = urlsplit(path)
            self.assertEqual((method, parsed.path, body), ("POST", "/v1.41/images/create", b""))
            name, digest = REFS[route].split("@")
            self.assertEqual(parse_qs(parsed.query, keep_blank_values=True),
                             {"fromImage": [name], "tag": [digest], "platform": ["linux/" + arch]})
        if reinspect:
            self.assertEqual(self.requests[-1], inspect_request(routes[-1]))

    def tearDown(self):
        self.assertTrue(all(c.closed for c in self.connections))

    def test_pinned_local_hit_never_pulls(self):
        self.assertEqual(wx.IMAGE, EXPECTED)
        for i, cached in enumerate(REFS):
            with self.subTest(cached=cached):
                # Even a manual route choice must not redownload a verified local image.
                manual = "ghcr" if cached == "system" else "system"
                missed = [Reply(404) for _ in range(i)]
                self.assertEqual(self.run_image(*missed, inspected(cached), source=manual), IMAGE_ID)
                self.assertEqual(self.requests, [inspect_request(key) for key in list(REFS)[:i + 1]])
                self.assertEqual(self.reports[-1]["phase"], "checking")
                self.assertEqual(self.reports[-1]["downloaded"], 0)
        for alias in ("docker.io/", "index.docker.io/"):
            self.assertEqual(self.run_image(inspected(RepoDigests=[alias + EXPECTED])), IMAGE_ID)
            self.assertEqual(self.requests, [inspect_request("system")])

    def test_pull_digest_chunked_cached_duplicate_interleaved_layers(self):
        stream = chunked(
            event("a", "Pulling fs layer"), event("b", "Already exists"),
            event("b", "Already exists"), event("a", "Downloading", 45, 60),
            event("c", "Downloading", 15, 20), event("a", "Downloading", 45, 60),
            event("a", "Download complete"), event("a", "Extracting", 70, 700),
            event("c", "Downloading", 20, 20), event("c", "Download complete"),
            event("a", "Pull complete"), event("c", "Extracting", 90, 120),
            event("c", "Pull complete"), {"status": "Digest: " + EXPECTED.split("@")[1]},
        )
        self.assertEqual(self.uncached(stream, inspected(), source="system"), IMAGE_ID)
        self.assert_routes("system", reinspect=True)
        self.assertIn("extracting", [r["phase"] for r in self.reports])
        end = self.reports[-1]
        self.assertEqual((end["phase"], end["downloaded"], end["total"]), ("checking", 80, 1094106414))
        self.assertEqual((end["layersDone"], end["layersTotal"]), (3, 3))
        self.assertEqual(end["speed"], 0)

    def test_cached_arm_layers_report_no_transferred_bytes(self):
        self.uncached(chunked(event("z", "Already exists")),
                      inspected("hub", Architecture="arm64"), arch="aarch64")
        self.assert_routes("hub", reinspect=True, arch="arm64")
        self.assertTrue(all(r["total"] == 1068073431 and r["downloaded"] == 0 for r in self.reports))
        self.assertEqual(self.reports[-1]["layersDone"], 1)

    def test_auto_prefers_hub_then_ghcr_then_system_on_both_architectures(self):
        for machine, arch in (("x86_64", "amd64"), ("arm64", "arm64")):
            with self.subTest(machine=machine):
                result = self.uncached(Reply(429, b"PRIVATE"), chunked({"error": "no such host PRIVATE"}),
                                       chunked(event("z", "Pull complete")), inspected(Architecture=arch),
                                       arch=machine)
                self.assertEqual(result, IMAGE_ID)
                self.assert_routes("hub", "ghcr", "system", reinspect=True, arch=arch)

    def test_auto_retries_transient_errors_but_stops_at_last_route(self):
        for failure in (TimeoutError("PRIVATE"), Reply(503), chunked({"error": "connection reset"}),
                        Reply(500, b'Get "https://PRIVATE/v2/": EOF'),
                        chunked({"errorDetail": {"message": "toomanyrequests: PRIVATE"}})):
            with self.subTest(failure=failure):
                self.assertEqual(self.uncached(failure, Reply(200), inspected("ghcr")), IMAGE_ID)
                self.assert_routes("hub", "ghcr", reinspect=True)
        with self.assertRaisesRegex(wx.ImageError, "频率"):
            self.uncached(Reply(502), Reply(504), Reply(429))
        self.assert_routes("hub", "ghcr", "system")

    def test_manual_route_never_falls_back(self):
        for route in REFS:
            with self.subTest(route=route):
                with self.assertRaisesRegex(wx.ImageError, "频率"):
                    self.uncached(Reply(429), source=route)
                self.assert_routes(route)

    def test_unknown_routes_are_rejected_before_inspection(self):
        for source in ("", "https://PRIVATE", "hub/other", "AUTO", None, ["system"]):
            with self.subTest(source=source):
                with self.assertRaisesRegex(wx.ImageError, "不支持此下载线路"):
                    self.run_image(source=source)
                self.assertEqual(self.requests, [])
                self.assertEqual(self.reports, [])

    def test_slow_first_route_switches_early_and_resets_progress(self):
        slow = chunked(event("old", "Downloading", 1024, 4096))
        fast = chunked(event("new", "Downloading", 80, 80), event("new", "Pull complete"))
        with delayed_first_event(46):
            self.assertEqual(self.uncached(slow, fast, inspected("ghcr")), IMAGE_ID)
        self.assert_routes("hub", "ghcr", reinspect=True)
        self.assertTrue(any(r["downloaded"] == 1024 for r in self.reports))
        switched = next(r for r in self.reports if "已切换至" in r["message"])
        self.assertEqual((switched["downloaded"], switched["layersTotal"], switched["layersDone"],
                          switched["speed"], switched["stalled"]), (0, 0, 0, 0, False))
        end = self.reports[-1]
        self.assertEqual((end["downloaded"], end["layersTotal"], end["layersDone"]), (80, 1, 1))

    def test_slow_start_guard_spares_manual_pulls_large_transfers_and_extraction(self):
        for mode, item in (("hub", event("z", "Downloading", 1, 2)),
                           ("auto", event("z", "Already exists")),
                           ("auto", event("z", "Download complete")),
                           ("auto", event("z", "Downloading", 4 * 1024**2, 8 * 1024**2)),
                           ("auto", event("z", "Extracting", 1, 2))):
            with self.subTest(mode=mode, item=item), delayed_first_event(46):
                self.assertEqual(self.uncached(chunked(item), inspected("hub"), source=mode), IMAGE_ID)
                self.assert_routes("hub", reinspect=True)

    def test_never_pull_on_bad_inspect_or_wrong_platform(self):
        for bad in (inspected(Id="bad"), inspected(RepoDigests=["other/" + EXPECTED]),
                    inspected(Architecture="arm64"), inspected(Os="windows"),
                    Reply(200, b"PRIVATE"), Reply(403), Reply(500)):
            with self.subTest(bad=bad):
                with self.assertRaises(wx.ImageError):
                    self.run_image(bad)
                self.assertEqual(self.requests, [inspect_request("system")])
        # The exact digest of a different registry is not a match for this inspection.
        with self.assertRaisesRegex(wx.ImageError, "校验失败"):
            self.run_image(Reply(404), inspected("ghcr"))
        self.assertEqual(self.requests, [inspect_request("system"), inspect_request("hub")])

    def test_no_success_without_final_digest_check(self):
        for reply in (Reply(404), inspected(RepoDigests=[]), inspected("system"),
                      inspected("hub", Id="sha256:" + "f" * 63),
                      inspected("hub", Architecture="arm64"),
                      inspected(RepoDigests=[REFS["hub"] + "0"])):
            with self.subTest(reply=reply):
                with self.assertRaisesRegex(wx.ImageError, "校验失败"):
                    self.uncached(chunked({"status": "Pull complete"}), reply)
                self.assert_routes("hub", reinspect=True)

    def test_integrity_disk_and_permission_failures_never_try_another_route(self):
        for failure, expected in (
            (chunked({"error": "digest mismatch PRIVATE"}), "校验失败"),
            (Reply(503, b"checksum mismatch PRIVATE"), "校验失败"),
            (Reply(500, b"disk quota exceeded PRIVATE"), "空间不足"),
            (chunked({"errorDetail": {"message": "no space left on device PRIVATE"}}), "空间不足"),
            (Reply(403, b"permission denied PRIVATE"), "下载失败"),
            (Reply(503, b"x509: certificate verification error PRIVATE"), "下载失败"),
            (Reply(200, b"PRIVATE\n"), "不完整"),
        ):
            with self.subTest(expected=expected):
                with self.assertRaisesRegex(wx.ImageError, expected) as caught:
                    self.uncached(failure)
                self.assertNotIn("PRIVATE", str(caught.exception))
                self.assert_routes("hub")

    def test_failures_are_sanitized_and_closed(self):
        for failure, expected in (
            (Reply(500, b"no space left on device /PRIVATE"), "空间不足"),
            (Reply(429, b"PRIVATE"), "频率"),
            (chunked({"errorDetail": {"message": "PRIVATE"}}), "下载失败"),
            (chunked({"error": "i/o timeout PRIVATE"}), "超时"),
            (TimeoutError("/PRIVATE"), "超时"),
            (ConnectionError("/PRIVATE"), "Docker"),
            (Reply(200, b"PRIVATE\n"), "不完整"),
            (Reply(200, b"x" * 70000), "不完整"),
            (chunked(event("x", "Downloading", -1, 3)), "不完整"),
        ):
            with self.subTest(expected=expected), self.assertRaisesRegex(wx.ImageError, expected) as caught:
                self.uncached(failure, source="system")
            self.assertNotIn("PRIVATE", str(caught.exception))

    def test_stop_before_request_and_during_transfer(self):
        with self.assertRaisesRegex(wx.ImageError, "已停止"):
            self.run_image(stopping=lambda: True)
        self.assertEqual(self.requests, [])
        with self.assertRaisesRegex(wx.ImageError, "已停止"):
            self.uncached(chunked(event("a", "Downloading", 5, 20), {"error": "connection reset"}),
                          stopping=lambda: bool(self.reports and self.reports[-1]["downloaded"]))
        self.assert_routes("hub")

    def test_stop_before_pull_does_not_request_download(self):
        with self.assertRaisesRegex(wx.ImageError, "已停止"):
            self.uncached(stopping=lambda: any(r["phase"] == "downloading" for r in self.reports))
        self.assert_routes()

    def test_no_progress_timeout(self):
        # A stream may keep sending non-progress lines without timing out at
        # the socket level. Repeated banners do not reset the inactivity timer.
        with delayed_first_event(121), self.assertRaisesRegex(wx.ImageError, "超时"):
            self.uncached(chunked({"status": "Pulling from PRIVATE"}), source="system")
        self.assert_routes("system")

    def test_no_traffic_is_visible_and_cancellable(self):
        waiting = threading.Event()

        class Blocked(Reply):
            def read1(self, size):
                waiting.wait(2)
                return b""

        class FakeSocket:
            def shutdown(self, how):
                waiting.set()

        with patch.object(FakeConnection, "sock", FakeSocket(), create=True), \
                patch.object(wx, "_STALL_SECONDS", 0.05), self.assertRaisesRegex(wx.ImageError, "已停止"):
            self.uncached(Blocked(200), stopping=lambda: any(r["stalled"] for r in self.reports))
        self.assert_routes("hub")
        self.assertTrue(waiting.is_set())
        self.assertEqual(self.reports[-1]["speed"], 0)

    def test_speed_is_bytes_per_second_and_no_input_event_is_fabricated(self):
        with patch.object(wx.time, "monotonic", side_effect=[0, 1, 2, 23]):
            progress = wx._Progress("amd64", self.reports.append)
            progress.receive(event("a", "Downloading", 200, 800))
            progress.phase = "downloading"
            progress.report()
            progress.report()
        self.assertEqual(self.reports[0]["speed"], 100)
        self.assertEqual(self.reports[1]["speed"], 0)
        self.assertTrue(self.reports[1]["stalled"])
        self.assertEqual(self.reports[1]["downloaded"], 200)

    def test_unsupported_arch_has_no_side_effects(self):
        with self.assertRaisesRegex(wx.ImageError, "ARM64"):
            self.run_image(arch="armv7l")
        self.assertEqual(self.requests, [])


if __name__ == "__main__":
    unittest.main()
