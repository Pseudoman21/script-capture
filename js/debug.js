// Diagnostics, only when the page is opened with ?debug. Logs, once a second
// while recording, whether the camera is still delivering frames to the
// on-screen preview, the camera/mic track state, and the recorder's state,
// plus every relevant event. Tells apart "the camera stopped sending frames"
// from "the camera is fine but the recorded file stops".
import { bus } from './store.js';

const lines = [];
const t0 = performance.now();
const ts = () => ((performance.now() - t0) / 1000).toFixed(1).padStart(6);
let pre, tick = null, frames = 0, lastFrames = 0, recStart = 0;

function log(msg) {
  lines.push(ts() + 's  ' + msg);
  if (pre) { pre.textContent = lines.slice(-14).join('\n'); }
}

function panel() {
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:8px;right:8px;bottom:110px;z-index:75;background:rgba(0,0,0,.82);' +
    'color:#9f9;font:11px/1.35 ui-monospace,monospace;border-radius:10px;padding:8px;pointer-events:auto';
  pre = document.createElement('pre');
  pre.style.cssText = 'margin:0 0 6px;white-space:pre-wrap;max-height:30vh;overflow:auto';
  const copy = document.createElement('button');
  copy.className = 'btn';
  copy.textContent = 'Copy diagnostics';
  copy.addEventListener('click', async () => {
    const text = lines.join('\n');
    try { await navigator.clipboard.writeText(text); copy.textContent = 'Copied'; }
    catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove(); copy.textContent = 'Copied';
    }
    setTimeout(() => (copy.textContent = 'Copy diagnostics'), 1500);
  });
  box.append(pre, copy);
  document.body.appendChild(box);
}

function countPreviewFrames() {
  const v = document.getElementById('preview');
  if (!v || !v.requestVideoFrameCallback) { log('preview: requestVideoFrameCallback unsupported'); return; }
  const cb = () => { frames++; v.requestVideoFrameCallback(cb); };
  v.requestVideoFrameCallback(cb);
}

const desc = t => {
  if (!t) return 'none';
  const s = t.getSettings ? t.getSettings() : {};
  const dims = s.width ? ` ${s.width}x${s.height}@${Math.round(s.frameRate || 0)}` : '';
  const rate = s.sampleRate ? ` ${s.sampleRate}Hz` : '';
  return `${t.readyState}${t.muted ? ' MUTED' : ''}${t.enabled ? '' : ' disabled'}${dims}${rate}`;
};

function watchTrack(t, label) {
  ['mute', 'unmute', 'ended'].forEach(ev => t.addEventListener(ev, () => log(`${label} track ${ev.toUpperCase()}`)));
}

if (new URLSearchParams(location.search).has('debug')) {
  panel();
  log('ua: ' + navigator.userAgent.replace(/^Mozilla\/5\.0 /, ''));
  if (navigator.audioSession) log('audioSession: ' + navigator.audioSession.type);
  countPreviewFrames();
  document.addEventListener('visibilitychange', () => log('visibility: ' + document.visibilityState));
  addEventListener('pagehide', () => log('pagehide'));

  bus.addEventListener('camera:ready', e => {
    const s = e.detail && e.detail.stream;
    if (!s) return;
    log('camera ready  video=' + desc(s.getVideoTracks()[0]) + '  audio=' + desc(s.getAudioTracks()[0]));
    s.getVideoTracks().forEach(t => watchTrack(t, 'video'));
    s.getAudioTracks().forEach(t => watchTrack(t, 'audio'));
  });

  bus.addEventListener('recorder:created', e => {
    const { recorder, stream, options, boostedLive } = e.detail;
    recStart = performance.now();
    const q = new URLSearchParams(location.search);
    log(`REC START mime=${recorder.mimeType || options.mimeType} vbps=${options.videoBitsPerSecond || 'browser'} slice=${q.get('slice') || 'none'} liveBoost=${boostedLive}`);
    recorder.addEventListener('error', ev => log('recorder ERROR ' + (ev.error && ev.error.name)));
    let total = 0;
    recorder.addEventListener('dataavailable', ev => {
      total += ev.data.size;
      log(`data +${(ev.data.size / 1024).toFixed(0)} KB (total ${(total / 1048576).toFixed(2)} MB)`);
    });
    recorder.addEventListener('stop', () => log('recorder stop'));
    lastFrames = frames;
    clearInterval(tick);
    tick = setInterval(() => {
      const fps = frames - lastFrames; lastFrames = frames;
      const v = stream.getVideoTracks()[0], a = stream.getAudioTracks()[0];
      log(`+${Math.round((performance.now() - recStart) / 1000)}s preview ${fps}fps | rec ${recorder.state} | v ${desc(v)} | a ${desc(a)}`);
      if (recorder.state === 'inactive') clearInterval(tick);
    }, 1000);
  });

  bus.addEventListener('take:added', e => {
    const t = e.detail.take;
    const v = document.createElement('video');
    v.muted = true; v.preload = 'metadata'; v.src = t.url;
    v.onloadedmetadata = () => log(`take ${(t.size / 1048576).toFixed(1)} MB  duration=${v.duration.toFixed(1)}s  ${v.videoWidth}x${v.videoHeight}`);
    v.onerror = () => log('take: could not read metadata');
  });
  bus.addEventListener('take:changed', e => {
    const t = e.detail.take;
    log(t.boostFailed ? 'boost FAILED' : `boost done ${(t.size / 1048576).toFixed(1)} MB`);
  });
}
