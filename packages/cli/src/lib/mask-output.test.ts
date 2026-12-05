import { describe, expect, it } from "vitest";
import { streamsToMask } from "../commands/run.js";
import { MaskStream, valuesToMask } from "./mask-output.js";

const SECRET = "sk_live_fixture_value_4242424242";
const DB = "postgres://app:fixture-pass@db.internal:5432/app";

async function run(chunks: Array<string | Buffer>, masked = [{ name: "STRIPE_SECRET_KEY", value: SECRET }], gapMs = 0): Promise<Buffer> {
  const stream = new MaskStream(masked);
  const out: Buffer[] = [];
  stream.on("data", (c: Buffer) => out.push(c));
  const done = new Promise<void>((r) => stream.on("end", () => r()));
  for (const c of chunks) {
    stream.write(c);
    if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
  }
  stream.end();
  await done;
  return Buffer.concat(out);
}

describe("MaskStream", () => {
  it("replaces a value with its name", async () => {
    expect((await run([`key=${SECRET}\n`])).toString()).toBe("key=[getmyenv: STRIPE_SECRET_KEY]\n");
  });

  it("catches a value split across chunks", async () => {
    const out = await run(["key=", SECRET.slice(0, 7), SECRET.slice(7, 20), `${SECRET.slice(20)} done`]);
    expect(out.toString()).toBe("key=[getmyenv: STRIPE_SECRET_KEY] done");
  });

  it("hides the longer value first when one contains another", async () => {
    const masked = [
      { name: "DB_PASSWORD", value: "fixture-pass" },
      { name: "DATABASE_URL", value: DB },
    ];
    expect((await run([`url ${DB} pw fixture-pass`], masked)).toString()).toBe(
      "url [getmyenv: DATABASE_URL] pw [getmyenv: DB_PASSWORD]"
    );
  });

  it("passes binary output through unchanged", async () => {
    const bytes = Buffer.from([0, 255, 1, 254, 10, 13, 0x80, 0x81]);
    expect((await run([bytes])).equals(bytes)).toBe(true);
  });

  it("does not hold ordinary output back", async () => {
    const out = await run(["hello", " world"], undefined, 5);
    expect(out.toString()).toBe("hello world");
  });

  it("writes a held partial match after a pause", async () => {
    const stream = new MaskStream([{ name: "STRIPE_SECRET_KEY", value: SECRET }]);
    const out: string[] = [];
    stream.on("data", (c: Buffer) => out.push(c.toString()));
    stream.write("waiting sk_li");
    await new Promise((r) => setTimeout(r, 120));
    expect(out.join("")).toBe("waiting sk_li");
    stream.end();
  });
});

describe("valuesToMask", () => {
  it("skips short values and names meant for the browser", () => {
    const env = { STRIPE_SECRET_KEY: SECRET, PORT: "3000", NEXT_PUBLIC_APP_URL: "https://example.com/app" };
    expect(valuesToMask(["STRIPE_SECRET_KEY", "PORT", "NEXT_PUBLIC_APP_URL", "UNSET"], env)).toEqual([
      { name: "STRIPE_SECRET_KEY", value: SECRET },
    ]);
  });
});

describe("streamsToMask", () => {
  it("masks only the streams that are not a terminal, unless --no-mask", () => {
    expect(streamsToMask({}, { stdout: true, stderr: true }, 2)).toEqual({ stdout: false, stderr: false });
    expect(streamsToMask({}, { stdout: false, stderr: true }, 2)).toEqual({ stdout: true, stderr: false });
    expect(streamsToMask({}, { stdout: false, stderr: false }, 2)).toEqual({ stdout: true, stderr: true });
    expect(streamsToMask({ mask: false }, { stdout: false, stderr: false }, 2)).toEqual({ stdout: false, stderr: false });
    expect(streamsToMask({}, { stdout: false, stderr: false }, 0)).toEqual({ stdout: false, stderr: false });
  });
});
