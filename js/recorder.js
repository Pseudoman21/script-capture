import { state, bus } from './store.js';
import { getStream } from './camera.js';
import { unlockAudio, processedAudioTrack, isWebKit, micLevel } from './audio.js';
import { boostTake, preloadBoost } from './boost.js';

// Never ask for a specific H.264 level: 'avc1.42E01E' is Baseline level 3.0,
// which tops out near standard definition. Safari honours it, so at 1080p
// the iPhone encoder falls behind and the video freezes partway through
// while audio carries on. Safari's own default ('video/mp4') is H.264 at a
// level that fits the capture size, plus AAC, so it is preferred there.
// Chrome's default audio in MP4 is Opus, which most phone players treat as
// silent, so other browsers ask for AAC explicitly (without a level).
const MP4_AAC = [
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
  if (isWebKit && stream && bareMp4IsAac(stream)) return 'video/mp4';
  const aac = MP4_AAC.find(supported);
  if (aac) return aac;
  if (stream && bareMp4IsAac(stream)) return 'video/mp4';
  return WEBM.find(supported) || (supported('video/mp4') ? 'video/mp4' : '');
}

const staticMime = MP4_AAC.find(supported) || WEBM.find(supported) || (supported('video/mp4') ? 'video/mp4' : '');
export const formatHint = staticMime
  ? 'Saving as ' + (staticMime.startsWith('video/mp4') ? 'MP4' : 'WebM') + '. The script overlay is never part of the recording.'
  : 'This browser cannot record video (MediaRecorder unavailable). Try Chrome.';

// The fixed rates the app shipped with while iPhone recording worked. Letting
// Safari pick its own rate and capping the camera at 30fps both made iPhones
// freeze the video mid-recording, so neither is done.
const recorderOptions = () => {
  const o = { mimeType: mime, videoBitsPerSecond: 8_000_000, audioBitsPerSecond: 128_000 };
  // Diagnostics only (?debug): &vbps=N overrides the video bitrate (0 = let the browser choose).
  if (DEBUG && DEBUG.has('vbps')) {
    const v = Number(DEBUG.get('vbps'));
    if (v > 0) o.videoBitsPerSecond = v; else delete o.videoBitsPerSecond;
  }
  return o;
};
// ?debug&vbps=… / &slice=… switches, for testing recorder variants on a phone.
const DEBUG = new URLSearchParams(location.search).has('debug') ? new URLSearchParams(location.search) : null;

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
  const options = recorderOptions();
  recorder = new MediaRecorder(recStream, options);
  bus.dispatchEvent(new CustomEvent('recorder:created', { detail: { recorder, stream, options, boostedLive: recStream !== stream } }));
  if (isWebKit && hasMic && micLevel() !== 1) preloadBoost();
  // Use what the browser actually chose (it may add codecs or differ from the request).
  if (recorder.mimeType) mime = recorder.mimeType;
  recorder.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  recorder.onstop = finishRecording;
  // Hand data over every second. Without a timeslice, iOS Safari stops
  // writing video ~12s in (audio carries on) — measured on an iPhone 16 Pro:
  // 80s take, 12 MB, frozen at 12s; with a 1s timeslice, 147s take, 134 MB
  // (the full 8 Mbps), video to the end. (?debug&slice=N overrides; 0 = none.)
  const slice = DEBUG && DEBUG.has('slice') ? Number(DEBUG.get('slice')) || 0 : 1000;
  if (slice > 0) recorder.start(slice); else recorder.start();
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
  // WebKit records the raw mic (a live boost freezes its video), so the boost
  // is applied to the finished file instead. The unboosted take is usable
  // right away; it is swapped for the louder one when that is ready.
  const gain = micLevel();
  if (isWebKit && gain !== 1) take.boosting = true;
  bus.dispatchEvent(new CustomEvent('take:added', { detail: { take } }));
  if (!take.boosting) return;
  boostTake(blob, take.name, gain).then(louder => {
    URL.revokeObjectURL(take.url);
    take.blob = louder;
    take.url = URL.createObjectURL(louder);
    take.size = louder.size;
  }).catch(err => {
    console.warn('Audio boost failed; keeping the original take.', err);
    take.boostFailed = true;
  }).finally(() => {
    take.boosting = false;
    bus.dispatchEvent(new CustomEvent('take:changed', { detail: { take } }));
  });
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
