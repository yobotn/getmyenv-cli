/**
 * Text from the server, or from a file that came with the folder, is printed
 * without control characters: an escape sequence in a project name could
 * clear the screen, move the cursor or rewrite an earlier line, and a
 * right-to-left override could make a name read as something else.
 */
const LINE_CONTROL = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;
const TEXT_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

/** One line: every control character dropped, line breaks too. */
export function plainLine(s: string): string {
  return s.replace(LINE_CONTROL, "");
}

/** Text that may span lines: line breaks and tabs kept, other control characters dropped. */
export function plainText(s: string): string {
  return s.replace(TEXT_CONTROL, "");
}

/** `plainText` on every string inside a JSON-like value. */
export function plainDeep<T>(value: T): T {
  if (typeof value === "string") return plainText(value) as T;
  if (Array.isArray(value)) return value.map((v) => plainDeep(v)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[plainLine(k)] = plainDeep(v);
    return out as T;
  }
  return value;
}
