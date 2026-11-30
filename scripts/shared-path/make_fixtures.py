"""Generate numbered-frame fixtures (moving shapes only) with exactly known timestamps.

Every frame carries its source frame number as a block code plus burned-in text, and a
marker whose shape changes every 15 frames. A JSON manifest records each frame's PTS.

Variants:
  cfr30      300 frames, constant 30 fps, GOP 60
  longgop30  300 frames, constant 30 fps, one keyframe (seek lands mid-GOP)
  vfrmild    300 frames on a 30 fps grid with one skipped slot every 110 frames (avg ~29.73 fps)
  vfrfreeze  300 frames on a 30 fps grid with a 0.5 s hold after frame 120 (edited/screen-recorded clips)
  cfr50      429 frames, constant 50 fps (matches the prepared 2x four-person clip timing)
  cfr2997    300 frames, 30000/1001 fps
  tsoffset   cfr30 remuxed to MPEG-TS (stream start time is not zero)
"""
import json, sys
from fractions import Fraction
from pathlib import Path
import av, cv2, numpy as np
sys.path.insert(0, str(Path(__file__).resolve().parent))
from stampcode import draw_original, BASE_W, BASE_H

OUT = Path(sys.argv[1] if len(sys.argv) > 1 else 'E:/Pong Benchmarks/shared-path-20261130/fixtures')
OUT.mkdir(parents=True, exist_ok=True)
TB = Fraction(1, 90000)


def picture(number, total):
    frame = np.full((BASE_H, BASE_W, 3), 40, np.uint8)
    # moving bar: position encodes time so a human can see motion
    x = int((number / max(1, total - 1)) * (BASE_W - 40))
    frame[150:330, x:x + 40] = (60, 160, 220)
    # marker shape changes on known frames (every 15)
    phase = (number // 15) % 3
    centre = (BASE_W // 2, 230)
    if phase == 0:
        cv2.rectangle(frame, (centre[0] - 50, centre[1] - 50), (centre[0] + 50, centre[1] + 50), (230, 230, 60), -1)
    elif phase == 1:
        cv2.circle(frame, centre, 55, (230, 90, 90), -1)
    else:
        pts = np.array([[centre[0], centre[1] - 60], [centre[0] - 60, centre[1] + 50], [centre[0] + 60, centre[1] + 50]])
        cv2.fillPoly(frame, [pts], (90, 220, 120))
    cv2.putText(frame, f'SRC {number:04d}', (20, 120), cv2.FONT_HERSHEY_SIMPLEX, 1.4, (255, 255, 255), 3)
    draw_original(frame, number)
    return frame


def encode(name, pts_ticks, gop, container_format='mp4', rate=30):
    path = OUT / f'{name}.{"ts" if container_format == "mpegts" else "mp4"}'
    with av.open(str(path), 'w', format=container_format) as out:
        stream = out.add_stream('libx264', rate=rate)
        stream.width, stream.height, stream.pix_fmt = BASE_W, BASE_H, 'yuv420p'
        stream.time_base = TB
        stream.codec_context.time_base = TB
        stream.options = {'crf': '14', 'preset': 'veryfast', 'g': str(gop), 'keyint_min': str(gop),
                          'sc_threshold': '0', 'bf': '0'}
        total = len(pts_ticks)
        for number, ticks in enumerate(pts_ticks):
            frame = av.VideoFrame.from_ndarray(picture(number, total), format='rgb24')
            frame.pts = int(ticks)
            frame.time_base = TB
            for packet in stream.encode(frame):
                out.mux(packet)
        for packet in stream.encode():
            out.mux(packet)
    # read back the timestamps the container actually stores
    with av.open(str(path)) as probe:
        video = probe.streams.video[0]
        stored = [float(packet.pts * video.time_base) for packet in probe.demux(video) if packet.pts is not None]
        stored.sort()
        info = {'name': name, 'file': str(path), 'frames': len(stored), 'pts': stored,
                'startTime': float(video.start_time * video.time_base) if video.start_time is not None else None,
                'averageRate': float(video.average_rate) if video.average_rate else None,
                'baseRate': float(video.base_rate) if video.base_rate else None,
                'gop': gop, 'container': container_format, 'width': BASE_W, 'height': BASE_H}
    return info


def grid(count, fps_num, fps_den=1):
    return [round(i * 90000 * fps_den / fps_num) for i in range(count)]


manifest = []
manifest.append(encode('cfr30', grid(300, 30), 60))
manifest.append(encode('longgop30', grid(300, 30), 300))
mild, slot = [], 0
for i in range(300):
    if i and i % 110 == 0:
        slot += 1  # one skipped 1/30 s slot
    mild.append((i + slot) * 3000)
manifest.append(encode('vfrmild', mild, 60))
freeze = [(i * 3000) + (45000 if i > 120 else 0) for i in range(300)]
manifest.append(encode('vfrfreeze', freeze, 60))
manifest.append(encode('cfr50', grid(429, 50), 100, rate=50))
manifest.append(encode('cfr2997', grid(300, 30000, 1001), 60))
# MPEG-TS segments rarely start at zero; 10 s is the common HLS packager origin.
manifest.append(encode('tsoffset', [t + 900000 for t in grid(300, 30)], 60, container_format='mpegts'))
# HLS: the same 30 fps clip packaged by ffmpeg (segments start at the packager's default 1.4 s).
import shutil, subprocess
hls_dir = OUT / 'hls14'; hls_dir.mkdir(exist_ok=True)
for old in hls_dir.glob('*'):
    old.unlink()
subprocess.run([shutil.which('ffmpeg'), '-hide_banner', '-loglevel', 'error', '-y', '-i', str(OUT / 'cfr30.mp4'), '-c', 'copy',
                '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', str(hls_dir / 'index.m3u8')], check=True)
with av.open(str(hls_dir / 'index.m3u8')) as probe:
    video = probe.streams.video[0]
    stored = sorted(float(packet.pts * video.time_base) for packet in probe.demux(video) if packet.pts is not None)
    manifest.append({'name': 'hls14', 'file': str(hls_dir / 'index.m3u8'), 'frames': len(stored), 'pts': stored,
        'startTime': float(probe.start_time) / 1e6 if probe.start_time is not None else None,
        'averageRate': float(video.average_rate) if video.average_rate else None,
        'baseRate': float(video.base_rate) if video.base_rate else None, 'gop': 60, 'container': 'hls',
        'width': BASE_W, 'height': BASE_H})
(OUT / 'fixtures.json').write_text(json.dumps(manifest, indent=1))
for item in manifest:
    print(json.dumps({k: item[k] for k in ('name', 'frames', 'startTime', 'averageRate', 'baseRate', 'container')}))
