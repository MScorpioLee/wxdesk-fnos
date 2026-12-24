"""Restore only package control metadata before the installer drops privileges."""
import os
from pathlib import Path
import pwd
import re
import stat
import sys
from contextlib import contextmanager


class UnsafeLayout(Exception):
    pass


def require(condition):
    if not condition:
        raise UnsafeLayout('应用私有目录类型、所有权或文件链接异常。已停止安装，请保留原数据。')


@contextmanager
def opened(parent, name, directory, device, uid):
    """Pin a single known child without following links, even during a rename."""
    try:
        before = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        yield None
        return
    def check(info):
        require(info.st_dev == device and info.st_uid in (0, uid))
        require(stat.S_ISDIR(info.st_mode) if directory else
                stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
        require(os.path.samestat(before, info))
    check(before)
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(name, flags | (os.O_DIRECTORY if directory else 0), dir_fd=parent)
    try:
        check(os.fstat(fd))
        yield fd
        check(os.stat(name, dir_fd=parent, follow_symlinks=False))
    finally:
        os.close(fd)


def repair(root, uid, gid):
    require(uid > 0 and gid > 0)
    # No recursive ownership changes. In particular never enter profile/home,
    # any mount link, the selected NAS folders or the data share.
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    top = os.open(root, flags)
    try:
        device = os.fstat(top).st_dev
        def metadata(fd, mode):
            if fd is None or not apply:
                return
            info = os.fstat(fd)
            require(info.st_uid in (0, uid))
            if mode == 0o600:
                require(info.st_nlink == 1)
            if (info.st_uid, info.st_gid) != (uid, gid):
                os.fchown(fd, uid, gid)
            if stat.S_IMODE(os.fstat(fd).st_mode) != mode:
                os.fchmod(fd, mode)
            after = os.fstat(fd)
            require((after.st_uid, after.st_gid, stat.S_IMODE(after.st_mode)) == (uid, gid, mode))

        def file(parent, name):
            with opened(parent, name, False, device, uid) as fd:
                if fd is not None and name in ('uid', 'gid'):
                    expected = str(uid if name == 'uid' else gid).encode()
                    if os.read(fd, 32) not in (expected, expected + b'\n'):
                        raise UnsafeLayout('应用用户编号与原安装不一致，已保留原数据。请检查应用账号。')
                metadata(fd, 0o600)

        def account(base):
            for name in ('gateway', 'internal', 'transport', 'profile', 'mounts'):
                with opened(base, name, True, device, uid) as folder:
                    if folder is None:
                        continue
                    if name == 'internal':
                        for child in ('uid','gid','password','forward_port','profile_folder','exchange_folder'):
                            file(folder, child)
                    elif name == 'gateway':
                        for child in ('owner.json','devices.json','storage.json','last-start.log','environment-installed'):
                            file(folder, child)
                    elif name == 'mounts':
                        for child in ('empty-profile','empty-exchange'):
                            with opened(folder, child, True, device, uid) as empty:
                                metadata(empty, 0o700)
                    metadata(folder, 0o700)

        # Reject a bad identity or a dangerous existing link before changing
        # anything. Revalidate on the second walk; keep the fd count bounded.
        for apply in (False, True):
            account(top)
            with opened(top, 'accounts', True, device, uid) as accounts:
                if accounts is not None:
                    for name in os.listdir(accounts):
                        if not re.fullmatch(r'[2-9]|[1-9][0-9]', name):
                            continue
                        with opened(accounts, name, True, device, uid) as home:
                            require(home is not None)
                            file(home, 'account.json')
                            account(home)
                            metadata(home, 0o700)
                    metadata(accounts, 0o700)
    finally:
        os.close(top)


def main():
    require(os.geteuid() == 0)
    user = pwd.getpwnam('docker-wxdesk')
    raw = Path(os.environ['TRIM_PKGVAR'])
    require(raw.is_absolute())
    root = raw.resolve(strict=True)
    require(re.fullmatch(r'/vol[0-9]+/@appdata/wxdesk', str(root)))
    # Install callbacks may run before /var/apps/wxdesk/var is published.
    require(root.parent.resolve(strict=True) == root.parent and
            root.parent.stat().st_uid == 0 and root.stat().st_uid in (0, user.pw_uid))
    repair(root, user.pw_uid, user.pw_gid)


if __name__ == '__main__':
    try:
        main()
    except UnsafeLayout as exc:
        print(exc, file=sys.stderr)
        sys.exit(1)
    except (OSError, KeyError, RuntimeError) as exc:
        print('无法核对工作台私有目录权限，请检查安装卷和应用用户。错误编号',
              getattr(exc, 'errno', None) or 0, file=sys.stderr)
        sys.exit(1)
