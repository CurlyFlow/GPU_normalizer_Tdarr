"""Bounded private JSON files. Callers own namespace leases and business authority."""

from contextlib import contextmanager
import hashlib
from itertools import islice
import json
import os
from pathlib import Path
import stat

import helper_runtime_domains  # noqa: F401
from media_file_observation import while_moving
from media_package_transaction import move_exclusive, sync_directory

MAX_BYTES = 4 * 1024 * 1024
# Every finished job leaves its records for good. The bound only stops a runaway listing.
MAX_RECORDS = 100_000


def state_records(root, pattern):
    """The one listing of a publication state root, sorted; every reader shares its bound."""
    records = list(islice(Path(root).glob(pattern), MAX_RECORDS + 1))
    if len(records) > MAX_RECORDS:
        raise ValueError('Publication state inventory exceeds its bound')
    return sorted(records)


def _generation(info):
    return tuple(getattr(info, field) for field in (
        'st_dev', 'st_ino', 'st_mode', 'st_nlink', 'st_uid', 'st_gid',
        'st_size', 'st_mtime_ns', 'st_ctime_ns'))


def _canonical_path(path):
    path = Path(path)
    if not path.is_absolute() or path.parent.resolve(strict=True) != path.parent:
        raise ValueError('Private state path is not canonical')
    return path


def _admit(info, movable=False):
    # A file being moved has no link for an instant.
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink not in ((0, 1) if movable else (1,))
            or info.st_uid != os.geteuid() or info.st_mode & 0o077):
        raise ValueError('Private state ownership is unsafe')
    if info.st_size > MAX_BYTES:
        raise ValueError('Private state is oversized')


def _unmoved_generation(info):
    return tuple(getattr(info, field) for field in ('st_mode', 'st_uid', 'st_gid', 'st_size', 'st_mtime_ns'))


def _look(attempt, movable):
    return while_moving(attempt) if movable else attempt()


def _stable(path, descriptor, before, movable=False):
    after = _look(lambda: os.fstat(descriptor), movable)
    try:
        current = _look(path.lstat, movable)
    except OSError as error:
        raise ValueError('Private state path changed') from error
    _admit(current, movable)
    # A receipt in the work cache may be moved while it is read; its reader compares the content.
    generation = _unmoved_generation if movable else _generation
    if not movable:
        _admit(after)
    if generation(before) != generation(after) or generation(after) != generation(current):
        raise ValueError('Private state generation changed')


@contextmanager
def _private_stream(path, flags, movable=False):
    try:
        descriptor = _look(lambda: os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600), movable)
    except (FileNotFoundError, FileExistsError):
        raise
    except OSError as error:
        raise ValueError('Private state cannot be admitted') from error
    try:
        before = _look(lambda: os.fstat(descriptor), movable)
        _admit(before, movable)
        _stable(path, descriptor, before, movable)
        mode = 'wb' if flags & os.O_WRONLY else 'rb'
        with os.fdopen(descriptor, mode, closefd=False) as stream:
            yield stream, before
    finally:
        os.close(descriptor)


def _unique_fields(pairs):
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError('Ambiguous private state')
    return value


def _read_private_raw(path, movable=False):
    path = _canonical_path(path)
    with _private_stream(path, os.O_RDONLY, movable) as (stream, before):
        data = stream.read(before.st_size + 1)
        _stable(path, stream.fileno(), before, movable)
        if len(data) != before.st_size:
            raise ValueError('Private state payload changed')
        return path, data, before


def _read_private(path):
    _path, data, before = _read_private_raw(path)
    return json.loads(data, object_pairs_hook=_unique_fields), _generation(before)


def private_json_observation(path):
    """Read private JSON and its content binding from one stable descriptor observation."""
    canonical, data, before = _read_private_raw(path, movable=True)
    if not data:
        raise ValueError('Complete regular-file acceptance identity is required')
    value = json.loads(data, object_pairs_hook=_unique_fields)
    stamp = ':'.join(str(getattr(before, field)) for field in ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns', 'st_ctime_ns'))
    return value, {'file': str(canonical), 'identity': {
        'stamp': stamp, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()}}


def private_json(path, *, missing_ok=False):
    try:
        return _read_private(path)[0]
    except FileNotFoundError:
        if missing_ok:
            return None
        raise


def _existing(path):
    try:
        return _read_private(path)
    except FileNotFoundError:
        return None


def _data(value):
    data = json.dumps(value, sort_keys=True).encode()
    if len(data) > MAX_BYTES:
        raise ValueError('Private state is oversized')
    return data


def _write_pending(pending, data, *, exclusive):
    flags = os.O_WRONLY | os.O_CREAT | (os.O_EXCL if exclusive else 0)
    with _private_stream(pending, flags) as (stream, _):
        os.fchmod(stream.fileno(), 0o600)
        os.ftruncate(stream.fileno(), 0)
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
        after = os.fstat(stream.fileno())
        _stable(pending, stream.fileno(), after)
        return _generation(after)


def _before_commit(path, previous, pending, written, before_commit):
    if before_commit is not None:
        before_commit()
    _canonical_path(path)
    if _generation(pending.lstat()) != written:
        raise ValueError('Private pending state generation changed')
    if previous is None:
        if path.exists() or path.is_symlink():
            raise ValueError('Private destination appeared before commit')
    else:
        current = path.lstat()
        _admit(current)
        if _generation(current) != previous[1]:
            raise ValueError('Private destination changed before commit')


def retain_private(path, value, *, before_commit=None):
    if before_commit is not None and not callable(before_commit):
        raise ValueError('Private state commit authority is invalid')
    path = _canonical_path(path)
    previous = _existing(path)
    if previous is not None:
        if previous[0] != value:
            raise ValueError('Immutable private evidence differs')
        return
    pending = path.with_suffix(path.suffix + '.pending')
    written = _write_pending(pending, _data(value), exclusive=True)
    _before_commit(path, previous, pending, written, before_commit)
    move_exclusive(pending, path)
    sync_directory(path.parent)


def replace_private(path, value, *, before_commit):
    if not callable(before_commit):
        raise ValueError('Mutable private state requires commit authority')
    path = _canonical_path(path)
    previous = _existing(path)
    pending = path.with_suffix(path.suffix + '.pending')
    written = _write_pending(pending, _data(value), exclusive=False)
    _before_commit(path, previous, pending, written, before_commit)
    os.replace(pending, path)
    sync_directory(path.parent)
