import { state, bus } from './store.js';

// Mic → gain → limiter → MediaStreamDestination. The recorder records the
// destination's track instead of the raw mic so the "Recording volume" slider
// can boost quiet mics; the limiter keeps a boosted signal from clipping.
// If Web Audio is unavailable or won't start, callers get the raw mic back.

let ctx = null, source = null, gain = null, dest = null, sourceTrack = null;

// At 100% the raw mic is recorded and Web Audio is never started. WebKit
// (every iPhone/iPad browser, and desktop Safari) freezes the recorded video a
// few seconds in when given a Web Audio track, so there the mic is always
// recorded raw and boost.js raises the volume after recording instead.
export const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isWebKit = isIOS ||
  (/Safari\//.test(navigator.userAgent) && !/Chrome|Chromium|Edg|OPR|Android/.test(navigator.userAgent));
export const boostSupported = isWebKit || !!(window.AudioContext || window.webkitAudioContext);

const level = () => Math.max(0, Number(state.micGain) || 1);
const boosting = () => Math.abs(level() - 1) > 0.01;
const liveBoost = () => !isWebKit && boosting();
// The gain to apply, rounded so "100%" is exactly 1.
export const micLevel = () => Math.round(level() * 100) / 100;

// The context runs at the mic's own sample rate. A mismatch (iOS mics are
// 48kHz, contexts often default to 44.1kHz) makes the boosted audio's clock
// drift from the camera's, and iOS's MP4 writer then stops taking video.
function micRate(stream) {
  const mic = stream && stream.getAudioTracks()[0];
  const s = mic && mic.getSettings ? mic.getSettings() : {};
  return s.sampleRate || undefined;
}

function ensureContext(stream) {
  const rate = micRate(stream);
  if (ctx && rate && ctx.sampleRate !== rate) {
    try { ctx.close(); } catch (e) {}
    ctx = null; source = null; gain = null; dest = null; sourceTrack = null;
  }
  if (ctx) return ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  try { ctx = rate ? new AC({ sampleRate: rate }) : new AC(); }
  catch (e) { try { ctx = new AC(); } catch (e2) { ctx = null; } }
  return ctx;
}

// Call synchronously inside a user gesture (the record click): iOS Safari and
// Chrome only let an AudioContext start running from one.
// Resolves once it is running, or after a short timeout (then we use the raw mic).
export function unlockAudio(stream) {
  if (!liveBoost()) return Promise.resolve();
  const c = ensureContext(stream);
  if (!c || c.state === 'running') return Promise.resolve();
  const resumed = c.resume().catch(() => {});
  return Promise.race([resumed, new Promise(r => setTimeout(r, 600))]);
}

// Returns the audio track to record: boosted when possible, raw otherwise.
export function processedAudioTrack(stream) {
  const mic = stream.getAudioTracks()[0];
  if (!mic) return null;
  if (!liveBoost()) return mic;
  const c = ensureContext(stream);
  if (!c || c.state !== 'running' || !c.createMediaStreamDestination) return mic;
  try {
    if (sourceTrack !== mic) {
      if (source) source.disconnect();
      source = c.createMediaStreamSource(new MediaStream([mic]));
      sourceTrack = mic;
      if (!gain) {
        gain = c.createGain();
        const limiter = c.createDynamicsCompressor();
        limiter.threshold.value = -3;
        limiter.knee.value = 0;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.003;
        limiter.release.value = 0.25;
        dest = c.createMediaStreamDestination();
        gain.connect(limiter).connect(dest);
      }
      source.connect(gain);
    }
    gain.gain.value = level();
    return dest.stream.getAudioTracks()[0] || mic;
  } catch (e) {
    return mic;
  }
}

// Live updates while recording.
bus.addEventListener('state:changed', () => {
  if (gain && ctx) gain.gain.setTargetAtTime(level(), ctx.currentTime, 0.02);
});
