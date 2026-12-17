"""Opt-in, job-driven retirement of a prior independently verified original."""
from datetime import datetime
import fcntl
from itertools import islice
import os
from pathlib import Path
import re
import stat
import time
from types import SimpleNamespace
from urllib.parse import urlencode, urlsplit

from arr_import_recovery import arr_get, imported_files_match, PolicyError
from media_decision_audit import read_decision
from media_file_observation import path_identity, path_metadata, regular_file_descriptor
from media_flow_authority import FlowAuthority, FlowOwnershipError
from media_history_store import publication_record_digest, verify_committed
from media_package_transaction import package_namespace, sync_directory
from media_private_state import private_json, replace_private, retain_private
from media_verified_replacement import replacement_paths
from tdarr_media_names import probe_naming_facts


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
    base = original.parent.parent
    folders = [base.parent, base, original.parent, base / 'transaction', base / 'incoming']
    for folder in folders:
        if not _private_directory(folder) or not _absent(folder / '.retain'):
            return False
    return (_absent(base / 'retired.json') and _absent(base / 'retired.json.pending')
            and not any((base / 'incoming').iterdir()) and list(original.parent.iterdir()) == [original]
            and not original.is_symlink() and original.is_file() and original.lstat().st_nlink == 1)


def retained_terminal_proof(path, plan, report, decisions):
    """Reconstruct one completed storage transaction after import, without acquiring a job."""
    from media_integrity_admission import require_retained_finish
    from media_retention_publication import verify_retention_history
    from media_original_retention import same_retained_generation

    result = private_json(path.with_suffix('.result'))
    registration = private_json(path.with_suffix('.history-registration'))
    source = Path(result['originalSource'])
    output = Path(result['notifyPath'])
    owner = plan['publicationOwner']
    if (owner['schema'] != 'media-publication-generation.v1' or owner['package'] != str(source.parent)
            or report['originalSource'] != str(source) or report['publishedPath'] != str(output)
            or report['receipt'] != str(path.with_suffix('.result'))
            or report['publishedName'] != result['publishedName'] or registration['nzo_id'] != report['downloadId']
            or source.parent.exists() or source.parent.is_symlink() or output.exists() or output.is_symlink()
            or not verify_committed(path, plan)):
        raise ValueError('Publication scope or terminal ownership differs')
    observed = SimpleNamespace(job_file=source, library_id=owner['library'], state_root=path.parent,
                               publication_owner=owner)
    paths = replacement_paths(observed, create=False)
    if not retention_clear(paths['original']):
        raise ValueError('Pinned or active retention transaction')
    admission = private_json(paths['acceptance'])
    installed = private_json(paths['journal'].with_suffix('.json.installed'))
    scope = admission['scope']
    finished = installed['destinationIdentity']
    if (admission['schema'] != 'media-admitted-finish.v1' or scope['original'] != str(source)
            or scope['library'] != owner['library'] or scope['stateRoot'] != str(path.parent)
            or scope['completedRoot'] != str(output.parent.parent) or scope['stagingRoot'] != str(source.parent.parent)
            or plan['source'] != str(paths['destination']) or plan['evidence']['finishedIdentity'] != finished
            or admission['expected']['candidate'][7] != finished[7]):
        raise ValueError('Publication differs from retained admission')
    require_retained_finish(admission)
    matches = []
    for decision in decisions:
        record = read_decision(path.parent, decision, '.decision-after')
        if record['mediaAfterActual'].get('publicationReceipt') == report['receipt']:
            matches.append((decision, record))
    if len(matches) != 1:
        raise ValueError('Expected exactly one terminal processing decision')
    decision, after = matches[0]
    before = read_decision(path.parent, after['beforeEvidence'], '.decision-before')
    actual = after['mediaAfterActual']
    archive = report['files'][0]
    archived = archive['actualMedia']['identity']
    if (before.get('reason') != 'processing' or before['source'] != str(source)
            or before['details'] != {'originalId': str(source), 'libraryId': owner['library']}
            or before['fileIdentity'] != admission['expected']['original']
            or after != {**before, 'beforeEvidence': after['beforeEvidence'], 'completedAt': after['completedAt'],
                         'mediaAfterActual': actual}
            or actual['status'] != 'published-and-byte-verified' or actual['output'] != str(output)
            or not same_retained_generation(actual['fileIdentity'], finished, True)
            or archived[4] != finished[4] or archived[7] != finished[7]):
        raise ValueError('Terminal decision differs from the original or imported generation')
    verify_retention_history(observed, paths, admission, installed)
    if (not retention_clear(paths['original']) or list(path_metadata(Path(archive['path']))) != list(archived[:7])
            or list(path_metadata(paths['original'])) != installed['retainedIdentity'][:7]):
        raise ValueError('Archive or retained generation changed')
    return {'terminal': decision.stem, 'retainedIdentity': list(map(str, installed['retainedIdentity'])),
            'transaction': publication_record_digest([admission, installed, plan, result, registration]),
            'archiveIdentity': list(map(str, archived))}


def _policy(root, application):
    path = root / 'original-cleanup.json'
    try:
        if not _private_directory(root) or application not in ('radarr', 'sonarr'):
            return None
        generation = list(path_metadata(path))
        policy = private_json(path)
        if (stat.S_IMODE(generation[2]) == 0o600 and generation == list(path_metadata(path))
                and policy == {'deleteVerifiedOriginals': True, 'application': application}
                and policy['deleteVerifiedOriginals'] is True):
            return generation
    except (ValueError, OSError, RecursionError, RuntimeError):
        return None


def enroll(plan, after, application):
    generation = _policy(after.parent, application)
    if not generation or generation[6] >= plan.lstat().st_ctime_ns:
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
                   'policy': generation, 'plan': publication_record_digest(publication)})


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
        raise ValueError('Ambiguous download history')
    for row in events:
        if (row['downloadId'] != download or type(row['id']) is not int or row['id'] <= 0
                or type(row.get(key)) is not int or row[key] <= 0 or ('movieId' in row and 'episodeId' in row)):
            raise ValueError('Mismatched import history')
    grabbed, imported = sorted(events, key=lambda row: row['id'])
    dates = [datetime.fromisoformat(row['date'].replace('Z', '+00:00')) for row in (grabbed, imported)]
    if (grabbed['eventType'] != 'grabbed' or grabbed['id'] == imported['id'] or grabbed[key] != imported[key]
            or any(date.tzinfo is None for date in dates) or dates[0] > dates[1]):
        raise ValueError('Unconfirmed ordinary import')
    return key, imported, dates[1]


def imported_archive(inputs, read, download, result, now):
    def page(endpoint):
        value = read(inputs, endpoint)
        rows = value['records']
        if (not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows)
                or type(value.get('page')) is not int or value['page'] != 1
                or type(value.get('pageSize')) is not int or value['pageSize'] != 1000
                or type(value['totalRecords']) is not int
                or not value['totalRecords'] == len(rows) <= 1000):
            raise ValueError('Incomplete import observation')
        return rows

    if not isinstance(download, str) or not download or download != download.strip():
        raise ValueError('Unregistered download')
    queue = page('queue?page=1&pageSize=1000')
    if any(not isinstance(row.get('downloadId'), str) or not row['downloadId'].strip()
           or row['downloadId'].strip().casefold() == download.casefold() for row in queue):
        raise ValueError('Unsettled queue')
    events = page('history?' + urlencode({'page': 1, 'pageSize': 1000, 'downloadId': download}))
    kind = inputs['arr']
    key, event, date = _import_event(kind, events, download)
    entity = event[key]
    if (now - date.timestamp() < 120 or event['sourceTitle'] != result['publishedName']
            or event['data']['droppedPath'] != result['notifyPath']):
        raise ValueError('Unsettled import')
    records = {}
    def lookup(endpoint):
        records[endpoint] = read(inputs, endpoint)
        if type(records[endpoint]['id']) is not int:
            raise ValueError('Invalid archive identifier')
        return records[endpoint]
    if not imported_files_match(kind, {'entityKey': key, 'entityIds': [entity]}, [event], lookup):
        raise ValueError('Imported file changed')
    file = (records[f'movie/{entity}']['movieFile'] if kind == 'radarr'
            else records['episodefile/' + str(records[f'episode/{entity}']['episodeFileId'])])
    if file['sceneName'] != result['publishedName'] or str(event['data']['fileId']) != str(file['id']):
        raise ValueError('Imported title or file differs')
    return file, publication_record_digest(events)


def _terminal(read_file, output, library):
    row = read_file(str(output))
    if (row['_id'] != str(output) or row['DB'] != library or row['TranscodeDecisionMaker'] != 'Transcode success'
            or row['HealthCheck'] != 'Health check success'):
        raise ValueError('Unconfirmed terminal job')
    return publication_record_digest(row)


def _unique_publication(path, source, output, download):
    for index, other in enumerate(path.parent.glob('*.plan')):
        if index >= 4096:
            raise ValueError('Publication inventory exceeds bound')
        if other == path:
            continue
        plan = private_json(other)
        registration = private_json(other.with_suffix('.history-registration'), missing_ok=True)
        if (Path(plan['source']).parent == source.parent or plan['target'] == str(output)
                or (registration is not None and registration['nzo_id'] == download)):
            raise ValueError('Conflicting publication generation')
    if (not _absent(path.with_suffix('.publication-correction'))
            or any(path.parent.glob(path.stem + '.quality-rejection*'))):
        raise ValueError('Publication has a correction or rejection')


def _observe(request, authority, plan_path, read_file, read, now):
    inputs = request['cleanup']
    ticket = private_json(plan_path.with_suffix('.cleanup'))
    plan = private_json(plan_path)
    result = private_json(plan_path.with_suffix('.result'))
    source, output = Path(result['originalSource']), Path(result['notifyPath'])
    owner = plan['publicationOwner']
    if (ticket['application'] != inputs['arr'] or ticket['plan'] != publication_record_digest(plan)
            or not ticket['policy'] or ticket['policy'] != _policy(authority.state_root, inputs['arr'])
            or owner['library'] != authority.library_id or source.parent == authority.job_file.parent
            or source.parent.parent != Path(request['stagingRoot']) or output.parent.parent != Path(request['completedRoot'])
            or plan.get('correctionOf') or plan['evidence'].get('companionMedia') != []
            or len(plan['names']) != 1 or plan['evidence']['packageIdentity'][plan['source']] != plan['evidence']['finishedIdentity']):
        raise ValueError('Publication outside automatic retirement scope')
    terminal = _terminal(read_file, output, authority.library_id)
    download = private_json(plan_path.with_suffix('.history-registration'))['nzo_id']
    _unique_publication(plan_path, source, output, download)
    file, history = imported_archive(inputs, read, download, result, now)
    archive = Path(file['path'])
    if (archive.resolve(strict=True) != archive or archive.suffix.lower() != '.mp4'
            or any(Path(request[root]) in archive.parents for root in ('stateRoot', 'stagingRoot', 'completedRoot'))):
        raise ValueError('Archive outside canonical library')
    identity = list(path_identity(archive))
    if file['size'] != identity[4] or not identity[7] or not probe_naming_facts(archive, request['ffprobe']):
        raise ValueError('Unverified archive')
    report = {'originalSource': str(source), 'publishedPath': str(output), 'publishedName': result['publishedName'],
              'downloadId': download, 'receipt': str(plan_path.with_suffix('.result')),
              'files': [{'path': str(archive), 'actualMedia': {'identity': identity}}]}
    decisions = list(islice(plan_path.parent.glob('*.decision-after'), 4097))
    if len(decisions) > 4096:
        raise ValueError('Decision inventory exceeds bound')
    proof = retained_terminal_proof(plan_path, plan, report, decisions)
    if Path(ticket['decision']) != plan_path.parent / (proof['terminal'] + '.decision-after'):
        raise ValueError('Changed terminal decision')
    observed = SimpleNamespace(job_file=source, library_id=owner['library'], state_root=plan_path.parent,
                               publication_owner=owner)
    paths = replacement_paths(observed, create=False)
    digest = publication_record_digest([proof, terminal, history, file, ticket])
    return SimpleNamespace(paths=paths, archive=archive, identity=identity, terminal=terminal, source=source,
                           output=output, download=download, digest=digest, proof=proof, enrollment=ticket,
                           imported=(file, history))


def _check_one(request, authority, ticket, read_file, read, clock):
    # Invalidate the prior observation before any fallible read. A process
    # interrupted after intent cannot authorize another unlink on restart.
    head = ticket.with_suffix('.cleanup-state')
    def lease():
        return authority.acquire(authority.job_file.parent, request['stagingRoot'], request['completedRoot'])

    def sole_owner():
        rows = authority.read_staged()
        if not isinstance(rows, list) or len(rows) != 1 or rows[0].get('status') != 'processing':
            return False
        original = rows[0].get('originalLibraryFile', {})
        return original.get('_id') == str(authority.job_file) and original.get('DB') == authority.library_id

    with lease():
        previous = private_json(head, missing_ok=True)
        if previous and (previous['state'] not in ('hold', 'observed') or clock() - previous['at'] < 120):
            return 0
        replace_private(head, {'state': 'hold', 'at': clock()}, before_commit=authority.assert_owner)
        if not sole_owner():
            return 0
    # Keep only the per-publication lock across Arr calls and full media reads.
    plan_path = ticket.with_suffix('.plan')
    checked = _observe(request, authority, plan_path, read_file, read, clock())
    current = {'state': 'observed', 'at': clock(), 'digest': checked.digest}
    if (not previous or previous['state'] != 'observed' or previous.get('digest') != checked.digest
            or not 120 <= current['at'] - previous['at'] <= 86400):
        with lease():
            if sole_owner():
                replace_private(head, current, before_commit=authority.assert_owner)
        return 0
    paths, proof, archive, identity = checked.paths, checked.proof, checked.archive, checked.identity
    original = paths['original']
    retained = [int(n) for n in proof['retainedIdentity'][:7]]
    # Full content checks may take minutes. Refresh remote facts outside directory locks.
    if imported_archive(request['cleanup'], read, checked.download,
                        private_json(plan_path.with_suffix('.result')), clock()) != checked.imported:
        raise ValueError('Import changed during verification')
    record = {'schema': 'media-original-retirement.v1', 'first': previous, 'second': current,
              'plan': plan_path.stem, 'retained': proof['retainedIdentity'],
              'archive': proof['archiveIdentity'], 'proof': proof['transaction']}
    lock = paths['journal'].with_suffix('.json.lock')
    with (lease(), package_namespace(authority.state_root, authority.state_root),
          regular_file_descriptor(lock) as (descriptor, _), regular_file_descriptor(archive, identity[:7])):
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        _unique_publication(plan_path, checked.source, checked.output, checked.download)
        transaction = [private_json(paths['acceptance']), private_json(paths['journal'].with_suffix('.json.installed')),
                       private_json(plan_path), private_json(plan_path.with_suffix('.result')),
                       private_json(plan_path.with_suffix('.history-registration'))]
        if (proof['transaction'] != publication_record_digest(transaction)
                or not verify_committed(plan_path, transaction[2])
                or _terminal(read_file, checked.output, authority.library_id) != checked.terminal):
            raise ValueError('Terminal job changed')
        replace_private(head, {'state': 'retiring', **record}, before_commit=authority.assert_owner)
        authority.assert_owner()
        if (not sole_owner() or checked.enrollment != private_json(ticket)
                or checked.enrollment['policy'] != _policy(authority.state_root, request['cleanup']['arr'])
                or not retention_clear(original)
                or not _absent(checked.source.parent) or not _absent(checked.output)
                or archive.resolve(strict=True) != archive
                or list(path_metadata(archive)) != identity[:7] or list(path_metadata(original)) != retained):
            raise ValueError('Retirement authority changed')
        original.unlink()
        sync_directory(original.parent)
        retain_private(original.parent.parent / 'retired.json', record)
        replace_private(head, {'state': 'retired', **record}, before_commit=authority.assert_owner)
    return 1


def _due_tickets(root, now):
    due = []
    for index, ticket in enumerate(root.glob('*.cleanup')):
        if index >= 4096:
            return []
        if not re.fullmatch(r'[a-f0-9]{64}\.cleanup', ticket.name):
            continue
        try:
            head = private_json(ticket.with_suffix('.cleanup-state'), missing_ok=True)
        except (ValueError, OSError, RecursionError):
            continue
        if head is None:
            due.append((0, ticket))
        elif (isinstance(head, dict) and head.get('state') in ('hold', 'observed')
              and type(head.get('at')) in (int, float) and 0 < head['at'] <= now - 120):
            due.append((head['at'], ticket))
    return sorted(due)[:2]


def sweep(request, read_staged, read_file, *, read=arr_get, now=time.time):
    job = request['fileObjects']['originalLibraryFile']
    authority = FlowAuthority(job['_id'], job['DB'], request['stateRoot'], read_staged)
    if not _connection_valid(request['cleanup']) or not _policy(authority.state_root, request['cleanup']['arr']):
        return None
    if (authority.job_file.parent.parent != Path(request['stagingRoot'])
            or authority.job_file.resolve(strict=True) != authority.job_file or not authority.job_file.is_file()):
        return 0
    try:
        with authority.acquire(authority.job_file.parent, request['stagingRoot'], request['completedRoot']):
            due = _due_tickets(authority.state_root, now())
    except FlowOwnershipError as error:
        # Sibling episodes may finish concurrently. Only retirement needs
        # exclusive package ownership; keep the current job's own guards.
        if error.code == 'TDARR_OWNER_CONFLICT':
            return 0
        raise
    count = 0
    for _, ticket in due:
        try:
            with regular_file_descriptor(ticket) as (descriptor, _):
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                count += _check_one(request, authority, ticket, read_file, read, now)
        except (ValueError, KeyError, TypeError, OSError, AttributeError, IndexError, OverflowError, PolicyError):
            continue
    return count
