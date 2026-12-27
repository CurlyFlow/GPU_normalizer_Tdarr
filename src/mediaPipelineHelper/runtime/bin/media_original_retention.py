"""Owned file replacement with durable original retention. No CLI or cleanup.

This proves storage transitions only. The caller must separately verify intended
media transformations and hold exact source/candidate/destination authority.
"""

import fcntl
import math
import os
from pathlib import Path
import re
import stat

from media_history_store import canonical_root, publication_record_digest
from media_private_state import private_json, retain_private, state_records
from media_package_transaction import component, move_exclusive, package_namespace, sync_directory
from media_file_observation import is_full_sample, path_identity, regular_file_descriptor, same_file_metadata


def _path(value):
    path = Path(value)
    if not path.is_absolute() or '..' in path.parts:
        raise ValueError('Replacement paths must be absolute and canonical')
    canonical_root(path.parent)
    component(path.name)
    return path


def _expected(value):
    if (not isinstance(value, list) or len(value) != 8
            or any(type(field) is not int for field in value[:7])
            or not isinstance(value[7], str) or len(value[7]) != 64
            or any(char not in '0123456789abcdef' for char in value[7])):
        raise ValueError('Complete admitted file identity is required')
    return value


def _owned(assert_owner):
    if assert_owner() is not True:
        raise PermissionError('Exact replacement ownership is not confirmed')


def same_retained_generation(actual, expected, renamed):
    # An intended rename changes ctime, and anonymous Linux mounts (major 0) may
    # renumber st_dev across reboots, but never content, inode, mode, nlink, size or mtime.
    return (isinstance(actual, (list, tuple)) and isinstance(expected, (list, tuple))
            and len(actual) == 8 and len(expected) == 8
            and same_file_metadata(actual, expected, renamed=renamed)
            and actual[7] == expected[7])


def _valid_archive_str(entry):
    return (isinstance(entry, list) and len(entry) == 8
            and all(isinstance(part, str) and part.isdigit() for part in entry[:7])
            and int(entry[4]) > 0
            and isinstance(entry[7], str) and bool(re.fullmatch('[a-f0-9]{64}', entry[7])))


def _validate_v3_retirement(retired, destination):
    mode = retired.get('mode')
    observed_at = retired.get('observedAt')
    entity_ids = retired.get('entityIds')
    archive_mode = retired.get('archiveIdentityMode')
    if (mode not in ('exact', 'upgraded', 'pack')
            or isinstance(observed_at, bool) or not isinstance(observed_at, (int, float))
            or not math.isfinite(observed_at) or observed_at <= 0
            or not isinstance(entity_ids, list) or not entity_ids
            or any(type(eid) is not int or eid <= 0 for eid in entity_ids)
            or len(set(entity_ids)) != len(entity_ids)
            or archive_mode not in ('full', 'sampled-3mib')):
        raise ValueError('Invalid retirement record')
    if mode == 'pack':
        archives = retired.get('archives')
        if ('archive' in retired or not isinstance(archives, list) or len(entity_ids) < 2
                or len(archives) != len(entity_ids) or not all(_valid_archive_str(item) for item in archives)):
            raise ValueError('Invalid retirement record')
        return
    archive = retired.get('archive')
    if 'archives' in retired or not _valid_archive_str(archive):
        raise ValueError('Invalid retirement record')
    if mode == 'exact':
        if archive[4] != str(destination[4]):
            raise ValueError('Invalid retirement record')
        if archive_mode == 'full':
            if archive[7] != destination[7]:
                raise ValueError('Invalid retirement record')
        elif is_full_sample(destination[4]):
            raise ValueError('Invalid retirement record')
    elif archive_mode == 'sampled-3mib' and is_full_sample(int(archive[4])):
        raise ValueError('Invalid retirement record')


def _validate_retirement(root, record, retired):
    if not re.fullmatch('[a-f0-9]{64}', retired['plan']):
        raise ValueError('Invalid retirement publication')
    path = root.parent / (retired['plan'] + '.plan')
    installed = private_json(root / 'transaction' / 'replacement.json.installed')
    # A stock downloader leaves no registration; the record then carries Arr's download.
    registered = private_json(path.with_suffix('.history-registration'), missing_ok=True)
    registration = retired.get('registration', registered)
    schema = retired.get('schema')
    if schema == 'media-original-retirement.v3':
        if registered is not None and registered != registration:
            raise ValueError('Invalid retirement record')
    elif registration is None or (registered is not None and registered != registration):
        raise ValueError('Invalid retirement record')
    transaction = [record, installed, private_json(path), private_json(path.with_suffix('.result')),
                   registration]
    head = private_json(path.with_suffix('.cleanup-state'))
    destination = _expected(installed['destinationIdentity'])
    if (schema not in ('media-original-retirement.v1', 'media-original-retirement.v2', 'media-original-retirement.v3')
            or 'state' in retired
            or head['state'] not in ('retiring', 'retired') or head != {**retired, 'state': head['state']}
            or retired['proof'] != publication_record_digest(transaction)
            or retired['retained'] != list(map(str, _expected(installed['retainedIdentity'])))
            or not same_retained_generation(installed['retainedIdentity'], record['expected']['original'], True)):
        raise ValueError('Invalid retirement record')
    if schema == 'media-original-retirement.v3':
        _validate_v3_retirement(retired, destination)
        return
    first, second = retired.get('first'), retired.get('second')
    archive = retired.get('archive')
    if (not isinstance(first, dict) or not isinstance(second, dict)
            or not isinstance(archive, list) or len(archive) != 8
            or archive[4] != str(destination[4])
            or not isinstance(archive[7], str) or not re.fullmatch('[a-f0-9]{64}', archive[7])
            or first.get('state') != 'observed' or second.get('state') != 'observed'
            or not isinstance(first.get('digest'), str) or not re.fullmatch('[a-f0-9]{64}', first['digest'])
            or first['digest'] != second.get('digest')
            or not isinstance(first.get('at'), (int, float)) or not isinstance(second.get('at'), (int, float))
            or not 120 <= second['at'] - first['at'] <= 86400):
        raise ValueError('Invalid retirement record')
    if schema == 'media-original-retirement.v1':
        if 'archiveIdentityMode' in retired or archive[7] != destination[7]:
            raise ValueError('Invalid retirement record')
    elif retired.get('archiveIdentityMode') != 'sampled-3mib' or is_full_sample(destination[4]):
        raise ValueError('Invalid retirement record')


def _reserved_bytes(root):
    canonical_root(root)
    retained = root / 'original'
    stored = 0
    if retained.exists() or retained.is_symlink():
        canonical_root(retained)
        for entry in retained.iterdir():
            info = entry.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError('Unsafe retained original inventory')
            stored += info.st_size
    if stored:
        return stored
    acceptance = root / 'acceptance.json'
    if not acceptance.exists() and not acceptance.is_symlink():
        return 0
    record = private_json(acceptance)
    size = _expected(record['expected']['original'])[4]
    if record.get('schema') != 'media-admitted-finish.v1' or size <= 0:
        raise ValueError('Unrecognized original reservation')
    retired = private_json(root / 'retired.json', missing_ok=True)
    if retired is not None:
        _validate_retirement(root, record, retired)
        return 0
    return size


def reserve_original(acceptance, admission, assert_owner, *, limit=1024 ** 4):
    """The immutable admission doubles as the reservation until the rename."""
    state = acceptance.parent.parent
    requested = _expected(admission['expected']['original'])[4]
    if requested <= 0 or admission.get('schema') != 'media-admitted-finish.v1':
        raise ValueError('Invalid original reservation')
    with package_namespace(state, state):
        _owned(assert_owner)
        used = 0
        for root in state_records(state, '*.retention'):
            used += _reserved_bytes(root)
        if used + requested > limit:
            raise ValueError(f'Original retention budget exceeded: used={used} requested={requested} limit={limit}')
        _owned(assert_owner)
        retain_private(acceptance, admission)


def replace_retaining_original(original, candidate, destination, retained, journal,
                               expected, assert_owner, checkpoint=lambda _: None):
    """Resume one immutable same-filesystem plan without overwriting any file.

    expected contains original/candidate full path_identity lists captured before
    admission/verification. Retention and journal roots must be private and outside
    both media directories. No old original is deleted, including after success.
    checkpoint is an internal crash-test hook, not an operator execution mode.
    """
    original, candidate, destination, retained, journal = paths = tuple(
        _path(value) for value in (original, candidate, destination, retained, journal))
    if (len(set(paths)) != (4 if destination == original else 5)
            or original.parent != destination.parent):
        raise ValueError('Replacement paths overlap or destination escapes its package')
    for suffix in ('.lock', '.pending', '.installed', '.installed.pending'):
        component(journal.name + suffix)
    if not isinstance(expected, dict) or set(expected) != {'original', 'candidate'}:
        raise ValueError('Exact original/candidate identities are required')
    expected = {key: _expected(value) for key, value in expected.items()}
    if expected['original'][:2] == expected['candidate'][:2]:
        raise ValueError('Original and candidate must be distinct files')
    for parent in {retained.parent, journal.parent}:
        info = parent.stat()
        if info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise ValueError('Retention state must be private and owned')
        if any(media == parent or media in parent.parents
               for media in {original.parent, candidate.parent}):
            raise ValueError('Retention state must survive media directory cleanup')
    parents = sorted({path.parent for path in paths})
    if len({path.parent.stat().st_dev for path in paths[:4]}) != 1:
        raise ValueError('Cross-filesystem replacement is not supported')
    intended = {
        'schema': 'media-original-retaining-replacement.v1',
        'paths': dict(zip(('original', 'candidate', 'destination', 'retained'),
                          map(str, paths[:4]))),
        'expected': expected,
        'roots': {str(parent): [parent.stat().st_dev, parent.stat().st_ino]
                  for parent in parents},
    }
    _owned(assert_owner)
    lock = os.open(str(journal) + '.lock',
                   os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(lock)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_uid != os.geteuid() or info.st_mode & 0o077):
            raise ValueError('Unsafe original-retention lock')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        _owned(assert_owner)
        exists = journal.exists() or journal.is_symlink()
        if exists and private_json(journal) != intended:
            raise ValueError('Replacement plan differs from its immutable journal')

        # Local to this locked transaction. A rename or restart always requires
        # a fresh full digest. Settle both paths after any lengthy reads.
        observed = {}

        def locations():
            _owned(assert_owner)
            for parent in parents:
                canonical_root(parent)
                if [parent.stat().st_dev, parent.stat().st_ino] != intended['roots'][str(parent)]:
                    raise ValueError('Replacement directory identity changed')
            found = {}
            for path in dict.fromkeys(paths[:4]):
                if not (path.exists() or path.is_symlink()):
                    observed.pop(path, None)
                    continue
                if path not in observed:
                    observed[path] = list(path_identity(path))
                actual = observed[path]
                matches = [kind for kind, allowed, renamed in (
                    ('original', (original, retained), path == retained),
                    ('candidate', (candidate, destination), path == destination),
                ) if path in allowed and same_retained_generation(actual, expected[kind], renamed)]
                if len(matches) != 1 or matches[0] in found:
                    raise ValueError('Replacement file changed or location is ambiguous')
                found[matches[0]] = path
            if set(found) != {'original', 'candidate'}:
                raise ValueError('Replacement file is missing; automatic recovery refused')
            state = found['original'], found['candidate']
            if state not in ((original, candidate), (retained, candidate), (retained, destination)):
                raise ValueError('Replacement ordering contradicts its durable plan')
            for path in state:
                with regular_file_descriptor(path, observed[path][:7]):
                    pass
            return state

        state = locations()
        if not exists:
            if state != (original, candidate):
                raise ValueError('An unjournaled replacement cannot be adopted')
            for path in (original, candidate):
                descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                try:
                    os.fsync(descriptor)
                finally:
                    os.close(descriptor)
            retain_private(journal, intended)
            checkpoint('journal')
        if locations() == (original, candidate):
            _owned(assert_owner)
            move_exclusive(original, retained)
            sync_directory(original.parent)
            sync_directory(retained.parent)
            checkpoint('original-retained')
        if locations() == (retained, candidate):
            _owned(assert_owner)
            move_exclusive(candidate, destination)
            sync_directory(candidate.parent)
            sync_directory(destination.parent)
            checkpoint('candidate-installed')
        if locations() != (retained, destination):
            raise ValueError('Replacement did not reach its retained terminal state')
        receipt = {
            'schema': intended['schema'], 'scope': 'storage-retention-only',
            'status': 'installed', 'journal': str(journal),
            'retained': str(retained), 'retainedIdentity': observed[retained],
            'destination': str(destination), 'destinationIdentity': observed[destination],
        }
        _owned(assert_owner)
        retain_private(journal.with_suffix(journal.suffix + '.installed'), receipt)
        checkpoint('receipt')
        return receipt
    finally:
        os.close(lock)
