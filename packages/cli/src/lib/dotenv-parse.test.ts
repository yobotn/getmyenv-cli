import dotenv from "dotenv";
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dotenvValueIsExact, formatDotenvValue, parseDotenv } from "@getmyenv/shared";
import { parseEnvText, readEnvText } from "./fs.js";

const PEM = "-----BEGIN KEY-----\nMIIB+abc/def==\n-----END KEY-----";

const CASES: Record<string, string> = {
  plain: "A=1\nB=two",
  bom: "\uFEFFA=1\nB=2",
  crlf: "A=1\r\nB=2\r\n",
  export: "export A=1",
  inlineComment: "A=value # comment\nB='kept # inside'",
  doubleEscapes: 'A="line1\\nline2"\nB="tab\\there"',
  singleNoEscapes: "A='line1\\nline2'",
  multiline: `KEY="${PEM}"\nNEXT=1`,
  backtick: "A=`it's \"quoted\"`",
  empty: "A=\nB=''",
  spaces: "A = spaced  \nB='  padded  '",
  badNames: "1BAD=x\nGOOD=y\nwith-dash=z\ndatabase_url=w",
};

describe("parseDotenv matches dotenv.parse", () => {
  for (const [name, src] of Object.entries(CASES)) {
    it(name, () => {
      expect(parseDotenv(src)).toEqual(dotenv.parse(src));
    });
  }
});

describe("parseEnvText", () => {
  it("keeps multiline PEM values", () => {
    expect(parseEnvText(CASES.multiline!).KEY).toBe(PEM);
  });

  it("strips inline comments and the BOM", () => {
    expect(parseEnvText(CASES.inlineComment!)).toEqual({ A: "value", B: "kept # inside" });
    expect(Object.keys(parseEnvText(CASES.bom!))).toEqual(["A", "B"]);
  });

  it("drops names that are not variables", () => {
    expect(parseEnvText(CASES.badNames!)).toEqual({ GOOD: "y" });
  });

  it("lists the names it skips", () => {
    expect(readEnvText(CASES.badNames!).skipped).toEqual(["1BAD", "with-dash", "database_url"]);
  });
});

describe("formatDotenvValue round-trips through dotenv", () => {
  const values = [
    "plain",
    "",
    "has space",
    "has#hash",
    'double"quote',
    "single'quote",
    "single'quote\nand a line",
    "price $5 `date`",
    "C:\\path\\to",
    "literal\\nbackslash-n",
    PEM,
    "  padded  ",
    "a=b",
  ];
  for (const value of values) {
    it(JSON.stringify(value), () => {
      const line = `K=${formatDotenvValue(value)}`;
      expect(dotenv.parse(line).K).toBe(value);
    });
  }
});

/** Values bash would run if a .env with them were sourced with the wrong quotes. */
const DANGEROUS = [
  "it's $(touch PWNED)",
  "it's `touch PWNED`",
  "both'\"quotes\" and $(touch PWNED)",
  "back\\slash's \\$(touch PWNED)",
  "line'one\n`touch PWNED`",
  "$(touch PWNED)",
  "`touch PWNED`",
];
const bash = process.platform === "win32" ? null : spawnSync("bash", ["--version"]).status === 0 ? "bash" : null;

describe("formatDotenvValue is never code for a shell that sources the file", () => {
  it.skipIf(!bash)("bash reads every value back exactly and runs nothing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "getmyenv-source-"));
    try {
      for (const value of DANGEROUS) {
        fs.writeFileSync(path.join(dir, "f.env"), `K=${formatDotenvValue(value)}\n`);
        const out = spawnSync(bash!, ["-c", 'set -a; . ./f.env; printf %s "$K"'], { cwd: dir, encoding: "utf8" });
        expect(out.stdout, value).toBe(value);
        expect(fs.existsSync(path.join(dir, "PWNED")), value).toBe(false);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never writes a value in backticks, or $ or a backtick inside double quotes unescaped", () => {
    for (const value of DANGEROUS) {
      const out = formatDotenvValue(value);
      expect(out.startsWith("`"), out).toBe(false);
      if (out.startsWith('"')) expect(out.slice(1, -1), out).not.toMatch(/(^|[^\\])(\\\\)*[$`]/);
    }
  });

  it("says which values Node dotenv reads with the backslashes kept", () => {
    expect(dotenvValueIsExact("single'quote")).toBe(true);
    expect(dotenvValueIsExact("price $5")).toBe(true);
    expect(dotenvValueIsExact("it's $5")).toBe(false);
    for (const value of DANGEROUS.filter((v) => v.includes("'"))) {
      expect(dotenvValueIsExact(value)).toBe(dotenv.parse(`K=${formatDotenvValue(value)}`).K === value);
    }
  });
});
