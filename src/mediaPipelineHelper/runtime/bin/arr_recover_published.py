"""Receive private connection details on stdin, never in command arguments."""
from contextlib import contextmanager
import fcntl
import json
import stat
import sys
import time
import os
from pathlib import Path
from urllib.parse import urlsplit

import helper_runtime_domains  # noqa: F401
from arr_import_recovery import (IDENTITY_REJECTION, arr_get, arr_get_all_pages, arr_scan, clear_superseded_queue_items,
                                 recover_import, import_receipt_path, read_import_receipt, validate_import_records)
from media_file_observation import path_identity
from media_history_store import committed_publication_for_file
from media_private_state import private_json, replace_private, retain_private


@contextmanager
def _binding_lock(binding_path):
    lock_path = binding_path.with_suffix('.arr-binding.lock')
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_uid != os.geteuid() or info.st_mode & 0o077):
            raise ValueError('Unsafe Arr binding lock')
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def _binding_snapshot(binding_path):
    try:
        return path_identity(binding_path)
    except FileNotFoundError:
        return None


def _validate_binding_args(app, download_id, entity_ids, series_id, source):
    if app not in ('radarr', 'sonarr') or source not in ('arr-queue', 'arr-import-recovery', 'arr-notify-lookup'):
        raise ValueError('Invalid Arr binding metadata')
    if download_id is not None and (not isinstance(download_id, str) or not download_id.strip()):
        raise ValueError('Invalid Arr binding downloadId')
    clean_ids = sorted(set(entity_ids)) if entity_ids else []
    if any(type(eid) is not int or eid <= 0 for eid in clean_ids):
        raise ValueError('Invalid Arr binding entityIds')
    if series_id is not None and (type(series_id) is not int or series_id <= 0):
        raise ValueError('Invalid Arr binding seriesId')
    return (download_id.strip() if download_id is not None else None), clean_ids


def _merge_entity_ids(existing_ids, clean_ids):
    if not existing_ids or not clean_ids:
        return existing_ids or clean_ids
    if set(existing_ids).issubset(clean_ids):
        return clean_ids
    if set(clean_ids).issubset(existing_ids):
        return existing_ids
    raise ValueError('Conflicting Arr binding entityIds')


def _merge_arr_binding(existing, app, dl_clean, clean_ids, series_id, source):
    if not isinstance(existing, dict) or existing.get('schema') != 'media-arr-binding.v1' or existing.get('arr') != app:
        raise ValueError('Conflicting Arr binding schema or application')
    if existing.get('downloadId') and dl_clean and existing['downloadId'] != dl_clean:
        raise ValueError('Conflicting Arr binding downloadId')
    merged_ids = _merge_entity_ids(sorted(set(existing.get('entityIds') or ())), clean_ids)
    if existing.get('seriesId') and series_id and existing['seriesId'] != series_id:
        raise ValueError('Conflicting Arr binding seriesId')
    merged = {
        'schema': 'media-arr-binding.v1',
        'arr': app,
        'downloadId': existing.get('downloadId') or dl_clean,
        'entityIds': merged_ids,
        'seriesId': existing.get('seriesId') or series_id,
        'source': existing['source'],
    }
    if merged == existing:
        return existing, False
    return {**merged, 'source': source}, True


def retain_arr_binding(plan_path, app, *, download_id=None, entity_ids=(), series_id=None, source):
    """Persist private 0o600 sibling <plan>.arr-binding; fail closed on lock, drift, or conflicts."""
    dl_clean, clean_ids = _validate_binding_args(app, download_id, entity_ids, series_id, source)
    if dl_clean is None and not clean_ids and series_id is None:
        return None
    binding_path = Path(plan_path).with_suffix('.arr-binding')
    with _binding_lock(binding_path):
        snapshot = _binding_snapshot(binding_path)
        existing = private_json(binding_path, missing_ok=True)

        def assert_unchanged():
            if _binding_snapshot(binding_path) != snapshot:
                raise ValueError('Arr binding changed concurrently')

        if existing is None:
            record = {
                'schema': 'media-arr-binding.v1',
                'arr': app,
                'downloadId': dl_clean,
                'entityIds': clean_ids,
                'seriesId': series_id,
                'source': source,
            }
            retain_private(binding_path, record, before_commit=assert_unchanged)
            return record
        merged, changed = _merge_arr_binding(existing, app, dl_clean, clean_ids, series_id, source)
        if not changed:
            return existing
        replace_private(binding_path, merged, before_commit=assert_unchanged)
        return merged


def _queue_binding_values(app, matches):
    dl_ids = {row.get('downloadId').strip() for row in matches
              if isinstance(row.get('downloadId'), str) and row['downloadId'].strip()}
    entity_key = 'movieId' if app == 'radarr' else 'episodeId'
    eids = sorted({row[entity_key] for row in matches if type(row.get(entity_key)) is int and row[entity_key] > 0})
    sids = ({row['seriesId'] for row in matches if type(row.get('seriesId')) is int and row['seriesId'] > 0}
            if app == 'sonarr' else set())
    dl = next(iter(dl_ids)) if len(dl_ids) == 1 else None
    sid = next(iter(sids)) if len(sids) == 1 else None
    return dl, eids, sid


def import_receipt(inputs, file, download_id, root):
    root.mkdir(mode=0o700, exist_ok=True)
    if (root.resolve(strict=True) != root or not root.is_dir()
            or root.stat().st_uid != os.geteuid() or root.stat().st_mode & 0o077):
        raise ValueError('Unsafe receipt namespace')
    return import_receipt_path(inputs, file, download_id, root)


def _committed_companion_files(plan, file):
    evidence = plan.get('evidence') if isinstance(plan, dict) else None
    companions = evidence.get('companionMedia') if isinstance(evidence, dict) else None
    if not companions:
        return ()
    if not isinstance(companions, list):
        raise ValueError('Invalid committed companion media inventory')
    destination = Path(plan['destination'])
    source_dir = Path(plan['source']).parent
    names = plan.get('names')
    media = Path(file)
    if not isinstance(names, dict) or destination != media.parent:
        raise ValueError('Committed publication destination differs from published file')
    mapped = []
    seen = {file}
    for entry in companions:
        if not isinstance(entry, str) or not entry or '\x00' in entry:
            raise ValueError('Invalid committed companion path')
        entry_path = Path(entry)
        if not entry_path.is_absolute() or entry_path.parent != source_dir:
            raise ValueError('Committed companion escapes its source package')
        new_name = names.get(entry_path.name)
        if (not isinstance(new_name, str) or not new_name or new_name in {'.', '..'}
                or '/' in new_name or '\\' in new_name or '\x00' in new_name):
            raise ValueError('Committed companion lacks a valid published name')
        target = str(destination / new_name)
        if Path(target).parent != media.parent or target in seen:
            raise ValueError('Committed companion maps to an invalid or duplicate path')
        seen.add(target)
        mapped.append(target)
    return tuple(sorted(mapped))


def _safe_retain_post_commit(plan_path, app, **kwargs):
    try:
        retain_arr_binding(plan_path, app, **kwargs)
    except (ValueError, BlockingIOError) as error:
        print(f'arr-binding post-commit warning: {type(error).__name__}', file=sys.stderr)


def _retain_lookup_binding(path, app, lookup_entity_id, *, has_queue_ids):
    if lookup_entity_id is None or has_queue_ids:
        return
    if app == 'radarr':
        retain_arr_binding(path, app, entity_ids=[lookup_entity_id], source='arr-notify-lookup')
    else:
        retain_arr_binding(path, app, series_id=lookup_entity_id, source='arr-notify-lookup')


def _validate_recovery_paths(file, receipt_directory):
    media = Path(file)
    root = Path(receipt_directory)
    if (not media.is_absolute() or '..' in media.parts or not root.is_absolute()
            or root.parent.resolve(strict=True) != root.parent
            or root == media.parent or media.parent in root.parents):
        raise ValueError('Require canonical media and an independent persistent receipt directory')
    return media, root


def _record_queue_matches(path, app, matches):
    dl, eids, sid = _queue_binding_values(app, matches)
    if dl is None and not eids and sid is None:
        return False
    retain_arr_binding(path, app, download_id=dl, entity_ids=eids, series_id=sid, source='arr-queue')
    return bool(eids or (app == 'sonarr' and sid is not None))


def _handle_blocked_queue(inputs, path, file, root, matches, blocked, lookup_entity_id, queue_yielded_ids):
    ids = {row.get('downloadId') for row in matches}
    reasons = [[reason for issue in row.get('statusMessages', []) for reason in issue.get('messages', [])]
               for row in blocked]
    if any(value != [IDENTITY_REJECTION[inputs['arr']]] for value in reasons):
        _retain_lookup_binding(path, inputs['arr'], lookup_entity_id, has_queue_ids=queue_yielded_ids)
        return {'imported': False, 'recoveryRequired': False, 'status': 'ordinary-import-rejection'}
    if len(ids) != 1 or not all(isinstance(value, str) and value for value in ids):
        raise ValueError('Ambiguous published download identity')
    download_id = next(iter(ids))
    receipt = import_receipt(inputs, file, download_id, root)
    result = recover_import(inputs['arr'], file, download_id,
        lambda endpoint: arr_get(inputs, endpoint), lambda command: arr_scan(inputs, command), receipt)
    if result.get('imported'):
        _safe_retain_post_commit(path, inputs['arr'], download_id=download_id,
                                 entity_ids=result.get('entityIds') or (), source='arr-import-recovery')
    else:
        _retain_lookup_binding(path, inputs['arr'], lookup_entity_id, has_queue_ids=queue_yielded_ids)
    return result


def _run_untracked_recovery(inputs, path, plan, file, root, original_folder_name, media,
                            lookup_entity_id, queue_yielded_ids):
    # The ordinary queue grace expired (or the folder was renamed without a
    # downloader history rewrite). Notify Arr directly on the renamed release
    # folder using normal import decisions, then clear any exact superseded
    # completed queue entry after the import is verified.
    legacy = import_receipt_path(inputs, file, None, root, legacy=True)
    receipt = None
    if legacy.exists():
        _, _, terminal = validate_import_records(read_import_receipt(legacy), inputs['arr'], file, None)
        if terminal is None or terminal['imported']:
            receipt = legacy
    companion_files = _committed_companion_files(plan, file)
    result = recover_import(inputs['arr'], file, None,
        lambda endpoint: arr_get(inputs, endpoint), lambda command: arr_scan(inputs, command),
        receipt or import_receipt(inputs, file, None, root), companion_files=companion_files)
    if not result.get('imported'):
        _retain_lookup_binding(path, inputs['arr'], lookup_entity_id, has_queue_ids=queue_yielded_ids)
        return result
    _safe_retain_post_commit(path, inputs['arr'], entity_ids=result.get('entityIds') or (),
                             source='arr-import-recovery')
    # The import is already proven; a failed queue cleanup stays visible, never fatal.
    try:
        clear_superseded_queue_items(inputs, original_folder_name, media.parent, result.get('entityIds') or [],
                                     read=lambda endpoint: arr_get(inputs, endpoint))
    except Exception as error:
        result = {**result, 'queueCleanupError': type(error).__name__}
    return result


def recover_from_queue(inputs, file, receipt_directory, publication_directory, publication_path=None,
                       *, poll_interval=10, lookup_entity_id=None):
    media, root = _validate_recovery_paths(file, receipt_directory)
    path, plan, _ = committed_publication_for_file(publication_directory, file, publication_path)
    original_folder_name = Path(plan['source']).parent.name
    renamed_without_history = (media.parent.name != original_folder_name
                               and not path.with_suffix('.history-registration').exists())
    deadline = time.monotonic() + 120
    queue_yielded_ids = False
    while True:
        expired = time.monotonic() >= deadline  # sampled before the look, see recover_import
        rows = arr_get_all_pages(lambda endpoint: arr_get(inputs, endpoint), 'queue', max_pages=5)
        matches = [row for row in rows if Path(row.get('outputPath') or '') in {media, media.parent}]
        queue_yielded_ids = _record_queue_matches(path, inputs['arr'], matches) or queue_yielded_ids
        blocked = [row for row in matches if row.get('trackedDownloadState') == 'importBlocked']
        if blocked:
            return _handle_blocked_queue(inputs, path, file, root, matches, blocked,
                                         lookup_entity_id, queue_yielded_ids)
        if not media.exists():
            _retain_lookup_binding(path, inputs['arr'], lookup_entity_id, has_queue_ids=queue_yielded_ids)
            return {'imported': False, 'recoveryRequired': False, 'status': 'published-source-no-longer-present'}
        if (renamed_without_history and not matches) or expired:
            break
        time.sleep(poll_interval)
    path, plan, _ = committed_publication_for_file(publication_directory, file, publication_path)
    if path.with_suffix('.history-registration').exists():
        _retain_lookup_binding(path, inputs['arr'], lookup_entity_id, has_queue_ids=queue_yielded_ids)
        return {'imported': False, 'recoveryRequired': False, 'status': 'no-identity-rejection-observed'}
    return _run_untracked_recovery(inputs, path, plan, file, root, original_folder_name, media,
                                   lookup_entity_id, queue_yielded_ids)


def recover_request(request):
    required = {'application', 'host', 'apiKey', 'file', 'downloadId', 'receipt'}
    automatic = {'application', 'host', 'apiKey', 'file', 'receiptDirectory', 'publicationDirectory'}
    allowed_sets = (
        required,
        automatic,
        automatic | {'publicationPlan'},
        automatic | {'lookupEntityId'},
        automatic | {'publicationPlan', 'lookupEntityId'},
    )
    if not isinstance(request, dict) or set(request) not in allowed_sets:
        raise ValueError('Invalid published-file recovery request')
    if 'lookupEntityId' in request:
        lookup_id = request['lookupEntityId']
        if type(lookup_id) is not int or lookup_id <= 0:
            raise ValueError('Invalid lookupEntityId')
    else:
        lookup_id = None
    fields = {key: value for key, value in request.items()
              if key != 'lookupEntityId' and not (key == 'downloadId' and value is None)}
    if any(not isinstance(value, str) or not value or '\x00' in value for value in fields.values()):
        raise ValueError('Recovery request fields must be nonempty strings')
    host = urlsplit(request['host'])
    if (host.scheme not in {'http', 'https'} or not host.hostname or host.username or host.password
            or host.query or host.fragment or request['application'] not in IDENTITY_REJECTION
            or not Path(request.get('receipt', request.get('receiptDirectory', ''))).is_absolute()):
        raise ValueError('An explicit HTTP service and absolute receipt path are required')
    inputs = {'arr': request['application'], 'arr_host': request['host'], 'arr_api_key': request['apiKey']}
    if 'receiptDirectory' in request:
        return recover_from_queue(inputs, request['file'], request['receiptDirectory'],
                                  request['publicationDirectory'], request.get('publicationPlan'),
                                  lookup_entity_id=lookup_id)
    if request['downloadId'] is None and not Path(request['receipt']).stat().st_size:
        raise ValueError('An untracked resume requires a retained submission receipt')
    return recover_import(
        request['application'], request['file'], request['downloadId'],
        lambda endpoint: arr_get(inputs, endpoint), lambda command: arr_scan(inputs, command),
        request['receipt'],
    )


if __name__ == '__main__':
    try:
        if len(sys.argv) != 1:
            raise ValueError('Recovery accepts stdin only')
        payload = sys.stdin.buffer.read(32769)
        if len(payload) > 32768:
            raise ValueError('Recovery request exceeds its bound')
        print(json.dumps(recover_request(json.loads(payload))))
    except Exception as error:
        # API errors and filesystem exceptions can contain private paths or credentials.
        report = {'error': type(error).__name__, 'imported': False}
        if isinstance(getattr(error, 'code', None), int) and isinstance(getattr(error, 'url', None), str):
            # HTTP status and endpoint path only: the query and headers may carry credentials.
            report.update(status=error.code, endpoint=urlsplit(error.url).path)
        print(json.dumps(report))
        sys.exit(1)
