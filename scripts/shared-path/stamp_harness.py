"""Shared-path stamp harness (generated fixtures only; no face models are loaded).

Runs the REAL engine session path that every Pong route uses
(create_session -> source open/seek -> decode -> frame worker -> NVENC -> fragmented MP4 -> stream)
with the frame worker replaced by a stamper that writes, into each frame it processes, the
source frame number it actually read, its session tag and the worker generation.

A consumer decodes the delivered stream and checks, frame by frame:
  * timeline: the processed frame presented at output time t is the source frame that the
    original shows at (start + t);
  * ownership: the worker stamp belongs to this session and this worker generation;
  * freshness: the stamp's frame number equals the frame's own burned-in number.

Usage: stamp_harness.py --label old [--overlay <dir with candidate modules>] [--out <dir>]
"""
import argparse, copy, io, json, os, sys, threading, time
from pathlib import Path
from types import SimpleNamespace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import re

parser = argparse.ArgumentParser()
parser.add_argument('--label', required=True)
parser.add_argument('--overlay', default='')
parser.add_argument('--root', default='F:/CodexProjects/pong')
parser.add_argument('--fixtures', default='E:/Pong Benchmarks/shared-path-20261130/fixtures')
parser.add_argument('--out', default='F:/CodexProjects/pong/artifacts/shared-path-20261130')
parser.add_argument('--repeat', type=int, default=2)
parser.add_argument('--only', default='')
parser.add_argument('--save', default='', help='directory for delivered-stream captures (first attempt, regular route)')
parser.add_argument('--assert-correct', action='store_true', help='exit 1 unless every non-injected frame is correct and both injected faults are detected')
args = parser.parse_args()

HERE = Path(__file__).resolve().parent
ROOT = Path(args.root)
sys.path.insert(0, str(ROOT / 'Pong Swap'))
if args.overlay:
    sys.path.insert(0, args.overlay)
    os.environ['PONG_SWAP_HOME'] = str(ROOT / 'Pong Swap')
sys.path.insert(0, str(HERE))
os.environ['PONG_SWAP_SPOOL_DIR'] = 'E:/Pong Benchmarks/shared-path-20261130/spool'

import numpy as np, av, cv2
cv2.setNumThreads(1)
from stampcode import read_original, read_worker, draw_worker, session_tag
import pong_swap_config as cfg
CONFIG = json.loads((ROOT / 'Pong Swap/presets/current.json').read_text(encoding='utf-8-sig'))
CONFIG['runtime']['swapAudioEnabled'] = False
cfg.load_config = lambda: copy.deepcopy(CONFIG)
cfg.save_config = lambda *a, **k: (_ for _ in ()).throw(RuntimeError('fixture harness cannot write presets'))
import pong_swap_engine as pe

FIXTURES = {item['name']: item for item in json.loads((Path(args.fixtures) / 'fixtures.json').read_text())}
FILES = {name: Path(item['file']) for name, item in FIXTURES.items() if item['container'] != 'hls'}
FIXTURE_DIR = Path(args.fixtures)


class Media(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass
    def do_HEAD(self):
        self.serve(False)
    def do_GET(self):
        self.serve(True)
    def serve(self, body):
        relative = self.path.split('?')[0].strip('/')
        path = FILES.get(relative.split('.')[0])
        if path is None:
            candidate = (FIXTURE_DIR / relative).resolve()
            path = candidate if candidate.is_file() and FIXTURE_DIR.resolve() in candidate.parents else None
        if path is None:
            self.send_error(404); return
        size = path.stat().st_size; start = 0; end = size - 1
        header = self.headers.get('Range', '')
        if header:
            m = re.fullmatch(r'bytes=(\d+)-(\d*)', header)
            if not m:
                self.send_error(416); return
            start = int(m[1]); end = min(end, int(m[2])) if m[2] else end
        self.send_response(206 if header else 200)
        self.send_header('Content-Type', {'.ts': 'video/mp2t', '.m3u8': 'application/vnd.apple.mpegurl'}.get(path.suffix, 'video/mp4'))
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Content-Length', str(end - start + 1))
        if header:
            self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        self.end_headers()
        if body:
            try:
                with path.open('rb') as fh:
                    fh.seek(start); remaining = end - start + 1
                    while remaining:
                        data = fh.read(min(65536, remaining))
                        if not data:
                            break
                        self.wfile.write(data); remaining -= len(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass


SERVER = ThreadingHTTPServer(('127.0.0.1', 0), Media)
threading.Thread(target=SERVER.serve_forever, daemon=True).start()


def url(name):
    if FIXTURES[name]['container'] == 'hls':
        return f'http://127.0.0.1:{SERVER.server_port}/{name}/index.m3u8'
    suffix = '.ts' if FILES[name].suffix == '.ts' else '.mp4'
    return f'http://127.0.0.1:{SERVER.server_port}/{name}{suffix}'


class StampWorker:
    """Stands in for the 3X frame renderer. Writes what it actually processed."""
    generation = 1
    inject = {}          # session id -> {'kind': 'delay'|'foreign', ...}
    logs = {}

    def __init__(self, engine, session, candidates, evidence_type):
        self.session = session
        self.tag = session_tag(session.id)
        self.generation = StampWorker.generation
        self.responsive_adapt = False
        self.eligibility_counts = {'detectedCount': 1}
        self.previous = None
        self.log = StampWorker.logs.setdefault(session.id, [])

    def render(self, frame):
        number = read_original(frame)
        output = np.array(frame, copy=True)
        stamped, tag = number, self.tag
        fault = StampWorker.inject.get(self.session.id)
        if fault and fault['kind'] == 'delay' and self.previous is not None:
            stamped = self.previous       # a delayed result presented on a newer frame
        if fault and fault['kind'] == 'foreign':
            tag = fault['tag']            # a result that belongs to another session
        self.previous = number
        draw_worker(output, 0 if stamped is None else stamped, tag, self.generation)
        self.log.append({'frame': number, 'wall': time.time()})
        return output, 1


pe.ThreeXRenderer = StampWorker


def make_engine():
    engine = pe.PongSwapEngine()
    engine.warm = lambda *a, **k: {}
    engine.face = lambda face_id: SimpleNamespace(id=face_id, name=face_id)
    engine.embedding_for_face = lambda *a, **k: np.zeros(512, np.float32)
    engine.source_frame_for_face = lambda *a, **k: None
    engine.presentation_for_face = lambda *a, **k: None
    return engine


ROUTES = {
    # request shapes taken from index.html createForegroundSession / preparePongFaceSwapSeek and
    # the TikTok live path (externalPlaybackClock is a service-level lease, not an engine argument)
    'regular': dict(channel='pong1', navigation_class='foreground', prebuffer_seconds=.25, restoration_profile='swap-3x-512-adaptive-256'),
    'regular-seek': dict(channel='pong1', navigation_class='seek', prebuffer_seconds=1.0, restoration_profile='swap-3x-512-adaptive-256'),
    'recall': dict(channel='pong1', navigation_class='foreground', prebuffer_seconds=.25, restoration_profile='swap-3x-512-adaptive-256'),
    'recall-seek': dict(channel='pong1', navigation_class='seek', prebuffer_seconds=1.0, restoration_profile='swap-3x-512-adaptive-256'),
    'tiktok': dict(channel='pong1', navigation_class='foreground', prebuffer_seconds=.25, restoration_profile='tiktok-3x-gpen1024'),
    'tiktok-adapt': dict(channel='pong1', navigation_class='foreground', prebuffer_seconds=.25, restoration_profile='tiktok-3x-adapt'),
}
SEQUENCE = [0]


def fragments(data):
    """End offsets of each top-level mdat box (one frame per fragment)."""
    ends, offset = [], 0
    while offset + 8 <= len(data):
        size = int.from_bytes(data[offset:offset + 4], 'big'); kind = data[offset + 4:offset + 8]
        if size == 1 and offset + 16 <= len(data):
            size = int.from_bytes(data[offset + 8:offset + 16], 'big')
        if size < 8 or offset + size > len(data):
            break
        if kind == b'mdat':
            ends.append(offset + size)
        offset += size
    return ends


def play(engine, fixture, route, *, start=0.0, seconds=None, epoch='fixture', inject=None, create_only=False, cadence=1):
    info = FIXTURES[fixture]
    SEQUENCE[0] += 1
    shape = ROUTES[route]
    requested = time.perf_counter()
    session = engine.create_session(source_url=url(fixture), face_id='fixture-face', face_ids=['fixture-face'],
        start_seconds=start, prefetch=False, frame_reuse_cadence=cadence, client_epoch=epoch,
        activation_sequence=SEQUENCE[0], **shape)
    if inject:
        StampWorker.inject[session.id] = inject
    if create_only:
        return session
    chunks, done, error = [], threading.Event(), {}
    def receive():
        try:
            for chunk in engine.stream_session(session.id, activate=True, media_source=True):
                chunks.append((time.perf_counter(), chunk))
        except Exception as exc:
            error['stream'] = f'{type(exc).__name__}: {exc}'
        finally:
            done.set()
    reader = threading.Thread(target=receive, daemon=True); reader.start()
    limit = time.perf_counter() + (seconds + 20 if seconds else 60)
    want_frames = None
    while time.perf_counter() < limit and not done.is_set():
        fps = max(1., float(session.fps or 30))
        if seconds and want_frames is None and session.fps:
            want_frames = int(seconds * fps)
        # a player that consumes everything delivered: credit what has been produced
        try:
            engine.update_playback(session.id, position_seconds=max(0., session.frames / fps - .05), paused=False)
        except Exception:
            pass
        if want_frames is not None and session.frames >= want_frames + 2:
            break
        time.sleep(.02)
    result = {'fixture': fixture, 'route': route, 'start': start, 'sessionId': session.id,
              'tag': session_tag(session.id), 'generation': StampWorker.generation}
    stopped = time.perf_counter()
    try:
        engine.stop_session(session.id, deferred=False)
    except KeyError:
        pass
    if session.producer:
        session.producer.join(10)
    reader.join(10)
    result['cancelMs'] = (time.perf_counter() - stopped) * 1000
    data = b''.join(chunk for _, chunk in chunks)
    arrival, total = [], 0
    for when, chunk in chunks:
        total += len(chunk); arrival.append((total, when))
    ends = fragments(data)
    def arrived(offset):
        for cumulative, when in arrival:
            if cumulative >= offset:
                return (when - requested) * 1000
        return None
    frames = []
    if data:
        try:
            with av.open(io.BytesIO(data)) as container:
                video = container.streams.video[0]
                for index, decoded in enumerate(container.decode(video)):
                    image = decoded.to_ndarray(format='rgb24')
                    frames.append({'index': index, 't': float(decoded.pts * video.time_base) if decoded.pts is not None else None,
                                   'orig': read_original(image), 'stamp': read_worker(image),
                                   'arrivalMs': arrived(ends[index]) if index < len(ends) else None})
        except Exception as exc:
            error['decode'] = f'{type(exc).__name__}: {exc}'
    public = session.public()
    result.update(outputFps=float(session.fps or 0), sourceFps=float(getattr(session, 'source_fps', 0) or 0),
        stride=int(getattr(session, 'source_frame_stride', 1) or 1), frames=frames, error=error or None,
        state=public.get('state'), errorCode=public.get('errorCode'), timeline=public.get('timeline'),
        firstTransformedMs=((session.first_transformed_frame_at - (time.time() - (time.perf_counter() - requested))) * 1000
                            if session.first_transformed_frame_at else None))
    StampWorker.inject.pop(session.id, None)
    summary = evaluate(result, info)
    summary['_bytes'] = data
    return summary


def evaluate(result, info):
    pts = info['pts']; origin = pts[0]          # browser media time 0 = first presented frame
    start = result['start']
    out_dt = 1.0 / result['outputFps'] if result['outputFps'] else 1 / 30
    eps = .002
    rows = []
    for frame in result['frames']:
        n, stamp, t = frame['orig'], frame['stamp'], frame['t']
        row = {'index': frame['index'], 't': t, 'orig': n, 'arrivalMs': frame['arrivalMs']}
        if n is None or t is None or n >= len(pts):
            row.update(timeline=False, owned=False, fresh=False, errorMs=None)
        else:
            media = start + t                      # what the original shows at this instant
            source = pts[n] - origin
            gap = (pts[n + 1] - pts[n]) if n + 1 < len(pts) else out_dt
            err = media - source
            row['errorMs'] = round(err * 1000, 2)
            row['timeline'] = bool(-eps <= err < max(out_dt, gap) + eps)
            row['owned'] = bool(stamp and stamp['session'] == result['tag'] and stamp['generation'] == (result['generation'] & 0xF))
            row['fresh'] = bool(stamp and stamp['frame'] == n)
        row['correct'] = bool(row['timeline'] and row['owned'] and row['fresh'])
        rows.append(row)
    errors = [r['errorMs'] for r in rows if r['errorMs'] is not None]
    first_correct = next((r for r in rows if r['correct']), None)
    three = None
    for i in range(len(rows) - 2):
        if rows[i]['correct'] and rows[i + 1]['correct'] and rows[i + 2]['correct']:
            three = rows[i + 2]; break
    summary = {k: result[k] for k in ('fixture', 'route', 'start', 'outputFps', 'sourceFps', 'stride', 'state', 'errorCode', 'error', 'cancelMs', 'timeline')}
    summary.update(frames=len(rows), correct=sum(r['correct'] for r in rows),
        timelineWrong=sum(not r['timeline'] for r in rows), notOwned=sum(not r['owned'] for r in rows),
        stale=sum(not r['fresh'] for r in rows),
        firstFrameCorrect=bool(rows and rows[0]['correct']), firstFrameSource=rows[0]['orig'] if rows else None,
        firstFrameErrorMs=rows[0]['errorMs'] if rows else None,
        errorMsMin=min(errors) if errors else None, errorMsMax=max(errors) if errors else None,
        errorMsMedian=float(np.median(errors)) if errors else None,
        firstCorrectMs=first_correct['arrivalMs'] if first_correct else None,
        threeCorrectMs=three['arrivalMs'] if three else None,
        failedStart=not rows)
    summary['rows'] = rows
    return summary


def compact(summary):
    return {k: v for k, v in summary.items() if k != 'rows'}


report = {'label': args.label, 'overlay': args.overlay or None, 'engineFile': pe.__file__,
          'serviceVersionSource': None, 'runs': [], 'checks': {}}
try:
    text = (Path(pe.__file__).parent / 'pong_swap_service.py').read_text(encoding='utf-8', errors='replace')
    report['serviceVersionSource'] = re.search(r'SERVICE_VERSION\s*=\s*"([^"]+)"', text).group(1)
except Exception:
    pass
out_dir = Path(args.out); out_dir.mkdir(parents=True, exist_ok=True)


SAVED = set()
def record(kind, summary):
    data = summary.pop('_bytes', b'')
    summary = dict(summary, kind=kind)
    key = (kind, summary['fixture'])
    if args.save and data and key not in SAVED and summary['route'].startswith('regular') and not kind.startswith('inject'):
        SAVED.add(key)
        target = Path(args.save); target.mkdir(parents=True, exist_ok=True)
        name = f"{args.label}-{kind}-{summary['fixture']}-{int(round(summary['start'] * 1000))}.mp4"
        (target / name).write_bytes(data)
        summary['capture'] = name
    report['runs'].append(summary)
    print(json.dumps(compact(summary)), flush=True)
    (out_dir / f'stamp-{args.label}.json').write_text(json.dumps(report))
    return summary


selected = set(filter(None, args.only.split(',')))
def wanted(name):
    return not selected or name in selected

engine = make_engine()
try:
    for attempt in range(args.repeat):
        if wanted('open'):
            for fixture in ('cfr30', 'cfr2997', 'vfrmild', 'vfrfreeze', 'cfr50', 'longgop30', 'tsoffset', 'hls14'):
                for route in ('regular', 'tiktok', 'recall'):
                    record('open', play(engine, fixture, route, epoch=f'{args.label}-{attempt}'))
        if wanted('seek'):
            for fixture in ('cfr30', 'longgop30', 'vfrfreeze', 'vfrmild', 'cfr2997', 'cfr50', 'tsoffset', 'hls14'):
                for route in ('regular-seek', 'tiktok', 'recall-seek'):
                    record('seek-forward', play(engine, fixture, route, start=6.5, seconds=2.5, epoch=f'{args.label}-{attempt}'))
                    record('seek-backward', play(engine, fixture, route, start=2.2, seconds=2.5, epoch=f'{args.label}-{attempt}'))
        if wanted('seek'):
            for route in ('regular-seek', 'tiktok', 'recall-seek'):
                record('seek-into-hold', play(engine, 'vfrfreeze', route, start=4.3, seconds=2.0, epoch=f'{args.label}-{attempt}'))
        if wanted('loop'):
            for route in ('regular', 'tiktok', 'recall'):
                record('loop-first-pass', play(engine, 'cfr30', route, start=8.0, epoch=f'{args.label}-{attempt}'))
                record('loop-restart', play(engine, 'cfr30', route, start=0.0, seconds=1.5, epoch=f'{args.label}-{attempt}'))
        if wanted('swipe'):
            for route in ('regular', 'tiktok', 'recall'):
                epoch = f'{args.label}-swipe-{attempt}-{route}'
                first = play(engine, 'cfr30', route, epoch=epoch, create_only=True); time.sleep(.15)
                second = play(engine, 'vfrmild', route, epoch=epoch, create_only=True); time.sleep(.15)
                final = play(engine, 'cfr2997', route, seconds=2.0, epoch=epoch)
                # a late callback for the first card (stale activation) must not take the channel back
                stale = {'accepted': None}
                try:
                    engine.activate_session(first.id, client_epoch=epoch, activation_sequence=first.activation_sequence)
                    stale['accepted'] = True
                except Exception as exc:
                    stale['accepted'] = False; stale['rejection'] = type(exc).__name__
                final['abandonedStopped'] = [bool(first.stop.is_set()), bool(second.stop.is_set())]
                final['staleActivation'] = stale
                record('rapid-swipe', final)
    if wanted('inject'):
        delayed = record('inject-delayed-output', play(engine, 'cfr30', 'regular', seconds=1.5, inject={'kind': 'delay'}))
        foreign = record('inject-foreign-session', play(engine, 'cfr30', 'tiktok', seconds=1.5, inject={'kind': 'foreign', 'tag': 77}))
        report['checks']['delayedOutputDetected'] = bool(delayed['stale'] >= delayed['frames'] - 1 and delayed['frames'] > 5)
        report['checks']['foreignSessionDetected'] = bool(foreign['notOwned'] == foreign['frames'] and foreign['frames'] > 5)
    if wanted('restart'):
        for attempt in range(args.repeat):
            for route in ('regular', 'tiktok', 'recall'):
                epoch = f'{args.label}-restart-{attempt}-{route}'
                before = play(engine, 'cfr30', route, seconds=1.0, epoch=epoch)
                began = time.perf_counter()
                engine.unload(); engine.shutdown_gpu_worker()
                StampWorker.generation += 1
                engine = make_engine()
                after = play(engine, 'cfr30', route, start=1.0, seconds=2.0, epoch=epoch)
                after['restartToFirstCorrectMs'] = ((time.perf_counter() - began) * 1000 if after['firstCorrectMs'] is None
                    else after['firstCorrectMs'] + (after.get('_requestedOffsetMs') or 0))
                after['beforeGenerationFrames'] = before['frames']
                record('worker-restart', after)
finally:
    try:
        for session in list(getattr(engine, '_sessions', {}).values()):
            if not session.stop.is_set():
                engine.stop_session(session.id, deferred=False)
        engine.unload(); engine.shutdown_gpu_worker()
    except Exception as exc:
        print('cleanup', type(exc).__name__, exc)
    SERVER.shutdown(); SERVER.server_close()
    (out_dir / f'stamp-{args.label}.json').write_text(json.dumps(report))
bad = [r for r in report['runs'] if not r['kind'].startswith('inject') and (r['failedStart'] or r['correct'] != r['frames'])]
print(json.dumps({'label': args.label, 'checks': report['checks'], 'runs': len(report['runs']), 'runsWithIncorrectFrames': len(bad)}))
if args.assert_correct and (bad or not all(report['checks'].values()) or len(report['checks']) < 2):
    sys.exit(1)
