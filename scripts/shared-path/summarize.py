"""Summarise stamp-<label>.json files. Usage: summarize.py <dir> <label> [<label2> ...] [--by fixture|route]"""
import json, sys, statistics as st
from collections import defaultdict
from pathlib import Path

args = [a for a in sys.argv[1:] if not a.startswith('--')]
by_route = '--by-route' in sys.argv
folder, labels = Path(args[0]), args[1:]
for label in labels:
    report = json.loads((folder / f'stamp-{label}.json').read_text())
    print(f'=== {label}: engine={report.get("engineFile")} serviceVersionSource={report.get("serviceVersionSource")} checks={report.get("checks")}')
    groups = defaultdict(list)
    for run in report['runs']:
        route = run['route'].replace('-seek', '').replace('-adapt', '')
        key = (run['kind'], route) if by_route else (run['kind'], run['fixture'])
        groups[key].append(run)
    print(f'{"kind":22s} {"fixture/route":12s} {"n":>3s} {"fail":>4s} {"frames":>6s} {"correct":>7s} {"tlWrong":>7s} {"stale":>5s} {"notOwn":>6s} {"firstErrMs":>16s} {"errMs min..max":>20s} {"firstOk p50":>11s} {"3ok p50":>8s}')
    for (kind, name), runs in sorted(groups.items()):
        frames = sum(r['frames'] for r in runs)
        first = [r['firstFrameErrorMs'] for r in runs if r['firstFrameErrorMs'] is not None]
        lo = [r['errorMsMin'] for r in runs if r['errorMsMin'] is not None]
        hi = [r['errorMsMax'] for r in runs if r['errorMsMax'] is not None]
        fc = [r['firstCorrectMs'] for r in runs if r['firstCorrectMs'] is not None]
        tc = [r['threeCorrectMs'] for r in runs if r['threeCorrectMs'] is not None]
        fmt = lambda v: '-' if not v else f'{st.median(v):.0f}'
        print(f'{kind:22s} {name:12s} {len(runs):3d} {sum(r["failedStart"] for r in runs):4d} {frames:6d} {sum(r["correct"] for r in runs):7d} '
              f'{sum(r["timelineWrong"] for r in runs):7d} {sum(r["stale"] for r in runs):5d} {sum(r["notOwned"] for r in runs):6d} '
              f'{(f"{min(first):.0f}..{max(first):.0f}" if first else "-"):>16s} {(f"{min(lo):.0f}..{max(hi):.0f}" if lo else "-"):>20s} {fmt(fc):>11s} {fmt(tc):>8s}')
    extras = [r for r in report['runs'] if r['kind'] == 'rapid-swipe']
    if extras:
        print('rapid-swipe abandoned stopped:', [r.get('abandonedStopped') for r in extras], 'stale activation accepted:', [r.get('staleActivation', {}).get('accepted') for r in extras])
    errs = [(r['kind'], r['fixture'], r['route'], r['error'] or r['errorCode']) for r in report['runs'] if r.get('error') or r.get('errorCode')]
    if errs:
        print('errors:', errs[:8])
