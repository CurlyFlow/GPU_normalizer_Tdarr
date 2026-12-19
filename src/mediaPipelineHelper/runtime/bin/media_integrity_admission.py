"""Consume the private JS media acceptance; do not duplicate signal algorithms."""

import hashlib
from pathlib import Path
import shutil

from media_private_state import private_json
from media_file_observation import path_identity, path_metadata, regular_file_observation
from media_module_closure import javascript_closure


def bound_identity(file):
    file = Path(file)
    if not file.is_absolute() or file.resolve(strict=True) != file:
        raise ValueError('Canonical acceptance file is required')
    identity = list(path_identity(file))
    if identity[7] is None or identity[4] < 1:
        raise ValueError('Complete regular-file acceptance identity is required')
    return identity, generation_binding(file, identity)


def generation_binding(file, identity):
    return {'file': str(file), 'identity': {
        'stamp': ':'.join(str(identity[index]) for index in (0, 1, 4, 5, 6)),
        'bytes': identity[4], 'sha256': identity[7]}}


def file_binding(file):
    return bound_identity(file)[1]


def read_binding(binding):
    if not isinstance(binding, dict) or set(binding) != {'file', 'identity'}:
        raise ValueError('Exact private acceptance binding is required')
    if file_binding(binding['file']) != binding:
        raise ValueError('Acceptance file generation changed')
    value = private_json(binding['file'])
    if file_binding(binding['file']) != binding:
        raise ValueError('Acceptance file changed while being read')
    return value


def producer_inventory(owner):
    allowed_parents = {owner}
    if owner.parent.name == 'mediaPipelineHelper' and owner.parents[1].name in {'src', 'private'}:
        shared = owner.parents[2] / 'src' / 'gpuNormalizeAudio' / 'lib'
        if shared.is_dir():
            allowed_parents.add(shared)
    inventory = {}
    for parent in allowed_parents:
        if parent.resolve(strict=True) != parent:
            raise ValueError('Foreign finish producer directory')
        for file in parent.glob('*.js'):
            if file.name in inventory:
                raise ValueError('Ambiguous finish producer module')
            inventory[file.name] = file
    return inventory


FINISH_WORKER = 'pipelineFinishWorker.js'


def _producer_record(value):
    if (value.get('schema') != 'media-finish-integrity.v1' or value.get('status') != 'pass'
            or value.get('scope') != 'admitted-original-intended-transformations' or value.get('errors') != []):
        raise ValueError('Complete admitted-original finish acceptance is required')
    producer = value.get('producer')
    if not isinstance(producer, dict):
        raise ValueError('Foreign or missing complete-finish producer')
    roots, modules = producer.get('roots'), producer.get('modules', [])
    if (not isinstance(roots, list) or len(roots) != 1 or not isinstance(roots[0], str)
            or not isinstance(modules, list) or not 1 <= len(modules) <= 4096):
        raise ValueError('Foreign or missing complete-finish producer')
    return Path(roots[0]), modules


def require_recorded_producer(value):
    """A retained acceptance was admitted by the helper installed at finish time.

    Later deploys replace that helper, so a retained receipt binds its recorded
    producer inventory instead of today's installed bytes.
    """
    root, modules = _producer_record(value)
    lib = root.parent
    if (not root.is_absolute() or '..' in root.parts or root.name != FINISH_WORKER or lib.name != 'lib'
            or 'mediaPipelineHelper' not in (lib.parent.name, lib.parent.parent.name)):
        raise ValueError('Foreign or missing complete-finish producer')
    names = set()
    for entry in modules:
        if (not isinstance(entry, list) or len(entry) != 2 or not isinstance(entry[0], str)
                or not isinstance(entry[1], dict) or type(entry[1].get('bytes')) is not int
                or not 0 < entry[1]['bytes'] <= 1024 * 1024
                or not isinstance(entry[1].get('sha256'), str) or len(entry[1]['sha256']) != 64):
            raise ValueError('Incomplete finish producer inventory')
        file = Path(entry[0])
        if file.name in names or not file.is_absolute() or '..' in file.parts:
            raise ValueError('Incomplete finish producer inventory')
        names.add(file.name)
    if FINISH_WORKER not in names:
        raise ValueError('Incomplete finish producer closure')


def require_producer(value):
    root, modules = _producer_record(value)
    owner = Path(__file__).resolve().parents[2] / 'lib'
    worker = FINISH_WORKER
    if root != owner / worker:
        raise ValueError('Foreign or missing complete-finish producer')
    inventory = producer_inventory(owner)
    found = {}
    for entry in modules:
        if (not isinstance(entry, list) or len(entry) != 2 or not isinstance(entry[0], str)
                or not isinstance(entry[1], dict) or Path(entry[0]).name in found):
            raise ValueError('Incomplete finish producer inventory')
        file, identity = entry
        name = Path(file).name
        if name not in inventory or file != str(inventory[name]):
            raise ValueError('Foreign finish producer module')
        found[name] = identity

    def verified_source(name):
        if name not in found:
            raise ValueError('Incomplete finish producer closure')
        # Inspect the same bytes we hash. Identical plugin re-extraction is valid.
        path = inventory[name]
        metadata = path_metadata(path)
        if not 0 < metadata[4] <= 1024 * 1024:
            raise ValueError('Invalid finish producer module size')
        with regular_file_observation(path, metadata) as chunks:
            source = b''.join(chunks)
        if len(source) != found[name].get('bytes') or hashlib.sha256(source).hexdigest() != found[name].get('sha256'):
            raise ValueError('Finish producer generation changed')
        return source.decode('utf-8')

    if javascript_closure(worker, inventory.keys(), verified_source) != found.keys():
        raise ValueError('Incomplete finish producer closure')


def admitted_generations(inputs, scope):
    if not isinstance(inputs, list) or not 1 <= len(inputs) <= 4096:
        raise ValueError('Complete admitted input generations are required')
    found = {}
    for entry in inputs:
        if not isinstance(entry, dict) or not isinstance(entry.get('file'), str) or entry['file'] in found:
            raise ValueError('Admitted input generation changed')
        identity, actual = bound_identity(entry['file'])
        if actual != entry:
            raise ValueError('Admitted input generation changed')
        found[entry['file']] = identity
    if any(scope[key] not in found for key in ('original', 'candidate')):
        raise ValueError('Incomplete admitted media role coverage')
    return found


def require_finish_record(value, scope, producer=require_producer):
    """Check the durable receipt even when the disposable worker inputs are gone."""
    producer(value)
    request = value.get('request', {})
    roles = {'originalFile': scope['original'], 'candidateFile': scope['candidate'],
             'stagingRoot': scope['stagingRoot'], 'completedRoot': scope['completedRoot'],
             'stateRoot': scope['stateRoot'], 'libraryId': scope['library'],
             'ffmpegPath': scope['ffmpeg'], 'ffprobePath': scope['ffprobe']}
    if any(request.get(key) != field for key, field in roles.items()):
        raise ValueError('Complete admitted-original finish acceptance is required')
    coverage = value.get('coverage', {})
    videos = coverage.get('videos', [])
    if (scope['original'] == scope['candidate'] or coverage.get('status') != 'pass'
            or any(coverage.get(key, {}).get('metadata', {}).get('status') != 'pass'
                   for key in ('preparation', 'audio'))
            or not isinstance(videos, list) or not 1 <= len(videos) <= 2
            or not isinstance(request.get('videos'), list) or len(videos) != len(request['videos'])
            or any(video.get('status') != 'pass' for video in videos)):
        raise ValueError('Complete admitted-original finish acceptance is required')
    inputs = value.get('inputs')
    if not isinstance(inputs, list) or not 1 <= len(inputs) <= 4096:
        raise ValueError('Complete admitted input generations are required')
    stages = [('preparation', request.get('preparation')), ('audio', request.get('audioIntent'))]
    stages.extend(('video', binding) for binding in request['videos'])
    for role, binding in stages:
        if not isinstance(binding, dict) or binding not in inputs:
            raise ValueError(f'Missing admitted {role} evidence generation')
    return request, inputs, coverage


def require_retained_finish(admitted):
    scope = admitted['scope']
    _, inputs, _ = require_finish_record(admitted['evidence'], scope, require_recorded_producer)
    if not isinstance(admitted.get('processingAudit'), dict):
        raise ValueError('Retained finish lacks its original processing context')
    for role in ('original', 'candidate'):
        entries = [item for item in inputs if item['file'] == scope[role]]
        if entries != [generation_binding(scope[role], admitted['expected'][role])]:
            raise ValueError('Retained finish differs from the admitted media generation')


def admit_finish(binding, scope):
    value = read_binding(binding)
    request, inputs, coverage = require_finish_record(value, scope)
    found = admitted_generations(inputs, scope)
    if any(request.get(key) not in found for key in ('originalFile', 'preparedFile', 'audioFile', 'candidateFile')):
        raise ValueError('Incomplete admitted media role coverage')
    require_preparation_evidence(request, inputs, coverage)
    require_audio_evidence(request, inputs)
    require_video_evidence(request, inputs)
    require_media_tools(value, scope)
    return {'schema': 'media-admitted-finish.v1', 'scope': scope, 'binding': binding,
            'evidence': value, 'expected': {key: found[scope[key]] for key in ('original', 'candidate')}}


def stage_receipt(inputs, binding, role, schema):
    if not isinstance(binding, dict) or binding not in inputs:
        raise ValueError(f'Missing admitted {role} evidence generation')
    proof = read_binding(binding)
    if (not isinstance(proof, dict) or proof.get('receiptPath') != binding['file']
            or proof.get('schema') != schema or proof.get('status') != 'pass' or proof.get('errors', []) != []):
        raise ValueError(f'Invalid admitted {role} evidence role')
    return proof


def require_audio_evidence(request, inputs):
    def receipt(binding, schema):
        return stage_receipt(inputs, binding, 'audio', schema)

    intent = receipt(request.get('audioIntent'), 'media-audio-intent.v1')
    if (intent.get('preparation') != request['preparation']
            or any(intent.get(role) not in inputs or intent[role]['file'] != request[key]
                   for role, key in (('source', 'preparedFile'), ('candidate', 'audioFile')))):
        raise ValueError('Audio evidence differs from admitted media')
    if request['preparedFile'] == request['audioFile']:
        if intent.get('handoff') is not None:
            raise ValueError('Unexpected passthrough audio evidence')
        return
    handoff = receipt(intent.get('handoff'), 'media-audio-handoff.v2')
    evidence = handoff.get('evidence')
    require_cpu_values = request.get('settings', {}).get('verifyAudioWithCpuOracle', True)
    valid_len = isinstance(evidence, list) and (len(evidence) == 2 if require_cpu_values else len(evidence) in (1, 2))
    if (handoff.get('source') != intent['source'] or handoff.get('candidate') != intent['candidate']
            or not valid_len):
        raise ValueError('Incomplete renamed audio evidence')
    clock = receipt(evidence[0], 'media-clock-verification.v3')
    values = receipt(evidence[1], 'media-audio-values.v2') if len(evidence) == 2 else None
    transport = receipt(handoff.get('transport'), 'media-audio-transport.v1')
    if (transport.get('request', {}).get('sourceFile') != request['preparedFile']
            or transport.get('output', {}).get('file') != handoff['temporary']):
        raise ValueError('Audio evidence differs from admitted transport')
    proof_targets = (clock, values.get('request', {})) if values is not None else (clock,)
    for proof in proof_targets:
        if (proof.get('sourceFile') != request['preparedFile']
                or proof.get('candidateFile') != handoff['temporary']):
            raise ValueError('Audio evidence differs from admitted rename')
    for proof in ((clock, values) if values is not None else (clock,)):
        if proof.get('inputs') != [intent['source'], transport['output']] and proof.get('inputs') != [transport['output'], intent['source']]:
            raise ValueError('Audio evidence differs from verified transport generations')
    before, after = transport['output']['identity'], intent['candidate']['identity']
    if (before['stamp'].rsplit(':', 1)[0] != after['stamp'].rsplit(':', 1)[0]
            or any(before[key] != after[key] for key in ('sha256', 'bytes'))):
        raise ValueError('Audio evidence generation changed during rename')


def require_video_evidence(request, inputs):
    source = request['audioFile']
    for binding in request['videos']:
        stage = stage_receipt(inputs, binding, 'video', 'media-video-stage.v1')
        media = stage.get('inputs')
        output = stage.get('output')
        if (stage.get('request', {}).get('sourceFile') != source or output not in inputs
                or not isinstance(media, list) or any(entry not in inputs for entry in media)
                or not {source, stage['request'].get('candidateFile')} <= {entry['file'] for entry in media}
                or output['file'] == source):
            raise ValueError('Video evidence differs from admitted stage')
        source = output['file']
    if source != request['candidateFile']:
        raise ValueError('Video evidence differs from final candidate')


def require_preparation_evidence(request, inputs, coverage):
    preparation = stage_receipt(inputs, request.get('preparation'), 'preparation', 'media-preparation-intent.v1')
    clock = stage_receipt(inputs, preparation.get('evidence'), 'preparation', 'media-clock-verification.v3')
    media = preparation.get('inputs')
    if (preparation.get('originalId') != request['originalFile'] or preparation.get('preparedId') != request['preparedFile']
            or clock.get('sourceFile') != request['originalFile'] or clock.get('candidateFile') != request['preparedFile']
            or not isinstance(media, list) or clock.get('inputs') != media or any(entry not in inputs for entry in media)
            or {entry['file'] for entry in media} != {request['originalFile'], request['preparedFile']}):
        raise ValueError('Preparation evidence differs from admitted media')
    source_input = preparation.get('sourceInput')
    if (not isinstance(source_input, dict) or source_input.get('file') != preparation.get('mapping', {}).get('sourceId')
            or source_input not in inputs):
        raise ValueError('Incomplete admitted preparation source generation')
    subtitles = preparation.get('actual', {}).get('subtitles')
    if (not isinstance(subtitles, list) or len(subtitles) > 256
            or coverage['preparation'].get('extractions') != [dict(record, status='pass') for record in subtitles]
            or any({'file': record['file'], 'identity': record['identity']} not in inputs for record in subtitles)):
        raise ValueError('Incomplete admitted subtitle extraction coverage')


def require_media_tools(value, scope):
    for name in ('decoder', 'prober'):
        tool = value.get(name, {})
        expected = scope['ffmpeg' if name == 'decoder' else 'ffprobe']
        executable = shutil.which(expected)
        if not executable or str(Path(executable).resolve(strict=True)) != tool.get('executable'):
            raise ValueError('Admitted media tool changed')
        for item in (tool, *([tool['native']] if tool.get('native') else [])):
            actual = file_binding(item['executable'])['identity']
            if any(actual[key] != item.get(key) for key in ('sha256', 'bytes')):
                raise ValueError('Admitted media tool bytes changed')
