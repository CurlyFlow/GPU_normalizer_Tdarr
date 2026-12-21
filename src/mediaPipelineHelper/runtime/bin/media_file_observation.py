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


def path_identity(path):
    item = path.lstat()
    metadata = tuple(getattr(item, field) for field in FILE_IDENTITY_FIELDS)
    digest = None
    if stat.S_ISREG(item.st_mode):
        with regular_file_observation(path, metadata) as chunks:
            content = hashlib.sha256()
            for chunk in chunks:
                content.update(chunk)
            digest = content.hexdigest()
    return (*metadata, digest)
