"""Consume the private JS media acceptance; do not duplicate signal algorithms."""

import hashlib
from pathlib import Path
import shutil

from media_private_state import private_json_observation
from media_file_observation import path_identity, path_metadata, regular_file_observation, same_generation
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


def same_binding(recorded, observed):
    """One file, one generation: equal bytes, whatever inode the work cache moved it to."""
    return (all(isinstance(item, dict) and set(item) == {'file', 'identity'} for item in (recorded, observed))
            and isinstance(recorded['file'], str) and recorded['file'] == observed['file']
            and same_generation(recorded['identity'], observed['identity']))


def bound_in(binding, bindings):
    return any(same_binding(binding, entry) for entry in bindings)


def same_bindings(recorded, observed):
    return (isinstance(recorded, list) and isinstance(observed, list) and len(recorded) == len(observed)
            and all(same_binding(left, right) for left, right in zip(recorded, observed)))


def read_binding(binding):
    if not isinstance(binding, dict) or set(binding) != {'file', 'identity'}:
        raise ValueError('Exact private acceptance binding is required')
    file = binding['file']
    if not isinstance(file, str) or not Path(file).is_absolute() or str(Path(file)) != file:
        raise ValueError('Canonical acceptance file is required')
    value, observed = private_json_observation(file)
    if not same_binding(binding, observed):
        raise ValueError('Acceptance file generation changed')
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
        # Library-relative names: lib/ nests domain folders.
        for file in sorted(parent.rglob('*.js')):
            name = file.relative_to(parent).as_posix()
            if name in inventory:
                raise ValueError('Ambiguous finish producer module')
            inventory[name] = file
    return inventory


FINISH_WORKER = 'pipelineFinishWorker.js'
# v2 finish proofs bind each hop by its own receipt; the prepared copy may already be released.
FINISH_SCHEMA = 'media-finish-integrity.v2'
# Retained continuations admitted before v2 keep their recorded v1 acceptance.
RETAINED_FINISH_SCHEMAS = ('media-finish-integrity.v1', FINISH_SCHEMA)


def _producer_record(value, schemas=(FINISH_SCHEMA,)):
    if (value.get('schema') not in schemas or value.get('status') != 'pass'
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
    root, modules = _producer_record(value, RETAINED_FINISH_SCHEMAS)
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
    names = {str(path): name for name, path in inventory.items()}
    found = {}
    for entry in modules:
        if not isinstance(entry, list) or len(entry) != 2 or not isinstance(entry[0], str) or not isinstance(entry[1], dict):
            raise ValueError('Incomplete finish producer inventory')
        file, identity = entry
        name = names.get(file)
        if name is None:
            raise ValueError('Foreign finish producer module')
        if name in found:
            raise ValueError('Incomplete finish producer inventory')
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
        if not same_binding(entry, actual):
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
        if not isinstance(binding, dict) or not bound_in(binding, inputs):
            raise ValueError(f'Missing admitted {role} evidence generation')
    return request, inputs, coverage


def require_retained_finish(admitted):
    scope = admitted['scope']
    _, inputs, _ = require_finish_record(admitted['evidence'], scope, require_recorded_producer)
    if not isinstance(admitted.get('processingAudit'), dict):
        raise ValueError('Retained finish lacks its original processing context')
    for role in ('original', 'candidate'):
        entries = [item for item in inputs if item['file'] == scope[role]]
        if len(entries) != 1 or not same_binding(generation_binding(scope[role], admitted['expected'][role]), entries[0]):
            raise ValueError('Retained finish differs from the admitted media generation')


def require_retirable_admission(admitted):
    """Post-import retirement proof for an already-published retained original.

    Active continuation still calls require_retained_finish. Retirement accepts
    integrity records written before processingAudit existed and legacy
    media-finish-sanity.v1 records whose scope and expected hashes are intact;
    live archive SHA-256 and Arr import proof still run in retained_terminal_proof.
    """
    scope = admitted['scope']
    evidence = admitted['evidence']
    if isinstance(evidence, dict) and evidence.get('schema') == 'media-finish-sanity.v1':
        request = evidence.get('request')
        roles = {'originalFile': scope['original'], 'candidateFile': scope['candidate'],
                 'stagingRoot': scope['stagingRoot'], 'completedRoot': scope['completedRoot'],
                 'stateRoot': scope['stateRoot'], 'libraryId': scope['library'],
                 'ffmpegPath': scope['ffmpeg'], 'ffprobePath': scope['ffprobe']}
        if (evidence.get('status') != 'pass' or scope['original'] == scope['candidate']
                or not isinstance(request, dict)
                or any(request.get(key) != field for key, field in roles.items())):
            raise ValueError('Complete admitted-original finish acceptance is required')
        for role in ('original', 'candidate'):
            ident = admitted.get('expected', {}).get(role)
            if (not isinstance(ident, list) or len(ident) != 8 or type(ident[4]) is not int or ident[4] <= 0
                    or not isinstance(ident[7], str) or len(ident[7]) != 64
                    or any(ch not in '0123456789abcdef' for ch in ident[7])):
                raise ValueError('Retained finish differs from the admitted media generation')
        return
    _, inputs, _ = require_finish_record(evidence, scope, require_recorded_producer)
    for role in ('original', 'candidate'):
        entries = [item for item in inputs if item['file'] == scope[role]]
        if len(entries) != 1 or not same_binding(generation_binding(scope[role], admitted['expected'][role]), entries[0]):
            raise ValueError('Retained finish differs from the admitted media generation')


def admit_finish(binding, scope):
    value = read_binding(binding)
    request, inputs, coverage = require_finish_record(value, scope)
    found = admitted_generations(inputs, scope)
    if any(request.get(key) not in found for key in ('originalFile', 'audioFile', 'candidateFile')):
        raise ValueError('Incomplete admitted media role coverage')
    hop = audio_hop_receipt(request, inputs)
    preparation = require_preparation_evidence(request, inputs, coverage, hop['inputs'])
    require_audio_evidence(request, inputs, hop['inputs'])
    require_audio_hop(request, inputs, coverage, hop)
    require_video_evidence(request, inputs)
    require_hop_chain(request, coverage, preparation)
    require_media_tools(value, scope)
    return {'schema': 'media-admitted-finish.v1', 'scope': scope, 'binding': binding,
            'evidence': value, 'expected': {key: found[scope[key]] for key in ('original', 'candidate')}}


def stage_receipt(inputs, binding, role, schema):
    if not isinstance(binding, dict) or not bound_in(binding, inputs):
        raise ValueError(f'Missing admitted {role} evidence generation')
    proof = read_binding(binding)
    if (not isinstance(proof, dict) or proof.get('receiptPath') != binding['file']
            or proof.get('schema') != schema or proof.get('status') != 'pass' or proof.get('errors', []) != []):
        raise ValueError(f'Invalid admitted {role} evidence role')
    return proof


HOP_BINDING = ('audioFile', 'audioIntent', 'ffmpegPath', 'ffprobePath', 'originalFile', 'preparation', 'preparedFile',
               'settings', 'stagingRoot')
# Receipt bindings among them, taken again by Media finish after the audio hop.
HOP_RECEIPTS = ('audioIntent', 'preparation')


def releases_prepared_copy(request):
    return request['preparedFile'] not in (request['originalFile'], request['audioFile'])


def audio_hop_receipt(request, inputs):
    """Media finish proved prepared -> audio before the video step, then released the prepared copy."""
    hop = stage_receipt(inputs, request.get('audioHop'), 'audio hop', 'media-finish-hop.v1')
    hop_request, hop_inputs = hop.get('request'), hop.get('inputs')
    if (hop.get('scope') != 'admitted-preparation-and-prepared-to-audio' or not isinstance(hop_request, dict)
            or any(not same_binding(hop_request.get(key), request.get(key)) if key in HOP_RECEIPTS
                   else hop_request.get(key) != request.get(key) for key in HOP_BINDING)
            or not isinstance(hop_inputs, list) or not 1 <= len(hop_inputs) <= 4096):
        raise ValueError('Audio hop evidence differs from admitted media')
    return hop


def require_audio_hop(request, inputs, coverage, hop):
    released = releases_prepared_copy(request)
    if any(not bound_in(entry, inputs) for entry in hop['inputs'] if not (released and entry.get('file') == request['preparedFile'])):
        raise ValueError('Audio hop evidence differs from admitted generations')
    if released and any(entry['file'] == request['preparedFile'] for entry in inputs):
        raise ValueError('Released prepared copy is still bound as finish input')
    hop_coverage = hop.get('coverage') or {}
    if hop_coverage.get('status') != 'pass' or coverage.get('audio') != hop_coverage.get('audio'):
        raise ValueError('Audio hop coverage differs from admitted finish')


def require_hop_chain(request, coverage, preparation):
    # The final receipt names, per hop, the receipt that proved it; nothing is re-read.
    expected = [
        {'from': request['originalFile'], 'to': request['preparedFile'],
         'receipts': [request['preparation'], preparation['carriers']], 'status': 'pass'},
        {'from': request['preparedFile'], 'to': request['audioFile'], 'receipts': [request['audioHop']], 'status': 'pass'},
        {'from': request['audioFile'], 'to': request['candidateFile'], 'receipts': request['videos'], 'status': 'pass'},
    ]
    if coverage.get('hops') != expected:
        raise ValueError('Incomplete admitted finish hop chain')


def require_audio_evidence(request, inputs, hop_inputs):
    def receipt(binding, schema):
        return stage_receipt(inputs, binding, 'audio', schema)

    intent = receipt(request.get('audioIntent'), 'media-audio-intent.v1')
    # The prepared source generation is bound by the audio hop receipt; the output stays a finish input.
    if (not same_binding(intent.get('preparation'), request['preparation'])
            or any(not isinstance(intent.get(role), dict) or not bound_in(intent[role], bound) or intent[role]['file'] != request[key]
                   for role, key, bound in (('source', 'preparedFile', hop_inputs), ('candidate', 'audioFile', inputs)))):
        raise ValueError('Audio evidence differs from admitted media')
    if request['preparedFile'] == request['audioFile']:
        if intent.get('handoff') is not None:
            raise ValueError('Unexpected passthrough audio evidence')
        return
    handoff = receipt(intent.get('handoff'), 'media-audio-handoff.v2')
    evidence = handoff.get('evidence')
    require_cpu_values = request.get('settings', {}).get('verifyAudioWithCpuOracle', True)
    valid_len = isinstance(evidence, list) and (len(evidence) == 2 if require_cpu_values else len(evidence) in (1, 2))
    if (not same_binding(handoff.get('source'), intent['source']) or not same_binding(handoff.get('candidate'), intent['candidate'])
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
        if (not same_bindings(proof.get('inputs'), [intent['source'], transport['output']])
                and not same_bindings(proof.get('inputs'), [transport['output'], intent['source']])):
            raise ValueError('Audio evidence differs from verified transport generations')
    if not same_generation(transport['output']['identity'], intent['candidate']['identity']):
        raise ValueError('Audio evidence generation changed during rename')


def require_video_evidence(request, inputs):
    source = request['audioFile']
    for binding in request['videos']:
        stage = stage_receipt(inputs, binding, 'video', 'media-video-stage.v1')
        media = stage.get('inputs')
        output = stage.get('output')
        if (stage.get('request', {}).get('sourceFile') != source or not bound_in(output, inputs)
                or not isinstance(media, list) or any(not bound_in(entry, inputs) for entry in media)
                or not {source, stage['request'].get('candidateFile')} <= {entry['file'] for entry in media}
                or output['file'] == source):
            raise ValueError('Video evidence differs from admitted stage')
        source = output['file']
    if source != request['candidateFile']:
        raise ValueError('Video evidence differs from final candidate')


def require_preparation_evidence(request, inputs, coverage, hop_inputs):
    preparation = stage_receipt(inputs, request.get('preparation'), 'preparation', 'media-preparation-intent.v2')
    clock = stage_receipt(inputs, preparation.get('evidence'), 'preparation', 'media-clock-verification.v3')
    media = preparation.get('inputs')
    if (preparation.get('originalId') != request['originalFile'] or preparation.get('preparedId') != request['preparedFile']
            or clock.get('sourceFile') != request['originalFile'] or clock.get('candidateFile') != request['preparedFile']
            or not same_bindings(clock.get('inputs'), media) or any(not bound_in(entry, hop_inputs) for entry in media)
            or {entry['file'] for entry in media} != {request['originalFile'], request['preparedFile']}):
        raise ValueError('Preparation evidence differs from admitted media')
    source_input = preparation.get('sourceInput')
    released_source = isinstance(source_input, dict) and releases_prepared_copy(request) \
        and source_input.get('file') == request['preparedFile']
    if (not isinstance(source_input, dict) or source_input.get('file') != preparation.get('mapping', {}).get('sourceId')
            or not bound_in(source_input, hop_inputs if released_source else inputs)):
        raise ValueError('Incomplete admitted preparation source generation')
    # Media prepare compared original -> prepared once in its own worker; finish carries that
    # receipt's coverage verbatim. Its producer is part of the admitted finish worker closure.
    carriers = stage_receipt(inputs, preparation.get('carriers'), 'preparation', 'media-preparation-carriers.v1')
    carrier_request, carrier_inputs = carriers.get('request'), carriers.get('inputs')
    if (carriers.get('scope') != 'original-to-prepared-carriers' or not isinstance(carrier_request, dict)
            or any(carrier_request.get(key) != value for key, value in (
                ('originalFile', request['originalFile']), ('preparedFile', request['preparedFile']),
                ('mapping', preparation.get('mapping')), ('actual', preparation.get('actual'))))
            or not same_binding(carrier_request.get('clock'), preparation.get('evidence'))
            or not isinstance(carrier_inputs, list) or any(not bound_in(entry, hop_inputs) for entry in carrier_inputs)
            or any(not bound_in(entry, carrier_inputs) for entry in media)):
        raise ValueError('Preparation comparison differs from admitted media')
    if not isinstance(carriers.get('coverage'), dict) or coverage.get('preparation') != carriers['coverage']:
        raise ValueError('Preparation evidence coverage differs from admitted finish')
    subtitles = preparation.get('actual', {}).get('subtitles')
    if (not isinstance(subtitles, list) or len(subtitles) > 256
            or coverage['preparation'].get('extractions') != [dict(record, status='pass') for record in subtitles]
            or any(not bound_in({'file': record['file'], 'identity': record['identity']}, inputs) for record in subtitles)):
        raise ValueError('Incomplete admitted subtitle extraction coverage')
    return preparation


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
