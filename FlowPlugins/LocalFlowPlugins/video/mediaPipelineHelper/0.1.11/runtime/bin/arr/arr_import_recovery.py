"""Ordinary Arr import planning and durable, submit-once observation."""
import fcntl
import hashlib
import json
import os
import stat
import time
import urllib.error
import urllib.request
from pathlib import Path, PurePosixPath
from urllib.parse import urlencode

IDENTITY_REJECTION = {
    'radarr': 'Found matching movie via grab history, but release was matched to movie by ID. Manual Import required.',
    'sonarr': 'Found matching series via grab history, but release was matched to series by ID. Automatic import is not possible. See the FAQ for details.',
}
IMPORT_COMMAND = {'radarr': 'DownloadedMoviesScan', 'sonarr': 'DownloadedEpisodesScan'}
TERMINAL_COMMAND_STATUSES = {'completed', 'failed', 'aborted', 'cancelled', 'expired'}


def import_receipt_path(inputs, file, download_id, root, *, legacy=False):
    host = str(inputs['arr_host']).strip().removesuffix('/')
    identity = json.dumps([inputs['arr'], host, file, download_id], separators=(',', ':'))
    suffix = '.package.jsonl' if download_id is None and not legacy else '.jsonl'
    return Path(root) / (hashlib.sha256(identity.encode()).hexdigest() + suffix)


def read_import_receipt(path):
    path = Path(path)
    if path.resolve(strict=True) != path:
        raise ValueError('Import receipt is not canonical')
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor) as journal:
        info = os.fstat(journal.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_uid != os.geteuid() or info.st_mode & 0o077):
            raise ValueError('Unsafe import receipt')
        fcntl.flock(journal.fileno(), fcntl.LOCK_SH | fcntl.LOCK_NB)
        raw = journal.read(65537)
    if len(raw) > 65536:
        raise ValueError('Import receipt exceeds its bound')
    return [json.loads(line) for line in raw.splitlines()]


def import_history_events(file, download_id, plan, prior_ids, history):
    allowed_paths = set(plan['sourceSizes']) if 'sourceSizes' in plan else {file}
    events = [entry for entry in history
            if entry.get('id') not in prior_ids
            and (entry.get('downloadId') == download_id if download_id is not None else
                 entry.get('downloadId') is None or isinstance(entry.get('downloadId'), str))
            and entry.get(plan['entityKey']) in plan['entityIds']
            and entry.get('eventType') == 'downloadFolderImported'
            and entry.get('data', {}).get('droppedPath') in allowed_paths
            and entry.get('data', {}).get('importedPath')]
    # Untracked means no downloader ID was supplied to the command. Arr may
    # resolve one itself from grab history. The fresh exact source/entity event
    # and current library file own this proof, not a null-ID join or a guessed ID.
    if download_id is None and len({entry[plan['entityKey']] for entry in events}) != len(events):
        return []
    return events


def completed_media_path(file):
    path = PurePosixPath(file)
    if (not path.is_absolute() or '..' in path.parts or '\x00' in file
            or str(path) != file or path.suffix.lower() not in {'.mkv', '.mp4', '.m4v'}):
        raise ValueError('An exact completed media path is required')
    return path


def ordinary_import_command(kind, file, download_id):
    path = completed_media_path(file)
    command = {'name': IMPORT_COMMAND[kind], 'path': str(path.parent) if download_id is None else file,
               'importMode': 'auto'}
    if download_id is not None:
        command['downloadClientId'] = download_id
    return command


def _validate_source_sizes(plan, kind, file):
    if 'sourceSizes' not in plan:
        return True
    sizes = plan['sourceSizes']
    if (kind != 'sonarr' or not isinstance(sizes, dict) or not sizes
            or sizes.get(file) != plan.get('sourceSize')):
        return False
    parent = PurePosixPath(file).parent
    for target, size in sizes.items():
        if not isinstance(target, str) or type(size) is not int or size <= 0:
            return False
        try:
            target_path = completed_media_path(target)
        except ValueError:
            return False
        if target_path.parent != parent:
            return False
    return True


def _validated_companion_files(kind, file, companion_files):
    path = completed_media_path(file)
    companions = tuple(companion_files)
    if not companions:
        return path, ()
    if kind != 'sonarr':
        raise ValueError('Multi-file companion imports are only supported for Sonarr')
    seen = {file}
    validated = []
    for companion in companions:
        if not isinstance(companion, str):
            raise ValueError('An exact completed media path is required')
        companion_path = completed_media_path(companion)
        if companion_path.parent != path.parent or companion in seen:
            raise ValueError('Companion file must be a unique sibling in the same package folder')
        seen.add(companion)
        validated.append(companion)
    return path, tuple(sorted(validated))


def _stat_completed_files(files):
    fields = ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
    stamps = {}
    for target in files:
        media = Path(target)
        if media.resolve(strict=True) != media or not media.is_file():
            raise ValueError('Completed media must be a canonical regular file')
        info = media.stat()
        if info.st_nlink != 1:
            raise ValueError('Import plan or completed file changed before submission')
        stamps[target] = tuple(getattr(info, field) for field in fields)
    return stamps


def _file_matches_size(target, size):
    try:
        info = Path(target).lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size == size


def _sources_match_sizes(file, plan):
    if 'sourceSizes' in plan:
        return all(_file_matches_size(target, size) for target, size in plan['sourceSizes'].items())
    return _file_matches_size(file, plan.get('sourceSize'))


def _sources_absent(file, plan):
    targets = plan['sourceSizes'] if 'sourceSizes' in plan else (file,)
    return all(not Path(target).exists() and not Path(target).is_symlink() for target in targets)


def validate_import_records(records, kind, file, download_id):
    """Validate persisted submissions, including the concrete old file-scan format."""
    if len(records) not in {2, 3} or any(not isinstance(item, dict) for item in records):
        raise ValueError('Submission outcome is unknown; do not automatically resubmit')
    intent, submitted = records[:2]
    if any(intent.get(key) != value for key, value in {
            'application': kind, 'file': file, 'downloadId': download_id}.items()):
        raise ValueError('Receipt belongs to a different import')
    plan = intent.get('plan', {})
    expected = ordinary_import_command(kind, file, download_id)
    legacy = {**expected, 'path': file}
    if (plan.get('command') not in (expected, legacy) or type(submitted.get('commandId')) is not int
            or submitted['commandId'] <= 0 or plan.get('entityKey') != ('movieId' if kind == 'radarr' else 'episodeId')
            or not plan.get('entityIds') or any(type(value) is not int or value <= 0 for value in plan['entityIds'])
            or not isinstance(intent.get('priorHistoryIds'), list)
            or (download_id is None and (type(plan.get('sourceSize')) is not int or plan['sourceSize'] <= 0))
            or ('sourceSizes' in plan and download_id is not None)
            or not _validate_source_sizes(plan, kind, file)):
        raise ValueError('Import receipt has no exact command and entity proof')
    terminal = records[2] if len(records) == 3 else None
    if terminal is not None and (type(terminal.get('imported')) is not bool
            or terminal.get('application') != kind or terminal.get('commandId') != submitted['commandId']
            or terminal.get('entityIds') != plan['entityIds']
            or terminal.get('commandStatus') not in TERMINAL_COMMAND_STATUSES
            or (not terminal['imported'] and terminal.get('status') not in {
                'command-terminal-without-verified-import', 'command-expired-source-absent'})):
        raise ValueError('Invalid terminal import receipt')
    return plan, submitted['commandId'], terminal


def validate_import_candidate(file, candidate, download_id):
    allowed = (None, '') if download_id is None else (download_id,)
    if (candidate.get('path') != file or candidate.get('downloadId') not in allowed
            or candidate.get('rejections') != [] or type(candidate.get('size')) is not int
            or candidate['size'] <= 0 or candidate.get('movieFileId') or candidate.get('episodeFileId')):
        raise ValueError('Import preview is rejected, incomplete or refers to an existing file')


def identity_import_plan(kind, file, queued, candidates, entities):
    """Validate one identity-only rejection; use normal decisions, not ManualImport."""
    if kind not in IDENTITY_REJECTION:
        raise ValueError('Unsupported Arr application')
    path = completed_media_path(file)
    if not queued or len(candidates) != 1:
        raise ValueError('Require one tracked download and one import candidate')
    downloads = {item.get('downloadId') for item in queued}
    if len(downloads) != 1 or not isinstance(next(iter(downloads)), str) or not next(iter(downloads)):
        raise ValueError('Ambiguous download identity')
    for item in queued:
        reasons = [reason for issue in item.get('statusMessages', []) for reason in issue.get('messages', [])]
        if item.get('status') != 'completed' or item.get('trackedDownloadState') != 'importBlocked':
            raise ValueError('Tracked download is no longer completed and identity-blocked')
        if reasons != [IDENTITY_REJECTION[kind]]:
            raise ValueError('This is not solely the supported identity rejection')
        output = item.get('outputPath') or ''
        tracked_path = PurePosixPath(output)
        if (not tracked_path.is_absolute() or '..' in tracked_path.parts or '\x00' in output
                or tracked_path not in {path, path.parent}):
            raise ValueError('Finished file differs from the tracked output path')
    candidate = candidates[0]
    validate_import_candidate(file, candidate, next(iter(downloads)))
    validate_import_entities(kind, queued, candidate, entities)
    return ordinary_import_command(kind, file, next(iter(downloads)))


def validate_import_entities(kind, queued, candidate, entities):
    key = 'movieId' if kind == 'radarr' else 'episodeId'
    expected = {item.get(key) for item in queued}
    if any(type(value) is not int or value <= 0 for value in expected):
        raise ValueError('Missing movie or episode identity')
    if {entity.get('id') for entity in entities} != expected or len(entities) != len(expected):
        raise ValueError('Entity readback differs from the tracked download')
    if any(type(entity.get('hasFile')) is not bool for entity in entities):
        raise ValueError('Current library file state is unknown')
    if kind == 'radarr':
        if len(expected) != 1 or candidate.get('movie', {}).get('id') not in expected:
            raise ValueError('Movie identity differs from import preview')
    else:
        series = {item.get('seriesId') for item in queued}
        episodes = candidate.get('episodes', [])
        if (len(series) != 1 or any(type(value) is not int or value <= 0 for value in series)
                or candidate.get('series', {}).get('id') not in series
                or {episode.get('id') for episode in episodes} != expected
                or len(episodes) != len(expected)
                or any(entity.get('seriesId') not in series for entity in [*entities, *episodes])):
            raise ValueError('Series or episode identities differ from import preview')
        positions = {(entity.get('seasonNumber'), entity.get('episodeNumber')) for entity in entities}
        if (len(positions) != len(expected)
                or positions != {(episode.get('seasonNumber'), episode.get('episodeNumber')) for episode in episodes}
                or any(type(season) is not int or season < 0 or type(episode) is not int or episode < 1
                       for season, episode in positions)):
            raise ValueError('Ambiguous season or episode numbering')


def _validate_queue_or_value(read, base_endpoint='queue', *, max_pages=5):
    try:
        return arr_get_all_pages(read, base_endpoint, max_pages=max_pages)
    except PaginationError as error:
        raise ValueError(f'Queue enumeration is incomplete ({error.sub_reason})') from error


def prepare_identity_import(kind, file, download_id, read):
    """Read-only API preparation. Unknown or partially enumerated queues hold."""
    if kind not in IDENTITY_REJECTION or not isinstance(download_id, str) or not download_id:
        raise ValueError('A supported application and exact download identity are required')
    records = _validate_queue_or_value(read)
    queued = [item for item in records if item.get('downloadId') == download_id]
    candidates = read('manualimport?' + urlencode({
        'downloadId': download_id, 'filterExistingFiles': 'true',
    }))
    key, endpoint = ('movieId', 'movie/') if kind == 'radarr' else ('episodeId', 'episode/')
    ids = {item.get(key) for item in queued}
    if not ids or any(type(value) is not int or value <= 0 for value in ids):
        raise ValueError('Missing tracked entity identity')
    entities = [read(endpoint + str(value)) for value in sorted(ids)]
    command = identity_import_plan(kind, file, queued, candidates, entities)
    return {'command': command, 'entityKey': key, 'entityIds': sorted(ids)}


def _validate_path_candidates(kind, selected, read):
    key, endpoint = ('movieId', 'movie/') if kind == 'radarr' else ('episodeId', 'episode/')
    all_ids = set()
    seen_series = set()
    seen_positions = set()
    for candidate in selected:
        validate_import_candidate(candidate['path'], candidate, None)
        if kind == 'radarr':
            expected = [{'movieId': candidate.get('movie', {}).get('id')}]
        else:
            episodes = candidate.get('episodes', [])
            if not isinstance(episodes, list) or not episodes:
                raise ValueError('Preview has no known library entity identity')
            series_id = candidate.get('series', {}).get('id')
            if type(series_id) is not int or series_id <= 0:
                raise ValueError('Preview has no known library entity identity')
            seen_series.add(series_id)
            if len(seen_series) != 1:
                raise ValueError('Season-pack candidates must belong to one series')
            expected = [{'seriesId': series_id, 'episodeId': episode.get('id')} for episode in episodes]
        ids = {item[key] for item in expected}
        if not ids or any(type(value) is not int or value <= 0 for value in ids):
            raise ValueError('Preview has no known library entity identity')
        if ids & all_ids:
            raise ValueError('Duplicate episode identity across package candidates')
        entities = [read(endpoint + str(value)) for value in sorted(ids)]
        validate_import_entities(kind, expected, candidate, entities)
        if kind == 'sonarr':
            positions = {(entity['seasonNumber'], entity['episodeNumber']) for entity in entities}
            if positions & seen_positions:
                raise ValueError('Duplicate season or episode numbering across package candidates')
            seen_positions.update(positions)
        all_ids.update(ids)
    return key, sorted(all_ids)


def prepare_path_import(kind, file, read, *, companion_files=()):
    """An untracked, already published file still uses normal import decisions.

    The caller must prove publication first. No download identity is fabricated;
    an existing queue owner, rejection or ambiguous exact-file preview holds.
    """
    if kind not in IMPORT_COMMAND:
        raise ValueError('Unsupported Arr application')
    path, companions = _validated_companion_files(kind, file, companion_files)
    allowed_files = {file, *companions}
    rows = _validate_queue_or_value(read)
    if any(PurePosixPath(row.get('outputPath') or '') in {path, path.parent} for row in rows):
        raise ValueError('A tracked download owns this publication')
    candidates = read('manualimport?' + urlencode({'folder': str(path.parent), 'filterExistingFiles': 'true'}))
    selected = [candidate for candidate in candidates if candidate.get('path') in allowed_files]
    if len(selected) != len(allowed_files) or {candidate.get('path') for candidate in selected} != allowed_files:
        raise ValueError('Require one exact published import candidate')
    if any(candidate.get('path') not in allowed_files and not candidate.get('rejections') for candidate in candidates):
        raise ValueError('Another accepted media file makes a package scan ambiguous')
    key, entity_ids = _validate_path_candidates(kind, selected, read)
    primary = next(candidate for candidate in selected if candidate['path'] == file)
    plan = {'command': ordinary_import_command(kind, file, None),
            'entityKey': key, 'entityIds': entity_ids, 'sourceSize': primary['size']}
    if companions:
        plan['sourceSizes'] = {
            candidate['path']: candidate['size']
            for candidate in sorted(selected, key=lambda item: item['path'])
        }
    return plan


def imported_files_match(kind, plan, events, read):
    by_entity = {entry.get(plan['entityKey']): entry for entry in events}
    if set(by_entity) != set(plan['entityIds']):
        return False
    for identity in plan['entityIds']:
        entity = read(('movie/' if kind == 'radarr' else 'episode/') + str(identity))
        if entity.get('id') != identity or entity.get('hasFile') is not True:
            return False
        if kind == 'radarr':
            media = entity.get('movieFile') or {}
        else:
            file_id = entity.get('episodeFileId')
            if type(file_id) is not int or file_id <= 0:
                return False
            media = read('episodefile/' + str(file_id))
            if media.get('id') != file_id:
                return False
        if (type(media.get('id')) is not int or media['id'] <= 0
                or type(media.get('size')) is not int or media['size'] <= 0
                or media.get('path') != by_entity[identity]['data']['importedPath']):
            return False
        if 'sourceSizes' in plan:
            dropped = by_entity[identity]['data'].get('droppedPath')
            if dropped not in plan['sourceSizes'] or media['size'] != plan['sourceSizes'][dropped]:
                return False
        elif 'sourceSize' in plan and media['size'] != plan['sourceSize']:
            return False
        event_file = by_entity[identity]['data'].get('fileId')
        if event_file is not None and str(event_file) != str(media['id']):
            return False
    return True


def _append_receipt_record(journal, receipt_parent, value):
    journal.seek(0, os.SEEK_END)
    journal.write(json.dumps(value, sort_keys=True) + '\n')
    journal.flush()
    os.fsync(journal.fileno())
    parent = os.open(receipt_parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)


def _submit_new_import(file, allowed_files, intent, prepare, read, submit, record):
    before = _stat_completed_files(allowed_files)
    plan = prepare()
    prior = read('history?page=1&pageSize=1000&sortKey=date&sortDirection=descending')
    prior_ids = [entry['id'] for entry in prior['records']]
    fresh = prepare()
    after = _stat_completed_files(allowed_files)
    expected_sizes = (plan['sourceSizes'] if 'sourceSizes' in plan
                      else ({file: plan['sourceSize']} if 'sourceSize' in plan else {}))
    if (fresh != plan or after != before
            or any(before[target][2] != size for target, size in expected_sizes.items())):
        raise ValueError('Import plan or completed file changed before submission')
    record({**intent, 'plan': plan, 'priorHistoryIds': prior_ids})
    response = submit(plan['command'])
    command_id = response.get('id')
    if type(command_id) is not int or command_id <= 0:
        raise ValueError('Import submission was not acknowledged; retain receipt')
    record({'commandId': command_id})
    return plan, command_id, prior_ids


def _read_command_status(read, command_id):
    try:
        return read('command/' + str(command_id)).get('status')
    except urllib.error.HTTPError as error:
        if error.code != 404:
            raise
        error.close()
        return 'expired'


def _poll_import_command(kind, file, download_id, plan, command_id, prior_ids, read, record, timeout, interval):
    deadline = time.monotonic() + timeout
    status = None
    while True:
        # Sampled before the look: Arr goes on working while this job is paused.
        overdue = time.monotonic() >= deadline
        status = _read_command_status(read, command_id)
        if status in TERMINAL_COMMAND_STATUSES:
            history = read('history?page=1&pageSize=1000&sortKey=date&sortDirection=descending')
            imported = import_history_events(file, download_id, plan, prior_ids, history['records'])
            if imported_files_match(kind, plan, imported, read):
                # Arr can fail in VerifyImport after committing the file and history.
                # Preserve that command outcome; never resubmit a proven import.
                result = {'imported': True, 'observationComplete': True, 'application': kind, 'commandId': command_id,
                          'entityIds': plan['entityIds'], 'commandStatus': status}
                if download_id is None:
                    result['resolvedDownloadIds'] = sorted({entry['downloadId'] for entry in imported if entry.get('downloadId')})
                record(result)
                return result
        if overdue or status == 'expired':
            break
        time.sleep(interval)
    return _finalize_unproven_import(kind, file, plan, command_id, status, record)


def _finalize_unproven_import(kind, file, plan, command_id, status, record):
    # A terminal command is not an import. Preserve a bounded negative
    # observation only while its exact published input remains available,
    # or when Arr already purged the command and the source is absent.
    if status in TERMINAL_COMMAND_STATUSES and _sources_match_sizes(file, plan):
        result = {'imported': False, 'observationComplete': True, 'application': kind,
                  'commandId': command_id, 'entityIds': plan['entityIds'], 'commandStatus': status,
                  'status': 'command-terminal-without-verified-import'}
        record(result)
        return result
    if status == 'expired' and _sources_absent(file, plan):
        result = {'imported': False, 'observationComplete': True, 'application': kind,
                  'commandId': command_id, 'entityIds': plan['entityIds'], 'commandStatus': 'expired',
                  'status': 'command-expired-source-absent'}
        record(result)
        return result
    raise TimeoutError('Import is not yet proven; resume observation with the same receipt')


def _validate_recover_args(kind, file, download_id, companion_files, receipt):
    if kind not in IMPORT_COMMAND or (download_id is not None and (not isinstance(download_id, str) or not download_id)):
        raise ValueError('Require a supported application and explicit tracked or untracked identity')
    companions = tuple(companion_files)
    if download_id is not None and companions:
        raise ValueError('Companion files are only supported for untracked package imports')
    _, companions = _validated_companion_files(kind, file, companions) if download_id is None else (Path(file), ())
    receipt_path = Path(receipt).absolute()
    if receipt_path.parent.resolve(strict=True) != receipt_path.parent:
        raise ValueError('Receipt parent must be a canonical owned directory')
    package = Path(file).absolute().parent
    if receipt_path.parent == package or package in receipt_path.parents:
        raise ValueError('Import receipts must be outside the removable media package')
    return receipt_path, (file, *companions), companions


def recover_import(kind, file, download_id, read, submit, receipt, timeout=120, interval=10, *, companion_files=()):
    """Submit once and verify new import history; an uncertain submission holds.

    The caller owns the private receipt namespace and supplies the exact Arr
    connection. This is not enabled by the read-only audit.
    """
    receipt, allowed_files, companions = _validate_recover_args(kind, file, download_id, companion_files, receipt)
    prepare = (lambda: prepare_path_import(kind, file, read, companion_files=companions)) if download_id is None else (
        lambda: prepare_identity_import(kind, file, download_id, read))
    fd = os.open(receipt, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, 'r+', encoding='utf-8') as journal:
        info = os.fstat(journal.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_uid != os.geteuid() or info.st_mode & 0o077):
            raise ValueError('Unsafe import receipt')
        fcntl.flock(journal.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        raw = journal.read(65537)
        if len(raw) > 65536:
            raise ValueError('Import receipt exceeds its bound')
        records = [json.loads(line) for line in raw.splitlines()]
        intent = {'application': kind, 'file': file, 'downloadId': download_id}
        record = lambda value: _append_receipt_record(journal, receipt.parent, value)
        if records:
            plan, command_id, terminal = validate_import_records(records, kind, file, download_id)
            if terminal is not None:
                return terminal
            prior_ids = records[0]['priorHistoryIds']
        else:
            plan, command_id, prior_ids = _submit_new_import(
                file, allowed_files, intent, prepare, read, submit, record
            )
        effective_timeout = (
            max(timeout, min(600, 120 + 25 * len(companions)))
            if companions and timeout == 120
            else timeout
        )
        return _poll_import_command(
            kind, file, download_id, plan, command_id, prior_ids, read, record, effective_timeout, interval
        )


EXPIRED_READS = 3


class PolicyError(RuntimeError):
    """A bounded diagnostic that contains no API payload or credentials."""


class PaginationError(PolicyError):
    """Bounded pagination failure with a static sub_reason."""

    def __init__(self, message, *, sub_reason):
        self.sub_reason = sub_reason
        super().__init__(message)


def arr_get_all_pages(read, base_endpoint, params=None, *, page_size=1000, max_pages=10, strict_metadata=False):
    """Fetch all pages of a bounded Arr paginated endpoint; fail closed on drift, truncation, or cap."""
    rows, expected_total = [], None
    extra = params or {}
    for page in range(1, max_pages + 1):
        value = read(f'{base_endpoint}?' + urlencode({'page': page, 'pageSize': page_size, **extra}))
        if not isinstance(value, dict):
            raise PaginationError('Incomplete import observation', sub_reason='invalid-page')
        records, total = value.get('records'), value.get('totalRecords')
        bad_page = (strict_metadata or 'page' in value) and (type(value.get('page')) is not int or value['page'] != page)
        bad_size = (strict_metadata or 'pageSize' in value) and (
            type(value.get('pageSize')) is not int or value['pageSize'] != page_size
        )
        if (not isinstance(records, list) or not all(isinstance(row, dict) for row in records)
                or bad_page or bad_size or type(total) is not int or total < 0 or len(records) > page_size):
            raise PaginationError('Incomplete import observation', sub_reason='invalid-page')
        if expected_total is None:
            expected_total = total
        elif total != expected_total:
            raise PaginationError('Paginated Arr total changed mid-read', sub_reason='total-changed')
        rows.extend(records)
        if len(rows) >= expected_total:
            return rows
        if not records or len(records) < page_size:
            raise PaginationError(f'{base_endpoint} returned {len(rows)} of {expected_total} records',
                                  sub_reason='truncated-page')
    raise PaginationError(f'Paginated Arr response exceeded {max_pages} pages', sub_reason='pagination-limit')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


DEFAULT_RESPONSE_LIMIT = 4 * 1024 * 1024
CATALOG_RESPONSE_LIMIT = 64 * 1024 * 1024
ARR_READ_TIMEOUT = 15
ARR_MANUALIMPORT_TIMEOUT = 120


def bounded_request(request, timeout, *, limit=DEFAULT_RESPONSE_LIMIT):
    with urllib.request.build_opener(NoRedirect).open(request, timeout=timeout) as response:
        body = response.read(limit + 1)
    if len(body) > limit:
        raise PolicyError('API response exceeds audit/configuration limit')
    return body


def expired(error):
    return isinstance(getattr(error, 'reason', error), TimeoutError)


def repeat_expired(read, *, sleep=None):
    """A pause outlasts the socket timeout. A read runs again, an effect never does."""
    pause = time.sleep if sleep is None else sleep
    for attempt in range(EXPIRED_READS - 1):
        try:
            return read()
        except OSError as error:
            if not expired(error):
                raise
        pause(min(2 ** attempt, 4))
    return read()


def arr_get(inputs, endpoint):
    request = urllib.request.Request(
        inputs['arr_host'].rstrip('/') + '/api/v3/' + endpoint,
        headers={'X-Api-Key': inputs['arr_api_key'], 'Accept': 'application/json'},
        method='GET',
    )
    read_timeout = ARR_MANUALIMPORT_TIMEOUT if str(endpoint).startswith('manualimport?') else ARR_READ_TIMEOUT
    return json.loads(repeat_expired(lambda: bounded_request(request, timeout=read_timeout, limit=CATALOG_RESPONSE_LIMIT)))


def arr_scan(inputs, command):
    """Only normal exact-path scans, with an optional real download identity."""
    if (inputs.get('arr') not in IMPORT_COMMAND
            or set(command) not in ({'name', 'path', 'downloadClientId', 'importMode'},
                                   {'name', 'path', 'importMode'})
            or command['name'] != IMPORT_COMMAND[inputs['arr']] or command['importMode'] != 'auto'):
        raise ValueError('Only a normal published-file import scan is allowed')
    if 'downloadClientId' in command:
        completed_media_path(command['path'])
    else:
        package = PurePosixPath(command['path'])
        if (not package.is_absolute() or len(package.parts) < 3 or '..' in package.parts
                or '\x00' in command['path'] or str(package) != command['path']):
            raise ValueError('An exact completed package directory is required')
    if 'downloadClientId' in command and (not isinstance(command['downloadClientId'], str) or not command['downloadClientId']):
        raise ValueError('A tracked scan requires its real download identity')
    request = urllib.request.Request(
        inputs['arr_host'].rstrip('/') + '/api/v3/command',
        data=json.dumps(command).encode(),
        headers={'X-Api-Key': inputs['arr_api_key'], 'Accept': 'application/json',
                 'Content-Type': 'application/json'}, method='POST',
    )
    return json.loads(bounded_request(request, timeout=15))


def arr_delete_queue_item(inputs, row_id, *, blocklist=False, skip_redownload=False):
    """Remove a completed queue item and its client entry via Arr API; optionally blocklist."""
    if type(row_id) is not int or row_id <= 0:
        raise ValueError('A positive queue item id is required')
    query = {'removeFromClient': 'true', 'blocklist': 'true' if blocklist else 'false'}
    if blocklist:
        query['skipRedownload'] = 'true' if skip_redownload else 'false'
    endpoint = f'queue/{row_id}?' + urlencode(query)
    request = urllib.request.Request(
        inputs['arr_host'].rstrip('/') + '/api/v3/' + endpoint,
        headers={'X-Api-Key': inputs['arr_api_key'], 'Accept': 'application/json'},
        method='DELETE',
    )
    bounded_request(request, timeout=15)


def blocklist_rejected_queue_item(inputs, package_name, *, read=None, delete=None):
    """Blocklist and remove one unambiguous rejected queue package so Arr can regrab."""
    if (not isinstance(inputs, dict) or inputs.get('arr') not in IMPORT_COMMAND
            or not _nonempty_clean_str(package_name)):
        return {'status': 'skipped', 'matchedIds': []}
    read_queue = read or (lambda endpoint: arr_get(inputs, endpoint))
    delete_row = delete or (
        lambda row_id: arr_delete_queue_item(inputs, row_id, blocklist=True, skip_redownload=False)
    )
    try:
        records = arr_get_all_pages(read_queue, 'queue', max_pages=5)
    except Exception as error:
        return {'status': 'unavailable', 'error': type(error).__name__, 'matchedIds': []}
    matched = [
        row for row in records
        if (isinstance(row, dict)
            and type(row.get('id')) is int and row['id'] > 0
            and str(row.get('status') or '').lower() == 'completed'
            and row.get('trackedDownloadState') in {'importPending', 'importBlocked'}
            and isinstance(row.get('outputPath'), str) and row['outputPath']
            and PurePosixPath(row['outputPath']).name == package_name)
    ]
    if not matched:
        return {'status': 'absent', 'matchedIds': []}
    download_ids = [row.get('downloadId') for row in matched]
    distinct = {value for value in download_ids if isinstance(value, str) and value.strip()}
    if any(not isinstance(value, str) or not value.strip() for value in download_ids) or len(distinct) != 1:
        return {'status': 'ambiguous-held', 'matchedIds': [row['id'] for row in matched]}
    download_id = next(iter(distinct))
    cleared = []
    for row_id in [row['id'] for row in matched]:
        try:
            delete_row(row_id)
            cleared.append(row_id)
        except Exception as error:
            return {'status': 'unavailable', 'error': type(error).__name__, 'matchedIds': cleared}
    return {'status': 'blocklisted', 'downloadId': download_id, 'matchedIds': cleared}


def clear_superseded_queue_items(inputs, original_folder_name, published_folder, entity_ids, *, read=None, delete=None):
    """After a verified renamed-folder import, clear only exact superseded completed queue rows."""
    kind = inputs.get('arr')
    if (kind not in IMPORT_COMMAND or not original_folder_name
            or not entity_ids or PurePosixPath(str(published_folder)).name == original_folder_name):
        return []
    read_queue = read or (lambda endpoint: arr_get(inputs, endpoint))
    delete_row = delete or (lambda row_id: arr_delete_queue_item(inputs, row_id))
    try:
        records = arr_get_all_pages(read_queue, 'queue', max_pages=5)
    except PaginationError:
        return []
    entity_key = 'movieId' if kind == 'radarr' else 'episodeId'
    target_entities = set(entity_ids)
    published_path = PurePosixPath(str(published_folder))
    cleared = []
    for row in records:
        if not isinstance(row, dict):
            continue
        row_id = row.get('id')
        output = row.get('outputPath') or ''
        if (type(row_id) is not int or row_id <= 0
                or str(row.get('status') or '').lower() != 'completed'
                or row.get(entity_key) not in target_entities
                or not isinstance(output, str) or not output):
            continue
        tracked = PurePosixPath(output)
        if tracked == published_path or tracked.name != original_folder_name:
            continue
        delete_row(row_id)
        cleared.append(row_id)
    return cleared


def _nonempty_clean_str(value):
    return isinstance(value, str) and bool(value.strip()) and '\x00' not in value


def _check_rejected_queue_inputs(inputs, sab):
    if (not isinstance(inputs, dict) or inputs.get('arr') not in IMPORT_COMMAND
            or not _nonempty_clean_str(inputs.get('arr_host'))
            or not _nonempty_clean_str(inputs.get('arr_api_key'))):
        return 'unconfigured'
    if (not isinstance(sab, dict) or not isinstance(sab.get('nzo_id'), str) or not sab['nzo_id']
            or '\x00' in sab['nzo_id'] or not isinstance(sab.get('storage'), str) or not sab['storage']
            or '\x00' in sab['storage']):
        return 'invalid-sab-identity'
    return None


def _rejected_row_valid(item, storage_path, expected_message):
    row_id = item.get('id')
    status = str(item.get('status') or '').lower()
    tracked_state = str(item.get('trackedDownloadState') or '')
    error_message = item.get('errorMessage') or ''
    output_path = item.get('outputPath') or ''
    return (type(row_id) is int and row_id > 0
            and tracked_state in {'importPending', 'importBlocked'}
            and status in {'failed', 'completed'}
            and (status != 'failed' or error_message in {'', expected_message})
            and isinstance(output_path, str)
            and PurePosixPath(output_path) in {storage_path, storage_path.parent})


def inspect_rejected_arr_queue(inputs, sab, expected_message, *, read=None):
    """Report matching rows. A downloader failure grants no Arr write authority."""
    invalid = _check_rejected_queue_inputs(inputs, sab)
    if invalid is not None:
        return {'status': invalid, 'matchedIds': []}
    read_queue = read or (lambda endpoint: arr_get(inputs, endpoint))
    try:
        records = arr_get_all_pages(read_queue, 'queue', max_pages=5)
    except PaginationError:
        return {'status': 'incomplete-queue', 'matchedIds': []}
    nzo_id = sab['nzo_id']
    matching = [item for item in records if isinstance(item, dict) and item.get('downloadId') == nzo_id]
    if not matching:
        return {'status': 'absent', 'matchedIds': []}
    storage_path = PurePosixPath(sab['storage'])
    if not storage_path.is_absolute() or '..' in storage_path.parts or len(storage_path.parts) < 3:
        return {'status': 'invalid-sab-identity', 'matchedIds': []}
    if not all(_rejected_row_valid(item, storage_path, expected_message) for item in matching):
        return {'status': 'held-unexpected-state', 'matchedIds': []}
    return {'status': 'held', 'matchedIds': sorted({item['id'] for item in matching})}
