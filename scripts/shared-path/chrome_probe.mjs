// Desktop presentation probe for the shared-path fixtures (generated shapes only, no people).
// Private (incognito) headless Chrome, muted, loopback-only network. For every case it asks
// Chrome which frame is ON SCREEN in the original at player time start+t and in the processed
// stream at time t, and compares the burned-in frame numbers.
//   node chrome_probe.mjs [outJson] [hlsJsPath]
import http from 'node:http';
import {readFile, writeFile, mkdtemp, stat, rm} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {spawn} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';

const ROOT = 'E:/Pong Benchmarks/shared-path-20261130';
const ART = 'F:/CodexProjects/pong/artifacts/shared-path-20261130';
const OUT = process.argv[2] || `${ART}/chrome-presentation.json`;
const HLS_JS = process.argv[3] || `${ROOT}/vendor/hls.min.js`;
const CASES = [
  ['open', 'cfr30', 0], ['open', 'vfrmild', 0], ['open', 'vfrfreeze', 0], ['open', 'hls14', 0],
  ['seek-forward', 'cfr30', 6500], ['seek-forward', 'cfr50', 6500], ['seek-forward', 'vfrfreeze', 6500],
  ['seek-backward', 'vfrfreeze', 2200], ['seek-into-hold', 'vfrfreeze', 4300],
  ['seek-forward', 'hls14', 6500], ['seek-backward', 'hls14', 2200], ['worker-restart', 'cfr30', 1000],
];
const fixtures = Object.fromEntries(JSON.parse(await readFile(`${ROOT}/fixtures/fixtures.json`, 'utf8')).map(f => [f.name, f]));
const TYPES = {'.mp4': 'video/mp4', '.ts': 'video/mp2t', '.m3u8': 'application/vnd.apple.mpegurl', '.js': 'text/javascript', '.html': 'text/html'};
const PAGE = `<!doctype html><meta charset="utf-8"><title>shared-path probe</title><script src="/vendor/hls.min.js"></script><body></body>`;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') { res.writeHead(200, {'Content-Type': 'text/html'}); res.end(PAGE); return; }
    const file = url.pathname === '/vendor/hls.min.js' ? HLS_JS : path.join(ROOT, decodeURIComponent(url.pathname));
    if (!path.resolve(file).startsWith(path.resolve(ROOT)) && file !== HLS_JS) { res.writeHead(403); res.end(); return; }
    const info = await stat(file);
    const headers = {'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store'};
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range) {
      const start = range[1] ? Number(range[1]) : Math.max(0, info.size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
      res.writeHead(206, {...headers, 'Content-Range': `bytes ${start}-${end}/${info.size}`, 'Content-Length': end - start + 1});
      createReadStream(file, {start, end}).pipe(res);
    } else {
      res.writeHead(200, {...headers, 'Content-Length': info.size});
      createReadStream(file).pipe(res);
    }
  } catch { res.writeHead(404); res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const profile = await mkdtemp(path.join(process.env.CLAUDE_JOB_DIR ? path.join(process.env.CLAUDE_JOB_DIR, 'tmp') : os.tmpdir(), 'probe-profile-'));
const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
  '--headless=new', '--incognito', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', 'about:blank',
], {windowsHide: true, stdio: 'ignore'});
const delay = ms => new Promise(r => setTimeout(r, ms));
let ws, seq = 0; const pending = new Map();
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq, timer = setTimeout(() => { pending.delete(id); reject(Error(method + ' timeout')); }, 180000);
  pending.set(id, {resolve, reject, timer}); ws.send(JSON.stringify({id, method, params}));
});
const evaluate = async expression => {
  const r = await send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
  if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result?.value;
};

const IN_PAGE = `
window.readOriginal = (video) => {
  const c = window.__c || (window.__c = Object.assign(document.createElement('canvas'), {width: 640, height: 360}));
  const g = c.getContext('2d', {willReadFrequently: true}); g.drawImage(video, 0, 0, 640, 360);
  const d = g.getImageData(0, 0, 640, 48).data, bits = [];
  for (let i = 0; i < 20; i++) {
    let sum = 0, n = 0;
    for (let y = 14; y < 26; y++) for (let x = Math.floor(8 + (i + .25) * 20); x < Math.floor(8 + (i + .75) * 20); x++) {
      const k = (y * 640 + x) * 4; sum += (d[k] + d[k + 1] + d[k + 2]) / 3; n++;
    }
    bits.push(sum / n > 125 ? 1 : 0);
  }
  const value = b => b.reduce((a, x) => (a << 1) | x, 0), number = value(bits.slice(0, 16)), check = value(bits.slice(16));
  return check === ((number ^ (number >> 4) ^ (number >> 8) ^ (number >> 12)) & 15) ? number : null;
};
window.openVideo = async (url, mode) => {
  const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto'; v.width = 320; document.body.append(v);
  const meta = new Promise((res, rej) => { v.addEventListener('loadeddata', res, {once: true});
    v.addEventListener('error', () => rej(Error('media error: ' + (v.error && v.error.message))), {once: true}); setTimeout(() => rej(Error('load timeout ' + url)), 15000); });
  if (mode === 'hls') { const h = new Hls({enableWorker: false}); v.__hls = h; h.loadSource(url); h.attachMedia(v); }
  else if (mode === 'mse') {
    const ms = new MediaSource(); v.src = URL.createObjectURL(ms);
    await new Promise(r => ms.addEventListener('sourceopen', r, {once: true}));
    const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.640028"');
    sb.appendBuffer(await (await fetch(url)).arrayBuffer());
    await new Promise(r => sb.addEventListener('updateend', r, {once: true})); ms.endOfStream();
  } else v.src = url;
  await meta; return v;
};
window.closeVideo = v => { try { v.__hls && v.__hls.destroy(); } catch (_) {} v.removeAttribute('src'); v.load(); v.remove(); };
window.frameAt = async (v, t) => {
  if (Math.abs(v.currentTime - t) > 1e-4) {
    await new Promise((res, rej) => { const timer = setTimeout(() => rej(Error('seek timeout ' + t)), 10000);
      v.addEventListener('seeked', () => { clearTimeout(timer); res(); }, {once: true}); v.currentTime = t; });
  }
  await new Promise(res => { let done = false; const finish = () => { if (!done) { done = true; res(); } };
    v.requestVideoFrameCallback(finish); setTimeout(finish, 120); });
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  return readOriginal(v);
};
window.probe = async ({originalUrl, originalMode, processedUrl, processedMode, start, fps, frames}) => {
  const original = await openVideo(originalUrl, originalMode), processed = await openVideo(processedUrl, processedMode);
  const picks = []; for (let k = 0; k < frames - 1; k += (k < 6 ? 1 : 4)) picks.push(k);
  const rows = [];
  for (const k of picks) {
    const t = (k + 0.25) / fps;   // quarter-slot: unambiguous at halved cadence too
    if (t >= processed.duration - 0.001 || start + t >= original.duration - 0.001) break;
    const shown = await frameAt(processed, t), wanted = await frameAt(original, start + t);
    rows.push([k, wanted, shown]);
  }
  const result = {originalDuration: original.duration, processedDuration: processed.duration, originalFirstFrameAtPlayerZero: await frameAt(original, 0.5 / fps), rows};
  closeVideo(original); closeVideo(processed); return result;
};`;

const report = {tool: 'private headless Chrome (incognito, muted, loopback only)', chromeVersion: null, cases: []};
try {
  let port;
  for (let i = 0; i < 100 && !port; i++) {
    try { port = Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); } catch {}
    if (!port) await delay(100);
  }
  if (!port) throw Error('Chrome did not start');
  report.chromeVersion = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).Browser;
  const tab = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page');
  ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, {once: true}); ws.addEventListener('error', reject, {once: true}); });
  ws.addEventListener('message', event => {
    const m = JSON.parse(String(event.data)), p = pending.get(m.id); if (!p) return;
    clearTimeout(p.timer); pending.delete(m.id); m.error ? p.reject(Error(m.error.message)) : p.resolve(m.result);
  });
  await send('Page.enable'); await send('Runtime.enable');
  await send('Page.navigate', {url: base + '/'}); await delay(1200);
  await evaluate(IN_PAGE);
  report.hlsJs = await evaluate('window.Hls ? Hls.version : null');
  for (const label of ['old', 'new']) {
    const runs = JSON.parse(await readFile(`${ART}/stamp-${label}.json`, 'utf8')).runs;
    for (const [kind, fixture, startMs] of CASES) {
      const capture = `${label}-${kind}-${fixture}-${startMs}.mp4`;
      const run = runs.find(r => r.capture === capture);
      if (!run) { report.cases.push({label, kind, fixture, error: 'no capture'}); continue; }
      const f = fixtures[fixture], hls = f.container === 'hls';
      const originalUrl = hls ? `${base}/fixtures/${fixture}/index.m3u8` : `${base}/fixtures/${path.basename(f.file)}`;
      for (const processedMode of ['src', 'mse']) {
        const entry = {label, kind, fixture, start: startMs / 1000, presentation: processedMode === 'src' ? 'video src (deck style)' : 'MSE (TikTok overlay style)', outputFps: run.outputFps};
        try {
          const r = await evaluate(`probe(${JSON.stringify({originalUrl, originalMode: hls ? 'hls' : 'src', processedUrl: `${base}/captures/${capture}`, processedMode, start: startMs / 1000, fps: run.outputFps, frames: run.frames})})`);
          const valid = r.rows.filter(row => row[1] !== null && row[2] !== null), diffs = valid.map(row => row[2] - row[1]);
          Object.assign(entry, {samples: r.rows.length, unreadable: r.rows.length - valid.length, sameFrame: diffs.filter(d => d === 0).length,
            firstSampleFrameDiff: diffs.length ? diffs[0] : null, minFrameDiff: diffs.length ? Math.min(...diffs) : null, maxFrameDiff: diffs.length ? Math.max(...diffs) : null,
            originalFirstFrameAtPlayerZero: r.originalFirstFrameAtPlayerZero, originalDuration: r.originalDuration, processedDuration: r.processedDuration});
        } catch (error) { entry.error = String(error.message || error).slice(0, 200); }
        report.cases.push(entry);
        console.log([label, kind, fixture, processedMode, entry.error || `${entry.sameFrame}/${entry.samples} same frame, diff ${entry.minFrameDiff}..${entry.maxFrameDiff}, first ${entry.firstSampleFrameDiff}`].join(' | '));
      }
    }
  }
} finally {
  await writeFile(OUT, JSON.stringify(report, null, 1));
  try { ws && ws.close(); } catch {}
  chrome.kill(); server.close();
  await delay(500); await rm(profile, {recursive: true, force: true}).catch(() => {});
}
