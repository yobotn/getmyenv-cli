import { afterEach, describe, expect, it, vi } from "vitest";
import { plainLine, plainText } from "./terminal-text.js";
import { parseWhoami } from "./bootstrap.js";
import { ApiClient, ApiError, cliErrorLines } from "./api.js";
import { toolError, toolText } from "./mcp-protocol.js";
import { machineLabel } from "./identity.js";

const CLEAR = "\u001b[2J\u001b[1;1H";
const C1 = "\u009b31m";
const BIDI = "‮";

describe("server text is printed without control characters", () => {
  it("plainLine drops every control character, including line breaks", () => {
    expect(plainLine(`Acme${CLEAR}x${C1}\r\n\u0007${BIDI}`)).toBe("Acme[2J[1;1Hx31m");
  });

  it("plainText keeps line breaks and tabs", () => {
    expect(plainText(`one\ntwo\tthree${CLEAR}`)).toBe("one\ntwo\tthree[2J[1;1H");
  });

  it("whoami names are cleaned before any command prints them", () => {
    const who = parseWhoami({
      project: { id: "7", name: `Acme${CLEAR}` },
      vaultSet: true,
      token: { kind: "folder", label: `lap${C1}top`, context: null, allowedCidrs: [], newMachinePolicy: null },
      user: { email: `a${CLEAR}@b.test` },
      isGuest: false,
      guestExpiresAt: null,
      contexts: [{ id: 1, slug: "development", name: `Dev${CLEAR}`, protection: "open" }],
      keys: [{ name: "API_KEY", status: { development: "set" } }],
    });
    expect(JSON.stringify(who)).not.toMatch(/\\u001b|\\u009b/);
    expect(who.project.name).toBe("Acme[2J[1;1H");
  });

  it("server error messages and hints", () => {
    const lines = cliErrorLines(new ApiError(`Bad${CLEAR}`, 400, undefined, `Hint${C1}`));
    expect(lines.join("\n")).not.toMatch(/[\u001b\u009b]/);
  });

  it("MCP tool text", () => {
    expect(toolText(`Project: Acme${CLEAR}`).content[0]!.text).not.toContain("\u001b");
    expect(toolError(`x${C1}`).content[0]!.text).not.toContain("\u009b");
    const structured = toolText("ok", { project: { name: `Acme${CLEAR}` } }).structuredContent as { project: { name: string } };
    expect(structured.project.name).not.toContain("\u001b");
  });

  it("the machine label sent to the server", () => {
    const saved = process.env.GETMYENV_MACHINE_LABEL;
    process.env.GETMYENV_MACHINE_LABEL = `dev${CLEAR}`;
    try {
      expect(machineLabel()).toBe("dev[2J[1;1H");
    } finally {
      if (saved === undefined) delete process.env.GETMYENV_MACHINE_LABEL;
      else process.env.GETMYENV_MACHINE_LABEL = saved;
    }
  });
});

describe("every answer from the getmyenv server", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reaches commands without control characters, line breaks kept", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            grants: [{ id: "g1", names: ["API_KEY"], label: `agent${CLEAR}` }],
            handoffs: [{ name: `API${C1}_KEY`, note: "line one\nline two" }],
            ciphertext: "v1.abc+/=",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
    );
    const res = await new ApiClient("http://127.0.0.1:9").request<Record<string, unknown>>("GET", "/api/cli/agent-grants");
    expect(JSON.stringify(res)).not.toMatch(/\\u001b|\\u009b/);
    expect((res.handoffs as Array<{ note: string }>)[0]!.note).toBe("line one\nline two");
    expect(res.ciphertext).toBe("v1.abc+/=");
  });
});
