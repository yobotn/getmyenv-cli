import { beforeEach, describe, expect, it, vi } from "vitest";

const receive = vi.fn(async (..._a: unknown[]) => undefined);
const pull = vi.fn(async (..._a: unknown[]) => undefined);

vi.mock("./commands/handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./commands/handoff.js")>()),
  receiveCommand: receive,
}));
vi.mock("./commands/collect.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./commands/collect.js")>()),
  collectPullCommand: pull,
}));

const { buildProgram } = await import("./cli.js");

/** Parse a command line the way the real binary does. */
async function parse(...args: string[]) {
  const argv = ["node", "getmyenv", ...args];
  await buildProgram(argv).parseAsync(argv);
}

const LINK = "https://getmyenv.com/h/AbCdEfGhIjKlMnOpQrStUv#key";

beforeEach(() => {
  receive.mockClear();
  pull.mockClear();
});

describe("receive -- <command>, parsed from argv", () => {
  it("--clipboard with a command: no link, the whole command, mask on", async () => {
    await parse("receive", "--clipboard", "--", "npm", "run", "deploy");
    const [link, opts, command] = receive.mock.calls[0]!;
    expect(link).toBeUndefined();
    expect(opts).toMatchObject({ clipboard: true, mask: true });
    expect(command).toEqual(["npm", "run", "deploy"]);
  });

  it("keeps the command's own -- and flags, and maps --no-mask and --stdin", async () => {
    await parse("receive", LINK, "--as", "API_TOKEN", "--stdin", "--no-mask", "--", "deploy", "--", "--prod");
    const [link, opts, command] = receive.mock.calls[0]!;
    expect(link).toBe(LINK);
    expect(opts).toMatchObject({ as: "API_TOKEN", stdin: true, mask: false });
    expect(command).toEqual(["deploy", "--", "--prod"]);
  });

  it("without --, stores as before: no command", async () => {
    await parse("receive", LINK);
    expect(receive.mock.calls[0]![0]).toBe(LINK);
    expect(receive.mock.calls[0]![2]).toEqual([]);
  });

  it("refuses two words before --: an unquoted link was split", async () => {
    await expect(parse("receive", "https://a", "b", "--", "x")).rejects.toThrow("Quote the link");
    expect(receive).not.toHaveBeenCalled();
  });
});

describe("collect pull -- <command>, parsed from argv", () => {
  it("--stdin with an ssh command", async () => {
    await parse("collect", "pull", "--stdin", "--", "ssh", "host", "cat >> /srv/app/.env");
    const [opts, link, command] = pull.mock.calls[0]!;
    expect(opts).toMatchObject({ stdin: true, mask: true });
    expect(link).toBeUndefined();
    expect(command).toEqual(["ssh", "host", "cat >> /srv/app/.env"]);
  });

  it("a pull link and a command", async () => {
    await parse("collect", "pull", "https://getmyenv.com/c/x/pull#s", "--", "node", "deploy.js");
    const [, link, command] = pull.mock.calls[0]!;
    expect(link).toBe("https://getmyenv.com/c/x/pull#s");
    expect(command).toEqual(["node", "deploy.js"]);
  });
});
