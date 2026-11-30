"""Machine-readable frame codes for the shared-path fixture (generated shapes only, no people).

Two block bands are drawn near the top of a frame:
  ORIGINAL band  (y 8..32)  : source frame number, burned into the fixture clip itself.
  WORKER band    (y 40..64) : written by the test worker for the frame it actually processed:
                              source frame number, session tag, worker generation.
Blocks are large and pure black/white so they survive H.264 and modest rescaling.
"""
import numpy as np

BASE_W, BASE_H = 640, 360
BLOCK = 20
ORIG_Y, WORK_Y = 8, 40
ORIG_BITS = 16 + 4            # frame number + checksum nibble
WORK_BITS = 16 + 8 + 4 + 2    # frame, session tag, generation, checksum (2 bits)
X0 = 8


def _bits(value, count):
    return [(value >> (count - 1 - i)) & 1 for i in range(count)]


def _value(bits):
    out = 0
    for bit in bits:
        out = (out << 1) | int(bit)
    return out


def _draw(frame, y, bits):
    h, w = frame.shape[:2]
    sx, sy = w / BASE_W, h / BASE_H
    x0, y0 = int(round(X0 * sx)), int(round(y * sy))
    bw, bh = max(2, int(round(BLOCK * sx))), max(2, int(round(24 * sy)))
    # sync border: gray strip so a missing band is distinguishable from all-zero
    frame[y0 - 2:y0 + bh + 2, x0 - 2:x0 + bw * len(bits) + 2] = 96
    for i, bit in enumerate(bits):
        frame[y0:y0 + bh, x0 + i * bw:x0 + (i + 1) * bw] = 235 if bit else 16


def _read(frame, y, count):
    h, w = frame.shape[:2]
    sx, sy = w / BASE_W, h / BASE_H
    x0, y0 = X0 * sx, y * sy
    bw, bh = BLOCK * sx, 24 * sy
    bits = []
    for i in range(count):
        cx0, cx1 = int(x0 + (i + .25) * bw), int(x0 + (i + .75) * bw)
        cy0, cy1 = int(y0 + .25 * bh), int(y0 + .75 * bh)
        patch = frame[cy0:max(cy0 + 1, cy1), cx0:max(cx0 + 1, cx1)]
        bits.append(1 if float(patch.mean()) > 125 else 0)
    return bits


def draw_original(frame, number):
    number &= 0xFFFF
    check = (number ^ (number >> 4) ^ (number >> 8) ^ (number >> 12)) & 0xF
    _draw(frame, ORIG_Y, _bits(number, 16) + _bits(check, 4))


def read_original(frame):
    bits = _read(frame, ORIG_Y, ORIG_BITS)
    number, check = _value(bits[:16]), _value(bits[16:])
    ok = check == ((number ^ (number >> 4) ^ (number >> 8) ^ (number >> 12)) & 0xF)
    return number if ok else None


def draw_worker(frame, number, session_tag, generation):
    number &= 0xFFFF; session_tag &= 0xFF; generation &= 0xF
    check = (number ^ session_tag ^ generation) & 0x3
    _draw(frame, WORK_Y, _bits(number, 16) + _bits(session_tag, 8) + _bits(generation, 4) + _bits(check, 2))


def read_worker(frame):
    bits = _read(frame, WORK_Y, WORK_BITS)
    number, tag, generation, check = _value(bits[:16]), _value(bits[16:24]), _value(bits[24:28]), _value(bits[28:])
    if check != ((number ^ tag ^ generation) & 0x3):
        return None
    return {'frame': number, 'session': tag, 'generation': generation}


def session_tag(session_id):
    """Stable 8-bit tag (never 0) for a session id string."""
    total = 0
    for ch in str(session_id):
        total = (total * 131 + ord(ch)) & 0xFFFFFFFF
    return (total % 255) + 1
