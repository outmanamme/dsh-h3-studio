/**
 * h3_qa — five-check acceptance for MiniMax H3 renders.
 *
 * Pure module: no cordis and no @deepseek-ai imports, so it loads under plain
 * 'node' for offline verification. Only node:child_process and node:fs are used.
 *
 * This machine's ffmpeg (ffmpeg 9.0.2) does not return a stable exit code, so
 * every verdict below comes from parsing stderr text. Exit status is never
 * read. There is no ffprobe here either: stream facts are parsed from
 * 'ffmpeg -i'.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';

/** Local ffmpeg build; overridable with H3_FFMPEG for other machines. */
const DEFAULT_FFMPEG = 'C:\\Users\\xuping\\.dsh\\bin\\ffmpeg.exe';

/** Path separator; the module stays usable off Windows for tests. */
const SEP = process.platform === 'win32' ? '\\' : '/';

/** Assumed frame rate when the container does not declare one. */
const FALLBACK_FPS = 24;

/** Mean luma above this is a real picture; pure black lands near 16 or 0. */
const BLACK_MIN_AVG = 20;

/** Healthy luma band, reported for humans; only the 20 floor decides pass. */
const HEALTHY_YAVG = [85, 135];

/** Seam acceptance: every neighbouring pair around the cut must reach this. */
const SEAM_MIN_PSNR = 30;

/** Frames sampled on each side of a seam. */
const SEAM_WINDOW = 3;

/** Resolution floors per aspect ratio. */
const RESOLUTION_FLOOR = {
  '9:16': { width: 720, height: 1280 },
  '16:9': { width: 1280, height: 720 },
  '1:1': { width: 1024, height: 1024 },
};

/**
 * Pick the ffmpeg to run.
 * @returns absolute path when one is installed, else the bare command name.
 */
export function resolveFfmpeg() {
  const explicit = process.env.H3_FFMPEG;
  if (typeof explicit === 'string' && explicit !== '' && existsSync(explicit)) return explicit;
  if (existsSync(DEFAULT_FFMPEG)) return DEFAULT_FFMPEG;
  return 'ffmpeg';
}

/**
 * Run ffmpeg and keep the text streams.
 * @param bin - ffmpeg executable.
 * @param args - argv tail.
 * @param timeoutMs - hard cap so a broken file cannot hang the tool.
 * @returns captured stdout/stderr; exit status deliberately dropped.
 */
function runFfmpeg(bin, args, timeoutMs = 300000) {
  const result = spawnSync(bin, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    out: typeof result.stdout === 'string' ? result.stdout : '',
    err: typeof result.stderr === 'string' ? result.stderr : '',
    error: result.error ?? null,
  };
}

/**
 * Map ffmpeg's channel layout text to a channel count.
 * @param text - layout label from the Audio: line.
 * @returns channel count when recognisable, else the raw label.
 */
function normalizeChannels(text) {
  if (typeof text !== 'string') return null;
  const key = text.trim().toLowerCase();
  const known = { mono: 1, stereo: 2, quad: 4, '5.1': 6, '5.1(side)': 6, '7.1': 8 };
  if (known[key] !== undefined) return known[key];
  const numeric = Number(key);
  return Number.isFinite(numeric) && key !== '' ? numeric : key;
}

/**
 * Parse duration, frame rate, raster size and the first audio stream.
 * @param text - stderr of 'ffmpeg -i <file>'.
 * @returns container facts; null fields mean "not stated".
 */
function parseProbe(text) {
  const info = { duration: null, fps: null, width: null, height: null, hasVideo: false, audio: null };

  const duration = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  if (duration !== null) {
    info.duration = Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]);
  }

  const videoLine = /Stream #\d+:\d+[^\n]*?Video:\s*([^\n]*)/.exec(text);
  if (videoLine !== null) {
    info.hasVideo = true;
    const body = videoLine[1];
    const raster = /\b(\d{2,5})x(\d{2,5})\b/.exec(body);
    if (raster !== null) {
      info.width = Number(raster[1]);
      info.height = Number(raster[2]);
    }
    const fps = /([\d.]+)\s*fps/.exec(body);
    if (fps !== null) info.fps = Number(fps[1]);
  }

  const audioLine = /Stream #\d+:\d+[^\n]*?Audio:\s*([^\n]*)/.exec(text);
  if (audioLine !== null) {
    const body = audioLine[1];
    const codec = /^([A-Za-z0-9_]+)/.exec(body);
    const rate = /(\d+)\s*Hz/.exec(body);
    const layout = /Hz,\s*([^,]+?)\s*(?:,|$)/.exec(body);
    info.audio = {
      codec: codec !== null ? codec[1] : null,
      sampleRate: rate !== null ? Number(rate[1]) : null,
      channels: normalizeChannels(layout !== null ? layout[1] : null),
    };
  }

  return info;
}

/** Rounded value for reporting, or null. */
function round(value, digits = 2) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
}

/**
 * Extract one PNG frame.
 * @returns path when the file was written, else null.
 */
function grabFrame(bin, video, seconds, target) {
  runFfmpeg(bin, [
    '-hide_banner', '-nostdin', '-v', 'error',
    '-ss', String(Math.max(0, seconds)),
    '-i', video,
    '-frames:v', '1', '-an', '-sn', '-y', target,
  ], 120000);
  return existsSync(target) ? target : null;
}

/**
 * Peak signal-to-noise ratio between two stills.
 * @returns dB value; a bit-identical pair is reported as 99 (always passing).
 */
function psnrOf(bin, first, second) {
  const run = runFfmpeg(bin, [
    '-hide_banner', '-nostdin', '-v', 'info',
    '-i', first, '-i', second,
    '-lavfi', 'psnr', '-f', 'null', '-',
  ], 120000);
  const averaged = /average:([\d.]+|inf)/.exec(run.err + run.out);
  if (averaged === null) return null;
  return averaged[1] === 'inf' ? 99 : Number(averaged[1]);
}

/** Unique scratch directory under the system temp root. */
function makeScratch() {
  const root = process.env.TEMP || process.env.TMP || process.env.HOME || '.';
  const name = 'h3qa-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const dir = root + SEP + name;
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Check 1 — is the frame black? Mean luma of every frame must clear the floor.
 * @returns black item plus a blocking line when the picture is dead.
 */
function checkBlack(bin, video) {
  const run = runFfmpeg(bin, [
    '-hide_banner', '-nostdin', '-i', video,
    '-an', '-sn',
    '-vf', 'signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG',
    '-f', 'null', '-',
  ]);
  const samples = [];
  const pattern = /lavfi\.signalstats\.YAVG=([\d.]+)/g;
  const text = run.err + run.out;
  let match = pattern.exec(text);
  while (match !== null) {
    samples.push(Number(match[1]));
    match = pattern.exec(text);
  }
  if (samples.length === 0) {
    return {
      item: { pass: false, yavgMin: null, yavgMax: null },
      blocking: 'black: no YAVG samples parsed' + (run.error !== null ? ' (' + String(run.error.message ?? run.error) + ')' : ''),
    };
  }
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const value of samples) {
    sum += value;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const average = sum / samples.length;
  const pass = average > BLACK_MIN_AVG;
  return {
    item: { pass, yavgMin: round(min), yavgMax: round(max) },
    blocking: pass
      ? null
      : 'black: mean YAVG ' + round(average) + ' <= ' + BLACK_MIN_AVG + ' (healthy band ' + HEALTHY_YAVG[0] + '-' + HEALTHY_YAVG[1] + ')',
  };
}

/**
 * Check 2 — frame count, from the trailing 'frame=' counter.
 * @returns frames item plus a blocking line when the count is wrong.
 */
function checkFrames(bin, video, expected) {
  const run = runFfmpeg(bin, [
    '-hide_banner', '-nostdin', '-i', video,
    '-map', '0:v:0', '-f', 'null', '-',
  ]);
  const counters = [...(run.err + run.out).matchAll(/frame=\s*(\d+)/g)];
  const actual = counters.length > 0 ? Number(counters[counters.length - 1][1]) : null;
  const want = Number.isFinite(expected) ? expected : null;
  if (actual === null) {
    return {
      item: { pass: false, actual: null, expected: want },
      blocking: 'frames: no frame counter parsed' + (run.error !== null ? ' (' + String(run.error.message ?? run.error) + ')' : ''),
    };
  }
  if (want === null) {
    const pass = actual > 0;
    return {
      item: { pass, actual, expected: null },
      blocking: pass ? null : 'frames: video stream decoded 0 frames',
    };
  }
  const pass = actual === want;
  return {
    item: { pass, actual, expected: want },
    blocking: pass ? null : 'frames: actual ' + actual + ' != expected ' + want,
  };
}

/**
 * Check 3 — an audio stream exists, with codec/rate/channels filled in.
 */
function checkAudio(info) {
  if (info.audio === null) {
    return {
      item: { pass: false, codec: null, sampleRate: null, channels: null },
      blocking: 'audio: no Audio: stream found in container',
    };
  }
  return {
    item: {
      pass: true,
      codec: info.audio.codec,
      sampleRate: info.audio.sampleRate,
      channels: info.audio.channels,
    },
    blocking: null,
  };
}

/**
 * Check 4 — raster size clears the floor for the requested aspect.
 */
function checkResolution(info, aspect) {
  const required = RESOLUTION_FLOOR[aspect] ?? RESOLUTION_FLOOR['9:16'];
  if (info.width === null || info.height === null) {
    return {
      item: { pass: false, width: null, height: null, required },
      blocking: 'resolution: no Video: raster parsed' + (info.hasVideo ? '' : ' (container has no video stream)'),
    };
  }
  const pass = info.width >= required.width && info.height >= required.height;
  return {
    item: { pass, width: info.width, height: info.height, required },
    blocking: pass
      ? null
      : 'resolution: ' + info.width + 'x' + info.height + ' below ' + required.width + 'x' + required.height + ' (' + aspect + ')',
  };
}

/**
 * Check 5 — continuity across each declared seam.
 *
 * Three frames before the cut and three after are sampled, and every
 * neighbouring pair among those six is measured. A jump at the cut shows up as
 * one pair collapsing, so the weakest pair represents the seam.
 */
function checkSeam(bin, video, seams, fps) {
  const list = (Array.isArray(seams) ? seams : []).filter((value) => Number.isFinite(value) && value >= 0);
  if (list.length === 0) return { item: { skipped: true, reason: 'no seams requested' }, blocking: null };

  const step = 1 / (Number.isFinite(fps) && fps > 0 ? fps : FALLBACK_FPS);
  const scratch = makeScratch();
  const psnr = [];
  const failures = [];
  try {
    for (let index = 0; index < list.length; index += 1) {
      const cut = list[index];
      const frames = [];
      for (let offset = -SEAM_WINDOW; offset < SEAM_WINDOW; offset += 1) {
        const target = scratch + SEP + 'seam' + index + '-' + (offset + SEAM_WINDOW) + '.png';
        frames.push(grabFrame(bin, video, cut + offset * step, target));
      }
      let weakest = null;
      let measured = 0;
      for (let pair = 0; pair + 1 < frames.length; pair += 1) {
        if (frames[pair] === null || frames[pair + 1] === null) continue;
        const value = psnrOf(bin, frames[pair], frames[pair + 1]);
        if (value === null) continue;
        measured += 1;
        if (weakest === null || value < weakest) weakest = value;
      }
      if (measured === 0) {
        psnr.push(0);
        failures.push('seam: no measurable pair at ' + cut + 's (frames could not be sampled)');
        continue;
      }
      psnr.push(Math.round(weakest * 100) / 100);
      if (weakest < SEAM_MIN_PSNR) {
        failures.push('seam: weakest pair at ' + cut + 's is ' + round(weakest) + ' dB < ' + SEAM_MIN_PSNR + ' dB');
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  return {
    item: { pass: psnr.every((value) => value >= SEAM_MIN_PSNR), psnr },
    blocking: failures.length > 0 ? failures.join('; ') : null,
  };
}

/**
 * Run all five acceptance checks.
 *
 * Every one of the five keys is always present. A check that could not be
 * computed reports pass:false and pushes the reason into 'blocking', so a
 * caller can never read a missing key as "fine".
 *
 * @param input - { video, expect_frames?, aspect?, seams? }.
 * @returns { ok, items: { black, frames, audio, resolution, seam }, blocking[] }.
 */
export function qaVideo(input = {}) {
  const video = typeof input.video === 'string' ? input.video : '';
  const aspect = typeof input.aspect === 'string' && RESOLUTION_FLOOR[input.aspect] !== undefined ? input.aspect : '9:16';
  const blocking = [];

  const failAll = (reason) => ({
    ok: false,
    items: {
      black: { pass: false, yavgMin: null, yavgMax: null },
      frames: { pass: false, actual: null, expected: Number.isFinite(input.expect_frames) ? input.expect_frames : null },
      audio: { pass: false, codec: null, sampleRate: null, channels: null },
      resolution: { pass: false, width: null, height: null, required: RESOLUTION_FLOOR[aspect] },
      seam: { skipped: true, reason: 'not evaluated: ' + reason },
    },
    blocking: [reason],
  });

  if (video === '') return failAll('video: argument "video" is required');
  if (!existsSync(video)) return failAll('video: file not found: ' + video);

  const bin = resolveFfmpeg();
  const probe = runFfmpeg(bin, ['-hide_banner', '-nostdin', '-i', video]);
  const info = parseProbe(probe.err + probe.out);

  const black = checkBlack(bin, video);
  const frames = checkFrames(bin, video, input.expect_frames);
  const audio = checkAudio(info);
  const resolution = checkResolution(info, aspect);
  const seam = checkSeam(bin, video, input.seams, info.fps);

  const items = {
    black: black.item,
    frames: frames.item,
    audio: audio.item,
    resolution: resolution.item,
    seam: seam.item,
  };

  for (const part of [black, frames, audio, resolution, seam]) {
    if (part.blocking !== null) blocking.push(part.blocking);
  }

  const ok = items.black.pass && items.frames.pass && items.audio.pass && items.resolution.pass
    && (items.seam.skipped === true || items.seam.pass === true);

  return { ok, items, blocking };
}

export default { qaVideo, resolveFfmpeg };
