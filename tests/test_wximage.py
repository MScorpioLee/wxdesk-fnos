"""No socket or Docker access. Run python3 -B -m unittest discover -s tests -p test_wximage.py."""

import http.client
import io
import json
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "fpk" / "cmd"))
import wximage as wx

sys.path.pop(0)
IMAGE_ID = "sha256:" + "d" * 64
EXPECTED = "linuxserver/weixin@sha256:ea34aa80f04c4ca9849e42869ab23099c5bb2dad38009f11c07ad934a1175ab0"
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


def inspected(**changes):
    data = dict(Id=IMAGE_ID, RepoDigests=[EXPECTED], Architecture="amd64", Os="linux")
    return Reply(200, {**data, **changes})


def event(key, status, current=0, total=0):
    return dict(id=key, status=status, progressDetail=dict(current=current, total=total))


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

    def run_image(self, *replies, arch="x86_64", stopping=lambda: False):
        pending = iter(replies)

        def connect(timeout):
            self.assertGreater(timeout, 0)
            conn = FakeConnection(next(pending), self.requests)
            self.connections.append(conn)
            return conn

        def publish(report):
            self.assertEqual(set(report), FIELDS)
            self.assertIn(report["phase"], {"checking", "downloading", "extracting"})
            self.assertNotIn("PRIVATE", report["message"])
            self.assertIsInstance(report["stalled"], bool)
            self.reports.append(report)

        with patch.object(wx.platform, "machine", return_value=arch):
            return wx.ensure_image(connect, publish, stopping)

    def tearDown(self):
        self.assertTrue(all(c.closed for c in self.connections))

    def test_pinned_local_hit_never_pulls(self):
        self.assertEqual(wx.IMAGE, EXPECTED)
        self.assertEqual(self.run_image(inspected(RepoDigests=["docker.io/" + EXPECTED])), IMAGE_ID)
        self.assertEqual(self.requests, [("GET", "/v1.41/images/" + EXPECTED + "/json", None)])
        self.assertEqual(self.reports[-1]["phase"], "checking")
        self.assertEqual(self.reports[-1]["downloaded"], 0)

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
        self.assertEqual(self.run_image(Reply(404), stream, inspected()), IMAGE_ID)
        self.assertEqual([r[0] for r in self.requests], ["GET", "POST", "GET"])
        self.assertEqual(self.requests[0], self.requests[2])
        parsed = urlsplit(self.requests[1][1])
        self.assertEqual(parsed.path, "/v1.41/images/create")
        self.assertEqual(parse_qs(parsed.query), {"fromImage": ["linuxserver/weixin"],
                         "tag": [EXPECTED.split("@")[1]], "platform": ["linux/amd64"]})
        self.assertIn("extracting", [r["phase"] for r in self.reports])
        end = self.reports[-1]
        self.assertEqual((end["phase"], end["downloaded"], end["total"]), ("checking", 80, 1094106414))
        self.assertEqual((end["layersDone"], end["layersTotal"]), (3, 3))
        self.assertEqual(end["speed"], 0)

    def test_cached_arm_layers_report_no_transferred_bytes(self):
        self.run_image(Reply(404), chunked(event("z", "Already exists")),
                       inspected(Architecture="arm64"), arch="aarch64")
        self.assertIn("platform=linux%2Farm64", self.requests[1][1])
        self.assertTrue(all(r["total"] == 1068073431 and r["downloaded"] == 0 for r in self.reports))
        self.assertEqual(self.reports[-1]["layersDone"], 1)

    def test_never_pull_on_bad_inspect_or_wrong_platform(self):
        for bad in (inspected(Id="bad"), inspected(RepoDigests=["other/" + EXPECTED]),
                    inspected(Architecture="arm64"), inspected(Os="windows"),
                    Reply(200, b"PRIVATE"), Reply(403), Reply(500)):
            with self.subTest(bad=bad), self.assertRaises(wx.ImageError):
                self.run_image(bad)
        self.assertTrue(all(r[0] == "GET" for r in self.requests))

    def test_no_success_without_final_digest_check(self):
        for reply in (Reply(404), inspected(RepoDigests=[]), inspected(Id="sha256:" + "f" * 63)):
            with self.subTest(reply=reply), self.assertRaisesRegex(wx.ImageError, "校验失败"):
                self.run_image(Reply(404), chunked({"status": "Pull complete"}), reply)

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
                self.run_image(Reply(404), failure)
            self.assertNotIn("PRIVATE", str(caught.exception))

    def test_stop_before_request_and_during_transfer(self):
        with self.assertRaisesRegex(wx.ImageError, "已停止"):
            self.run_image(stopping=lambda: True)
        self.assertEqual(self.requests, [])
        with self.assertRaisesRegex(wx.ImageError, "已停止"):
            self.run_image(Reply(404), chunked(event("a", "Downloading", 5, 20)),
                           stopping=lambda: bool(self.reports and self.reports[-1]["downloaded"]))
        self.assertEqual(len(self.requests), 2)

    def test_stop_before_pull_does_not_request_download(self):
        with self.assertRaisesRegex(wx.ImageError, "已停止"):
            self.run_image(Reply(404), stopping=lambda: any(r["phase"] == "downloading" for r in self.reports))
        self.assertEqual([req[0] for req in self.requests], ["GET"])

    def test_no_progress_timeout(self):
        # A stream may keep sending non-progress lines without timing out at
        # the socket level. Repeated banners do not reset the inactivity timer.
        with patch.object(wx, "_PULL_TIMEOUT", 0.000001), self.assertRaisesRegex(wx.ImageError, "超时"):
            self.run_image(Reply(404), chunked({"status": "Pulling from PRIVATE"}))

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
            self.run_image(Reply(404), Blocked(200), stopping=lambda: any(r["stalled"] for r in self.reports))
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
