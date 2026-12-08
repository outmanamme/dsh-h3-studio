/**
 * dsh-h3-studio — host shell for the h3_qa acceptance tool.
 *
 * All acceptance logic lives in lib/qa.js, which imports nothing but
 * node:child_process and node:fs. This file only registers the tool with
 * cordis and forwards arguments unchanged, so the checks can be verified
 * offline with plain 'node' and no DSH restart.
 */

import { appendFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { qaVideo } from './qa.js';

/** Cordis plugin id; matches the insert row in cordis.patch.yml. */
export const name = 'h3-studio';

/** Only the tool registry is needed. */
export const inject = ['tools'];

/** Order the five items are reported in — the same order the skill lists them. */
const ITEM_ORDER = ['black', 'frames', 'audio', 'resolution', 'seam'];

/**
 * One-line-per-check summary for the transcript.
 * @param result - qaVideo output.
 * @returns text shown to the user.
 */
function renderSummary(result) {
  const lines = [(result.ok ? 'PASS' : 'FAIL') + ' — h3_qa five checks'];
  for (const key of ITEM_ORDER) {
    const item = result.items?.[key];
    if (item === undefined) {
      lines.push('  ' + key + ': MISSING');
      continue;
    }
    if (item.skipped === true) {
      lines.push('  ' + key + ': skipped (' + String(item.reason ?? '') + ')');
      continue;
    }
    const mark = item.pass === true ? 'pass' : 'FAIL';
    let detail = '';
    if (key === 'black') detail = ' YAVG ' + item.yavgMin + '..' + item.yavgMax;
    else if (key === 'frames') detail = ' ' + item.actual + ' frames (expected ' + (item.expected ?? 'any') + ')';
    else if (key === 'audio') detail = ' ' + item.codec + ' ' + item.sampleRate + 'Hz ' + item.channels + 'ch';
    else if (key === 'resolution') detail = ' ' + item.width + 'x' + item.height + ' (floor ' + item.required?.width + 'x' + item.required?.height + ')';
    else if (key === 'seam') detail = ' psnr [' + (item.psnr ?? []).join(', ') + ']';
    lines.push('  ' + key + ': ' + mark + detail);
  }
  for (const reason of result.blocking ?? []) lines.push('  blocking: ' + reason);
  lines.push('  ' + JSON.stringify(result));
  return lines.join('\n');
}

/** Tool definition handed to the cordis tool registry. */
const h3Qa = {
  name: 'h3_qa',
  description: '出片验收五项一次跑完，缺项即 fail：① 黑片（signalstats 平均 YAVG > 20）② 帧数（stderr 末尾 frame=，给了 expect_frames 就必须相等）③ 音频流（codec / sampleRate / channels）④ 分辨率（按画幅判下限）⑤ 接缝 PSNR（每个接缝前后各 3 帧，>= 30 dB）。输出 { ok, items:{black,frames,audio,resolution,seam}, blocking[] }，五个键永远都在。agent 用这一条代替手抄四条命令。',
  parameters: {
    type: 'object',
    properties: {
      video: { type: 'string', description: 'mp4 路径，必填。' },
      expect_frames: { type: 'number', description: '期望帧数（栅格公式算出的值）；给了就要求实际帧数与之相等。' },
      aspect: { type: 'string', description: '画幅，取值 "9:16"（默认，下限 720x1280）、"16:9"（下限 1280x720）、"1:1"（下限 1024x1024）。' },
      seams: { type: 'array', items: { type: 'number' }, description: '接缝时刻（秒）；不传则该项为 skipped，不算 fail。' },
    },
    required: ['video'],
    additionalProperties: false,
  },
  timeoutMs: 300000,
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        items: { type: 'object' },
        blocking: { type: 'array', items: { type: 'string' } },
      },
      required: ['ok', 'items', 'blocking'],
    },
    presentationMeta: (_args, result) => ({ ok: result.ok === true, blocked: (result.blocking ?? []).length }),
    render: (_args, result) => [{ type: 'text', text: renderSummary(result) }],
  },
  execute: (args) => qaVideo(args ?? {}),
};

// ---------------------------------------------------------------------------
// H3 downscale gate.
//
// Registered through ctx.tools.guard, which the pipeline runs after every
// pre-execute policy and before the tool body. A guard has no "allow" result,
// so no listener can turn its denial back into permission, and an agent cannot
// sidestep it by calling comfy_recipe_run directly the way it could sidestep a
// wrapper tool. Only film submissions are gated; image recipes never are.
// ---------------------------------------------------------------------------

/** The one tool that turns a recipe into a rendered film. */
const GATED_TOOL = 'comfy_recipe_run';

/** Delivery floor in megapixels; 0.9 is 720x1280 on a 9:16 frame. */
const MIN_MEGAPIXELS = 0.9;

/** Shortest accepted side when a run declares width/height instead. */
const MIN_SIDE = 720;

/** Recipe names that mark an H3 film when the bundle is not on disk. */
const VIDEO_RECIPE_RE = /^(season|h3|ep)/i;

/**
 * Recipe names that declare themselves a test tier. A test bundle is *supposed*
 * to be low resolution, so the gate must not deny it; the audit line keeps it
 * traceable, which is what a delivery attempt cannot escape.
 */
const TEST_RECIPE_RE = /(?:^|[-_])test(?:[-_]|$)|03mp|0\.3mp|lowres|preview|sketch/i;

/** Owner escape hatch for a deliberate low-resolution run. */
const ALLOW_LOWRES_ENV = 'H3_QA_ALLOW_LOWRES';

/** Denial trail: one JSON object per line, so laziness stays traceable. */
// Deliberately outside the package: a github spec rebuilds the installed tree on
// every update, so anything written beside the code is lost on upgrade.
const STATE_DIR = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'h3-studio', 'state');
const DENIAL_LOG = join(STATE_DIR, 'denials.jsonl');

/** comfy-studio bundle store: one directory per recipe kind. */
const RECIPE_ROOT = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'comfy-studio', 'recipes');

/** Bundle index freshness; a stale read costs one denial message, never a film. */
const INDEX_TTL_MS = 5000;

/**
 * Keys a run may override without rewriting the bundle. Mirrors comfy-studio's
 * own split: everything else is structural and only the stored value counts.
 */
const RUNTIME_ONLY_KEYS = new Set([
  'prompt',
  'positive',
  'positive_prompt',
  'negative',
  'negative_prompt',
  'seed',
  'noise_seed',
  'wait_seconds',
  'duration_seconds',
  'recipe',
]);

/** Last index build; bundles change only when a human saves one. */
let indexCache = { at: 0, bundles: [] };

/**
 * Every recipe bundle comfy-studio has on disk, of both kinds.
 * @returns bundle records as stored ({ id, name, kind, params, defaults }).
 */
function recipeIndex() {
  const now = Date.now();
  if (now - indexCache.at < INDEX_TTL_MS) return indexCache.bundles;
  const bundles = [];
  for (const kind of ['video', 'image']) {
    let files;
    try {
      files = readdirSync(join(RECIPE_ROOT, kind));
    } catch {
      continue; // that kind is simply absent on this machine
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(RECIPE_ROOT, kind, file), 'utf8'));
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) bundles.push(parsed);
      } catch {
        // A damaged bundle is not this gate's business; comfy reports it itself.
      }
    }
  }
  indexCache = { at: now, bundles };
  return bundles;
}

/**
 * Resolve a recipe reference the same way comfy-studio would: id, then name,
 * then label, then a unique name substring.
 * @param ref - the string handed to comfy_recipe_run.
 * @returns the stored bundle, or undefined when the reference resolves nowhere.
 */
function resolveBundle(ref) {
  const key = typeof ref === 'string' ? ref.trim().toLowerCase() : '';
  if (key === '') return undefined;
  const bundles = recipeIndex();
  const same = (value) => typeof value === 'string' && value.trim().toLowerCase() === key;
  const exact = bundles.find((b) => same(b.id)) ?? bundles.find((b) => same(b.name)) ?? bundles.find((b) => same(b.label));
  if (exact !== undefined) return exact;
  const partial = bundles.filter((b) => typeof b.name === 'string' && b.name.toLowerCase().includes(key));
  return partial.length === 1 ? partial[0] : undefined;
}

/**
 * Whether a key is a per-run override rather than a structural parameter.
 * @param key - parameter name, possibly dotted or indexed.
 * @returns true when a run may change it without saving a new bundle.
 */
function isRuntimeOnly(key) {
  const leaf = String(key).split('.').pop() ?? String(key);
  const bare = leaf.replace(/\[[^\]]*\]$/, '');
  return RUNTIME_ONLY_KEYS.has(key) || RUNTIME_ONLY_KEYS.has(leaf) || RUNTIME_ONLY_KEYS.has(bare);
}

/**
 * Read request overrides. A JSON string is accepted, mirroring the tool.
 * @param args - comfy_recipe_run arguments.
 * @returns override object; empty when nothing usable was supplied.
 */
function runtimeParams(args) {
  const raw = args?.params;
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const parsed = JSON.parse(raw);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

/**
 * The parameters the run would actually use: stored defaults, stored params,
 * then only those request keys comfy accepts as per-run overrides.
 * @param bundle - resolved bundle, or undefined when the reference is unknown.
 * @param overrides - request params.
 * @returns merged effective parameters.
 */
function effectiveParams(bundle, overrides) {
  const params = { ...(bundle?.defaults ?? {}), ...(bundle?.params ?? {}) };
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) continue;
    if (isRuntimeOnly(key) || !(key in params)) params[key] = value;
  }
  return params;
}

/**
 * Parse one numeric parameter without letting '' or true become a number.
 * @param value - raw parameter value.
 * @returns the number, or undefined when it is not numeric.
 */
function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * Resolution a run would really deliver.
 * megapixels wins; then the two-stage final resolution; then width x height.
 * @param params - effective parameters.
 * @returns { megapixels, source, shortSide } with megapixels undefined when unknown.
 */
function resolution(params) {
  const megapixels = toNumber(params?.megapixels);
  if (megapixels !== undefined) return { megapixels, source: 'megapixels', shortSide: undefined };
  const staged = toNumber(params?.final_stage_mp);
  if (staged !== undefined) return { megapixels: staged, source: 'final_stage_mp', shortSide: undefined };
  const width = toNumber(params?.width);
  const height = toNumber(params?.height);
  if (width !== undefined && height !== undefined && width > 0 && height > 0) {
    return { megapixels: (width * height) / 1e6, source: 'width*height', shortSide: Math.min(width, height) };
  }
  return { megapixels: undefined, source: 'missing', shortSide: undefined };
}

/**
 * Whether a resolved resolution clears the delivery floor.
 * @param res - output of resolution().
 * @returns true when the run may produce a delivered film.
 */
function meetsFloor(res) {
  if (res.megapixels === undefined) return false;
  if (res.megapixels < MIN_MEGAPIXELS) return false;
  if (res.shortSide !== undefined && res.shortSide < MIN_SIDE) return false;
  return true;
}

/**
 * Build the model-facing denial. Every necessary fact and every legal exit sits
 * in this text, because the caller gets nothing else to work from.
 * @param detail - recipe reference and the resolution the run would deliver.
 * @returns the denial reason.
 */
function denialText({ recipe, res }) {
  const current = res.megapixels === undefined
    ? '未声明（配方与参数里都没有 megapixels、final_stage_mp、width/height）'
    : String(Math.round(res.megapixels * 1000) / 1000) + '（来自 ' + res.source + '）';
  return [
    'H3 视频降配门禁：这次提交被挡回，没有产生任何任务。',
    '  配方：' + (recipe === '' ? '（未命名引用）' : recipe),
    '  当前 megapixels：' + current,
    '  成片下限：0.9 megapixels —— 9:16 即 720x1280（16:9 即 1280x720）',
    '',
    '两条合法出路，任选其一：',
    '  1) 换达标束：结构性参数只认束里固化的值，单次覆盖会被 comfy 判 unbound 并拒绝提交。',
    '     所以用 megapixels >= 0.9 的束重跑；没有就新建一条 ——',
    '     comfy_recipe_save({ kind: "video", params: { ...原参数, megapixels: 0.9 } })',
    '     两段式工作流也一样：lowres_scale 只是让它跑得动，成片尺寸仍由 megapixels 决定。',
    '  2) 确认只是预览：用名字带 test 的测试束（如 season-test-*），它本来就该低配，门禁放行并留痕。',
    '     注意 params.test 不是出路 —— comfy 会把它判成 unbound 参数并拒绝提交。',
    '  预检不受这道门禁限制：comfy_recipe_run({ recipe, dry_run: true }) 照常放行。',
    '  本人要跑低分辨率时设环境变量 H3_QA_ALLOW_LOWRES=1。',
    '',
    '出处：content 红线 0（成片分辨率不得低于 0.9MP / 720x1280）；pipeline 五条验收第 4 条（分辨率按画幅判下限）。',
  ].join('\n');
}

/**
 * Append one denial line. Best effort: a full disk must not weaken the gate.
 * @param entry - the audit record.
 */
function recordDenial(entry) {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    appendFileSync(DENIAL_LOG, JSON.stringify(entry) + '\n', 'utf8');
  } catch {
    // The trail is best effort; the denial itself already holds.
  }
}

/**
 * The gate itself: undefined lets the call through, a string denies it.
 * @param exec - Readonly<ToolExecution>: name, arguments, agent, callId, signal.
 * @returns denial reason, or undefined to leave the call allowed.
 */
export function h3DownscaleGate(exec) {
  // comfy_run submits a hand-written node graph, so the bundle's megapixels
  // cannot be read without parsing the graph. That path is not blocked — doing
  // so would misfire on image graphs — but every use is recorded, so a film
  // produced by bypassing recipes still leaves a trail.
  if (exec?.name === 'comfy_run') {
    recordDenial({
      ts: new Date().toISOString(),
      tool: 'comfy_run',
      recipe: null,
      megapixels: null,
      reason: 'bypass-path observed (comfy_run submits a node graph; not gated)',
      agent: exec?.agent?.id ?? null,
      kind: 'comfy-run',
    });
    return undefined;
  }
  if (exec?.name !== GATED_TOOL) return undefined;
  try {
    const args = exec.arguments ?? {};
    const raw = args.recipe;
    let bundle;
    let recipe = '';
    if (typeof raw === 'string' && raw.trim().startsWith('{')) {
      // The panel hands the bundle over as JSON text; judge the bundle itself.
      try {
        const parsed = JSON.parse(raw);
        bundle = parsed !== null && typeof parsed === 'object' ? parsed : undefined;
        recipe = String(bundle?.name ?? bundle?.label ?? bundle?.id ?? '');
      } catch {
        recipe = raw.trim();
      }
    } else if (raw !== null && typeof raw === 'object') {
      bundle = raw;
      recipe = String(raw?.name ?? raw?.label ?? raw?.id ?? '');
    } else if (typeof raw === 'string') {
      recipe = raw.trim();
      bundle = resolveBundle(recipe);
    }

    // An image recipe is out of scope; this gate protects films only.
    if (bundle?.kind === 'image') return undefined;

    const overrides = runtimeParams(args);
    const params = effectiveParams(bundle, overrides);

    const isFilm = bundle?.kind === 'video' || VIDEO_RECIPE_RE.test(recipe) || params.duration_seconds !== undefined;
    if (!isFilm) return undefined;

    // Not a production submission: a dry run renders nothing.
    if (overrides.dry_run === true || params.dry_run === true || args.dry_run === true) return undefined;
    // A bundle whose name declares a test tier is not a delivery attempt.
    // `params.test` is deliberately NOT accepted: comfy reports it as unbound
    // and rejects the run, so offering it as an exit would be a dead end.
    if (TEST_RECIPE_RE.test(recipe)) {
      recordDenial({
        ts: new Date().toISOString(),
        tool: GATED_TOOL,
        recipe: recipe === '' ? null : recipe,
        megapixels: params.megapixels === undefined ? null : Math.round(Number(params.megapixels) * 1000) / 1000,
        reason: 'test-tier pass',
        agent: exec?.agent?.id ?? null,
        kind: 'test-tier',
      });
      return undefined;
    }
    // Owner escape hatch, read per call so it needs no restart.
    if (process.env[ALLOW_LOWRES_ENV] === '1') return undefined;

    const res = resolution(params);
    if (meetsFloor(res)) return undefined;

    const reason = denialText({ recipe, res });
    recordDenial({
      ts: new Date().toISOString(),
      tool: GATED_TOOL,
      recipe: recipe === '' ? null : recipe,
      megapixels: res.megapixels === undefined ? null : Math.round(res.megapixels * 1000) / 1000,
      reason,
      agent: exec?.agent?.id ?? null,
    });
    return reason;
  } catch {
    // Fail closed: an unreadable submission is exactly what a lazy run looks like.
    const reason = 'H3 视频降配门禁内部错误：这次提交的分辨率没判出来，已挡回。请把 recipe 与 params 原样贴给维护者。';
    recordDenial({
      ts: new Date().toISOString(),
      tool: GATED_TOOL,
      recipe: null,
      megapixels: null,
      reason,
      agent: exec?.agent?.id ?? null,
    });
    return reason;
  }
}

/**
 * Install the tool and the gate.
 * @param ctx - scope that owns the tool registry.
 */
export function apply(ctx) {
  ctx.tools.register(h3Qa);
  if (typeof ctx.tools.guard === 'function') {
    ctx.tools.guard(h3DownscaleGate);
    return;
  }
  const warn = typeof ctx.logger?.warn === 'function' ? ctx.logger.warn.bind(ctx.logger) : console.warn;
  warn('[h3-studio] ctx.tools.guard is unavailable on this build; the H3 downscale gate is not installed');
}
