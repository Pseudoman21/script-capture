import { state, bus } from './store.js';
import { getStream } from './camera.js';
import { unlockAudio, processedAudioTrack, isIOS } from './audio.js';

// Order matters. Explicit AAC-in-MP4 first (plays everywhere, incl. iOS Photos
// and Android galleries). Bare 'video/mp4' is only safe where the browser's
// default audio codec is AAC (Safari) — Chrome picks Opus-in-MP4, which most
// phone players treat as silent — so it is verified separately in pickMime().
const MP4_AAC = [
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/mp4;codecs=avc1,mp4a'
];
const WEBM = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm'
];
const supported = m => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m);

function bareMp4IsAac(stream) {
  if (!supported('video/mp4')) return false;
  try {
    const actual = new MediaRecorder(stream, { mimeType: 'video/mp4' }).mimeType || '';
    return !/opus/i.test(actual);
  } catch (e) { return false; }
}

function pickMime(stream) {
  const aac = MP4_AAC.find(supported);
  if (aac) return aac;
  if (stream && bareMp4IsAac(stream)) return 'video/mp4';
  return WEBM.find(supported) || (supported('video/mp4') ? 'video/mp4' : '');
}

const staticMime = MP4_AAC.find(supported) || WEBM.find(supported) || (supported('video/mp4') ? 'video/mp4' : '');
export const formatHint = staticMime
  ? 'Saving as ' + (staticMime.startsWith('video/mp4') ? 'MP4' : 'WebM') + '. The script overlay is never part of the recording.'
  : 'This browser cannot record video (MediaRecorder unavailable). Try Chrome.';

// Bitrate follows the real capture size instead of a fixed 8 Mbps, which was
// too much for older phones at 1080p and too little at 4K. On iPhone/iPad,
// Safari's own defaults are tuned to each device's encoder, so we pass none:
// a forced 8 Mbps is the likely reason an iPhone XR stopped video at ~30s.
function recorderOptions(stream) {
  const opts = { mimeType: mime };
  if (isIOS) return opts;
  const v = stream.getVideoTracks()[0];
  const s = v && v.getSettings ? v.getSettings() : {};
  const pixels = (s.width || 1920) * (s.height || 1080);
  const fps = Math.min(s.frameRate || 30, 60);
  opts.videoBitsPerSecond = Math.round(Math.min(16e6, Math.max(1.5e6, pixels * fps * 0.08)));
  opts.audioBitsPerSecond = 128_000;
  return opts;
}

let recorder = null, mime = '', chunks = [], startedAt = 0, elapsed = 0, timerInt = null, arming = false;

export function isRecording() { return !!recorder && recorder.state !== 'inactive'; }

const fmt = ms => {
  const s = Math.floor(ms / 1000);
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
};
function tickTimer() {
  const total = elapsed + (startedAt ? Date.now() - startedAt : 0);
  bus.dispatchEvent(new CustomEvent('recording:tick', { detail: { text: fmt(total) } }));
}

export async function startRecording() {
  const stream = getStream();
  if (!stream || arming) return;
  const audioReady = unlockAudio(stream); // must start before any await, while we're still in the click
  mime = pickMime(stream);
  if (!mime) return;
  const audio = stream.getAudioTracks()[0];
  const hasMic = !!audio && audio.readyState === 'live';
  const n = state.countdown;
  if (n > 0) {
    arming = true;
    bus.dispatchEvent(new CustomEvent('recording:status', { detail: { text: 'Starting…' } }));
    await document.querySelector('countdown-overlay').run(n);
    arming = false;
  }
  await audioReady;
  chunks = [];
  const recAudio = hasMic ? processedAudioTrack(stream) : null;
  // Unboosted: record the camera stream itself, exactly as before the boost existed.
  const recStream = !recAudio || recAudio === audio ? stream
    : new MediaStream([...stream.getVideoTracks(), recAudio]);
  recorder = new MediaRecorder(recStream, recorderOptions(stream));
  // Use what the browser actually chose (it may add codecs or differ from the request).
  if (recorder.mimeType) mime = recorder.mimeType;
  recorder.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  recorder.onstop = finishRecording;
  recorder.onerror = () => stopRecording();
  const vTrack = stream.getVideoTracks()[0];
  if (vTrack) vTrack.addEventListener('ended', stopRecording, { once: true });
  // No timeslice: iOS Safari drops/desyncs audio when MP4 is emitted in
  // 1-second fragments. One blob on stop works on every platform.
  recorder.start();
  elapsed = 0; startedAt = Date.now();
  timerInt = setInterval(tickTimer, 250);
  document.body.classList.add('recording');
  document.body.classList.toggle('hide-chrome', state.hideChrome);
  bus.dispatchEvent(new CustomEvent('recording:status', { detail: { text: hasMic ? 'Recording' : 'Recording (no mic!)' } }));
  bus.dispatchEvent(new CustomEvent('recording:started'));
  if (state.autoScroll) document.querySelector('teleprompter-panel').setScrolling(true);
}

export function stopRecording() {
  if (!recorder || recorder.state === 'inactive') return;
  arming = false;
  recorder.stop();
  clearInterval(timerInt);
  startedAt = 0;
  document.querySelector('teleprompter-panel').setScrolling(false);
  document.body.classList.remove('recording', 'paused', 'hide-chrome');
  bus.dispatchEvent(new CustomEvent('recording:status', { detail: { text: 'Ready' } }));
  bus.dispatchEvent(new CustomEvent('recording:stopped'));
}

function finishRecording() {
  const blob = new Blob(chunks, { type: mime.split(';')[0] });
  chunks = [];
  if (!blob.size) return;
  const ext = mime.startsWith('video/mp4') ? 'mp4' : 'webm';
  const d = new Date();
  const p = x => String(x).padStart(2, '0');
  const take = {
    id: Date.now(),
    blob,
    url: URL.createObjectURL(blob),
    size: blob.size,
    name: `take-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.${ext}`
  };
  bus.dispatchEvent(new CustomEvent('take:added', { detail: { take } }));
}

export function togglePause() {
  if (!recorder) return;
  if (recorder.state === 'recording') {
    recorder.pause();
    elapsed += Date.now() - startedAt;
    startedAt = 0;
    document.body.classList.add('paused');
    document.body.classList.remove('hide-chrome');
    bus.dispatchEvent(new CustomEvent('recording:status', { detail: { text: 'Paused' } }));
    bus.dispatchEvent(new CustomEvent('recording:paused'));
    document.querySelector('teleprompter-panel').setScrolling(false);
  } else if (recorder.state === 'paused') {
    recorder.resume();
    startedAt = Date.now();
    document.body.classList.remove('paused');
    document.body.classList.toggle('hide-chrome', state.hideChrome);
    bus.dispatchEvent(new CustomEvent('recording:status', { detail: { text: 'Recording' } }));
    bus.dispatchEvent(new CustomEvent('recording:resumed'));
    if (state.autoScroll) document.querySelector('teleprompter-panel').setScrolling(true);
  }
}
