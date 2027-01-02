"""Plugin publication transaction. No CLI; scheduler authorization is mandatory."""

import ctypes
import errno
import fcntl
import hashlib
import json
import os
import stat
from contextlib import ExitStack, contextmanager
from pathlib import Path


@contextmanager
def package_namespace(staging_root, completed_root):
    """Every terminal package owner locks the same canonical roots in order."""
    with ExitStack() as unwind:
        for root in sorted({Path(staging_root), Path(completed_root)}):
            if root.resolve(strict=True) != root or not root.is_dir():
                raise ValueError('Operation namespace is not canonical')
            descriptor = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            unwind.callback(os.close, descriptor)
            fcntl.flock(descriptor, fcntl.LOCK_EX)
        yield


def move_exclusive(source, target):
    libc = ctypes.CDLL(None, use_errno=True)
    rename = libc.renameat2
    rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    rename.restype = ctypes.c_int
    if rename(-100, os.fsencode(source), -100, os.fsencode(target), 1):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def remove_empty_directory(directory, parent_root, *, exclude=None):
    """Remove an empty regular directory directly under parent_root, returning True if removed."""
    resolved_root = Path(parent_root).resolve(strict=True)
    target = Path(directory)
    if (exclude is not None and target == Path(exclude)) or target.parent != resolved_root:
        return False
    try:
        info = target.lstat()
    except FileNotFoundError:
        return False
    if not stat.S_ISDIR(info.st_mode):
        return False
    try:
        os.rmdir(target)
    except OSError as error:
        if error.errno in (errno.ENOENT, errno.ENOTEMPTY, errno.EEXIST):
            return False
        raise
    sync_directory(resolved_root)
    return True


def identity(path):
    info = path.lstat()
    regular = stat.S_ISREG(info.st_mode) and info.st_nlink == 1
    empty_directory = stat.S_ISDIR(info.st_mode) and not any(path.iterdir())
    if not (regular or empty_directory):
        raise ValueError('Package entries must be unlinked regular files or empty directories')
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]


def component(value):
    if not isinstance(value, str) or value in ('', '.', '..') or '/' in value or '\x00' in value:
        raise ValueError('Expected a single path component')
    if len(os.fsencode(value)) > 240:
        raise ValueError('Package name exceeds the publication bound')
    return value


def publication_entry(path, *, content=False):
    """Only Move may carry a single opaque subtitle archive. Never unpack it."""
    info = path.lstat()
    if path.name != 'Subs' or not stat.S_ISDIR(info.st_mode):
        return identity(path)
    base = [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]
    with ExitStack() as stack:
        folder = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
        stack.callback(os.close, folder)
        with os.scandir(folder) as entries:
            child = next(entries, None)
            if child is None:
                return identity(path)
            name = component(child.name)
            if next(entries, None) or name.startswith('.') or not name.lower().endswith('.subs.rar'):
                raise ValueError('Unexpected subtitle directory inventory')

        def generation(item):
            return [item.st_dev, item.st_ino, item.st_mode, item.st_nlink, item.st_size,
                    item.st_mtime_ns, item.st_ctime_ns]

        def observed():
            return os.stat(name, dir_fd=folder, follow_symlinks=False)

        archive = observed()
        if (not stat.S_ISREG(archive.st_mode) or archive.st_nlink != 1 or archive.st_dev != info.st_dev
                or not 0 < archive.st_size <= 64 * 1024 ** 2):
            raise ValueError('Unsafe subtitle archive')
        digest = hashlib.sha256(json.dumps([name, generation(archive)]).encode())
        if content:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
            stack.callback(os.close, fd)
            if generation(os.fstat(fd)) != generation(archive):
                raise ValueError('Subtitle archive changed before verification')
            remaining = archive.st_size
            while remaining:
                data = os.read(fd, min(remaining, 1024 * 1024))
                if not data:
                    raise ValueError('Truncated subtitle archive')
                digest.update(data)
                remaining -= len(data)
        if (generation(observed()) != generation(archive) or generation(os.fstat(folder)) != generation(info)
                or generation(path.lstat()) != generation(info)):
            raise ValueError('Subtitle directory changed during verification')
        return [*base, digest.hexdigest()]


def publication_names(mapping):
    names = {component(old): component(new) for old, new in mapping.items()}
    if not names or len(names) > 128 or len(set(names.values())) != len(names):
        raise ValueError('Invalid package mapping')
    for old, new in names.items():
        if old == new:
            continue
        if 'Subs' in (old, new):
            raise ValueError('Subtitle directory must be preserved in place')
        if new in names:
            raise ValueError('Overlapping package renames require a different plan')
    return names


def _read_verified_journal(journal, intended):
    fd = os.open(journal, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd) as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('Unsafe transaction journal')
        raw = handle.read(65537)
    if len(raw) > 65536:
        raise ValueError('Transaction journal exceeds the bound')
    record = json.loads(raw)
    if any(record.get(key) != value for key, value in intended.items()):
        raise ValueError('Recovery plan differs from its durable journal')
    return record


def _create_publication_journal(source, destination, hidden, journal, intended, names, checkpoint):
    if ((destination != source and (destination.exists() or destination.is_symlink()))
            or hidden.exists() or hidden.is_symlink()):
        raise FileExistsError(errno.EEXIST, 'Publication destination is occupied')
    if source.resolve(strict=True) != source or not source.is_dir():
        raise ValueError('Source package is not a canonical directory')
    if set(entry.name for entry in source.iterdir()) != set(names):
        raise ValueError('Package inventory differs from its plan')
    files = {name: publication_entry(source / name) for name in names}
    if source.stat().st_dev != destination.parent.stat().st_dev:
        raise OSError(errno.EXDEV, 'Cross-filesystem publication is not supported')
    for name in names:
        fd = os.open(source / name, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    sync_directory(source)
    record = {**intended, 'directory': [source.stat().st_dev, source.stat().st_ino], 'files': files}
    temporary = journal.with_name(journal.name + '.new')
    fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as handle:
        json.dump(record, handle, sort_keys=True)
        handle.flush()
        os.fsync(handle.fileno())
    move_exclusive(temporary, journal)
    sync_directory(journal.parent)
    checkpoint('journal')
    return record


def _owned_package(source, hidden, destination, record, names, assert_owner):
    if assert_owner() is not True:
        raise PermissionError('Scheduler package ownership was lost')
    locations = [path for path in dict.fromkeys((source, hidden, destination))
                 if path.exists() or path.is_symlink()]
    if len(locations) != 1:
        raise ValueError('Ambiguous package location; automatic recovery refused')
    location = locations[0]
    info = location.lstat()
    if not stat.S_ISDIR(info.st_mode) or [info.st_dev, info.st_ino] != record['directory']:
        raise ValueError('Package directory identity changed')
    expected = set()
    for old, new in names.items():
        candidates = [name for name in dict.fromkeys((old, new))
                      if (location / name).exists() or (location / name).is_symlink()]
        if len(candidates) != 1 or publication_entry(location / candidates[0]) != record['files'][old]:
            raise ValueError('Package file changed or has an ambiguous recovery name')
        expected.add(candidates[0])
    if set(entry.name for entry in location.iterdir()) != expected:
        raise ValueError('Package inventory changed during publication')
    return location


def _execute_publication_moves(source, hidden, destination, names, owned, checkpoint):
    location = owned()
    if location == destination and set(entry.name for entry in location.iterdir()) == set(names.values()):
        return str(destination)
    if location == source:
        move_exclusive(source, hidden)
        sync_directory(source.parent)
        sync_directory(hidden.parent)
        checkpoint('hidden')
    elif location == destination:
        if set(entry.name for entry in destination.iterdir()) != set(names.values()):
            raise ValueError('Published package names contradict the journal')
        return str(destination)
    for old, new in names.items():
        owned()
        if old != new and (hidden / old).exists():
            move_exclusive(hidden / old, hidden / new)
            sync_directory(hidden)
            checkpoint('file:' + old)
    owned()
    move_exclusive(hidden, destination)
    sync_directory(destination.parent)
    checkpoint('published')
    return str(destination)


def _validate_publication_paths(source, destination, journal, names):
    source, destination, journal = (Path(path).absolute() for path in (source, destination, journal))
    for parent in (source.parent, destination.parent, journal.parent):
        if parent.resolve(strict=True) != parent:
            raise ValueError('Transaction parents must be canonical existing directories')
    if any(package == journal.parent or package in journal.parent.parents
           for package in (source, destination)):
        raise ValueError('Transaction journal must remain outside the package')
    for path in (source, destination, journal):
        component(path.name)
    names = publication_names(names)
    hidden = destination.parent / ('.publication-' + journal.name)
    if hidden in (source, destination):
        raise ValueError('Package conflicts with the transaction staging name')
    return source, destination, journal, hidden, names


def publish_package(source, destination, journal, names, assert_owner, checkpoint=lambda _: None):
    """Resume one exact plan, never overwrite or undo an already published package.

    The scheduler must exclusively own the package and both parent namespaces.
    `assert_owner` must raise on lost authority, including during recovery.
    `checkpoint` is an internal crash-test hook, not a public execution mode.
    """
    source, destination, journal, hidden, names = _validate_publication_paths(source, destination, journal, names)
    lock = os.open(str(journal) + '.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(lock)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('Unsafe transaction lock')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if assert_owner() is not True:
            raise PermissionError('Scheduler package ownership is not confirmed')
        intended = {'source': str(source), 'destination': str(destination), 'names': names}
        if journal.exists() or journal.is_symlink():
            record = _read_verified_journal(journal, intended)
        else:
            record = _create_publication_journal(source, destination, hidden, journal, intended, names, checkpoint)
        owned = lambda: _owned_package(source, hidden, destination, record, names, assert_owner)
        return _execute_publication_moves(source, hidden, destination, names, owned, checkpoint)
    finally:
        os.close(lock)
