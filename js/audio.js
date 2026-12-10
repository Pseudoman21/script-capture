import { state, bus } from './store.js';

// Mic → gain → limiter → MediaStreamDestination. The recorder records the
// destination's track instead of the raw mic so the "Recording volume" slider
// can boost quiet mics; the limiter keeps a boosted signal from clipping.
// If Web Audio is unavailable or won't start, callers get the raw mic back.

let ctx = null, source = null, gain = null, dest = null, sourceTrack = null;

// At 100% the raw mic is recorded and Web Audio is never started: that is the
// path known to work everywhere. On iPhone/iPad (Safari and Chrome are both
// WebKit there), recording a boosted track has been seen to stop the video
// after ~30s while audio carries on — see the hint shown under the slider.
export const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const boostSupported = !!(window.AudioContext || window.webkitAudioContext);

const level = () => Math.max(0, Number(state.micGain) || 1);
const boosting = () => Math.abs(level() - 1) > 0.01;

function ensureContext() {
  if (ctx) return ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  try { ctx = new AC(); } catch (e) { ctx = null; }
  return ctx;
}

// Call synchronously inside a user gesture (the record click): iOS Safari and
// Chrome only let an AudioContext start running from one.
// Resolves once it is running, or after a short timeout (then we use the raw mic).
export function unlockAudio() {
  if (!boosting() && !ctx) return Promise.resolve();
  const c = ensureContext();
  if (!c || c.state === 'running') return Promise.resolve();
  const resumed = c.resume().catch(() => {});
  return Promise.race([resumed, new Promise(r => setTimeout(r, 600))]);
}

// Returns the audio track to record: boosted when possible, raw otherwise.
export function processedAudioTrack(stream) {
  const mic = stream.getAudioTracks()[0];
  if (!mic) return null;
  if (!boosting()) return mic;
  const c = ensureContext();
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
