// Boost a finished take's audio after recording, for browsers where boosting
// it live breaks the recording (WebKit: iPhone/iPad and desktop Safari freeze
// the video a few seconds in when the recorder gets a Web Audio track next to
// the camera). The video stream is copied untouched; only the audio is
// re-encoded, louder and through a limiter. Runs locally in ffmpeg.wasm (a
// ~32 MB download, fetched the first time a boosted take is recorded).

let ffmpegPromise = null;

function loadFFmpeg() {
  if (!ffmpegPromise) {
    ffmpegPromise = (async () => {
      const { FFmpeg } = await import('./vendor/ffmpeg/index.js');
      const ff = new FFmpeg();
      await ff.load({
        coreURL: new URL('./vendor/ffmpeg-core/ffmpeg-core.js', import.meta.url).href,
        wasmURL: new URL('./vendor/ffmpeg-core/ffmpeg-core.wasm', import.meta.url).href
      });
      return ff;
    })().catch(e => { ffmpegPromise = null; throw e; });
  }
  return ffmpegPromise;
}

// Start downloading early (when a boosted recording starts) so it's ready at stop.
export function preloadBoost() { loadFFmpeg().catch(() => {}); }

let queue = Promise.resolve();

// Resolves to the boosted Blob. Takes are processed one at a time.
export function boostTake(blob, name, gain) {
  const job = queue.then(() => run(blob, name, gain));
  queue = job.catch(() => {});
  return job;
}

async function run(blob, name, gain) {
  const ff = await loadFFmpeg();
  const ext = name.split('.').pop();
  const input = `in.${ext}`, output = `out.${ext}`;
  const audio = ext === 'webm' ? ['-c:a', 'libopus'] : ['-c:a', 'aac'];
  let mounted = false;
  let inPath = input;
  // Read the take straight from the Blob instead of copying it into ffmpeg's
  // memory: long takes would otherwise exhaust a phone's tab memory.
  try {
    await ff.createDir('/in');
    await ff.mount('WORKERFS', { files: [new File([blob], input)] }, '/in');
    mounted = true;
    inPath = `/in/${input}`;
  } catch (e) {
    await ff.writeFile(input, new Uint8Array(await blob.arrayBuffer()));
  }
  try {
    const code = await ff.exec([
      '-i', inPath, '-map', '0:v?', '-map', '0:a?', '-c:v', 'copy',
      '-af', `volume=${gain.toFixed(2)},alimiter=limit=0.89:level=0`,
      ...audio, '-b:a', '128k', output
    ]);
    if (code !== 0) throw new Error('ffmpeg exited with ' + code);
    const data = await ff.readFile(output);
    return new Blob([data.buffer], { type: blob.type });
  } finally {
    await ff.deleteFile(output).catch(() => {});
    if (mounted) { await ff.unmount('/in').catch(() => {}); await ff.deleteDir('/in').catch(() => {}); }
    else await ff.deleteFile(input).catch(() => {});
  }
}
