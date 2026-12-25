"""Job-driven retirement of a prior independently verified original.

Default whenever Media finish has an Arr connection: an original is kept only until
its ordinary import is proven twice. `.retain` pins a library or one original.
"""
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime
import fcntl
import http.client
import os
from pathlib import Path, PurePosixPath
import re
import stat
import time
from types import SimpleNamespace
import urllib.error
from urllib.parse import urlencode, urlsplit

from arr_import_recovery import arr_get, imported_files_match, PolicyError
from media_decision_audit import read_decision
from media_file_observation import is_full_sample, path_metadata, regular_file_descriptor, same_file_metadata, sampled_identity
from media_flow_authority import FlowAuthority, FlowOwnershipError
from media_history_store import publication_record_digest, verify_committed
from media_package_transaction import package_namespace, sync_directory
from media_private_state import private_json, replace_private, retain_private, state_records
from media_verified_replacement import replacement_paths
from tdarr_media_names import probe_naming_facts


_HOLD_ERRORS = (ValueError, KeyError, TypeError, OSError, AttributeError,
                IndexError, OverflowError, PolicyError, http.client.HTTPException)
_STAGED_LIMIT = 4096
_CLI_STDIN_LIMIT = 4 * 1024 * 1024
SWEEP_LOCK_NAME = '.cleanup-sweep.lock'
HOLD_BACKOFF_SECONDS = (120, 600, 3600, 21600, 86400)
MAX_FINISH_SWEEP_TICKETS = 25
_CACHEABLE_ENDPOINTS = frozenset({
    'queue?page=1&pageSize=1000',
    'rootfolder',
    'history?' + urlencode({'page': 1, 'pageSize': 1000, 'sortKey': 'date',
                            'sortDirection': 'descending', 'eventType': 3}),
})
_SWEEP_CACHE = ContextVar('media_retirement_sweep_cache', default=None)


def _is_arr_transport_error(error):
    if isinstance(error, urllib.error.HTTPError):
        return error.code >= 500
    return isinstance(error, (urllib.error.URLError, TimeoutError, ConnectionError, http.client.HTTPException))


def _hold_count(head):
    if not isinstance(head, dict) or head.get('state') != 'hold':
        return 0
    raw = head.get('holdCount', 1)
    return raw if type(raw) is int and raw >= 1 else 1


def _hold_cooldown(head):
    if not isinstance(head, dict) or head.get('state') != 'hold':
        return 120
    count = _hold_count(head)
    return HOLD_BACKOFF_SECONDS[min(max(count, 1), len(HOLD_BACKOFF_SECONDS)) - 1]


def _next_hold_count(previous, reason):
    if reason == 'in-progress':
        return _hold_count(previous) or 1
    if isinstance(previous, dict) and previous.get('state') == 'hold' and previous.get('reason') == reason:
        return min(_hold_count(previous) + 1, 10)
    return 1


@contextmanager
def _sweep_lock(state_root):
    lock_path = Path(state_root) / SWEEP_LOCK_NAME
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_uid != os.geteuid() or info.st_mode & 0o077):
            raise ValueError('Unsafe cleanup sweep lock')
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


class _SweepCache:
    """Per-sweep cache of library-wide Arr GETs and state-root publication/decision index."""

    def __init__(self, state_root, read):
        self.state_root = Path(state_root)
        self._raw_read = read
        self._responses = {}
        self._publications = None
        self._decision_receipts = None

    def read(self, inputs, endpoint):
        if endpoint not in _CACHEABLE_ENDPOINTS:
            return self._raw_read(inputs, endpoint)
        key = (inputs.get('arr'), inputs.get('arr_host'), endpoint)
        if key not in self._responses:
            self._responses[key] = self._raw_read(inputs, endpoint)
        return self._responses[key]

    def _build_publications(self):
        if self._publications is not None:
            return
        sources, targets, downloads = {}, {}, {}
        for other in state_records(self.state_root, '*.plan'):
            plan = private_json(other)
            reg = private_json(other.with_suffix('.history-registration'), missing_ok=True)
            sources.setdefault(Path(plan['source']).parent, set()).add(other)
            targets.setdefault(plan['target'], set()).add(other)
            if isinstance(reg, dict) and reg.get('nzo_id') is not None:
                downloads.setdefault(reg['nzo_id'], set()).add(other)
        self._publications = (sources, targets, downloads)

    def check_unique(self, path, source, output, download):
        self._build_publications()
        sources, targets, downloads = self._publications
        conflicts = (sources.get(source.parent, set()) | targets.get(str(output), set())
                     | downloads.get(download, set())) - {path}
        if conflicts:
            raise HoldReason('conflicting-publication', 'Conflicting publication generation')
        if (not _absent(path.with_suffix('.publication-correction'))
                or any(path.parent.glob(path.stem + '.quality-rejection*'))):
            raise HoldReason('conflicting-publication', 'Publication has a correction or rejection')

    def decisions_for_receipt(self, receipt_path):
        if self._decision_receipts is None:
            receipts = {}
            for after in state_records(self.state_root, '*.decision-after'):
                try:
                    receipt = read_decision(self.state_root, after, '.decision-after')['mediaAfterActual']['publicationReceipt']
                except (ValueError, KeyError, TypeError, OSError, RecursionError):
                    continue
                receipts.setdefault(receipt, []).append(after)
            self._decision_receipts = receipts
        return self._decision_receipts.get(receipt_path, [])


def _staged_job_path(row):
    original = row.get('originalLibraryFile') if isinstance(row, dict) else None
    name = original.get('_id') if isinstance(original, dict) else None
    if not isinstance(name, str) or '\x00' in name or not Path(name).is_absolute() or '..' in Path(name).parts:
        raise ValueError('Staged job has an unknown file identity')
    return Path(name), original


class _IdleRetirementAuthority:
    """Job-less exclusive namespace authority for idle verified-import retirement."""

    def __init__(self, library_id, state_root, read_staged):
        if not isinstance(library_id, str) or not library_id:
            raise ValueError('Exact Tdarr library identity is required')
        self.library_id = library_id
        self.state_root = Path(state_root)
        self.read_staged = read_staged
        self.job_file = None
        self.active = False

    @contextmanager
    def acquire(self, package, staging_root, completed_root):
        if self.active or package is not None:
            raise ValueError('Idle retirement authority requires no active package')
        roots = sorted({Path(staging_root), Path(completed_root)})
        root = self.state_root
        if (any(not path.is_absolute() for path in roots)
                or not root.is_absolute() or root.resolve(strict=True) != root
                or any(root == path or path in root.parents for path in roots)):
            raise ValueError('Private state must be outside all operation roots')
        info = root.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise ValueError('Private state directory ownership is unsafe')
        with package_namespace(staging_root, completed_root):
            self.active = True
            try:
                self.assert_owner()
                yield self
            finally:
                self.active = False

    def assert_owner(self):
        if not self.active:
            raise PermissionError('Terminal rename lease is not held')
        rows = self.read_staged()
        if not isinstance(rows, list) or len(rows) > _STAGED_LIMIT:
            raise ValueError('Complete staged-job evidence is required')
        for row in rows:
            _staged_job_path(row)
        return True


class HoldReason(ValueError):
    """Static, secret-free reason code for a held retirement ticket."""

    def __init__(self, code, message):
        self.code = code
        super().__init__(message)


def _hold_reason_code(error):
    if isinstance(error, HoldReason):
        return error.code
    if isinstance(error, PolicyError):
        return 'policy-error'
    if isinstance(error, BlockingIOError):
        return 'lock-busy'
    return 'unexpected-' + type(error).__name__


def _call_with_hold_reason(code, func, *args, **kwargs):
    try:
        return func(*args, **kwargs)
    except HoldReason:
        raise
    except (ValueError, FileNotFoundError) as error:
        raise HoldReason(code, str(error)) from error


def _write_hold(head, at, reason, authority, *, hold_count=1):
    replace_private(head, {'state': 'hold', 'at': at, 'reason': reason, 'holdCount': hold_count},
                    before_commit=authority.assert_owner)


def _private_directory(folder):
    info = folder.lstat()
    return (folder.resolve(strict=True) == folder and stat.S_ISDIR(info.st_mode)
            and info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700)


def _absent(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return True
    return False


def retention_clear(original):
    try:
        base = original.parent.parent
        folders = [base.parent, base, original.parent, base / 'transaction', base / 'incoming']
        for folder in folders:
            if not _private_directory(folder) or not _absent(folder / '.retain'):
                return False
        return (_absent(base / 'retired.json') and _absent(base / 'retired.json.pending')
                and not any((base / 'incoming').iterdir()) and list(original.parent.iterdir()) == [original]
                and not original.is_symlink() and original.is_file() and original.lstat().st_nlink == 1)
    except (FileNotFoundError, NotADirectoryError):
        return False


def _require_retention_clear(original):
    base = original.parent.parent
    if not base.exists() and not base.is_symlink():
        raise HoldReason('no-retention-dir', 'No retained original directory')
    if not retention_clear(original):
        raise HoldReason('pinned-or-active', 'Pinned or active retention transaction')


def retained_terminal_proof(path, plan, report, decisions, registration, *, archive_identity_mode='full'):
    """Reconstruct one completed storage transaction after import, without acquiring a job."""
    from media_integrity_admission import require_retirable_admission
    from media_retention_publication import verify_retention_history
    from media_original_retention import same_retained_generation

    if archive_identity_mode not in ('full', 'sampled-3mib'):
        raise HoldReason('terminal-mismatch', 'Unsupported archive identity mode')
    result = private_json(path.with_suffix('.result'))
    source = Path(result['originalSource'])
    output = Path(result['notifyPath'])
    owner = plan['publicationOwner']
    if (owner['schema'] != 'media-publication-generation.v1' or owner['package'] != str(source.parent)
            or report['originalSource'] != str(source) or report['publishedPath'] != str(output)
            or report['receipt'] != str(path.with_suffix('.result'))
            or report['publishedName'] != result['publishedName'] or registration['nzo_id'] != report['downloadId']
            or source.parent.exists() or source.parent.is_symlink() or output.exists() or output.is_symlink()
            or not verify_committed(path, plan)):
        raise HoldReason('terminal-mismatch', 'Publication scope or terminal ownership differs')
    observed = SimpleNamespace(job_file=source, library_id=owner['library'], state_root=path.parent,
                               publication_owner=owner)
    paths = replacement_paths(observed, create=False)
    _require_retention_clear(paths['original'])
    admission = _call_with_hold_reason('admission-invalid', private_json, paths['acceptance'])
    installed = _call_with_hold_reason('admission-invalid', private_json, paths['journal'].with_suffix('.json.installed'))
    scope = admission['scope']
    finished = installed['destinationIdentity']
    if (admission['schema'] != 'media-admitted-finish.v1' or scope['original'] != str(source)
            or scope['library'] != owner['library'] or scope['stateRoot'] != str(path.parent)
            or scope['completedRoot'] != str(output.parent.parent) or scope['stagingRoot'] != str(source.parent.parent)
            or plan['source'] != str(paths['destination']) or plan['evidence']['finishedIdentity'] != finished
            or admission['expected']['candidate'][7] != finished[7]):
        raise HoldReason('admission-invalid', 'Publication differs from retained admission')
    if archive_identity_mode == 'sampled-3mib' and is_full_sample(finished[4]):
        raise HoldReason('terminal-mismatch', 'Small archive requires full SHA-256 verification')
    _call_with_hold_reason('admission-invalid', require_retirable_admission, admission)
    matches = []
    for decision in decisions:
        record = read_decision(path.parent, decision, '.decision-after')
        if record['mediaAfterActual'].get('publicationReceipt') == report['receipt']:
            matches.append((decision, record))
    if len(matches) != 1:
        raise HoldReason('terminal-mismatch', 'Expected exactly one terminal processing decision')
    decision, after = matches[0]
    before = read_decision(path.parent, after['beforeEvidence'], '.decision-before')
    actual = after['mediaAfterActual']
    archive = report['files'][0]
    archived = archive['actualMedia']['identity']
    digest_ok = (isinstance(archived[7], str) and bool(re.fullmatch('[a-f0-9]{64}', archived[7]))
                 if archive_identity_mode == 'sampled-3mib'
                 else archived[7] == finished[7])
    if (before.get('reason') != 'processing' or before['source'] != str(source)
            or before['details'] != {'originalId': str(source), 'libraryId': owner['library']}
            or before['fileIdentity'] != admission['expected']['original']
            or after != {**before, 'beforeEvidence': after['beforeEvidence'], 'completedAt': after['completedAt'],
                         'mediaAfterActual': actual}
            or actual['status'] != 'published-and-byte-verified' or actual['output'] != str(output)
            or not same_retained_generation(actual['fileIdentity'], finished, True)
            or archived[4] != finished[4] or not digest_ok):
        raise HoldReason('terminal-mismatch', 'Terminal decision differs from the original or imported generation')
    _call_with_hold_reason('terminal-mismatch', verify_retention_history,
                           observed, paths, admission, installed, verify_original_hash=False)
    _require_retention_clear(paths['original'])
    if (list(path_metadata(Path(archive['path']))) != list(archived[:7])
            or not same_file_metadata(list(path_metadata(paths['original'])), installed['retainedIdentity'][:7])):
        raise HoldReason('terminal-mismatch', 'Archive or retained generation changed')
    return {'terminal': decision.stem, 'retainedIdentity': list(map(str, installed['retainedIdentity'])),
            'transaction': publication_record_digest([admission, installed, plan, result, registration]),
            'archiveIdentity': list(map(str, archived))}


def _policy(root, application):
    """Retirement scope of one private library state root; pins are checked at retirement."""
    try:
        if application in ('radarr', 'sonarr') and _private_directory(root):
            return 'verified-import'
    except (OSError, RuntimeError):
        pass
    return None


def enroll(plan, after, application):
    policy = _policy(after.parent, application)
    if not policy:
        return
    if (application not in ('radarr', 'sonarr') or plan.parent != after.parent
            or not re.fullmatch(r'[a-f0-9]{64}\.plan', plan.name) or after.suffix != '.decision-after'):
        raise ValueError('Invalid retirement enrollment')
    publication = private_json(plan)
    terminal = read_decision(plan.parent, after, '.decision-after')
    actual = terminal['mediaAfterActual']
    if (terminal['reason'] != 'processing' or actual['status'] != 'published-and-byte-verified'
            or actual['publicationReceipt'] != str(plan.with_suffix('.result'))
            or actual['output'] != publication['target'] or not verify_committed(plan, publication)):
        raise ValueError('Unconfirmed publication enrollment')
    retain_private(plan.with_suffix('.cleanup'), {'application': application, 'decision': str(after),
                   'policy': policy, 'plan': publication_record_digest(publication)})


def _connection_valid(inputs):
    try:
        host = inputs['arr_host']
        url = urlsplit(host)
        return (set(inputs) == {'arr', 'arr_host', 'arr_api_key'} and url.scheme in ('http', 'https')
                and bool(url.hostname) and url.port != 0 and url.username is None and not url.query and not url.fragment
                and not re.search(r'[\s\x00-\x1f\\]', host) and re.fullmatch('[a-fA-F0-9]{32}', inputs['arr_api_key']))
    except (ValueError, TypeError, KeyError, AttributeError):
        return False


def _import_event(kind, events, download):
    key = {'radarr': 'movieId', 'sonarr': 'episodeId'}[kind]
    if len(events) != 2 or {row['eventType'] for row in events} != {'downloadFolderImported', 'grabbed'}:
        raise HoldReason('ambiguous-download-history', 'Ambiguous download history')
    for row in events:
        if (row['downloadId'] != download or type(row['id']) is not int or row['id'] <= 0
                or type(row.get(key)) is not int or row[key] <= 0 or ('movieId' in row and 'episodeId' in row)):
            raise HoldReason('import-mismatch', 'Mismatched import history')
    grabbed, imported = sorted(events, key=lambda row: row['id'])
    dates = [datetime.fromisoformat(row['date'].replace('Z', '+00:00')) for row in (grabbed, imported)]
    if (grabbed['eventType'] != 'grabbed' or grabbed['id'] == imported['id'] or grabbed[key] != imported[key]
            or any(date.tzinfo is None for date in dates) or dates[0] > dates[1]):
        raise HoldReason('import-mismatch', 'Unconfirmed ordinary import')
    return key, imported, dates[1]


def _published_titles(result):
    notify = PurePosixPath(result['notifyPath'])
    return {result['publishedName'], notify.stem}


def _imported_file_matches(file, result):
    scene = file.get('sceneName')
    if isinstance(scene, str) and scene:
        return scene in _published_titles(result)
    original_path = file.get('originalFilePath')
    notify = PurePosixPath(result['notifyPath'])
    return (isinstance(original_path, str) and notify.parent.name == result['publishedName']
            and original_path == f'{notify.parent.name}/{notify.name}')


def imported_archive(inputs, read, download, result, now):
    def page(endpoint):
        value = read(inputs, endpoint)
        rows = value['records']
        if (not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows)
                or type(value.get('page')) is not int or value['page'] != 1
                or type(value.get('pageSize')) is not int or value['pageSize'] != 1000
                or type(value['totalRecords']) is not int
                or not value['totalRecords'] == len(rows) <= 1000):
            code = 'unsettled-queue' if endpoint.startswith('queue') else 'import-mismatch'
            raise HoldReason(code, 'Incomplete import observation')
        return rows

    if not isinstance(download, str) or not download or download != download.strip():
        raise HoldReason('unregistered-download', 'Unregistered download')
    queue = page('queue?page=1&pageSize=1000')
    if any(not isinstance(row.get('downloadId'), str) or not row['downloadId'].strip()
           or row['downloadId'].strip().casefold() == download.casefold() for row in queue):
        raise HoldReason('unsettled-queue', 'Unsettled queue')
    events = page('history?' + urlencode({'page': 1, 'pageSize': 1000, 'downloadId': download}))
    kind = inputs['arr']
    key, event, date = _import_event(kind, events, download)
    entity = event[key]
    if (now - date.timestamp() < 120 or event['sourceTitle'] not in _published_titles(result)
            or event['data']['droppedPath'] != result['notifyPath']):
        raise HoldReason('import-mismatch', 'Unsettled import')
    records = {}
    def lookup(endpoint):
        records[endpoint] = read(inputs, endpoint)
        if type(records[endpoint]['id']) is not int:
            raise HoldReason('import-mismatch', 'Invalid archive identifier')
        return records[endpoint]
    if not imported_files_match(kind, {'entityKey': key, 'entityIds': [entity]}, [event], lookup):
        raise HoldReason('import-mismatch', 'Imported file changed')
    file = (records[f'movie/{entity}']['movieFile'] if kind == 'radarr'
            else records['episodefile/' + str(records[f'episode/{entity}']['episodeFileId'])])
    if not _imported_file_matches(file, result) or str(event['data']['fileId']) != str(file['id']):
        raise HoldReason('import-mismatch', 'Imported title or file differs')
    return file, publication_record_digest(events)


def download_registration(inputs, read, plan_path, result):
    """The download behind one publication. A native downloader history registers it;
    a stock downloader keeps none, so Arr's own import event of the exact published
    folder names it. The full import proof then binds that download."""
    registered = private_json(plan_path.with_suffix('.history-registration'), missing_ok=True)
    if registered is not None:
        return registered
    value = read(inputs, 'history?' + urlencode({'page': 1, 'pageSize': 1000, 'sortKey': 'date',
                                                  'sortDirection': 'descending', 'eventType': 3}))
    rows = value['records']
    if (not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows)
            or value.get('page') != 1 or value.get('pageSize') != 1000 or len(rows) > 1000):
        raise HoldReason('import-mismatch', 'Incomplete import observation')
    titles = _published_titles(result)
    ids = {row.get('downloadId') for row in rows
           if row.get('eventType') == 'downloadFolderImported' and row.get('sourceTitle') in titles
           and isinstance(row.get('data'), dict) and row['data'].get('droppedPath') == result['notifyPath']}
    if len(ids) != 1:
        raise HoldReason('unregistered-download', 'Unregistered download')
    return {'nzo_id': next(iter(ids)), 'source': 'arr-import-history'}


def archive_view(inputs, read, file, libraries):
    """Arr and Tdarr may mount one library at different paths. Arr's path is taken
    relative to its one Arr root folder; the archive is the single regular file of
    Arr's size at that path or under a Tdarr library folder. Content proof follows."""
    reported = PurePosixPath(file['path'])
    roots = [PurePosixPath(row['path']) for row in read(inputs, 'rootfolder')]
    owners = [root for root in roots if root in reported.parents]
    if not reported.is_absolute() or '..' in reported.parts or len(owners) != 1:
        raise HoldReason('archive-view', 'Archive outside one Arr root folder')
    relative = reported.relative_to(owners[0])
    found = []
    for view in {Path(reported), *(Path(folder) / relative for folder in libraries)}:
        try:
            info = view.lstat()
        except OSError:
            continue
        if stat.S_ISREG(info.st_mode) and info.st_size == file['size']:
            found.append(view)
    if len(found) != 1:
        raise HoldReason('archive-view', 'Archive view is not unique')
    return found[0]


def _terminal(read_file, output, library):
    # Tdarr drops a file record once its file is gone, and an imported publication
    # is gone from completed. The retained decision proves the terminal job; only a
    # record that still exists can contradict it.
    row = read_file(str(output))
    if row is None:
        return None
    if (row['_id'] != str(output) or row['DB'] != library or row['TranscodeDecisionMaker'] != 'Transcode success'
            or row['HealthCheck'] != 'Health check success'):
        raise HoldReason('terminal-mismatch', 'Unconfirmed terminal job')
    return publication_record_digest(row)


def _unique_publication(path, source, output, download):
    for other in state_records(path.parent, '*.plan'):
        if other == path:
            continue
        plan = private_json(other)
        registration = private_json(other.with_suffix('.history-registration'), missing_ok=True)
        if (Path(plan['source']).parent == source.parent or plan['target'] == str(output)
                or (registration is not None and registration['nzo_id'] == download)):
            raise HoldReason('conflicting-publication', 'Conflicting publication generation')
    if (not _absent(path.with_suffix('.publication-correction'))
            or any(path.parent.glob(path.stem + '.quality-rejection*'))):
        raise HoldReason('conflicting-publication', 'Publication has a correction or rejection')


def _retirable(plan):
    """Fixed facts of one publication; a plan outside them never takes a sweep slot."""
    try:
        return (isinstance(plan.get('publicationOwner'), dict) and not plan.get('correctionOf')
                and plan['evidence'].get('companionMedia') == []
                and plan['names'].get(Path(plan['source']).name) == Path(plan['target']).name
                and plan['evidence']['packageIdentity'][plan['source']] == plan['evidence']['finishedIdentity'])
    except (KeyError, TypeError, AttributeError):
        return False


def _has_retention_dir(plan_path, plan):
    try:
        result = private_json(plan_path.with_suffix('.result'))
        owner = plan['publicationOwner']
        source = Path(result['originalSource'])
        observed = SimpleNamespace(job_file=source, library_id=owner['library'],
                                   state_root=plan_path.parent, publication_owner=owner)
        base = replacement_paths(observed, create=False)['original'].parent.parent
        return base.exists() or base.is_symlink()
    except (ValueError, KeyError, TypeError, OSError):
        return False


def _observe(request, authority, plan_path, read_file, read, now, *, cache=None):
    obs_read = cache.read if cache is not None else read
    inputs = request['cleanup']
    ticket = private_json(plan_path.with_suffix('.cleanup'))
    plan = private_json(plan_path)
    result = private_json(plan_path.with_suffix('.result'))
    source, output = Path(result['originalSource']), Path(result['notifyPath'])
    if not _retirable(plan):
        raise HoldReason('admission-invalid', 'Publication outside automatic retirement scope')
    owner = plan['publicationOwner']
    if (ticket['application'] != inputs['arr'] or ticket['plan'] != publication_record_digest(plan)
            or not ticket['policy'] or not _policy(authority.state_root, inputs['arr'])
            or owner['library'] != authority.library_id
            or (authority.job_file is not None and source.parent == authority.job_file.parent)
            or source.parent.parent != Path(request['stagingRoot']) or output.parent.parent != Path(request['completedRoot'])):
        raise HoldReason('admission-invalid', 'Publication outside automatic retirement scope')
    observed = SimpleNamespace(job_file=source, library_id=owner['library'], state_root=plan_path.parent,
                               publication_owner=owner)
    paths = replacement_paths(observed, create=False)
    # Fail fast on missing/pinned/invalid local retention state before probing archives.
    _require_retention_clear(paths['original'])
    if not verify_committed(plan_path, plan):
        raise HoldReason('admission-invalid', 'Pinned or active retention transaction')
    from media_integrity_admission import require_retirable_admission
    admission = _call_with_hold_reason('admission-invalid', private_json, paths['acceptance'])
    _call_with_hold_reason('admission-invalid', require_retirable_admission, admission)
    installed = _call_with_hold_reason('admission-invalid', private_json, paths['journal'].with_suffix('.json.installed'))
    terminal = _terminal(read_file, output, authority.library_id)
    registration = download_registration(inputs, obs_read, plan_path, result)
    download = registration['nzo_id']
    if cache is not None:
        cache.check_unique(plan_path, source, output, download)
    else:
        _unique_publication(plan_path, source, output, download)
    file, history = imported_archive(inputs, obs_read, download, result, now)
    if file['size'] != installed['destinationIdentity'][4]:
        raise HoldReason('import-mismatch', 'Archive size differs from published media')
    archive = archive_view(inputs, obs_read, file, request['libraries']())
    if (archive.resolve(strict=True) != archive or archive.suffix.lower() != '.mp4'
            or any(Path(request[root]) in archive.parents for root in ('stateRoot', 'stagingRoot', 'completedRoot'))):
        raise HoldReason('archive-view', 'Archive outside canonical library')
    if not probe_naming_facts(archive, request['ffprobe']):
        raise HoldReason('archive-view', 'Unverified archive')
    identity = list(sampled_identity(archive))
    archive_mode = 'full' if is_full_sample(identity[4]) else 'sampled-3mib'
    if file['size'] != identity[4] or not identity[7]:
        raise HoldReason('archive-view', 'Unverified archive')
    report = {'originalSource': str(source), 'publishedPath': str(output), 'publishedName': result['publishedName'],
              'downloadId': download, 'receipt': str(plan_path.with_suffix('.result')),
              'files': [{'path': str(archive), 'actualMedia': {'identity': identity}}]}
    decisions = (cache.decisions_for_receipt(report['receipt']) if cache is not None
                 else state_records(plan_path.parent, '*.decision-after'))
    proof = retained_terminal_proof(plan_path, plan, report, decisions, registration,
                                    archive_identity_mode=archive_mode)
    if Path(ticket['decision']) != plan_path.parent / (proof['terminal'] + '.decision-after'):
        raise HoldReason('terminal-mismatch', 'Changed terminal decision')
    original_meta = list(path_metadata(paths['original']))
    digest = publication_record_digest([proof, terminal, history, file, ticket, archive_mode])
    return SimpleNamespace(paths=paths, archive=archive, identity=identity, terminal=terminal, source=source,
                           output=output, download=download, digest=digest, proof=proof, enrollment=ticket,
                           imported=(file, history), registration=registration, original_meta=original_meta,
                           archive_mode=archive_mode)


def _check_one(request, authority, ticket, read_file, read, clock, *, require_job=True, cache=None):
    # Invalidate the prior observation before any fallible read. A process
    # interrupted after intent cannot authorize another unlink on restart.
    head = ticket.with_suffix('.cleanup-state')
    def lease():
        return authority.acquire(authority.job_file.parent if require_job else None,
                                 request['stagingRoot'], request['completedRoot'])

    def sole_owner(*paths):
        # Concurrent jobs elsewhere are irrelevant to a private retained original.
        # Hold while this job is not processing (when job-driven) or any staged
        # job touches the publication's source package, output, archive or private state.
        scope = {authority.state_root, *paths}
        rows = authority.read_staged()
        if not isinstance(rows, list) or len(rows) > _STAGED_LIMIT:
            return False
        own = not require_job
        for row in rows:
            try:
                path, original = _staged_job_path(row)
            except ValueError:
                return False
            if require_job and path == authority.job_file and original.get('DB') == authority.library_id:
                own = own or row.get('status') == 'processing'
            elif any(path == root or root in path.parents for root in scope):
                return False
        return own

    def publication_paths():
        result = private_json(ticket.with_suffix('.result'))
        return Path(result['originalSource']).parent, Path(result['notifyPath']).parent

    entered_retiring = False
    hold_at = None
    previous = None
    try:
        with lease():
            previous = private_json(head, missing_ok=True)
            if previous and (previous['state'] not in ('hold', 'observed')
                             or clock() - previous['at'] < _hold_cooldown(previous)):
                return 0
            if (isinstance(previous, dict) and previous.get('state') == 'hold'
                    and previous.get('reason') == 'no-retention-dir'):
                plan_path = ticket.with_suffix('.plan')
                if not _has_retention_dir(plan_path, private_json(plan_path)):
                    return 0
            started = clock()
            in_progress_count = _hold_count(previous) or 1
            if in_progress_count > 1:
                _write_hold(head, started, 'in-progress', authority, hold_count=in_progress_count)
            else:
                _write_hold(head, started, 'in-progress', authority)
            hold_at = started
            if not sole_owner(*publication_paths()):
                next_count = _next_hold_count(previous, 'not-sole-owner')
                if next_count > 1:
                    _write_hold(head, hold_at, 'not-sole-owner', authority, hold_count=next_count)
                else:
                    _write_hold(head, hold_at, 'not-sole-owner', authority)
                return 0
        # Keep only the per-publication lock across Arr calls and full media reads.
        plan_path = ticket.with_suffix('.plan')
        checked = _observe(request, authority, plan_path, read_file, read, clock(),
                           cache=cache if cache is not None else _SWEEP_CACHE.get())
        current = {'state': 'observed', 'at': clock(), 'digest': checked.digest}
        if (not previous or previous['state'] != 'observed' or previous.get('digest') != checked.digest
                or not 120 <= current['at'] - previous['at'] <= 86400):
            with lease():
                if sole_owner(checked.source.parent, checked.output.parent, checked.archive):
                    replace_private(head, current, before_commit=authority.assert_owner)
                else:
                    _write_hold(head, hold_at, 'not-sole-owner', authority)
            return 0
        paths, proof, archive, identity = checked.paths, checked.proof, checked.archive, checked.identity
        original = paths['original']
        retained = [int(n) for n in proof['retainedIdentity'][:7]]
        # Full content checks may take minutes. Refresh remote facts outside directory locks.
        if imported_archive(request['cleanup'], read, checked.download,
                            private_json(plan_path.with_suffix('.result')), clock()) != checked.imported:
            raise HoldReason('import-mismatch', 'Import changed during verification')
        record = {'schema': ('media-original-retirement.v1' if checked.archive_mode == 'full'
                             else 'media-original-retirement.v2'),
                  'first': previous, 'second': current,
                  'plan': plan_path.stem, 'retained': proof['retainedIdentity'],
                  'archive': proof['archiveIdentity'], 'proof': proof['transaction'],
                  'registration': checked.registration}
        if checked.archive_mode != 'full':
            record['archiveIdentityMode'] = checked.archive_mode
        lock = paths['journal'].with_suffix('.json.lock')
        with (lease(), package_namespace(authority.state_root, authority.state_root),
              regular_file_descriptor(lock) as (descriptor, _), regular_file_descriptor(archive, identity[:7])):
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            _unique_publication(plan_path, checked.source, checked.output, checked.download)
            transaction = [private_json(paths['acceptance']), private_json(paths['journal'].with_suffix('.json.installed')),
                           private_json(plan_path), private_json(plan_path.with_suffix('.result')),
                           private_json(plan_path.with_suffix('.history-registration'), missing_ok=True)
                           or checked.registration]
            if not sole_owner(checked.source.parent, checked.output.parent, archive):
                raise HoldReason('not-sole-owner', 'Terminal job ownership changed')
            if not verify_committed(plan_path, transaction[2]):
                raise HoldReason('admission-invalid', 'Terminal job changed')
            if (proof['transaction'] != publication_record_digest(transaction)
                    or _terminal(read_file, checked.output, authority.library_id) != checked.terminal):
                raise HoldReason('terminal-mismatch', 'Terminal job changed')

            def verify_retire_preconditions():
                authority.assert_owner()
                if not sole_owner(checked.source.parent, checked.output.parent, archive):
                    raise HoldReason('not-sole-owner', 'Terminal job ownership changed')
                _require_retention_clear(original)
                current_original_meta = list(path_metadata(original))
                if (checked.enrollment != private_json(ticket)
                        or not _policy(authority.state_root, request['cleanup']['arr'])
                        or not _absent(checked.source.parent) or not _absent(checked.output)
                        or archive.resolve(strict=True) != archive
                        or list(path_metadata(archive)) != identity[:7]
                        or current_original_meta != checked.original_meta
                        or not same_file_metadata(current_original_meta, retained)):
                    raise ValueError('Retirement authority changed')

            replace_private(head, {'state': 'retiring', **record}, before_commit=verify_retire_preconditions)
            entered_retiring = True
            verify_retire_preconditions()
            original.unlink()
            sync_directory(original.parent)
            retain_private(original.parent.parent / 'retired.json', record)
            replace_private(head, {'state': 'retired', **record}, before_commit=authority.assert_owner)
        return 1
    except FlowOwnershipError:
        raise
    except _HOLD_ERRORS as error:
        if not entered_retiring and hold_at is not None:
            try:
                with lease():
                    current_head = private_json(head, missing_ok=True)
                    if not isinstance(current_head, dict) or current_head.get('state') != 'retiring':
                        reason = _hold_reason_code(error)
                        next_count = _next_hold_count(previous, reason)
                        if next_count > 1:
                            _write_hold(head, hold_at, reason, authority, hold_count=next_count)
                        else:
                            _write_hold(head, hold_at, reason, authority)
            except FlowOwnershipError as hold_error:
                # Sibling episodes may enter the package during _observe(); keep
                # the in-progress hold marker without aborting the Finish job.
                if hold_error.code != 'TDARR_OWNER_CONFLICT':
                    raise
        raise


def _due_tickets(root, now):
    due = []
    for ticket in state_records(root, '*.cleanup'):
        if not re.fullmatch(r'[a-f0-9]{64}\.cleanup', ticket.name):
            continue
        try:
            head = private_json(ticket.with_suffix('.cleanup-state'), missing_ok=True)
            plan = private_json(ticket.with_suffix('.plan'))
            if not _retirable(plan):
                continue
        except (ValueError, OSError, RecursionError):
            continue
        # A first observation expires after 24 hours: finish observed pairs before
        # new tickets, and retry held ones last so they cannot starve the rest.
        if head is None:
            due.append((1, 0, ticket))
        elif (isinstance(head, dict) and head.get('state') in ('hold', 'observed')
              and type(head.get('at')) in (int, float)
              and 0 < head['at'] <= now - _hold_cooldown(head)):
            if (head.get('state') == 'hold' and head.get('reason') == 'no-retention-dir'
                    and not _has_retention_dir(ticket.with_suffix('.plan'), plan)):
                continue
            due.append((0 if head['state'] == 'observed' else 2, head['at'], ticket))
    return [ticket for *_, ticket in sorted(due)]


# One Finish spends at most this long on cleanup. Each observation hashes a whole
# archive, so a fixed ticket count either stalls a full budget or starves the job.
SWEEP_SECONDS = 900


def sweep(request, read_staged, read_file, *, read=arr_get, now=time.time):
    job = request['fileObjects']['originalLibraryFile']
    authority = FlowAuthority(job['_id'], job['DB'], request['stateRoot'], read_staged)
    if not _connection_valid(request['cleanup']) or not _policy(authority.state_root, request['cleanup']['arr']):
        return None
    if (authority.job_file.parent.parent != Path(request['stagingRoot'])
            or authority.job_file.resolve(strict=True) != authority.job_file or not authority.job_file.is_file()):
        return 0
    try:
        with _sweep_lock(authority.state_root):
            try:
                with authority.acquire(authority.job_file.parent, request['stagingRoot'], request['completedRoot']):
                    due = _due_tickets(authority.state_root, now())
            except FlowOwnershipError as error:
                # Sibling episodes may finish concurrently. Only retirement needs
                # exclusive package ownership; keep the current job's own guards.
                if error.code == 'TDARR_OWNER_CONFLICT':
                    return 0
                raise
            count, checked, deadline = 0, 0, now() + SWEEP_SECONDS
            token = _SWEEP_CACHE.set(_SweepCache(authority.state_root, read))
            try:
                for ticket in due:
                    if now() >= deadline or checked >= MAX_FINISH_SWEEP_TICKETS:
                        break
                    try:
                        with regular_file_descriptor(ticket) as (descriptor, _):
                            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                            checked += 1
                            count += _check_one(request, authority, ticket, read_file, read, now)
                    except FlowOwnershipError as error:
                        if error.code == 'TDARR_OWNER_CONFLICT':
                            return count
                        raise
                    except _HOLD_ERRORS as error:
                        if _is_arr_transport_error(error):
                            break
                        continue
            finally:
                _SWEEP_CACHE.reset(token)
            return count
    except BlockingIOError:
        return 0


def sweep_idle(request, read_staged, read_file, *, read=arr_get, now=time.time):
    """Retire due verified imports without requiring an active Media finish job."""
    library_id = request['libraryId']
    state_root = request['stateRoot']
    staging_root = request['stagingRoot']
    completed_root = request['completedRoot']
    cleanup = request['cleanup']
    if not isinstance(library_id, str) or not library_id:
        raise ValueError('Exact Tdarr library identity is required')
    budget = request.get('budgetSeconds', SWEEP_SECONDS)
    if isinstance(budget, bool) or not isinstance(budget, (int, float)) or not 0 < budget <= SWEEP_SECONDS:
        raise ValueError('Invalid sweep budget')
    max_tickets = request.get('maxTickets')
    if max_tickets is not None and (isinstance(max_tickets, bool) or not isinstance(max_tickets, int) or max_tickets <= 0):
        raise ValueError('Invalid sweep ticket limit')
    if not _connection_valid(cleanup) or not _policy(Path(state_root), cleanup['arr']):
        return None
    try:
        with _sweep_lock(Path(state_root)):
            authority = _IdleRetirementAuthority(library_id, state_root, read_staged)
            with authority.acquire(None, staging_root, completed_root):
                due = _due_tickets(authority.state_root, now())
            checked = observed = retired = held = skipped = attempted = 0
            deadline = now() + budget
            token = _SWEEP_CACHE.set(_SweepCache(authority.state_root, read))
            try:
                for ticket in due:
                    if now() >= deadline or (max_tickets is not None and attempted >= max_tickets):
                        break
                    head = ticket.with_suffix('.cleanup-state')
                    try:
                        with regular_file_descriptor(ticket) as (descriptor, _):
                            try:
                                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                            except BlockingIOError:
                                skipped += 1
                                continue
                            attempted += 1
                            before_head = private_json(head, missing_ok=True)
                            try:
                                delta = _check_one(request, authority, ticket, read_file, read, now, require_job=False)
                            except _HOLD_ERRORS as error:
                                checked += 1
                                held += 1
                                if _is_arr_transport_error(error):
                                    break
                                continue
                            if delta:
                                checked += 1
                                retired += delta
                                continue
                            after_head = private_json(head, missing_ok=True)
                            if after_head == before_head:
                                skipped += 1
                            elif isinstance(after_head, dict) and after_head.get('state') == 'observed':
                                checked += 1
                                observed += 1
                            else:
                                checked += 1
                                held += 1
                    except BlockingIOError:
                        skipped += 1
                        continue
                    except _HOLD_ERRORS as error:
                        held += 1
                        if _is_arr_transport_error(error):
                            break
                        continue
            finally:
                _SWEEP_CACHE.reset(token)
            return {'due': len(due), 'checked': checked, 'observed': observed,
                    'retired': retired, 'held': held, 'skipped': skipped}
    except BlockingIOError:
        return {'due': 0, 'checked': 0, 'observed': 0, 'retired': 0, 'held': 0, 'skipped': 0}


def _cli_sweep_idle(stdin_buffer):
    import json
    from tdarr_api import configured_reader

    raw = stdin_buffer.read(_CLI_STDIN_LIMIT + 1)
    if len(raw) > _CLI_STDIN_LIMIT:
        raise SystemExit('sweep-idle request exceeds maximum size')
    try:
        payload = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise SystemExit('Invalid sweep-idle JSON request') from None
    if not isinstance(payload, dict) or 'tdarr' not in payload:
        raise SystemExit('sweep-idle requires a JSON object with tdarr config')
    tdarr_config = payload.pop('tdarr')
    try:
        read_tdarr = configured_reader(tdarr_config)
    except ValueError:
        raise SystemExit('Invalid Tdarr runtime connection') from None

    def libraries():
        rows = read_tdarr('LibrarySettingsJSONDB', 'getAll', '')
        if not isinstance(rows, list):
            raise ValueError('Complete Tdarr library list is required')
        return [row['folder'] for row in rows
                if isinstance(row, dict) and isinstance(row.get('folder'), str) and row['folder'].startswith('/')]

    try:
        return sweep_idle(
            {**payload, 'libraries': libraries},
            lambda: read_tdarr('StagedJSONDB', 'getAll', ''),
            lambda file: read_tdarr('FileJSONDB', 'getById', file),
        )
    except Exception as error:
        raise SystemExit(f'sweep-idle failed: {type(error).__name__}') from None


def adopt(root, application):
    """Enroll publications finished before default retirement through the same proof."""
    root = Path(root)
    if not _policy(root, application):
        raise ValueError('Retirement needs a private state root and radarr or sonarr')
    receipts = {}
    for after in state_records(root, '*.decision-after'):
        try:
            receipt = read_decision(root, after, '.decision-after')['mediaAfterActual']['publicationReceipt']
        except (ValueError, KeyError, TypeError, OSError, RecursionError):
            continue
        receipts.setdefault(receipt, []).append(after)
    counts = {'enrolled': 0, 'present': 0, 'held': 0}
    for plan in state_records(root, '*.plan'):
        if not _absent(plan.with_suffix('.cleanup')):
            counts['present'] += 1
            continue
        afters = receipts.get(str(plan.with_suffix('.result')), [])
        try:
            if len(afters) != 1:
                raise ValueError('No single terminal decision')
            enroll(plan, afters[0], application)
            counts['enrolled' if not _absent(plan.with_suffix('.cleanup')) else 'held'] += 1
        except (ValueError, KeyError, TypeError, OSError, RecursionError):
            counts['held'] += 1
    return counts


if __name__ == '__main__':
    import json
    import sys
    if len(sys.argv) == 4 and sys.argv[1] == 'adopt':
        print(json.dumps(adopt(sys.argv[2], sys.argv[3])))
    elif len(sys.argv) == 2 and sys.argv[1] == 'sweep-idle':
        print(json.dumps(_cli_sweep_idle(sys.stdin.buffer)))
    else:
        raise SystemExit('usage: media_retirement.py <adopt <state-root> <radarr|sonarr> | sweep-idle>')
