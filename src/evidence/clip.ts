/**
 * Re-encodes a verified clip that is over the upload limit (NM-3461, FV-18), with the host's own
 * ffmpeg when it has one. Nothing is installed. The input is a clip whose provenance verified, and
 * the output is the same frames at a lower quality and size, with no audio and no metadata. The
 * steps go further down than npi-manager's encoder, which stopped at CRF 36 and 960 px.
 */
import { execFile } from 'node:child_process';
import { access, constants, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

/** Re-encodes `clip` to at most `limitBytes`, or null when that cannot be done here. */
export type ClipShrinker = (clip: Uint8Array, limitBytes: number, signal: AbortSignal) => Promise<Uint8Array | null>;

const STEPS = [
  { width: 960, crf: 36, fps: 15 },
  { width: 720, crf: 40, fps: 12 },
  { width: 540, crf: 44, fps: 10 },
] as const;
/** The longest one encode may take. */
const STEP_MS = 120_000;
/** Where a host's package manager puts ffmpeg, for a plugin host whose PATH leaves it out. */
const USUAL = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];

async function findFfmpeg(): Promise<string | null> {
  for (const dir of [...(process.env.PATH ?? '').split(delimiter).filter(Boolean), ...USUAL]) {
    const file = join(dir, 'ffmpeg');
    try { await access(file, constants.X_OK); return file; } catch { /* not here */ }
  }
  return null;
}

const isMp4 = (bytes: Uint8Array) => bytes.length > 8 && String.fromCharCode(...bytes.subarray(4, 8)) === 'ftyp';

/** `bin` is the ffmpeg to run; by default the first one found on PATH or in the usual places. */
export function ffmpegShrinker(bin?: string): ClipShrinker {
  return async (clip, limitBytes, signal) => {
    const ffmpeg = bin ?? await findFfmpeg();
    if (!ffmpeg || signal.aborted) return null;
    const dir = await mkdtemp(join(tmpdir(), 'bb-discord-clip-'));
    try {
      const input = join(dir, 'in.mp4');
      await writeFile(input, clip, { mode: 0o600 });
      for (const [i, step] of STEPS.entries()) {
        const output = join(dir, `out-${i}.mp4`);
        const ran = await new Promise<boolean>(resolve => {
          execFile(ffmpeg, [
            '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', input,
            '-map', '0:v:0', '-map_metadata', '-1', '-an',
            '-vf', `scale=w='trunc(min(${step.width},iw)/2)*2':h=-2,format=yuv420p,fps=${step.fps}`,
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(step.crf), '-movflags', '+faststart', output,
          ], { signal, timeout: STEP_MS, maxBuffer: 1 << 20 }, error => resolve(!error));
        });
        if (signal.aborted) return null;
        if (!ran) continue;
        const out = new Uint8Array(await readFile(output));
        if (isMp4(out) && out.length <= limitBytes) return out;
      }
      return null;
    } catch {
      return null;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
