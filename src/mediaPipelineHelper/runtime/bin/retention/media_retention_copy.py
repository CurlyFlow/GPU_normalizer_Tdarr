"""Fresh, byte-proved candidate transport; unfinished owned copies are discarded."""

import hashlib
import os
from pathlib import Path
import stat

from media_history_store import canonical_root
from media_private_state import private_json, retain_private
from media_package_transaction import move_exclusive, sync_directory
from media_file_observation import (
    FILE_IDENTITY_FIELDS,
    path_identity,
    path_metadata,
    regular_file_observation,
    same_except_moved,
    same_generation,
    while_moving,
)


def private_child(root, name):
    root = canonical_root(root)
    if Path(name).name != name or name in ('', '.', '..'):
        raise ValueError('Exact private child name is required')
    child = root / name
    child.mkdir(mode=0o700, exist_ok=True)
    canonical_root(child)
    info = child.stat()
    if info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise ValueError('Retention directory must be private and owned')
    sync_directory(root)
    return child


def _remove_owned_pending(pending):
    if not (pending.exists() or pending.is_symlink()):
        return
    info = pending.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
            or info.st_uid != os.geteuid() or info.st_mode & 0o077
            or pending.resolve(strict=True) != pending):
        raise ValueError('Unsafe interrupted candidate copy')
    pending.unlink()
    sync_directory(pending.parent)


def write_candidate_chunks(chunks, pending, expected_bytes, checkpoint=lambda _: None):
    if type(expected_bytes) is not int or expected_bytes < 0 or expected_bytes > 2 ** 53 - 1:
        raise ValueError('Invalid candidate byte extent')
    descriptor = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    digest = hashlib.sha256()
    with os.fdopen(descriptor, 'wb') as output:
        checkpoint('copy-start')
        written = 0
        for chunk in chunks:
            if not isinstance(chunk, bytes) or len(chunk) > expected_bytes - written:
                raise ValueError('Candidate transport exceeds admitted extent')
            output.write(chunk)
            digest.update(chunk)
            written += len(chunk)
            checkpoint('copy-chunk')
        if written != expected_bytes:
            raise ValueError('Candidate transport ended before admitted extent')
        output.flush()
        os.fsync(output.fileno())
        info = os.fstat(output.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size != expected_bytes:
            raise ValueError('Candidate transport changed pending output')
        return (*tuple(getattr(info, field) for field in FILE_IDENTITY_FIELDS), digest.hexdigest())


def retained_copy_identity(record, source, target, expected):
    """The copy has a new inode but must contain exactly the admitted bytes."""
    retained = private_json(record)
    actual = retained.get('identity')
    if (retained.get('source') != str(source) or retained.get('target') != str(target)
            or retained.get('expected') != expected or not isinstance(actual, list) or len(actual) != 8
            or actual[4] != expected[4] or actual[7] != expected[7]):
        raise ValueError('Retained candidate copy differs from admission')
    return actual


def copy_candidate(source, target, record, expected, assert_owner, checkpoint=lambda _: None):
    """The work cache may have moved the candidate since admission: it is admitted by its bytes,
    then copied through one descriptor with inline SHA-256 verification."""
    source, target, record = map(Path, (source, target, record))
    pending = target.with_suffix(target.suffix + '.pending')
    assert_owner()
    if (not isinstance(expected, (list, tuple)) or len(expected) != 8
            or not same_generation(expected, expected)):
        raise ValueError('Invalid admitted candidate identity')
    observed_meta = while_moving(lambda: path_metadata(source))
    if not stat.S_ISREG(observed_meta[2]) or not same_except_moved(observed_meta, expected[:7]):
        raise ValueError('Admitted candidate changed before transport')
    if record.exists():
        identity = retained_copy_identity(record, source, target, expected)
        if identity != list(path_identity(target)):
            raise ValueError('Retained candidate copy changed')
        return identity
    if not target.exists():
        available = os.statvfs(target.parent)
        if available.f_bavail * available.f_frsize < expected[4] + 64 * 1024 * 1024:
            raise ValueError('Insufficient private candidate transport capacity')
        if pending.exists() or pending.is_symlink():
            info = pending.lstat()
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                    or info.st_uid != os.geteuid() or info.st_mode & 0o077
                    or pending.resolve(strict=True) != pending):
                raise ValueError('Unsafe interrupted candidate copy')
            if assert_owner() is not True:
                raise PermissionError('Exact copy ownership is required before discarding partial work')
            pending.unlink()
            sync_directory(pending.parent)
        # One open source descriptor streams into pending while hashing SHA-256 inline.
        # Metadata guards confirm source stability and exact same-FS atomic promotion.
        with regular_file_observation(source, observed_meta, movable=True) as chunks:
            pending_identity = write_candidate_chunks(chunks, pending, expected[4], checkpoint)
        if pending_identity[4] != expected[4] or pending_identity[7] != expected[7]:
            _remove_owned_pending(pending)
            raise ValueError('Candidate transport changed complete bytes')
        assert_owner()
        move_exclusive(pending, target)
        sync_directory(target.parent)
        checkpoint('copy-promoted')
        target_meta = path_metadata(target)
        if (target_meta[:6] != pending_identity[:6]
                or not same_except_moved(while_moving(lambda: path_metadata(source)), expected[:7])):
            raise ValueError('Promoted candidate is not the admitted complete copy')
        actual = [*target_meta, pending_identity[7]]
    else:
        actual = list(path_identity(target))
        if (actual[4] != expected[4] or actual[7] != expected[7]
                or not same_except_moved(while_moving(lambda: path_metadata(source)), expected[:7])):
            raise ValueError('Promoted candidate is not the admitted complete copy')
    retain_private(record, {'source': str(source), 'expected': expected,
                            'target': str(target), 'identity': actual})
    checkpoint('copy-record')
    return actual
