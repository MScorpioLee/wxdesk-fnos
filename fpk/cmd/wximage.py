"""Inspect and pull only the wxdesk image through a supplied local Engine connection."""

import json
import platform
import queue
import re
import socket
import threading
import time
from contextlib import closing, suppress
from urllib.parse import urlencode


IMAGE = "linuxserver/weixin@sha256:ea34aa80f04c4ca9849e42869ab23099c5bb2dad38009f11c07ad934a1175ab0"
# Only an enum crosses the control socket. All references pin the same OCI
# index; unqualified names use the NAS daemon's configured Docker Hub mirrors.
_REFS = {"system": IMAGE, "hub": "registry-1.docker.io/" + IMAGE, "ghcr": "ghcr.io/" + IMAGE}
_NAMES = {"system": "飞牛 Docker 设置", "hub": "Docker Hub 直连", "ghcr": "GitHub 容器仓库"}
_AUTO = ("hub", "ghcr", "system")
_START_WINDOW = 45
_MIN_START_BYTES = 4 * 1024**2
_ARCHES = {"amd64": "amd64", "x86_64": "amd64", "aarch64": "arm64", "arm64": "arm64"}
_SIZE = {"amd64": 1094106414, "arm64": 1068073431}
_IMAGES = "/v1.41/images/"
_INVALID = "Docker 返回的镜像信息不完整，请检查 Docker 后重试。"
_VERIFY = "微信镜像版本或架构校验失败，已停止启动。"
_TIMEOUT = "下载微信镜像超时，请检查 NAS 网络和 Docker 镜像源后重试。"
_PULL_FAILED = "微信镜像下载失败，请检查 NAS 网络、镜像源和 Docker 存储空间。"
_STOPPED = "已停止准备微信镜像。"
_STALL_SECONDS = 20
_PULL_TIMEOUT = 120
_MAX_LINE = 65536


class ImageError(Exception):
    """Only the fixed, local messages in this module may reach the UI."""


class _RetrySource(ImageError):
    """A registry problem. Never retry local validation, disk or permission errors."""


def _check_stop(stopping):
    if stopping():
        raise ImageError(_STOPPED)


def _failure(status, data):
    # Never surface registry URLs, proxy credentials, paths or raw daemon errors.
    text = str(data).lower()
    if "no space left" in text or "disk quota exceeded" in text:
        return ImageError("Docker 存储空间不足，请释放空间后重试。")
    if any(s in text for s in ("digest mismatch", "checksum mismatch", "verification failed", "invalid checksum")):
        return ImageError(_VERIFY)
    if status in (401, 403) or any(s in text for s in (
            "permission denied", "access denied", "unauthorized", "certificate", "x509:")):
        return ImageError(_PULL_FAILED)
    if status == 429 or "toomanyrequests" in text or "rate limit" in text:
        return _RetrySource("镜像源限制了下载频率，请稍后重试。")
    if "timeout" in text or "timed out" in text:
        return _RetrySource(_TIMEOUT)
    if status in (404, 502, 503, 504) or re.search(r"\beof\b", text) or any(s in text for s in (
            "connection reset", "connection refused", "no such host", "network is unreachable",
            "manifest unknown", "bad gateway", "service unavailable",
            "no route to host", "gateway timeout", "temporary failure in name resolution")):
        return _RetrySource(_PULL_FAILED)
    return ImageError(_PULL_FAILED)


def _inspect(connect, arch, source):
    reference = _REFS[source]
    with closing(connect(8)) as conn:
        conn.request("GET", _IMAGES + reference + "/json")
        with closing(conn.getresponse()) as response:
            if response.status == 404:
                return None
            if response.status != 200:
                raise ImageError("无法检查本地微信镜像，请确认 Docker 已启用且允许访问。")
            body = response.read(2**20 + 1)
            if len(body) > 2**20:
                raise ImageError(_INVALID)
            info = json.loads(body)
    if not isinstance(info, dict):
        raise ImageError(_INVALID)
    digests = info.get("RepoDigests")
    image_id = info.get("Id")
    prefixes = ("", "docker.io/", "index.docker.io/") if source == "system" else ("",)
    if (not isinstance(digests, list) or
            not any(prefix + reference in digests for prefix in prefixes) or
            info.get("Os") != "linux" or info.get("Architecture") != arch or
            not isinstance(image_id, str) or not re.fullmatch("sha256:[0-9a-f]{64}", image_id)):
        raise ImageError(_VERIFY)
    return image_id


def _lines(response):
    # http.client removes HTTP chunk framing. A JSON line may span many chunks.
    read = getattr(response, "read1", response.read)
    pending = b""
    while chunk := read(16384):
        *lines, pending = (pending + chunk).split(b"\n")
        for line in lines:
            if len(line) > _MAX_LINE:
                raise ImageError(_INVALID)
            if line.strip():
                yield line
        if len(pending) > _MAX_LINE:
            raise ImageError(_INVALID)
    if pending.strip():
        yield pending


class _Progress:
    def __init__(self, arch, publish, label=""):
        self.publish = publish
        self.label = label
        self.total = _SIZE[arch]
        self.layers = {}
        self.downloaded = self.speed = self.sample_bytes = 0
        self.last_change = self.last_bytes = self.sample = time.monotonic()
        self.phase = "checking"

    def receive(self, event):
        if not isinstance(event, dict):
            raise ImageError(_INVALID)
        if event.get("error") or event.get("errorDetail"):
            raise _failure(200, event)
        status, key = event.get("status"), event.get("id")
        if status not in ("Pulling fs layer", "Waiting", "Downloading", "Verifying Checksum",
                          "Download complete", "Extracting", "Pull complete", "Already exists"):
            return
        if not isinstance(key, str) or not 0 < len(key) <= 80:
            return
        if key not in self.layers and len(self.layers) >= 256:
            raise ImageError(_INVALID)
        old = self.layers.get(key, ("", 0, 0, 0))
        _, received, size, _ = old
        detail = event.get("progressDetail") or {}
        if not isinstance(detail, dict):
            raise ImageError(_INVALID)
        current, total = detail.get("current", 0), detail.get("total", 0)
        if any(type(n) is not int or n < 0 for n in (current, total)):
            raise ImageError(_INVALID)
        # Count each compressed layer once. Extraction counts uncompressed bytes,
        # and cached layers contribute no downloaded bytes at all.
        if status == "Downloading":
            size = total or size
            received = max(received, current)
        elif status in ("Download complete", "Pull complete"):
            received = max(received, size)
        state = (status, received, size, current)
        if state == old:
            return
        self.layers[key] = state
        self.last_change = time.monotonic()
        if received > old[1]:
            self.downloaded += received - old[1]
            if self.downloaded > self.total:
                raise ImageError(_INVALID)
            self.last_bytes = self.last_change
        states = {item[0] for item in self.layers.values()}
        self.phase = "extracting" if "Extracting" in states and "Downloading" not in states else "downloading"

    def report(self, phase=None):
        now = time.monotonic()
        phase = phase or self.phase
        elapsed = now - self.sample
        if elapsed >= 1:
            self.speed = int((self.downloaded - self.sample_bytes) / elapsed)
            self.sample_bytes, self.sample = self.downloaded, now
        stalled = phase != "checking" and now - self.last_change >= _STALL_SECONDS
        message = {"checking": "正在核对本地微信镜像。", "downloading": "正在下载微信镜像。",
                   "extracting": "正在解压微信镜像。"}[phase]
        if stalled:
            message = "Docker 暂未报告新进度，正在等待。"
        elif phase == "downloading" and any(s[0] == "Already exists" for s in self.layers.values()):
            message = "已复用本地缓存，下载量仅统计本次传输。"
        self.publish(dict(phase=phase, downloaded=self.downloaded, total=self.total,
                          speed=self.speed if phase == "downloading" and now - self.last_bytes < 3 else 0,
                          layersDone=sum(s[0] in ("Already exists", "Pull complete") for s in self.layers.values()),
                          layersTotal=len(self.layers), message=self.label + message, stalled=stalled))


def _pull(connect, arch, progress, stopping, source, check_start):
    name, digest = _REFS[source].split("@")
    path = _IMAGES + "create?" + urlencode({"fromImage": name, "tag": digest, "platform": "linux/" + arch})
    events = queue.Queue(maxsize=32)
    cancelled = threading.Event()
    conn = connect(_PULL_TIMEOUT)
    active_socket = None

    def send(value):
        while not cancelled.is_set():
            try:
                events.put(value, timeout=0.2)
                return
            except queue.Full:
                pass

    def read_stream():
        # Polling in the caller keeps cancellation and stall reporting working
        # even while Docker is waiting for the registry's first response.
        nonlocal active_socket
        try:
            with closing(conn):
                if cancelled.is_set():
                    return
                conn.request("POST", path, body=b"")
                # getresponse() can detach the socket on Connection: close.
                active_socket = getattr(conn, "sock", None)
                if cancelled.is_set():
                    return
                with closing(conn.getresponse()) as response:
                    if response.status != 200:
                        raise _failure(response.status, response.read(8192))
                    for line in _lines(response):
                        if cancelled.is_set():
                            return
                        send(line)
        except Exception as error:
            send(error)
        else:
            send(None)

    reader = threading.Thread(target=read_stream, name="wximage-read", daemon=True)
    reader.start()
    started = time.monotonic()
    next_report = 0
    try:
        while True:
            _check_stop(stopping)
            try:
                item = events.get(timeout=0.5)
            except queue.Empty:
                item = b""
            if item is None:
                break
            if isinstance(item, Exception):
                raise item
            before = progress.phase
            if item:
                progress.receive(json.loads(item))
            now = time.monotonic()
            if now >= next_report or progress.phase != before:
                progress.report()
                next_report = now + 0.5
            # Switch a slow first route only near the start. Do not throw away
            # a substantial transfer, or interrupt extraction of cached layers.
            if progress.downloaded >= _MIN_START_BYTES or progress.phase == "extracting":
                check_start = False
            if check_start and now - started >= _START_WINDOW:
                complete = ("Pull complete", "Already exists", "Download complete")
                if not progress.layers or any(s[0] not in complete for s in progress.layers.values()):
                    raise _RetrySource("当前线路下载过慢。")
            if now - progress.last_change >= _PULL_TIMEOUT:
                raise _RetrySource(_TIMEOUT)
    finally:
        cancelled.set()
        if reader.is_alive():
            with suppress(OSError, AttributeError):
                active_socket.shutdown(socket.SHUT_RDWR)
            reader.join(timeout=1)
            if reader.is_alive() and not stopping():
                raise ImageError(_TIMEOUT)


def ensure_image(connect, publish, stopping, source="auto"):
    """Use a verified local image from any known source before network I/O."""
    try:
        _check_stop(stopping)
        if not isinstance(source, str) or source not in ("auto", *_REFS):
            raise ImageError("不支持此下载线路。")
        arch = _ARCHES.get(platform.machine().lower())
        if not arch:
            raise ImageError("此微信镜像只支持 x86-64 和 ARM64 设备。")
        progress = _Progress(arch, publish)
        progress.report()
        _check_stop(stopping)
        for cached in _REFS:
            image_id = _inspect(connect, arch, cached)
            _check_stop(stopping)
            if image_id is not None:
                return image_id
        routes = _AUTO if source == "auto" else (source,)
        for index, route in enumerate(routes):
            _check_stop(stopping)
            label = ("已切换至" if index else "") + _NAMES[route] + " · "
            progress = _Progress(arch, publish, label)
            progress.phase = "downloading"
            progress.report()
            _check_stop(stopping)
            try:
                _pull(connect, arch, progress, stopping, route, source == "auto" and index == 0)
            except (_RetrySource, TimeoutError):
                _check_stop(stopping)
                if index == len(routes) - 1:
                    raise
                continue
            _check_stop(stopping)
            progress.report("checking")
            _check_stop(stopping)
            image_id = _inspect(connect, arch, route)
            _check_stop(stopping)
            if image_id is None:
                raise ImageError(_VERIFY)
            return image_id
    except ImageError:
        raise
    except TimeoutError:
        raise ImageError(_TIMEOUT) from None
    except (ValueError, RecursionError):
        raise ImageError(_INVALID) from None
    except Exception:
        raise ImageError("无法完成微信镜像检查或下载，请确认 Docker 已运行后重试。") from None
