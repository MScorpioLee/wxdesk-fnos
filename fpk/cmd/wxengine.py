"""fnOS-only supervisor. No public listener and no generic Docker control API."""
import fcntl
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

CMD = Path(__file__).resolve().parent
if __name__ == '__main__':
    # cmd/main verifies this immutable directory before invoking isolated Python.
    if CMD != Path('/var/apps/wxdesk/cmd') or os.getuid() != 0:
        raise SystemExit(1)
    sys.path.insert(0, str(CMD))
from wximage import ensure_image, ImageError

NAME = 'wxdesk-weixin'
LABEL = 'org.wxdesk.managed'
PREFIX = '/v1.41/containers/'
INVALID_STORAGE = '存储授权或目录已变化，请在飞牛检查挂载和应用权限。'


class LocalEngine(http.client.HTTPConnection):
    def __init__(self, timeout):
        super().__init__('localhost', timeout=timeout)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect('/var/run/docker.sock')


def call(connect, method, path, payload=None, ok=(200,), timeout=12):
    with closing(connect(timeout)) as conn:
        body = None if payload is None else json.dumps(payload).encode()
        conn.request(method, PREFIX + path, body=body, headers={'Content-Type': 'application/json'})
        with closing(conn.getresponse()) as response:
            data = response.read(2**20)
            if response.status not in ok:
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


def managed(connect):
    info = call(connect, 'GET', NAME + '/json', ok=(200, 404))
    if not info:
        return None
    if info.get('Name') != '/' + NAME or (info.get('Config', {}).get('Labels') or {}).get(LABEL) != '1':
        raise ImageError('已存在同名容器，请先确认原微信工作台是否仍在运行。')
    return valid_id(info.get('Id'))


def retire(connect, container):
    # Only an identified app-owned container. Never force, delete volumes,
    # remove images, or do any global cleanup.
    key = valid_id(container)
    call(connect, 'POST', key + '/stop?t=40', ok=(204, 304, 404), timeout=44)
    call(connect, 'DELETE', key, ok=(204, 404))


def checked_dir(path, uid, private=True):
    st = path.lstat()
    if (not stat.S_ISDIR(st.st_mode) or st.st_uid != uid or
            (private and st.st_mode & 0o077) or path.resolve(strict=True) != path):
        raise ImageError(INVALID_STORAGE)
    return f'{st.st_dev}:{st.st_ino}'


def allowed_volume(path):
    return (len(path.parts) >= 4 and re.fullmatch(r'vol[0-9]+', path.parts[1])
            and all(not p.startswith(('@', '.')) for p in path.parts[2:]))


def mount_sources(var, share, uid):
    # Resolve only the package's two designated links, verify local, package-
    # owned leaves and the renewable lease. The container rechecks dev:ino
    # before starting its init, and exits when the lease is no longer valid.
    try:
        for item in ['internal', 'mounts', 'transport']:
            checked_dir(var / item, uid)
        lease = var / 'internal/mounts.ready'
        fd = os.open(lease, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as data:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_size > 128:
                raise ImageError(INVALID_STORAGE)
            stamp, home_id, box_id = data.read(129).decode('ascii').split()
        if not 0 <= time.time() - int(stamp) <= 50:
            raise ImageError(INVALID_STORAGE)
        home, box = (Path(os.readlink(var / 'mounts' / key)) for key in ('profile', 'exchange'))
        if home.parent == var / 'profile':
            legacy = (box == share or box.parent == share)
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


def desktop(image, var, share, uid):
    home, box = mount_sources(var, share, uid)
    def bind(src, dest, readonly):
        return {'Type': 'bind', 'Source': str(src), 'Target': dest, 'ReadOnly': readonly}
    mounts = [bind(CMD / 'weixin-start.sh', '/opt/wxdesk-start.sh', True),
              bind(CMD / 'mounts.sh', '/opt/wxdesk-mounts.sh', True),
              bind(var / 'internal', '/run-wxdesk', True),
              bind(var / 'transport', '/wxdesk-transport', False),
              bind(home, '/config', False), bind(box, '/exchange', False)]
    return {'Image': image, 'Labels': {LABEL: '1'},
            'Entrypoint': ['/bin/bash', '/opt/wxdesk-start.sh'], 'Cmd': [],
            'Env': json.loads((CMD / 'desktop.json').read_text(encoding='utf8')),
            'HostConfig': {'Mounts': mounts, 'Init': False, 'ShmSize': 1024**3,
                           'RestartPolicy': {'Name': 'no'},
                           'LogConfig': {'Type': 'json-file', 'Config': {'max-size':'4m','max-file':'2'}}}}


def launch(connect, publish, stopping, var, share, uid):
    mount_sources(var, share, uid)
    previous = managed(connect)
    image = ensure_image(connect, publish, stopping)
    if stopping():
        return None
    publish({'phase': 'starting', 'message': '正在准备存储挂载和微信桌面…'})
    if previous and managed(connect) == previous:
        retire(connect, previous)
    if stopping():
        return None
    spec = desktop(image, var, share, uid)
    created = call(connect, 'POST', 'create?name=' + NAME, spec, ok=(201,), timeout=40)
    key = valid_id(created.get('Id'))
    try:
        if not stopping():
            call(connect, 'POST', key + '/start', ok=(204, 304), timeout=30)
            return key
    except Exception:
        with suppress(Exception):
            retire(connect, key)
        raise
    retire(connect, key)
    return None


def supervise(conn, child, var, share, uid, connect=LocalEngine):
    # One anonymous socketpair, inherited by the dropped-privilege gateway.
    # Input is exactly two constant lines. No user-supplied parameters.
    stopping = threading.Event()
    desktop_id = None
    def publish(event):
        try:
            conn.sendall(json.dumps(event, ensure_ascii=False).encode() + b'\n')
        except OSError:
            stopping.set()
    def release():
        nonlocal desktop_id
        if desktop_id:
            retire(connect, desktop_id)
            desktop_id = None

    def job():
        nonlocal desktop_id
        try:
            desktop_id = launch(connect, publish, stopping.is_set, var, share, uid)
            if desktop_id and not stopping.is_set():
                publish({'phase':'starting','started':True,'message':'微信容器已启动，正在等待桌面连接…'})
        except ImageError as exc:
            publish({'phase':'error','message':str(exc)})
        except (OSError, http.client.HTTPException):
            publish({'phase':'error','message':'无法连接 NAS 的 Docker 服务。请在应用中心安装并启用 Docker 后重试。'})
        except Exception:
            publish({'phase':'error','message':'环境准备未完成，请检查 Docker 和存储设置后重试。'})

    next_probe = time.monotonic() + 4
    worker = None
    pending = b''
    conn.settimeout(1.0)
    try:
        while child.poll() is None:
            try:
                block = conn.recv(64)
            except socket.timeout:
                if desktop_id and not worker.is_alive() and time.monotonic() >= next_probe:
                    next_probe = time.monotonic() + 8
                    try:
                        info = call(connect, 'GET', valid_id(desktop_id) + '/json', ok=(200,404), timeout=3)
                    except (ImageError, OSError, ValueError, http.client.HTTPException):
                        continue
                    status = info.get('State') or {}
                    if not status.get('Running'):
                        message = ('NAS 可用内存不足，微信容器已退出。' if status.get('OOMKilled')
                                   else '微信容器已退出，请检查 Docker 日志及存储授权后重试。')
                        publish({'phase':'error','message':message})
                        # A stopped app-owned container is retained for diagnostics.
                        desktop_id = None
                continue
            if not block:
                break
            pending += block
            if len(pending) > 128:
                break
            while b'\n' in pending:
                action, pending = pending.split(b'\n', 1)
                if action == b'pause':
                    stopping.set()
                    if worker:
                        worker.join(4)
                    if not worker or not worker.is_alive():
                        with suppress(Exception):
                            release()
                elif action == b'install':
                    if worker and worker.is_alive():
                        publish({'phase':'error','message':'上一次环境任务还在结束，请稍后重试。'})
                        continue
                    stopping.clear()
                    worker = threading.Thread(target=job, daemon=True)
                    worker.start()
                else:
                    return
    finally:
        stopping.set()
        if worker:
            worker.join(5)
        with suppress(Exception):
            release()
        if child.poll() is None:
            with suppress(subprocess.TimeoutExpired):
                child.wait(timeout=4)
            if child.poll() is None:
                child.terminate()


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
                                  '--regid='+str(user.pw_gid),'--clear-groups','--no-new-privs',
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
