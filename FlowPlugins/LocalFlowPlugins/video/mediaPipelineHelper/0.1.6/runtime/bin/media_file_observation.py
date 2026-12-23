"""Regular-file descriptor admission and complete path/descriptor settlement."""

from contextlib import contextmanager
import hashlib
import os
from pathlib import Path
import re
import stat


FILE_IDENTITY_FIELDS = ('st_dev', 'st_ino', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
_STAMP = re.compile(r'\d+:\d+:\d+:-?\d+:-?\d+', re.ASCII)
_SHA256 = re.compile(r'[a-f0-9]{64}', re.ASCII)
_MAX_SAFE_BYTES = 2 ** 53 - 1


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


def _assert_stable(path, descriptor, generation):
    fields = (*FILE_IDENTITY_FIELDS, 'st_uid', 'st_gid')
    after, current = os.fstat(descriptor), path.lstat()
    if tuple(getattr(after, field) for field in fields) != generation:
        raise ValueError('Package file changed during content fingerprinting')
    if tuple(getattr(current, field) for field in fields) != generation:
        raise ValueError('Package file identity changed after content fingerprinting')


@contextmanager
def _open_regular_descriptor(path, expected=None):
    path = Path(path)
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        before = os.fstat(descriptor)
        metadata = tuple(getattr(before, field) for field in FILE_IDENTITY_FIELDS)
        if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1
                or (expected is not None and metadata != tuple(expected))
                or path_metadata(path) != metadata):
            raise ValueError('Package file changed before content fingerprinting')
        fields = (*FILE_IDENTITY_FIELDS, 'st_uid', 'st_gid')
        generation = tuple(getattr(before, field) for field in fields)
        check_stable = lambda: _assert_stable(path, descriptor, generation)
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
def regular_file_observation(path, expected=None):
    """One nonblocking descriptor owns admission, bounded bytes and settlement."""
    with _open_regular_descriptor(path, expected) as (descriptor, metadata, check_stable):
        with os.fdopen(descriptor, 'rb', closefd=False) as handle:
            yield _file_chunks(handle, metadata[4], on_eof=check_stable)


def _was_atomically_relocated(before, after, current):
    fd_fields = ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns', 'st_mode', 'st_uid', 'st_gid')
    path_fields = ('st_size', 'st_mtime_ns', 'st_mode', 'st_nlink', 'st_uid', 'st_gid')
    return (stat.S_ISREG(after.st_mode) and stat.S_ISREG(current.st_mode)
            and after.st_nlink == 0
            and tuple(getattr(after, f) for f in fd_fields) == tuple(getattr(before, f) for f in fd_fields)
            and (current.st_dev, current.st_ino) != (before.st_dev, before.st_ino)
            and tuple(getattr(current, f) for f in path_fields) == tuple(getattr(before, f) for f in path_fields))


def _regular_identity_once(path, allow_relocation):
    item = path.lstat()
    metadata = tuple(getattr(item, field) for field in FILE_IDENTITY_FIELDS)
    if not stat.S_ISREG(item.st_mode):
        return True, (*metadata, None)
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        before = os.fstat(descriptor)
        fd_meta = tuple(getattr(before, field) for field in FILE_IDENTITY_FIELDS)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            raise ValueError('Package file changed before content fingerprinting')
        if fd_meta != metadata:
            if not allow_relocation:
                raise ValueError('Package file changed before content fingerprinting')
            current = path.lstat()
            if (not stat.S_ISREG(current.st_mode)
                    or (before.st_dev, before.st_ino) == (item.st_dev, item.st_ino)
                    or (before.st_size, before.st_mtime_ns, before.st_mode, before.st_uid, before.st_gid)
                    != (item.st_size, item.st_mtime_ns, item.st_mode, item.st_uid, item.st_gid)
                    or tuple(getattr(current, f) for f in FILE_IDENTITY_FIELDS) != fd_meta):
                raise ValueError('Package file changed before content fingerprinting')
        content = hashlib.sha256()
        with os.fdopen(descriptor, 'rb', closefd=False) as handle:
            for chunk in _file_chunks(handle, before.st_size):
                content.update(chunk)
        digest = content.hexdigest()
        after = os.fstat(descriptor)
        current = path.lstat()
        fields = (*FILE_IDENTITY_FIELDS, 'st_uid', 'st_gid')
        generation = tuple(getattr(before, field) for field in fields)
        if tuple(getattr(after, field) for field in fields) == generation and tuple(getattr(current, field) for field in fields) == generation:
            return True, (*fd_meta, digest)
        if allow_relocation and _was_atomically_relocated(before, after, current):
            return False, (*fd_meta, digest)
        raise ValueError('Package file identity changed after content fingerprinting')
    finally:
        os.close(descriptor)


def path_identity(path):
    settled, first = _regular_identity_once(path, True)
    if settled:
        return first
    _settled, second = _regular_identity_once(path, False)
    if second[4] != first[4] or second[7] != first[7]:
        raise ValueError('Package file identity changed after content fingerprinting')
    return second
