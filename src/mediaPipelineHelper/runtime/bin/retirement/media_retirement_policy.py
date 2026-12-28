"""Pure policy helpers for original retirement verification.

Leaf module: must not import media_retirement. Keeps matching, queue filtering,
season-pack parsing, upgrade verification, and v3 record construction concise.
"""
from datetime import datetime
import http.client
import os
from pathlib import Path, PurePosixPath
import re
import stat
import unicodedata
import urllib.error
from urllib.parse import urlencode, urlsplit

from arr_import_recovery import PaginationError, PolicyError, arr_get_all_pages as _arr_get_all_pages
from media_decision_audit import read_decision
from media_file_observation import is_full_sample, sampled_identity
from media_history_store import publication_record_digest
from media_private_state import private_json, state_records


HOLD_BACKOFF_SECONDS = (120, 600, 1800, 3600)
STAGED_LIMIT = 4096
SETTLE_GRACE_SECONDS = 300
ARCHIVE_SUFFIXES_EXACT = frozenset({'.mp4'})
ARCHIVE_SUFFIXES_UPGRADED = frozenset({'.mp4', '.mkv', '.m4v'})
LIBRARY_CACHE_ENDPOINTS = frozenset({
    'movie',
    'series',
    'queue?page=1&pageSize=1000',
    'rootfolder',
    'history?' + urlencode({'page': 1, 'pageSize': 1000, 'sortKey': 'date',
                            'sortDirection': 'descending', 'eventType': 3}),
})

_HEX64 = re.compile(r'[a-f0-9]{64}')
_TECH_CUTOFF = re.compile(
    r'(?:^|[\s._(\[-])(?:2160p|1080p|720p|576p|480p|4K|WEB-DL|WEBRip|WEB|BluRay|BDRip|BRRip|HDTV|UHD|REMUX)(?=$|[\s._)\]-])',
    re.I,
)
_YEAR_TOKEN = re.compile(r'(?:^|[\s._(\[-])((?:19|20)\d{2})(?=$|[\s._)\]-])')
_TRAILING_YEAR = re.compile(r'[\s._-]*\((?:19|20)\d{2}\)\s*$')
_EPISODE_TOKEN = re.compile(
    r'^(?P<show>.+?)[ ._-]+S(?P<season>\d{1,3})E(?P<ep>\d{1,3})(?P<extra>(?:(?:E|-E|-)\d{1,3})*)(?=$|[ ._\[\]-])',
    re.I,
)
_EXTRA_EP = re.compile(r'(?:E|-E|-)(\d{1,3})', re.I)
_LATIN_FOLDS = str.maketrans({'ß': 'ss', 'ø': 'o', 'æ': 'ae', 'œ': 'oe', 'ł': 'l', 'đ': 'd'})


_SUB_REASON_RE = re.compile(r'^[a-z0-9-]{1,48}$')


def sanitize_hold_detail(raw, secrets=(), *, limit=200):
    text = str(raw or '')
    for secret in secrets:
        if isinstance(secret, str) and len(secret) >= 4:
            text = text.replace(secret, '[redacted]')
    text = re.sub(r'https?://\S+', '[redacted-url]', text, flags=re.I)
    text = re.sub(r'((?:api[_-]?key|token|password|authorization)\s*[:=]\s*(?:bearer\s+)?)[^\s,;]+',
                  r'\1[redacted]', text, flags=re.I)
    text = re.sub(r'\b[a-f0-9]{16,}\b', '[redacted-token]', text, flags=re.I)
    text = re.sub(r'(?:^|(?<=[\s:(=[\'"\[]))/[^\s"\',;\])]+', '[redacted-path]', text)
    text = re.sub(r'[\x00-\x1f\x7f]+', ' ', text)
    text = re.sub(r'\s+', ' ', text).strip()
    return text[:limit].rstrip()


class HoldReason(ValueError):
    """Static, secret-free reason code for a held retirement ticket."""

    def __init__(self, code, message, *, sub_reason=None):
        self.code = code
        self.sub_reason = sub_reason
        super().__init__(message)


def is_arr_transport_error(error):
    if isinstance(error, urllib.error.HTTPError):
        return error.code >= 500
    return isinstance(error, (urllib.error.URLError, TimeoutError, ConnectionError, http.client.HTTPException))


def hold_count(head):
    if not isinstance(head, dict) or head.get('state') != 'hold':
        return 0
    raw = head.get('holdCount', 1)
    return raw if type(raw) is int and raw >= 1 else 1


def hold_cooldown(head):
    if not isinstance(head, dict) or head.get('state') != 'hold':
        return 120
    if head.get('reason') == 'settle-grace':
        return 120
    return HOLD_BACKOFF_SECONDS[min(max(hold_count(head), 1), len(HOLD_BACKOFF_SECONDS)) - 1]


def next_hold_count(previous, reason):
    if reason in ('in-progress', 'settle-grace'):
        return hold_count(previous) or 1
    if isinstance(previous, dict) and previous.get('state') == 'hold' and previous.get('reason') == reason:
        return min(hold_count(previous) + 1, 10)
    return 1


def hold_reason_code(error):
    if isinstance(error, HoldReason):
        return error.code
    if isinstance(error, PolicyError):
        return 'policy-error'
    if isinstance(error, BlockingIOError):
        return 'lock-busy'
    return 'unexpected-' + type(error).__name__


def connection_valid(inputs):
    try:
        host = inputs['arr_host']
        url = urlsplit(host)
        return (set(inputs) == {'arr', 'arr_host', 'arr_api_key'} and url.scheme in ('http', 'https')
                and bool(url.hostname) and url.port != 0 and url.username is None and not url.query and not url.fragment
                and not re.search(r'[\s\x00-\x1f\\]', host) and re.fullmatch('[a-fA-F0-9]{32}', inputs['arr_api_key']))
    except (ValueError, TypeError, KeyError, AttributeError):
        return False


def staged_job_path(row):
    original = row.get('originalLibraryFile') if isinstance(row, dict) else None
    name = original.get('_id') if isinstance(original, dict) else None
    if not isinstance(name, str) or '\x00' in name or not Path(name).is_absolute() or '..' in Path(name).parts:
        raise ValueError('Staged job has an unknown file identity')
    return Path(name), original


def private_directory(folder):
    info = folder.lstat()
    return (folder.resolve(strict=True) == folder and stat.S_ISDIR(info.st_mode)
            and info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700)


def absent(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return True
    return False


def retention_clear(original):
    try:
        base = original.parent.parent
        for folder in (base.parent, base, original.parent, base / 'transaction', base / 'incoming'):
            if not private_directory(folder) or not absent(folder / '.retain'):
                return False
        return (absent(base / 'retired.json') and absent(base / 'retired.json.pending')
                and not any((base / 'incoming').iterdir()) and list(original.parent.iterdir()) == [original]
                and not original.is_symlink() and original.is_file() and original.lstat().st_nlink == 1)
    except (FileNotFoundError, NotADirectoryError):
        return False


def require_retention_clear(original):
    base = original.parent.parent
    if not base.exists() and not base.is_symlink():
        raise HoldReason('no-retention-dir', 'No retained original directory')
    if not retention_clear(original):
        raise HoldReason('pinned-or-active', 'Pinned or active retention transaction')


def terminal_digest(read_file, output, library):
    row = read_file(str(output))
    if row is None:
        return None
    if (row['_id'] != str(output) or row['DB'] != library or row['TranscodeDecisionMaker'] != 'Transcode success'
            or row['HealthCheck'] != 'Health check success'):
        raise HoldReason('terminal-mismatch', 'Unconfirmed terminal job')
    return publication_record_digest(row)


def _assert_no_publication_flags(path):
    if not absent(path.with_suffix('.publication-correction')) or any(path.parent.glob(path.stem + '.quality-rejection*')):
        raise HoldReason('conflicting-publication', 'Publication has a correction or rejection')


def publication_conflicts_with(plan_source, plan_target, reg_nzo_id, source, output, download):
    return (Path(plan_source).parent == source.parent
            or plan_target == str(output)
            or (download is not None and reg_nzo_id is not None and reg_nzo_id == download))


def _history_registration_id(plan_path):
    reg = private_json(plan_path.with_suffix('.history-registration'), missing_ok=True)
    if reg is None:
        return None
    if not isinstance(reg, dict) or not isinstance(reg.get('nzo_id'), str) or not reg['nzo_id'].strip():
        raise ValueError('Invalid sibling history registration')
    return reg['nzo_id']


def unique_publication(path, source, output, download):
    for other in state_records(path.parent, '*.plan'):
        if other == path:
            continue
        plan = private_json(other)
        nzo_id = _history_registration_id(other)
        if publication_conflicts_with(plan['source'], plan['target'], nzo_id, source, output, download):
            raise HoldReason('conflicting-publication', 'Conflicting publication generation')
    _assert_no_publication_flags(path)


def read_arr_binding(plan_path):
    if plan_path is None:
        return None
    data = private_json(Path(plan_path).with_suffix('.arr-binding'), missing_ok=True)
    if data is None:
        return None
    if (not isinstance(data, dict) or data.get('schema') != 'media-arr-binding.v1'
            or data.get('arr') not in ('radarr', 'sonarr')
            or data.get('source') not in ('arr-queue', 'arr-import-recovery', 'arr-notify-lookup')):
        raise ValueError('Invalid sibling Arr binding')
    dl = data.get('downloadId')
    if dl is not None and (not isinstance(dl, str) or not dl.strip()):
        raise ValueError('Invalid sibling Arr binding')
    eids = data.get('entityIds')
    if (not isinstance(eids, list) or any(type(eid) is not int or eid <= 0 for eid in eids)
            or len(set(eids)) != len(eids)):
        raise ValueError('Invalid sibling Arr binding')
    sid = data.get('seriesId')
    if sid is not None and (type(sid) is not int or sid <= 0):
        raise ValueError('Invalid sibling Arr binding')
    return data


def arr_get_all_pages(inputs, read, base_endpoint, params, *, page_size=1000, max_pages=10, code='import-mismatch'):
    """Fetch all pages of a bounded Arr paginated endpoint; fail closed on drift, truncation, or cap."""
    try:
        return _arr_get_all_pages(lambda endpoint: read(inputs, endpoint), base_endpoint, params,
                                  page_size=page_size, max_pages=max_pages, strict_metadata=True)
    except PaginationError as error:
        raise HoldReason(code, str(error), sub_reason=error.sub_reason) from error


def download_registration(inputs, read, plan_path, result):
    registered = private_json(plan_path.with_suffix('.history-registration'), missing_ok=True)
    if registered is not None:
        return registered
    binding = read_arr_binding(plan_path)
    if binding is not None and binding['arr'] == inputs.get('arr') and binding.get('downloadId'):
        return {'nzo_id': binding['downloadId'], 'source': binding['source']}
    value = read(inputs, 'history?page=1&pageSize=1000&sortKey=date&sortDirection=descending&eventType=3')
    rows = value.get('records') if isinstance(value, dict) else None
    if (not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows)
            or value.get('page') != 1 or value.get('pageSize') != 1000):
        return None
    titles = published_titles(result)
    ids = {row.get('downloadId') for row in rows
           if row.get('eventType') == 'downloadFolderImported' and row.get('sourceTitle') in titles
           and isinstance(row.get('data'), dict) and row['data'].get('droppedPath') == result['notifyPath']
           and isinstance(row.get('downloadId'), str) and row['downloadId'].strip()}
    return {'nzo_id': next(iter(ids)), 'source': 'arr-import-history'} if len(ids) == 1 else None


class SweepCache:
    """Per-sweep cache of library-wide Arr GETs and state-root publication/decision index."""

    def __init__(self, state_root, read):
        self.state_root = Path(state_root)
        self._raw_read = read
        self._responses = {}
        self._publications = None
        self._decision_receipts = None

    def read(self, inputs, endpoint):
        if not is_cacheable_endpoint(endpoint):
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
            nzo_id = _history_registration_id(other)
            sources.setdefault(Path(plan['source']).parent, set()).add(other)
            targets.setdefault(plan['target'], set()).add(other)
            if nzo_id is not None:
                downloads.setdefault(nzo_id, set()).add(other)
        self._publications = (sources, targets, downloads)

    def check_unique(self, path, source, output, download):
        self._build_publications()
        sources, targets, downloads = self._publications
        conflicts = (sources.get(source.parent, set()) | targets.get(str(output), set())
                     | (downloads.get(download, set()) if download is not None else set())) - {path}
        if conflicts:
            raise HoldReason('conflicting-publication', 'Conflicting publication generation')
        _assert_no_publication_flags(path)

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


def is_cacheable_endpoint(endpoint):
    if endpoint in LIBRARY_CACHE_ENDPOINTS or endpoint.startswith(('episode?seriesId=', 'episodefile?seriesId=')):
        return True
    path, sep, query = endpoint.partition('?')
    if not sep:
        return False
    parts = query.split('&')
    if path == 'parse':
        return query.startswith('title=') and '&' not in query
    if path == 'queue':
        return re.fullmatch(r'page=[1-9]\d*&pageSize=1000', query) is not None
    if path == 'history':
        return ('eventType=3' in parts and 'sortKey=date' in parts
                and 'sortDirection=descending' in parts and 'pageSize=1000' in parts
                and not any(part.startswith('downloadId=') for part in parts))
    return False


def parse_iso_timestamp(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value) if value > 0 else None
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.fromisoformat(value.strip().replace('Z', '+00:00'))
    except ValueError:
        return None
    return parsed.timestamp() if parsed.tzinfo is not None else None


def normalize_title(text):
    if not isinstance(text, str):
        return ''
    decomposed = ''.join(ch for ch in unicodedata.normalize('NFKD', text.lower().translate(_LATIN_FOLDS))
                         if not unicodedata.combining(ch))
    return re.sub(r'\s+', ' ', re.sub(r'[^a-z0-9]+', ' ', decomposed)).strip()


def _safe_filename(name):
    return (isinstance(name, str) and bool(name) and name not in {'.', '..'}
            and '/' not in name and '\\' not in name and '\x00' not in name)


def _strip_tech(text):
    match = _TECH_CUTOFF.search(text)
    return text[:match.start()] if match else text


def parse_movie_candidates(result):
    raw_names = [result.get('publishedName')]
    for key in ('notifyPath', 'originalSource'):
        if isinstance(raw := result.get(key), str) and raw:
            path = PurePosixPath(raw)
            raw_names.extend((path.stem, path.parent.name) if key == 'originalSource' else (path.stem,))
    out, seen = [], set()
    for raw in raw_names:
        if not isinstance(raw, str) or not raw.strip():
            continue
        prefix = _strip_tech(raw.strip())
        matches = list(_YEAR_TOKEN.finditer(prefix))
        if not matches:
            continue
        year, title = int(matches[-1].group(1)), normalize_title(prefix[:matches[-1].start()])
        if title and 1888 <= year <= 2100 and (title, year) not in seen:
            seen.add((title, year))
            out.append((title, year))
    return out


def _expand_episodes(first, extra):
    episodes = [first]
    for match in _EXTRA_EP.finditer(extra or ''):
        num = int(match.group(1))
        token = match.group(0)
        if token.startswith('-') and not token.upper().startswith('-E') and num >= episodes[-1] and num - episodes[-1] <= 4:
            episodes.extend(range(episodes[-1] + 1, num + 1))
        elif num not in episodes:
            episodes.append(num)
    return episodes


def parse_episode_candidates(names):
    out, seen = [], set()
    for raw in names:
        if not isinstance(raw, str) or not raw.strip():
            continue
        stem = PurePosixPath(raw.strip()).stem
        match = _EPISODE_TOKEN.match(stem)
        if not match:
            continue
        show = normalize_title(match.group('show'))
        season = int(match.group('season'))
        episodes = tuple(_expand_episodes(int(match.group('ep')), match.group('extra')))
        key = (show, season, episodes)
        if show and key not in seen:
            seen.add(key)
            out.append(key)
    return out


def _entity_titles(entity):
    titles = {n for key in ('title', 'originalTitle', 'sortTitle') if (n := normalize_title(entity.get(key)))}
    for key in ('folderName', 'path'):
        if isinstance(raw := entity.get(key), str) and raw:
            if (n := normalize_title(_TRAILING_YEAR.sub('', PurePosixPath(raw).name))):
                titles.add(n)
    for alt in (entity.get('alternateTitles') if isinstance(entity.get('alternateTitles'), list) else ()):
        if isinstance(alt, dict) and (n := normalize_title(alt.get('title'))):
            titles.add(n)
    return titles


def match_movie_entity(movies, result):
    if not isinstance(movies, list):
        return None
    indexed = [(m, _entity_titles(m)) for m in movies if isinstance(m, dict) and type(m.get('id')) is int and m['id'] > 0]
    found = {}
    for title, year in parse_movie_candidates(result):
        exact = [m for m, names in indexed if m.get('year') == year and title in names]
        matches = exact or [m for m, names in indexed if m.get('secondaryYear') == year and title in names]
        if len(matches) > 1:
            raise HoldReason('unregistered-download', 'Ambiguous movie match')
        if len(matches) == 1:
            found[matches[0]['id']] = matches[0]
    if len(found) > 1:
        raise HoldReason('unregistered-download', 'Conflicting movie matches')
    return next(iter(found.values()), None)


def match_series_entity(series_list, show_titles):
    if not isinstance(series_list, list):
        return None
    indexed = [(s, _entity_titles(s)) for s in series_list if isinstance(s, dict) and type(s.get('id')) is int and s['id'] > 0]
    found = {}
    for show in show_titles:
        if not (norm := normalize_title(show)):
            continue
        matches = [s for s, names in indexed if norm in names]
        if not matches and (yr_match := re.match(r'^(.+?)\s+((?:19|20)\d{2})$', norm)):
            stripped, parsed_year = yr_match.group(1).strip(), int(yr_match.group(2))
            matches = [s for s, names in indexed if stripped in names and s.get('year') == parsed_year]
        if len(matches) > 1:
            raise HoldReason('unregistered-download', 'Ambiguous series match')
        if len(matches) == 1:
            found[matches[0]['id']] = matches[0]
    if len(found) > 1:
        raise HoldReason('unregistered-download', 'Conflicting series matches')
    return next(iter(found.values()), None)


def match_episode_entities(episodes, season, ep_nums):
    if not isinstance(episodes, list):
        return None
    matched = []
    for num in ep_nums:
        hits = [ep for ep in episodes
                if isinstance(ep, dict) and type(ep.get('id')) is int and ep['id'] > 0
                and ep.get('seasonNumber') == season and ep.get('episodeNumber') == num]
        if len(hits) != 1:
            return None
        matched.append(hits[0])
    return matched


def published_titles(result):
    notify = PurePosixPath(result['notifyPath'])
    return {result['publishedName'], notify.stem}


def imported_file_matches(file_row, result):
    scene = file_row.get('sceneName')
    if isinstance(scene, str) and scene:
        return scene in published_titles(result)
    original_path = file_row.get('originalFilePath')
    notify = PurePosixPath(result['notifyPath'])
    return (isinstance(original_path, str) and notify.parent.name == result['publishedName']
            and original_path == f'{notify.parent.name}/{notify.name}')


def _norm_path(value):
    return value.strip().rstrip('/') or '/'


def queue_blocks_ticket(queue_rows, download, result):
    notify = _norm_path(result['notifyPath'])
    notify_parent = _norm_path(str(PurePosixPath(result['notifyPath']).parent))
    dl_fold = download.strip().casefold() if isinstance(download, str) and download.strip() else None
    for row in queue_rows:
        row_dl = row.get('downloadId')
        has_row_dl = isinstance(row_dl, str) and bool(row_dl.strip())
        if has_row_dl and dl_fold is not None:
            if row_dl.strip().casefold() == dl_fold:
                return True
            continue
        output_path = row.get('outputPath')
        if isinstance(output_path, str) and output_path.strip():
            norm_out = _norm_path(output_path)
            if norm_out == notify or norm_out == notify_parent:
                return True
    return False


def validate_page(value, *, code='import-mismatch'):
    rows = value['records']
    if (not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows)
            or type(value.get('page')) is not int or value['page'] != 1
            or type(value.get('pageSize')) is not int or value['pageSize'] != 1000
            or type(value['totalRecords']) is not int
            or not value['totalRecords'] == len(rows) <= 1000):
        raise HoldReason(code, 'Incomplete import observation')
    return rows


def resolve_history_events(kind, events, download, target_paths):
    key = {'radarr': 'movieId', 'sonarr': 'episodeId'}[kind]
    imported = []
    for row in events:
        if row.get('eventType') != 'downloadFolderImported' or row.get('downloadId') != download:
            continue
        if (type(row.get('id')) is not int or row['id'] <= 0
                or type(row.get(key)) is not int or row[key] <= 0
                or ('movieId' in row and 'episodeId' in row)):
            raise HoldReason('import-mismatch', 'Mismatched import history')
        ts = parse_iso_timestamp(row.get('date'))
        if ts is None:
            raise HoldReason('import-mismatch', 'Unconfirmed import timestamp')
        imported.append((ts, row['id'], row))
    if not imported:
        return None
    by_entity = {}
    for ts, row_id, row in sorted(imported):
        by_entity[row[key]] = (row, ts)
    if len(target_paths) == 1:
        target = target_paths[0]
        if len(by_entity) == 1:
            return {target: next(iter(by_entity.values()))}
        dropped = {eid: pair for eid, pair in by_entity.items()
                   if isinstance(pair[0].get('data'), dict) and pair[0]['data'].get('droppedPath') == target}
        if len(dropped) == 1:
            return {target: next(iter(dropped.values()))}
        raise HoldReason('ambiguous-download-history', 'Ambiguous download history')
    mapped, used = {}, set()
    for target in target_paths:
        hits = [pair for eid, pair in by_entity.items()
                if isinstance(pair[0].get('data'), dict) and pair[0]['data'].get('droppedPath') == target]
        if len(hits) != 1 or hits[0][0][key] in used:
            continue
        used.add(hits[0][0][key])
        mapped[target] = hits[0]
    return mapped or None


def is_retirable_plan(plan):
    """Fixed facts of one publication; supports single files and valid season packs."""
    try:
        if (not isinstance(plan.get('publicationOwner'), dict) or plan.get('correctionOf')
                or plan['names'].get(Path(plan['source']).name) != Path(plan['target']).name
                or plan['evidence']['packageIdentity'][plan['source']] != plan['evidence']['finishedIdentity']):
            return False
        companions = plan['evidence'].get('companionMedia')
        if companions == []:
            return True
        if not isinstance(companions, list) or not companions:
            return False
        source_dir = Path(plan['source']).parent
        seen_src, seen_dst = {plan['source']}, {Path(plan['target']).name}
        for comp in companions:
            if not isinstance(comp, str) or not comp or '\x00' in comp:
                return False
            comp_path = Path(comp)
            dst_name = plan['names'].get(comp_path.name)
            if (not comp_path.is_absolute() or comp_path.parent != source_dir or comp in seen_src
                    or not _safe_filename(dst_name) or dst_name in seen_dst):
                return False
            seen_src.add(comp)
            seen_dst.add(dst_name)
        return True
    except (KeyError, TypeError, AttributeError):
        return False


def package_entries(plan, result):
    if not is_retirable_plan(plan):
        raise HoldReason('admission-invalid', 'Publication outside automatic retirement scope')
    notify = PurePosixPath(result['notifyPath'])
    entries = [{'source': plan['source'], 'sourceName': Path(plan['source']).name,
                'publishedPath': str(notify), 'publishedName': result['publishedName'],
                'isPrimary': True}]
    for comp in plan['evidence'].get('companionMedia', []):
        dst_name = plan['names'][Path(comp).name]
        entries.append({'source': comp, 'sourceName': Path(comp).name,
                        'publishedPath': str(notify.parent / dst_name),
                        'publishedName': result['publishedName'], 'isPrimary': False})
    return entries


def resolve_archive_view(inputs, read, file_row, libraries):
    """Return the unique canonical regular file at Arr's reported size."""
    reported = PurePosixPath(file_row['path'])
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
        if stat.S_ISREG(info.st_mode) and info.st_size == file_row['size']:
            found.append(view)
    if len(found) != 1:
        raise HoldReason('archive-view', 'Archive view is not unique')
    return found[0]


def _event_matches_file(entry_result, media_file, event):
    return (event is not None and isinstance(event.get('data'), dict)
            and str(event['data'].get('fileId')) == str(media_file.get('id'))
            and event.get('sourceTitle') in published_titles(entry_result)
            and event['data'].get('droppedPath') == entry_result['notifyPath']
            and imported_file_matches(media_file, entry_result))


def _is_exact_file_match(entry, entry_result, media_file, event, *, finished, suffix, archive_mode, identity):
    matched = _event_matches_file(entry_result, media_file, event) or (
        event is None and imported_file_matches(media_file, entry_result)
    )
    if not matched:
        return False
    if not entry['isPrimary']:
        return True
    digest_ok = archive_mode != 'full' or identity[7] == finished[7]
    return media_file['size'] == finished[4] and suffix in ARCHIVE_SUFFIXES_EXACT and digest_ok


def verify_entry_file(entry, media_file, entity_has_file, event_pair, *, finished, published_at,
                      archive, excluded_roots, probe_fn, ffprobe):
    """Validate one live library file as exact published media or verified Arr upgrade."""
    if (not entity_has_file or not isinstance(media_file, dict)
            or type(media_file.get('size')) is not int or media_file['size'] <= 0):
        raise HoldReason('import-mismatch', 'Arr entity has no valid current file', sub_reason='no-entity-file')
    if (archive.resolve(strict=True) != archive or archive.is_symlink()
            or any(Path(root) in archive.parents for root in excluded_roots)):
        raise HoldReason('archive-view', 'Archive outside canonical library')
    suffix = archive.suffix.lower()
    if suffix not in ARCHIVE_SUFFIXES_UPGRADED or not probe_fn(archive, ffprobe):
        raise HoldReason('archive-view', 'Unverified archive')
    identity = list(sampled_identity(archive))
    if identity[4] != media_file['size'] or not isinstance(identity[7], str) or not _HEX64.fullmatch(identity[7]):
        raise HoldReason('archive-view', 'Unverified archive')
    archive_mode = 'full' if is_full_sample(identity[4]) else 'sampled-3mib'
    entry_result = {'publishedName': entry['publishedName'], 'notifyPath': entry['publishedPath']}
    event, event_ts = event_pair if event_pair is not None else (None, None)
    date_added_ts = parse_iso_timestamp(media_file.get('dateAdded'))
    settle_ts = max((t for t in (event_ts, date_added_ts) if t is not None), default=None)
    if _is_exact_file_match(entry, entry_result, media_file, event,
                            finished=finished, suffix=suffix, archive_mode=archive_mode, identity=identity):
        return 'exact', identity, archive_mode, settle_ts
    same_event_file = (event is not None and isinstance(event.get('data'), dict)
                       and str(event['data'].get('fileId')) == str(media_file.get('id')))
    if entry['isPrimary'] and same_event_file and media_file['size'] == finished[4] and archive_mode == 'full':
        raise HoldReason('import-mismatch', 'Imported file content changed', sub_reason='content-changed')
    file_ts = date_added_ts if date_added_ts is not None else (event_ts if same_event_file else None)
    if file_ts is None or file_ts < published_at:
        raise HoldReason('import-mismatch', 'Imported file changed before publication', sub_reason='pre-pub-timestamp')
    return 'upgraded', identity, archive_mode, settle_ts


def check_queue(inputs, read, download, result):
    queue = arr_get_all_pages(inputs, read, 'queue', {}, max_pages=5, code='unsettled-queue')
    if queue_blocks_ticket(queue, download, result):
        raise HoldReason('unsettled-queue', 'Unsettled queue')


def fetch_single_entity(kind, inputs, read, entity_id):
    if kind == 'radarr':
        movie = read(inputs, f'movie/{entity_id}')
        if type(movie.get('id')) is not int or movie['id'] != entity_id:
            raise HoldReason('import-mismatch', 'Invalid archive identifier')
        return movie, movie.get('movieFile'), bool(movie.get('hasFile'))
    ep = read(inputs, f'episode/{entity_id}')
    if type(ep.get('id')) is not int or ep['id'] != entity_id:
        raise HoldReason('import-mismatch', 'Invalid archive identifier')
    file_id = ep.get('episodeFileId')
    media_file = read(inputs, f'episodefile/{file_id}') if ep.get('hasFile') and type(file_id) is int and file_id > 0 else None
    if media_file is not None and type(media_file.get('id')) is not int:
        raise HoldReason('import-mismatch', 'Invalid archive identifier')
    return ep, media_file, bool(ep.get('hasFile'))


def _targets_from_binding(kind, inputs, read, entries, binding):
    bound_ids = binding['entityIds'] if binding and binding['arr'] == kind else []
    if len(bound_ids) != len(entries):
        return None
    targets, series_ids = [], set()
    for entry, eid in zip(entries, bound_ids):
        entity, media_file, has_file = fetch_single_entity(kind, inputs, read, eid)
        sid = entity.get('seriesId') if kind == 'sonarr' else None
        if kind == 'sonarr':
            if type(sid) is not int or sid <= 0:
                raise HoldReason('import-mismatch', 'Episode lacks valid seriesId')
            series_ids.add(sid)
        targets.append({'entry': entry, 'entityId': eid, 'seriesId': sid,
                        'mediaFile': media_file, 'hasFile': has_file, 'eventPair': None})
    if kind == 'sonarr' and len(series_ids) != 1:
        raise HoldReason('import-mismatch', 'Season pack episodes span multiple series')
    return targets


def _unique_candidates(values):
    out, seen = [], set()
    for raw in values:
        if isinstance(raw, str):
            clean = raw.strip()
            if clean and clean != '.' and clean not in seen:
                seen.add(clean)
                out.append(clean)
    return out


def _parse_arr_title(inputs, read, title):
    if not isinstance(title, str) or not title.strip() or title.strip() == '.':
        return None
    try:
        return read(inputs, 'parse?' + urlencode({'title': title.strip()}))
    except urllib.error.HTTPError as error:
        if error.code in (400, 404):
            error.close()
            return None
        raise


def _parse_radarr_movie(inputs, read, result):
    notify = result.get('notifyPath') or ''
    origin = result.get('originalSource') or ''
    candidates = _unique_candidates([
        result.get('publishedName'),
        PurePosixPath(notify).stem if isinstance(notify, str) and notify else '',
        PurePosixPath(origin).parent.name if isinstance(origin, str) and origin else '',
        PurePosixPath(origin).stem if isinstance(origin, str) and origin else '',
    ])
    found_ids = set()
    for title in candidates:
        resp = _parse_arr_title(inputs, read, title)
        movie = resp.get('movie') if isinstance(resp, dict) else None
        if isinstance(movie, dict) and type(movie.get('id')) is int and movie['id'] > 0:
            found_ids.add(movie['id'])
    if len(found_ids) > 1:
        raise HoldReason('unregistered-download', 'Conflicting Arr parse movie match')
    if not found_ids:
        raise HoldReason('unregistered-download', 'Unregistered download')
    return next(iter(found_ids))


def _parse_sonarr_entry(inputs, read, entry, parent_name):
    candidates = _unique_candidates([
        entry.get('sourceName'),
        PurePosixPath(entry['publishedPath']).name,
        entry.get('publishedName'),
        parent_name,
    ])
    matched = set()
    for title in candidates:
        resp = _parse_arr_title(inputs, read, title)
        if not isinstance(resp, dict):
            continue
        series, eps = resp.get('series'), resp.get('episodes')
        sid = series.get('id') if isinstance(series, dict) else None
        if type(sid) is not int or sid <= 0 or not isinstance(eps, list) or len(eps) != 1:
            continue
        ep = eps[0]
        eid = ep.get('id') if isinstance(ep, dict) else None
        if type(eid) is not int or eid <= 0 or ep.get('seriesId') != sid:
            continue
        matched.add((sid, eid))
    if len(matched) > 1:
        raise HoldReason('unregistered-download', 'Conflicting Arr parse series match')
    if not matched:
        raise HoldReason('unregistered-download', 'Unregistered download')
    return next(iter(matched))


def _parse_sonarr_targets(inputs, read, entries, result, binding):
    parent_name = PurePosixPath(result['originalSource']).parent.name
    bound_sid = binding['seriesId'] if binding and binding['arr'] == 'sonarr' else None
    pairs, seen_eps, series_ids = [], set(), set()
    for entry in entries:
        sid, eid = _parse_sonarr_entry(inputs, read, entry, parent_name)
        if (bound_sid is not None and sid != bound_sid) or eid in seen_eps:
            raise HoldReason('unregistered-download', 'Conflicting Arr parse series match')
        seen_eps.add(eid)
        series_ids.add(sid)
        pairs.append((entry, sid, eid))
    if len(series_ids) != 1:
        raise HoldReason('unregistered-download', 'Conflicting Arr parse series match')
    targets = []
    for entry, sid, eid in pairs:
        _, media_file, has_file = fetch_single_entity('sonarr', inputs, read, eid)
        targets.append({'entry': entry, 'entityId': eid, 'seriesId': sid,
                        'mediaFile': media_file, 'hasFile': has_file, 'eventPair': None})
    return targets


def _resolve_sonarr_local(inputs, read, entries, result, binding):
    show_names, parsed_per_entry = [], []
    parent_name = PurePosixPath(result['originalSource']).parent.name
    for entry in entries:
        cands = parse_episode_candidates([entry['sourceName'], PurePosixPath(entry['publishedPath']).name,
                                          entry['publishedName'], parent_name])
        if not cands:
            return None
        parsed_per_entry.append(cands)
        show_names.extend(show for show, *_ in cands)
    if binding is not None and binding['arr'] == 'sonarr' and binding.get('seriesId'):
        sid = binding['seriesId']
    else:
        series = match_series_entity(read(inputs, 'series'), show_names)
        if series is None:
            return None
        sid = series['id']
    episodes = read(inputs, f'episode?seriesId={sid}')
    ep_files = read(inputs, f'episodefile?seriesId={sid}')
    file_by_id = {f['id']: f for f in (ep_files if isinstance(ep_files, list) else [])
                  if isinstance(f, dict) and type(f.get('id')) is int}
    targets, seen_eps = [], set()
    for entry, cands in zip(entries, parsed_per_entry):
        matched = next((hits[0] for _, season, ep_nums in cands
                        if (hits := match_episode_entities(episodes, season, ep_nums))), None)
        if matched is None or matched['id'] in seen_eps:
            return None
        seen_eps.add(matched['id'])
        fid = matched.get('episodeFileId')
        media_file = file_by_id.get(fid) if matched.get('hasFile') and type(fid) is int and fid > 0 else None
        targets.append({'entry': entry, 'entityId': matched['id'], 'seriesId': sid,
                        'mediaFile': media_file, 'hasFile': bool(matched.get('hasFile')), 'eventPair': None})
    return targets


def resolve_entity_first(kind, inputs, read, entries, result, *, plan_path=None):
    binding = read_arr_binding(plan_path)
    if kind == 'radarr' and len(entries) != 1:
        raise HoldReason('admission-invalid', 'Multi-file pack only supported for Sonarr')
    bound = _targets_from_binding(kind, inputs, read, entries, binding)
    if bound is not None:
        return bound
    if kind == 'radarr':
        movie = match_movie_entity(read(inputs, 'movie'), result)
        movie_id = movie['id'] if movie is not None else _parse_radarr_movie(inputs, read, result)
        entity, media_file, has_file = fetch_single_entity('radarr', inputs, read, movie_id)
        return [{'entry': entries[0], 'entityId': entity['id'], 'seriesId': None,
                 'mediaFile': media_file, 'hasFile': has_file, 'eventPair': None}]
    local = _resolve_sonarr_local(inputs, read, entries, result, binding)
    if local is not None:
        return local
    return _parse_sonarr_targets(inputs, read, entries, result, binding)


def _history_entry_target(kind, inputs, read, entry, pair):
    event, event_ts = pair
    eid = event[{'radarr': 'movieId', 'sonarr': 'episodeId'}[kind]]
    entity, media_file, has_file = fetch_single_entity(kind, inputs, read, eid)
    sid = entity.get('seriesId') if kind == 'sonarr' else None
    if kind == 'sonarr' and (type(sid) is not int or sid <= 0):
        raise HoldReason('import-mismatch', 'Episode lacks valid seriesId')
    return {'entry': entry, 'entityId': eid, 'seriesId': sid,
            'mediaFile': media_file, 'hasFile': has_file, 'eventPair': (event, event_ts)}


def resolve_package_targets(inputs, read, entries, download, result, *, plan_path=None):
    kind = inputs['arr']
    if kind != 'sonarr' and len(entries) > 1:
        raise HoldReason('admission-invalid', 'Multi-file pack only supported for Sonarr')
    check_queue(inputs, read, download, result)
    resolved_history = None
    if isinstance(download, str) and download and download == download.strip():
        events = arr_get_all_pages(inputs, read, 'history', {'downloadId': download})
        resolved_history = resolve_history_events(kind, events, download, [e['publishedPath'] for e in entries])
    if resolved_history is None:
        return resolve_entity_first(kind, inputs, read, entries, result, plan_path=plan_path)
    matched, unmatched = [], []
    for entry in entries:
        (matched if entry['publishedPath'] in resolved_history else unmatched).append(entry)
    by_path, seen_entities, series_ids = {}, set(), set()
    for entry in matched:
        target = _history_entry_target(kind, inputs, read, entry, resolved_history[entry['publishedPath']])
        if target['entityId'] in seen_entities:
            raise HoldReason('ambiguous-download-history', 'Duplicate entity in season pack')
        seen_entities.add(target['entityId'])
        if target['seriesId'] is not None:
            series_ids.add(target['seriesId'])
        by_path[entry['publishedPath']] = target
    if unmatched:
        for target in resolve_entity_first(kind, inputs, read, unmatched, result, plan_path=plan_path):
            if target['entityId'] in seen_entities:
                raise HoldReason('ambiguous-download-history', 'Duplicate entity in season pack')
            seen_entities.add(target['entityId'])
            if target['seriesId'] is not None:
                series_ids.add(target['seriesId'])
            by_path[target['entry']['publishedPath']] = target
    if kind == 'sonarr' and len(series_ids) != 1:
        raise HoldReason('import-mismatch', 'Season pack episodes span multiple series')
    return [by_path[entry['publishedPath']] for entry in entries]


def build_v3_record(observed_at, mode, entity_ids, archive_mode, plan_stem, retained_identity, proof_digest,
                    *, archive=None, archives=None, registration=None, entry_modes=None):
    record = {
        'schema': 'media-original-retirement.v3',
        'observedAt': observed_at,
        'mode': mode,
        'entityIds': list(entity_ids),
        'archiveIdentityMode': archive_mode,
        'plan': plan_stem,
        'retained': list(retained_identity),
        'proof': proof_digest,
    }
    if mode == 'pack':
        record['archives'] = list(archives)
        if entry_modes is not None:
            record['entryModes'] = list(entry_modes)
    else:
        record['archive'] = list(archive)
    if registration is not None:
        record['registration'] = registration
    return record
