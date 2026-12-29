"""Regular-file descriptor admission and complete path/descriptor settlement."""

from contextlib import contextmanager
import errno
import hashlib
import os
from pathlib import Path
import re
import stat
import time


FILE_IDENTITY_FIELDS = ('st_dev', 'st_ino', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
_STAMP = re.compile(r'\d+:\d+:\d+:-?\d+:-?\d+', re.ASCII)
_SHA256 = re.compile(r'[a-f0-9]{64}', re.ASCII)
_MAX_SAFE_BYTES = 2 ** 53 - 1
MOVING_ATTEMPTS = 5
_MOVING_DELAY_SEC = 0.02
# Before each repeated read. mergerfs may report the attributes from before a move for a second.
_REREAD_DELAYS_SEC = (0, 0.05, 0.25, 1.1)


def while_moving(attempt):
    """While the tiered cache swaps a file, its path is missing or stale for an instant."""
    for left in range(MOVING_ATTEMPTS - 1, -1, -1):
        try:
            return attempt()
        except OSError as error:
            if not left or error.errno not in (errno.ENOENT, errno.ESTALE):
                raise
        time.sleep(_MOVING_DELAY_SEC)


def canonical_file(path):
    return path.is_absolute() and while_moving(lambda: path.resolve(strict=True)) == path


def _content(identity):
    """(bytes, sha256) of a path_identity 8-tuple or a recorded {stamp, bytes, sha256} binding identity."""
    if isinstance(identity, dict):
        if not isinstance(identity.get('stamp'), str) or not _STAMP.fullmatch(identity['stamp']):
            return None
        size, digest = identity.get('bytes'), identity.get('sha256')
    elif isinstance(identity, (list, tuple)) and len(identity) == len(FILE_IDENTITY_FIELDS) + 1:
        size, digest = identity[4], identity[7]
    else:
        return None
    if type(size) is not int or size < 0 or size > _MAX_SAFE_BYTES or not isinstance(digest, str) or not _SHA256.fullmatch(digest):
        return None
    return size, digest


def same_generation(recorded, observed):
    """Across time a file is the same generation when its bytes are.

    The tiered work cache moves closed files to a new inode and ctime. Metadata stays
    recorded; it binds one open-descriptor observation, never a later one.
    """
    content = _content(recorded)
    return content is not None and content == _content(observed)


def path_metadata(path):
    info = path.lstat()
    return tuple(getattr(info, field) for field in FILE_IDENTITY_FIELDS)


def same_anonymous_device(actual_dev, expected_dev):
    """Anonymous Linux mounts (major 0, e.g. btrfs subvolumes / FUSE) may renumber st_dev across reboots."""
    return (type(actual_dev) is int and type(expected_dev) is int
            and 0 <= actual_dev < (1 << 64) and 0 <= expected_dev < (1 << 64)
            and os.major(actual_dev) == 0 and os.major(expected_dev) == 0)


def same_file_metadata(actual, expected, *, renamed=False):
    """Exact metadata match, tolerating only anonymous-mount st_dev renumbering across host reboots."""
    if not isinstance(actual, (list, tuple)) or not isinstance(expected, (list, tuple)):
        return False
    if len(actual) < len(FILE_IDENTITY_FIELDS) or len(expected) < len(FILE_IDENTITY_FIELDS):
        return False
    if any(type(v) is not int for v in actual[:7]) or any(type(v) is not int for v in expected[:7]):
        return False
    if actual[0] != expected[0] and not same_anonymous_device(actual[0], expected[0]):
        return False
    return tuple(actual[1:6]) == tuple(expected[1:6]) and (renamed or actual[6] == expected[6])


def same_except_moved(actual, expected):
    """Metadata of a work-cache file the cache may have moved: device, inode, ctime may differ, links be 0."""
    return (max(actual[3], expected[3]) <= 1
            and (actual[2], *actual[4:6]) == (expected[2], *expected[4:6]))


def _assert_stable(path, descriptor, before, movable):
    fields = ('st_mode', 'st_size', 'st_mtime_ns', 'st_uid', 'st_gid')
    if not movable:
        fields = (*FILE_IDENTITY_FIELDS, 'st_uid', 'st_gid')
    values = lambda info, names: tuple(getattr(info, name) for name in names)
    look = while_moving if movable else lambda attempt: attempt()
    after, current = look(lambda: os.fstat(descriptor)), look(path.lstat)
    if values(after, fields) != values(before, fields):
        raise ValueError('Package file changed during content fingerprinting')
    if values(current, fields) != values(before, fields) or current.st_nlink > 1:
        raise ValueError('Package file identity changed after content fingerprinting')


@contextmanager
def _open_regular_descriptor(path, expected=None, movable=False):
    path = Path(path)
    same = same_except_moved if movable else lambda actual, wanted: tuple(actual) == tuple(wanted)
    look = while_moving if movable else lambda attempt: attempt()
    descriptor = look(lambda: os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK))
    try:
        before = look(lambda: os.fstat(descriptor))
        metadata = tuple(getattr(before, field) for field in FILE_IDENTITY_FIELDS)
        if (not stat.S_ISREG(before.st_mode) or (before.st_nlink > 1 if movable else before.st_nlink != 1)
                or (expected is not None and not same(metadata, expected))
                or not same(look(lambda: path_metadata(path)), metadata)):
            raise ValueError('Package file changed before content fingerprinting')
        check_stable = lambda: _assert_stable(path, descriptor, before, movable)
        yield descriptor, metadata, check_stable
        check_stable()
    finally:
        os.close(descriptor)


@contextmanager
def regular_file_descriptor(path, expected=None):
    with _open_regular_descriptor(path, expected) as (descriptor, metadata, _check_stable):
        yield descriptor, metadata


def _file_chunks(handle, size, on_eof=None):
    remaining = size
    while remaining:
        chunk = handle.read(min(1024 * 1024, remaining))
        if not chunk:
            raise ValueError('Package file ended before its admitted size')
        remaining -= len(chunk)
        yield chunk
    if handle.read(1):
        raise ValueError('Package file grew beyond its admitted size')
    if on_eof is not None:
        on_eof()


@contextmanager
def regular_file_observation(path, expected=None, *, movable=False):
    """One nonblocking descriptor owns admission, bounded bytes and settlement.

    movable: the file lies in the work cache, which may move it meanwhile; the caller must
    compare the bytes it received with the admitted content."""
    with _open_regular_descriptor(path, expected, movable) as (descriptor, metadata, check_stable):
        with os.fdopen(descriptor, 'rb', closefd=False) as handle:
            yield _file_chunks(handle, metadata[4], on_eof=check_stable)


def _maybe_relocated(before, after):
    # Inode, ctime and link count (0 for an instant) prove nothing here; path_identity compares the content.
    fields = ('st_size', 'st_mtime_ns', 'st_mode', 'st_uid', 'st_gid')
    return after.st_nlink <= 1 and all(getattr(after, field) == getattr(before, field) for field in fields)


def _regular_identity_once(path):
    item = while_moving(path.lstat)
    generation = lambda info: tuple(getattr(info, field) for field in FILE_IDENTITY_FIELDS)
    if not stat.S_ISREG(item.st_mode):
        return True, (*generation(item), None)
    descriptor = while_moving(lambda: os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK))
    try:
        before = while_moving(lambda: os.fstat(descriptor))
        if not stat.S_ISREG(before.st_mode) or before.st_nlink > 1 or not _maybe_relocated(before, item):
            raise ValueError('Package file changed before content fingerprinting')
        content = hashlib.sha256()
        with os.fdopen(descriptor, 'rb', closefd=False) as handle:
            for chunk in _file_chunks(handle, before.st_size):
                content.update(chunk)
        looks = (while_moving(lambda: os.fstat(descriptor)), while_moving(path.lstat))
        if not all(_maybe_relocated(before, look) for look in looks):
            raise ValueError('Package file identity changed after content fingerprinting')
        settled = before.st_nlink == 1 and all(generation(look) == generation(before) for look in looks)
        return settled, (*generation(before), content.hexdigest())
    finally:
        os.close(descriptor)


def path_identity(path):
    """Metadata and SHA-256 of one quiet read. Bytes that differ between two reads are a change, not a move."""
    earlier = None
    for delay in (None, *_REREAD_DELAYS_SEC):
        if delay:
            time.sleep(delay)
        settled, identity = _regular_identity_once(path)
        if earlier is not None and (identity[4], identity[7]) != (earlier[4], earlier[7]):
            raise ValueError('Package file identity changed after content fingerprinting')
        if settled:
            return identity
        earlier = identity
    raise ValueError('Package file kept moving during content fingerprinting')


SAMPLED_IDENTITY_WINDOW = 1024 * 1024


def is_full_sample(size):
    """True when sampled_identity hashes every byte (plain SHA-256) instead of 3 windows."""
    return type(size) is int and 0 <= size <= 3 * SAMPLED_IDENTITY_WINDOW


def _read_exact(handle, offset, length):
    handle.seek(offset)
    chunks = []
    remaining = length
    while remaining:
        chunk = handle.read(remaining)
        if not chunk:
            raise ValueError('Package file ended before its admitted size')
        chunks.append(chunk)
        remaining -= len(chunk)
    return b''.join(chunks)


def _sampled_identity_once(path):
    item = while_moving(path.lstat)
    generation = lambda info: tuple(getattr(info, field) for field in FILE_IDENTITY_FIELDS)
    if not stat.S_ISREG(item.st_mode):
        return True, (*generation(item), None)
    descriptor = while_moving(lambda: os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK))
    try:
        before = while_moving(lambda: os.fstat(descriptor))
        if not stat.S_ISREG(before.st_mode) or before.st_nlink > 1 or not _maybe_relocated(before, item):
            raise ValueError('Package file changed before content fingerprinting')
        size = before.st_size
        content = hashlib.sha256()
        with os.fdopen(descriptor, 'rb', closefd=False) as handle:
            if is_full_sample(size):
                for chunk in _file_chunks(handle, size):
                    content.update(chunk)
            else:
                window = SAMPLED_IDENTITY_WINDOW
                offsets = (0, (size - window) // 2, size - window)
                content.update(f'sampled-v1:{size}:'.encode())
                for offset in offsets:
                    content.update(_read_exact(handle, offset, window))
                handle.seek(size)
                if handle.read(1):
                    raise ValueError('Package file grew beyond its admitted size')
        looks = (while_moving(lambda: os.fstat(descriptor)), while_moving(path.lstat))
        if not all(_maybe_relocated(before, look) for look in looks):
            raise ValueError('Package file identity changed after content fingerprinting')
        settled = before.st_nlink == 1 and all(generation(look) == generation(before) for look in looks)
        return settled, (*generation(before), content.hexdigest())
    finally:
        os.close(descriptor)


def sampled_identity(path):
    """Metadata and full SHA-256 (<= 3 MiB) or 3 x 1 MiB sampled SHA-256 (> 3 MiB)."""
    earlier = None
    for delay in (None, *_REREAD_DELAYS_SEC):
        if delay:
            time.sleep(delay)
        settled, identity = _sampled_identity_once(path)
        if earlier is not None and (identity[4], identity[7]) != (earlier[4], earlier[7]):
            raise ValueError('Package file identity changed after content fingerprinting')
        if settled:
            return identity
        earlier = identity
    raise ValueError('Package file kept moving during content fingerprinting')
