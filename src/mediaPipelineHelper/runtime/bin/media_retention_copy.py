"""Fresh, byte-proved candidate transport; unfinished owned copies are discarded."""

import os
from pathlib import Path
import stat

from media_history_store import canonical_root
from media_private_state import private_json, retain_private
from media_package_transaction import move_exclusive, sync_directory
from media_file_observation import path_identity, regular_file_observation, same_generation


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


def write_candidate_chunks(chunks, pending, expected_bytes, checkpoint=lambda _: None):
    if type(expected_bytes) is not int or expected_bytes < 0 or expected_bytes > 2 ** 53 - 1:
        raise ValueError('Invalid candidate byte extent')
    descriptor = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(descriptor, 'wb') as output:
        checkpoint('copy-start')
        written = 0
        for chunk in chunks:
            if not isinstance(chunk, bytes) or len(chunk) > expected_bytes - written:
                raise ValueError('Candidate transport exceeds admitted extent')
            output.write(chunk)
            written += len(chunk)
            checkpoint('copy-chunk')
        if written != expected_bytes:
            raise ValueError('Candidate transport ended before admitted extent')
        output.flush()
        os.fsync(output.fileno())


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
    then copied through one descriptor. The bytes of the copy decide, not the source's inode."""
    source, target, record = map(Path, (source, target, record))
    pending = target.with_suffix(target.suffix + '.pending')
    assert_owner()
    observed = list(path_identity(source))
    if not same_generation(expected, observed):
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
        # One open source descriptor feeds the pending copy until its readback. Both source
        # and promoted bytes are rehashed for the receipt.
        with regular_file_observation(source, observed[:7], movable=True) as chunks:
            write_candidate_chunks(chunks, pending, expected[4], checkpoint)
            actual = list(path_identity(pending))
        if actual[4] != expected[4] or actual[7] != expected[7]:
            raise ValueError('Candidate transport changed complete bytes')
        assert_owner()
        move_exclusive(pending, target)
        sync_directory(target.parent)
        checkpoint('copy-promoted')
    actual = list(path_identity(target))
    if (actual[4] != expected[4] or actual[7] != expected[7]
            or not same_generation(expected, path_identity(source))):
        raise ValueError('Promoted candidate is not the admitted complete copy')
    retain_private(record, {'source': str(source), 'expected': expected,
                            'target': str(target), 'identity': actual})
    checkpoint('copy-record')
    return actual
