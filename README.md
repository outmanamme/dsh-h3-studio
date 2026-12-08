# dsh-h3-studio

DSH host plugin for MiniMax H3 film production: one acceptance call and one downscale gate.

## Tools

### `h3_qa` — five checks in one call

Replaces five hand-copied ffmpeg commands. All five keys are always present; a missing check is a failure, not an omission.

| # | check | pass when |
|---|---|---|
| 1 | black | sampled mean YAVG > 20 (healthy band reported: 85-135) |
| 2 | frames | stderr `frame=` count equals `expect_frames` when given |
| 3 | audio | an `Audio:` stream exists |
| 4 | resolution | 9:16 >= 720x1280, 16:9 >= 1280x720, 1:1 >= 1024x1024 |
| 5 | seam | PSNR of each requested seam >= 30 dB |

```js
h3_qa({ video: "out.mp4", expect_frames: 1335, seams: [13, 27] })
// -> { ok, items: { black, frames, audio, resolution, seam }, blocking: [] }
```

### Downscale gate

A tool guard on `comfy_recipe_run`. An H3 film bundle whose **stored** `megapixels` is below 0.9 is denied. Structural parameters cannot be overridden per run, so the stored value is what the render would use.

Allowed on purpose:

| case | why |
|---|---|
| `dry_run: true` | preflight renders nothing |
| bundle name contains `test` / `03mp` | a test tier is supposed to be low; recorded as `kind: "test-tier"` |
| `H3_QA_ALLOW_LOWRES=1` | owner escape hatch |
| image bundles | this gate protects films only |
| `comfy_run` | submits a node graph; not gated, but every use is recorded as `kind: "comfy-run"` |

Denials and test-tier passes append to `state/denials.jsonl`.

## Install

```json
"dsh-h3-studio": "github:outmanamme/dsh-h3-studio#<sha>"
```

Then add `dsh-h3-studio` to `dsh.profile.bundles` and run `pnpm install` in the profile directory.

## Development

`lib/qa.js` is pure: it imports only `node:child_process` and `node:fs`, so the whole acceptance surface runs under plain `node` with no install and no restart.

```sh
node --input-type=module -e "import {qaVideo} from './lib/qa.js'; console.log(await qaVideo({video:'x.mp4'}))"
```

`lib/index.js` is the shell: it registers `h3_qa` and the guard. Change the logic in `qa.js`, verify with `node`, then push and bump the sha.

## Environment

| var | effect |
|---|---|
| `H3_FFMPEG` | ffmpeg path; defaults to the local build |
| `H3_QA_ALLOW_LOWRES=1` | let low-resolution film runs through |

## Changelog

- 2026-12-08: audit log moved outside the package; test-tier bundles pass the gate.
