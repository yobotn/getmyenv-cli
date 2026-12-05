import { Transform, type TransformCallback } from "node:stream";
import { RUN_MASK_MIN_CHARS, isPublicEnvName } from "@getmyenv/shared";

/**
 * Hides known values in a child's output. Works on bytes, so binary output
 * passes through unchanged apart from the matches. Best effort: a value printed
 * in another form (base64, URL-encoded, split over slow writes) is not caught.
 */

export type Masked = { name: string; value: string };

/** What a hidden value turns into. */
export function maskLabel(name: string): string {
  return `[getmyenv: ${name}]`;
}

/** The values worth hiding: from getmyenv, long enough, and not meant for the browser. */
export function valuesToMask(applied: string[], env: NodeJS.ProcessEnv): Masked[] {
  const out: Masked[] = [];
  for (const name of applied) {
    const value = env[name];
    if (!value || value.length < RUN_MASK_MIN_CHARS || isPublicEnvName(name)) continue;
    out.push({ name, value });
  }
  return out;
}

type Needle = { bytes: Buffer; label: Buffer };

/** How long a held partial match waits for the rest before it is written as is. */
const IDLE_FLUSH_MS = 50;

export class MaskStream extends Transform {
  private readonly needles: Needle[];
  private pending: Buffer = Buffer.alloc(0);
  private timer: NodeJS.Timeout | null = null;

  constructor(masked: Masked[]) {
    super();
    // Longest first, so a value that contains another is hidden whole.
    this.needles = masked
      .map((m) => ({ bytes: Buffer.from(m.value, "utf8"), label: Buffer.from(maskLabel(m.name), "utf8") }))
      .filter((n) => n.bytes.length > 0)
      .sort((a, b) => b.bytes.length - a.bytes.length);
  }

  override _transform(chunk: Buffer | string, _enc: BufferEncoding, done: TransformCallback): void {
    this.clearTimer();
    const buf = Buffer.concat([this.pending, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
    this.pending = Buffer.alloc(0);
    this.emit_(buf, false);
    if (this.pending.length > 0) {
      this.timer = setTimeout(() => {
        this.timer = null;
        const rest = this.pending;
        this.pending = Buffer.alloc(0);
        if (rest.length > 0) this.push(rest);
      }, IDLE_FLUSH_MS);
      this.timer.unref?.();
    }
    done();
  }

  override _flush(done: TransformCallback): void {
    this.clearTimer();
    const rest = this.pending;
    this.pending = Buffer.alloc(0);
    if (rest.length > 0) this.emit_(rest, true);
    done();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Replace every match, then hold back a tail that could be the start of a value. */
  private emit_(buf: Buffer, final: boolean): void {
    let from = 0;
    for (;;) {
      let at = -1;
      let hit: Needle | null = null;
      for (const n of this.needles) {
        const i = buf.indexOf(n.bytes, from);
        if (i !== -1 && (at === -1 || i < at)) {
          at = i;
          hit = n;
        }
      }
      if (!hit) break;
      if (at > from) this.push(buf.subarray(from, at));
      this.push(hit.label);
      from = at + hit.bytes.length;
    }
    const tail = buf.subarray(from);
    const hold = final ? 0 : this.partialMatch(tail);
    if (tail.length - hold > 0) this.push(tail.subarray(0, tail.length - hold));
    this.pending = Buffer.from(tail.subarray(tail.length - hold));
  }

  /** Length of the longest end of `tail` that some value starts with. */
  private partialMatch(tail: Buffer): number {
    const longest = this.needles[0]?.bytes.length ?? 0;
    for (let k = Math.min(longest - 1, tail.length); k > 0; k--) {
      const end = tail.subarray(tail.length - k);
      if (this.needles.some((n) => n.bytes.length > k && n.bytes.subarray(0, k).equals(end))) return k;
    }
    return 0;
  }
}
