"""Regular-file descriptor admission and complete path/descriptor settlement."""

from contextlib import contextmanager
import hashlib
import os
from pathlib import Path
import stat


FILE_IDENTITY_FIELDS = ('st_dev', 'st_ino', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')


def path_metadata(path):
    info = path.lstat()
    return tuple(getattr(info, field) for field in FILE_IDENTITY_FIELDS)


@contextmanager
def regular_file_descriptor(path, expected=None):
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
        yield descriptor, metadata
        after, current = os.fstat(descriptor), path.lstat()
        if tuple(getattr(after, field) for field in fields) != generation:
            raise ValueError('Package file changed during content fingerprinting')
        if tuple(getattr(current, field) for field in fields) != generation:
            raise ValueError('Package file identity changed after content fingerprinting')
    finally:
        os.close(descriptor)


def _file_chunks(handle, size):
    remaining = size
    while remaining:
        chunk = handle.read(min(1024 * 1024, remaining))
        if not chunk:
            raise ValueError('Package file ended before its admitted size')
        remaining -= len(chunk)
        yield chunk
    if handle.read(1):
        raise ValueError('Package file grew beyond its admitted size')


@contextmanager
def regular_file_observation(path, expected=None):
    """One nonblocking descriptor owns admission, bounded bytes and settlement."""
    with regular_file_descriptor(path, expected) as (descriptor, metadata):
        with os.fdopen(descriptor, 'rb', closefd=False) as handle:
            yield _file_chunks(handle, metadata[4])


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
