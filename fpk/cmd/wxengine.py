"""fnOS-only supervisor. No public listener and no generic Docker control API."""
import fcntl
import grp
import http.client
import json
import os
from pathlib import Path
import pwd
import re
import signal
import socket
import stat
import subprocess
import sys
import threading
import time
from contextlib import closing, suppress
from dataclasses import dataclass

CMD = Path(__file__).resolve().parent
if __name__ == '__main__':
    # cmd/main verifies this immutable directory before invoking isolated Python.
    if CMD != Path('/var/apps/wxdesk/cmd') or os.getuid() != 0:
        raise SystemExit(1)
    sys.path.insert(0, str(CMD))
from wximage import ensure_image, ImageError

NAME = 'wxdesk-weixin'
LABEL = 'org.wxdesk.managed'
PROFILE = 'org.wxdesk.profile'
CLIPBOARD = 'org.wxdesk.clipboard'
OPEN = 'org.wxdesk.open'
PROBE_INTERVAL = 8
USAGE_INTERVAL = 16
PREFIX = '/v1.41/containers/'
INVALID_STORAGE = '存储授权或目录已变化，请在飞牛检查挂载和应用权限。'
IMAGE_SOURCES = ('auto', 'hub', 'ghcr', 'system')


def checked_source(source):
    if type(source) is not str or source not in IMAGE_SOURCES:
        raise ImageError('镜像源选项无效。')
    return source


def image_id(connect, publish, stopping, source):
    # Keep the original three-argument downloader contract in automatic mode.
    if checked_source(source) == 'auto':
        return ensure_image(connect, publish, stopping)
    return ensure_image(connect, publish, stopping, source)


class LocalEngine(http.client.HTTPConnection):
    def __init__(self, timeout):
        super().__init__('localhost', timeout=timeout)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect('/var/run/docker.sock')


class EngineUnavailable(ImageError):
    """A transient API refusal is not evidence that a running desktop stopped."""


def call(connect, method, path, payload=None, ok=(200,), timeout=12):
    with closing(connect(timeout)) as conn:
        body = None if payload is None else json.dumps(payload).encode()
        conn.request(method, PREFIX + path, body=body, headers={'Content-Type': 'application/json'})
        with closing(conn.getresponse()) as response:
            data = response.read(2**20)
            if response.status not in ok:
                if method == 'GET':
                    raise EngineUnavailable('Docker 暂时无法查询微信容器状态，请稍后重试。')
                if response.status == 409:
                    raise ImageError('容器名已被占用，请检查 NAS 上原有的微信工作台。')
                if b'no space left' in data.lower():
                    raise ImageError('NAS 的 Docker 存储空间不足，请释放空间后重试。')
                raise ImageError('Docker 未能创建或启动微信容器，请检查挂载路径及 Docker 日志。')
            return json.loads(data) if data and response.status in (200, 201) else {}


def valid_id(value):
    if not isinstance(value, str) or not re.fullmatch('[a-f0-9]{64}', value):
        raise ImageError('Docker 返回的微信容器标识无效。')
    return value


def container_name(profile):
    if not isinstance(profile, str) or not re.fullmatch('[1-9][0-9]?', profile):
        raise ImageError('微信账号编号无效。')
    return NAME if profile == '1' else NAME + '-' + profile


@dataclass(frozen=True)
class Owned:
    key: str
    profile: str
    mounts: tuple


def managed(connect, profile, mounts, key=None, *, allow_previous=False):
    """Check ownership against immutable bindings, even after the lease expires."""
    name = container_name(profile)
    info = call(connect, 'GET', (valid_id(key) if key else name) + '/json', ok=(200, 404), timeout=3)
    if not info:
        return None
    labels = info.get('Config', {}).get('Labels') or {}
    # Only exact previous layouts may be retired. Newly created and running
    # desktops must always advertise both helpers and bind them read-only.
    helpers = (labels.get(CLIPBOARD, ''), labels.get(OPEN, ''))
    legacy = allow_previous and OPEN not in labels
    pre_clipboard = legacy and CLIPBOARD not in labels
    if (info.get('Name') != '/' + name or labels.get(LABEL) != '1' or
            labels.get(PROFILE, '1' if pre_clipboard else None) != profile or
            helpers != ('' if pre_clipboard else '1', '' if legacy else '1') or
            (key and info.get('Id') != key)):
        raise ImageError('同名容器不属于当前微信账号，已停止操作。')
    # Inspect reports live mounts by Destination and RW. A not-yet-started
    # container can have only the original HostConfig mount declarations.
    actual = info.get('Mounts') or info.get('HostConfig', {}).get('Mounts') or []
    wanted = {dest: (str(path), ro) for path, dest, ro in mounts}
    # 0.2.11 predates the open helper, 0.2.10 also predates clipboard.
    if legacy:
        wanted.pop('/opt/wxdesk-open.py')
    if pre_clipboard:
        wanted.pop('/opt/wxdesk-clipboard.py')
    for mount in actual:
        dest = mount.get('Destination', mount.get('Target'))
        readonly = not mount['RW'] if 'RW' in mount else mount.get('ReadOnly', False)
        if (mount.get('Type') != 'bind' or
                wanted.pop(dest, None) != (mount.get('Source'), readonly)):
            raise ImageError('微信容器的挂载来源与当前账号不符，已停止操作。')
    if wanted:
        raise ImageError('微信容器的挂载不完整，已停止操作。')
    valid_id(info.get('Id'))
    return info


def retire(connect, owner):
    # Recheck by full ID before either mutation. Never delete volumes, images
    # or foreign containers, including after a rename during shutdown.
    key = valid_id(owner.key)
    if managed(connect, owner.profile, owner.mounts, key, allow_previous=True):
        call(connect, 'POST', key + '/stop?t=40', ok=(204, 304, 404), timeout=44)
        if managed(connect, owner.profile, owner.mounts, key, allow_previous=True):
            call(connect, 'DELETE', key, ok=(204, 404), timeout=5)


def memory_bytes(connect, key):
    """Linux container working set, including the desktop and video encoder."""
    try:
        sample = call(connect, 'GET', valid_id(key) + '/stats?stream=false&one-shot=true', timeout=3)
        if sample.get('id', key) != key:
            return None
        memory = sample.get('memory_stats') or {}
        stats = memory.get('stats') or {}
        used = memory.get('usage')
        cached = stats.get('total_inactive_file', stats.get('inactive_file'))
        if type(used) is int and type(cached) is int and 0 <= cached <= used:
            return used - cached
    except (OSError, http.client.HTTPException, ImageError, ValueError, AttributeError, RecursionError):
        pass  # Metrics are optional and cannot change this account's lifecycle.
    return None


def checked_dir(path, uid, private=True):
    st = path.lstat()
    if (not stat.S_ISDIR(st.st_mode) or st.st_uid != uid or
            (private and st.st_mode & 0o077) or path.resolve(strict=True) != path):
        raise ImageError(INVALID_STORAGE)
    return f'{st.st_dev}:{st.st_ino}'


def allowed_volume(path):
    return (len(path.parts) >= 4 and re.fullmatch(r'vol[0-9]+', path.parts[1])
            and all(not p.startswith(('@', '.')) for p in path.parts[2:]))


def account_dir(var, profile):
    container_name(profile)
    return var if profile == '1' else var / 'accounts' / profile


def private_value(path, uid):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as data:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != uid or
                info.st_nlink != 1 or info.st_mode & 0o077 or info.st_size > 128):
            raise ImageError(INVALID_STORAGE)
        return data.read(129).decode('ascii').removesuffix('\n')


def mount_sources(var, share, uid, profile='1'):
    # Resolve only the package's two designated links, verify local, package-
    # owned leaves and the renewable lease. The container rechecks dev:ino
    # before starting its init, and exits when the lease is no longer valid.
    try:
        var = account_dir(var, profile)
        if profile != '1':
            checked_dir(var.parent, uid)
            checked_dir(var, uid)
        for item in ['internal', 'mounts', 'transport']:
            checked_dir(var / item, uid)
        internal = var / 'internal'
        if (private_value(internal / 'uid', uid) != str(uid) or
                private_value(internal / 'gid', uid) != str(pwd.getpwuid(uid).pw_gid) or
                not re.fullmatch('[0-9a-f]{64}', private_value(internal / 'password', uid))):
            raise ImageError(INVALID_STORAGE)
        stamp, home_id, box_id = private_value(internal / 'mounts.ready', uid).split()
        if not 0 <= time.time() - int(stamp) <= 50:
            raise ImageError(INVALID_STORAGE)
        home, box = (Path(os.readlink(var / 'mounts' / key)) for key in ('profile', 'exchange'))
        if home.parent == var / 'profile':
            legacy = profile == '1' and (box == share or box.parent == share)
            if not legacy or box.resolve(strict=True) != box or not box.is_dir():
                raise ImageError(INVALID_STORAGE)
            info = box.lstat()
            actual_box = f'{info.st_dev}:{info.st_ino}'
        else:
            if not (allowed_volume(home) and allowed_volume(box) and
                    home.parts[-2:] == ('微信工作台资料', 'home') and box.name == '微信工作台收发'):
                raise ImageError(INVALID_STORAGE)
            checked_dir(home.parent, uid)
            actual_box = checked_dir(box, uid)
        if checked_dir(home, uid, False) != home_id or actual_box != box_id:
            raise ImageError(INVALID_STORAGE)
        return home, box
    except (OSError, ValueError, RuntimeError) as exc:
        raise ImageError(INVALID_STORAGE) from exc


def bindings(var, share, uid, profile):
    home, box = mount_sources(var, share, uid, profile)
    root = account_dir(var, profile)
    return ((CMD / 'weixin-start.sh', '/opt/wxdesk-start.sh', True),
            (CMD / 'mounts.sh', '/opt/wxdesk-mounts.sh', True),
            (CMD / 'wxclipboard.py', '/opt/wxdesk-clipboard.py', True),
            (CMD / 'wxopen.py', '/opt/wxdesk-open.py', True),
            (root / 'internal', '/run-wxdesk', True),
            (root / 'transport', '/wxdesk-transport', False),
            (home, '/config', False), (box, '/exchange', False))


def desktop(image, mounts, profile):
    binds = [{'Type': 'bind', 'Source': str(src), 'Target': dest, 'ReadOnly': ro}
             for src, dest, ro in mounts]
    return {'Image': image, 'Labels': {LABEL: '1', PROFILE: profile, CLIPBOARD: '1', OPEN: '1'},
            'Entrypoint': ['/bin/bash', '/opt/wxdesk-start.sh'], 'Cmd': [],
            'Env': json.loads((CMD / 'desktop.json').read_text(encoding='utf8')),
            'HostConfig': {'Mounts': binds, 'Init': False, 'ShmSize': 1024**3,
                           'RestartPolicy': {'Name': 'no'},
                           'LogConfig': {'Type': 'json-file', 'Config': {'max-size':'4m','max-file':'2'}}}}


def launch(connect, publish, stopping, var, share, uid, profile='1', image_for=None, reserve=None, source='auto'):
    checked_source(source)
    mounts = bindings(var, share, uid, profile)
    if reserve:
        reserve(profile, mounts)
    previous = managed(connect, profile, mounts, allow_previous=True)
    if image_for:
        image = image_for(publish, stopping) if source == 'auto' else image_for(publish, stopping, source)
    else:
        image = image_id(connect, publish, stopping, source)
    if stopping():
        return None
    publish({'phase': 'starting', 'message': '正在准备存储挂载和微信桌面…'})
    if previous:
        retire(connect, Owned(previous['Id'], profile, mounts))
    if stopping():
        return None
    if mounts != bindings(var, share, uid, profile):
        raise ImageError(INVALID_STORAGE)
    spec = desktop(image, mounts, profile)
    created = call(connect, 'POST', 'create?name=' + container_name(profile), spec, ok=(201,), timeout=40)
    owner = Owned(valid_id(created.get('Id')), profile, mounts)
    try:
        if not stopping() and managed(connect, profile, mounts, owner.key):
            call(connect, 'POST', owner.key + '/start', ok=(204, 304), timeout=30)
            return owner
        if not stopping():
            raise ImageError('微信容器在启动前已失效，请重试。')
    except Exception:
        with suppress(Exception):
            retire(connect, owner)
        raise
    retire(connect, owner)
    return None


class SharedImage:
    """Only one digest pull at a time. A paused subscriber leaves the others running."""
    def __init__(self, connect):
        self.connect = connect
        self.lock = threading.Lock()
        self.active = None

    def get(self, publish, stopping, source='auto'):
        checked_source(source)
        with self.lock:
            job = self.active
            if job is None or job.done.is_set() or job.cancelled.is_set():
                # The source only selects a transport for this one digest.
                # Later subscribers join the first pull without redirecting it.
                job = self.active = Pull(self.connect, source)
                job.listeners.add(publish)
                threading.Thread(target=job.run, daemon=True).start()
            else:
                with job.lock:
                    job.listeners.add(publish)
                    if job.last:
                        publish(job.last)
        try:
            while not job.done.wait(0.25):
                if stopping():
                    return None
            if job.error:
                raise job.error
            return job.result
        finally:
            with self.lock, job.lock:
                job.listeners.discard(publish)
                if not job.listeners:
                    job.cancelled.set()


class Pull:
    def __init__(self, connect, source='auto'):
        self.connect = connect
        self.source = checked_source(source)
        self.listeners = set()
        self.lock = threading.Lock()
        self.cancelled = threading.Event()
        self.done = threading.Event()
        self.last = self.result = self.error = None

    def broadcast(self, event):
        with self.lock:
            self.last = event
            for publish in self.listeners:
                publish(event)

    def run(self):
        try:
            self.result = image_id(self.connect, self.broadcast, self.cancelled.is_set, self.source)
        except Exception as exc:
            self.error = exc
        finally:
            self.done.set()


class Account:
    """One serial lifecycle per profile. Pause and shutdown never block the command reader."""
    def __init__(self, profile, supervisor):
        self.profile = profile
        self.supervisor = supervisor
        self.lock = threading.Lock()
        self.wake = threading.Event()
        self.source = 'auto'
        self.cancelled = threading.Event()
        self.cancelled.set()
        self.worker = threading.Thread(target=self.run, name='wxdesk-' + profile, daemon=True)
        self.worker.start()

    def request(self, install, source='auto'):
        checked_source(source)
        with self.lock:
            if not install:
                self.cancelled.set()
            elif self.cancelled.is_set():
                self.source = source
                self.cancelled = threading.Event()
                self.wake.set()

    def run(self):
        host = self.supervisor
        while self.wake.wait():
            with self.lock:
                self.wake.clear()
                cancel = self.cancelled
                source = self.source
            if host.closed.is_set():
                return
            if cancel.is_set():
                continue
            def publish(event):
                if not cancel.is_set():
                    host.publish(self.profile, event)
            owner = None
            message = None
            try:
                owner = launch(host.connect, publish, cancel.is_set, host.var, host.share, host.uid,
                               self.profile, host.images.get, host.reserve, source=source)
                if owner and not cancel.is_set():
                    publish({'phase': 'starting', 'started': True, 'message': '微信容器已启动，正在等待桌面连接…'})
                next_usage = 0
                while owner and not cancel.wait(PROBE_INTERVAL):
                    try:
                        info = managed(host.connect, self.profile, owner.mounts, owner.key)
                    except (EngineUnavailable, OSError, http.client.HTTPException, ValueError):
                        continue
                    status = (info or {}).get('State') or {}
                    if not status.get('Running'):
                        owner = None  # retain the stopped container for diagnostics
                        message = ('NAS 可用内存不足，微信容器已退出。' if status.get('OOMKilled')
                                   else '微信容器已退出，请检查 Docker 日志及存储授权后重试。')
                    elif not cancel.is_set() and time.monotonic() >= next_usage:
                        next_usage = time.monotonic() + USAGE_INTERVAL
                        usage = memory_bytes(host.connect, owner.key)
                        if usage is not None:
                            publish({'phase': 'usage', 'memoryBytes': usage})
            except ImageError as exc:
                message = str(exc)
            except (OSError, http.client.HTTPException):
                message = '无法连接 NAS 的 Docker 服务。请在应用中心安装并启用 Docker 后重试。'
            except Exception:
                message = '环境准备未完成，请检查 Docker 和存储设置后重试。'
            finally:
                if owner:
                    with suppress(Exception):
                        retire(host.connect, owner)
                host.release(self.profile)
                with self.lock:
                    report = message and not cancel.is_set()
                    cancel.set()
                    if report:
                        host.publish(self.profile, {'phase': 'error', 'message': message})


class Supervisor:
    def __init__(self, conn, connect, var, share, uid):
        self.conn, self.connect, self.var, self.share, self.uid = conn, connect, var, share, uid
        self.images = SharedImage(connect)
        self.closed = threading.Event()
        self.sending = threading.Lock()
        self.lock = threading.Lock()
        self.active = {}

    def publish(self, profile, event):
        with self.sending:
            if self.closed.is_set():
                return
            try:
                self.conn.sendall(json.dumps({**event, 'profileId': profile}, ensure_ascii=False).encode() + b'\n')
            except OSError:
                self.closed.set()

    def reserve(self, profile, mounts):
        # The profiles have separate secrets and sockets. Never permit two
        # simultaneous desktops on the same database, even via an alias.
        paths = {src for src, dest, _ in mounts if dest in ('/config', '/exchange')}
        ids = {(info.st_dev, info.st_ino) for info in (p.stat() for p in paths)}
        with self.lock:
            for active_paths, active_ids in self.active.values():
                if ids & active_ids or any(a in b.parents or b in a.parents for a in paths for b in active_paths):
                    raise ImageError('该资料或收发目录已由其他微信账号使用，请选择独立目录。')
            self.active[profile] = paths, ids

    def release(self, profile):
        with self.lock:
            self.active.pop(profile, None)


def supervise(conn, child, var, share, uid, connect=LocalEngine):
    host = Supervisor(conn, connect, var, share, uid)
    accounts = {}
    pending = bytearray()
    conn.settimeout(1.0)
    try:
        while not host.closed.is_set() and child.poll() is None:
            try:
                block = conn.recv(1024)
            except socket.timeout:
                continue
            if not block:
                break
            for byte in block:
                if byte != 10:
                    if len(pending) < 32:
                        pending.append(byte)
                    continue
                action = re.fullmatch(rb'(install|pause)(?: ([1-9][0-9]?))?(?: ([a-z]+))?', bytes(pending))
                pending.clear()
                if not action or (action[1] == b'pause' and action[3]):
                    continue
                source = (action[3] or b'auto').decode('ascii')
                if source not in IMAGE_SOURCES:
                    continue
                profile = (action[2] or b'1').decode('ascii')
                if action[1] == b'install' and profile not in accounts:
                    accounts[profile] = Account(profile, host)
                if profile in accounts:
                    accounts[profile].request(action[1] == b'install', source)
    finally:
        host.closed.set()
        for account in accounts.values():
            account.request(False)
            account.wake.set()
        deadline = time.monotonic() + 55
        for account in accounts.values():
            account.worker.join(max(0, deadline - time.monotonic()))
        if child.poll() is None:
            with suppress(subprocess.TimeoutExpired):
                child.wait(timeout=4)
            if child.poll() is None:
                child.terminate()


def gateway_groups(user):
    """Keep only the existing fnOS file-API grant, never inherited root groups."""
    try:
        gid = grp.getgrnam('TrimApiUsers').gr_gid
    except KeyError:
        return '--clear-groups'
    if gid > 0 and gid != user.pw_gid and gid in os.getgrouplist(user.pw_name, user.pw_gid):
        return '--groups=' + str(gid)
    return '--clear-groups'


def main():
    os.umask(0o077)
    user = pwd.getpwnam('docker-wxdesk')
    if not user.pw_uid or not user.pw_gid:
        raise SystemExit(1)
    var, target, share = (Path(os.environ[v]).resolve(strict=True) for v in
                          ('TRIM_PKGVAR', 'TRIM_APPDEST', 'TRIM_DATA_SHARE_PATHS'))
    if (var != Path('/var/apps/wxdesk/var').resolve(strict=True) or
            target != Path('/var/apps/wxdesk/target').resolve(strict=True) or
            not re.fullmatch('/vol[0-9]+/@appdata/wxdesk', str(var)) or
            not re.fullmatch('/vol[0-9]+/@appshare/wxdesk(?:/wxdesk)?', str(share))):
        raise SystemExit(1)
    with open(__file__, 'rb') as lock, closing_pair() as pair:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        parent, side = pair
        env = {'PATH':'/usr/bin:/bin:/usr/sbin:/sbin','LANG':'C.UTF-8',
               'TRIM_APPDEST':str(target),'TRIM_PKGVAR':str(var),'TRIM_DATA_SHARE_PATHS':str(share),
               'WXDESK_DIR':str(var),'WXDESK_TARGET':str(target),'WXDESK_SHARE':str(share),
               'WXDESK_ENGINE_FD':str(side.fileno()),'TRIM_API_TOKEN':os.environ.pop('TRIM_API_TOKEN','')}
        child = subprocess.Popen(['/usr/bin/setpriv','--reuid='+str(user.pw_uid),
                                  '--regid='+str(user.pw_gid),gateway_groups(user),'--no-new-privs',
                                  '/bin/bash',str(CMD / 'main'),'_gateway'],
                                 pass_fds=(side.fileno(),),env=env,cwd='/')
        side.close()
        env.clear()
        def terminate(*_):
            if child.poll() is None:
                child.terminate()
        signal.signal(signal.SIGTERM, terminate)
        signal.signal(signal.SIGINT, terminate)
        supervise(parent, child, var, share, user.pw_uid)


class closing_pair:
    def __enter__(self):
        self.pair = socket.socketpair()
        return self.pair

    def __exit__(self, *_):
        for sock in self.pair:
            sock.close()


if __name__ == '__main__':
    main()
