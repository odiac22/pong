"""Print the desktop presentation probe as old-vs-new rows. Usage: summarize_chrome.py <chrome-presentation.json>"""
import json, sys
from collections import OrderedDict

report = json.load(open(sys.argv[1], encoding='utf-8'))
print(f"{report['tool']} | {report.get('chromeVersion')} | hls.js {report.get('hlsJs')}")
rows = OrderedDict()
for case in report['cases']:
    mode = 'src' if case.get('presentation', '').startswith('video src') else 'mse'
    rows.setdefault((case['kind'], case['fixture'], mode), {})[case['label']] = case


def cell(case):
    if case is None:
        return '-'
    if case.get('error'):
        return 'ERR ' + case['error'][:40]
    return f"{case['sameFrame']}/{case['samples']} same, frames off {case['minFrameDiff']}..{case['maxFrameDiff']}, first {case['firstSampleFrameDiff']}"


print(f"{'action':15s} {'fixture':10s} {'how':4s} {'OLD':46s} NEW")
for (kind, fixture, mode), pair in rows.items():
    print(f"{kind:15s} {fixture:10s} {mode:4s} {cell(pair.get('old')):46s} {cell(pair.get('new'))}")
totals = {}
for case in report['cases']:
    if not case.get('error'):
        t = totals.setdefault(case['label'], [0, 0, 0])
        t[0] += case['samples']; t[1] += case['sameFrame']; t[2] += 1
print('totals (label: samples, same-frame, cases):', totals)
hls = [c for c in report['cases'] if c['fixture'] == 'hls14' and not c.get('error')]
if hls:
    print('hls14 original: frame shown at player time ~0 =', sorted({c['originalFirstFrameAtPlayerZero'] for c in hls}), '(stored timestamps start at 1.4 s)')
