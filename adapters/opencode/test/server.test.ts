import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Hooks, PluginModule, ToolContext } from "@opencode-ai/plugin";
import { expectDone, removeStateRoot } from "./state-root";

const roots: string[] = [];

afterEach(async () => {
  delete process.env.AGENT_ATEXIT_STATE_DIR;
  await Promise.all(roots.splice(0).map(removeStateRoot));
});

describe("OpenCode adapter", () => {
  test("checks permission at registration, binds to ToolContext.sessionID, and drains without asking again", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-opencode-"));
    roots.push(root);
    process.env.AGENT_ATEXIT_STATE_DIR = root;
    const url = pathToFileURL(resolve(import.meta.dirname, "../dist/server.js"));
    url.searchParams.set("test", crypto.randomUUID());
    const plugin = (await import(url.href)).default as PluginModule;
    const hooks = await plugin.server({} as never);
    const bundled = fileURLToPath(new URL("./skills/", url));
    for (const config of [{}, { skills: { paths: ["./user-skills"], urls: ["https://example.com/skills/"] } }] as (Parameters<NonNullable<Hooks["config"]>>[0] & { skills?: { paths?: string[]; urls?: string[] } })[]) {
      const original = structuredClone(config);
      await hooks.config!(config); await hooks.config!(config);
      expect(config.skills?.paths).toEqual([...(original.skills?.paths ?? []), bundled]);
      expect(config.skills?.urls).toEqual(original.skills?.urls);
    }
    expect(await readFile(join(bundled, "defer-cleanup/SKILL.md"), "utf8")).toBe(await readFile(resolve(import.meta.dirname, "../../../plugins/atexit/skills/defer-cleanup/SKILL.md"), "utf8"));
    const system = { system: ["host instructions"] };
    await hooks["experimental.chat.system.transform"]!({ model: {} as never }, system);
    await hooks["experimental.chat.system.transform"]!({ model: {} as never }, system);
    expect(system.system).toHaveLength(2);
    expect(system.system[1]).toMatch(/atexit_register.*atexit_cancel/s);
    expect(system.system[1]).toContain("Honor requested order even across resources.");
    expect(system.system[1]).toContain("Batch with ready independent work");
    expect(system.system[1]).toContain("Never race dependent actions");
    expect(system.system[0]).toBe("host instructions"); expect(system.system[1]).toContain("cleanup");
    const output = join(root, "executed.txt");
    const approvals: unknown[] = [];
    const context = {
      abort: new AbortController().signal,
      agent: "build",
      ask: async (input: unknown) => { approvals.push(input); },
      directory: root,
      messageID: "message-a",
      metadata: () => undefined,
      sessionID: "session-a",
      worktree: root,
    } satisfies ToolContext;
    const argv = ["node", "-e", `require('node:fs').writeFileSync(${JSON.stringify(output)}, 'done')`];
    const result = await hooks.tool!.atexit_register!.execute({ argv }, context);
    expect(approvals).toEqual([{ permission: "atexit_register", patterns: [JSON.stringify(argv)], always: [], metadata: { argv, cwd: root } }]);
    expect(JSON.parse(result as string)).toEqual({ registration_id: expect.any(String), state: "pending" });
    await hooks.dispose!();
    await expectDone(output);
    expect(approvals).toHaveLength(1);
  });

  test("checks every replacement and preserves the original on denial or cancellation", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-opencode-"));
    roots.push(root);
    process.env.AGENT_ATEXIT_STATE_DIR = root;
    const url = pathToFileURL(resolve(import.meta.dirname, "../dist/server.js"));
    url.searchParams.set("test", crypto.randomUUID());
    const plugin = (await import(url.href)).default as PluginModule;
    const hooks = await plugin.server({} as never);
    const approvals: unknown[] = [];
    const context = { abort: new AbortController().signal, agent: "build", ask: async (input: unknown) => { approvals.push(input); }, directory: root, messageID: "message-a", metadata: () => undefined, sessionID: "session-a", worktree: root } satisfies ToolContext;
    const argv = ["/usr/bin/true"], tools = hooks.tool!;
    const input = { argv, key: "cleanup" }, register = tools.atexit_register!;
    const registration = JSON.parse(await register.execute(input, context) as string);
    const denied = { ...context, ask: async (request: unknown) => { approvals.push(request); throw new Error("permission denied"); } };
    await expect(register.execute(input, denied)).rejects.toThrow("permission denied");
    const abort = new AbortController();
    await expect(register.execute({ ...input, cwd: tmpdir() }, { ...context, abort: abort.signal, ask: async request => { approvals.push(request); abort.abort(new Error("cancelled")); } })).rejects.toThrow("cancelled");
    expect(await readdir(join(root, "records"))).toEqual([`${registration.registration_id}.json`]);
    const registration_ids = [registration.registration_id];
    expect(JSON.parse(await tools.atexit_list!.execute({ registration_ids }, context) as string)).toEqual({ registrations: [registration] });
    expect(JSON.parse(await tools.atexit_list!.execute({ registration_ids, details: true }, context) as string)).toEqual({ registrations: [{ ...registration, ...input, cwd: root, timeout_ms: 30000 }] });
    expect(JSON.parse(await tools.atexit_cancel!.execute({ registration_id: registration.registration_id }, context) as string)).toEqual({ cancelled: true, state: "cancelled" });
    expect(approvals).toMatchObject([root, root, tmpdir()].map(cwd => ({ metadata: { argv, cwd } })));
    await hooks.dispose!();
  });
});

describe("OpenCode shell exit visibility", () => {
  async function hooks() {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-opencode-exit-"));
    roots.push(root); process.env.AGENT_ATEXIT_STATE_DIR = root;
    const url = pathToFileURL(resolve(import.meta.dirname, "../dist/server.js")); url.searchParams.set("test", crypto.randomUUID());
    return await ((await import(url.href)).default as PluginModule).server({} as never);
  }

  test("exposes silent success and failure without replacing stdout or metadata", async () => {
    const after = (await hooks())["tool.execute.after"]!;
    for (const exit of [0, 1, 127]) for (const text of ["(no output)", "line one\nline two\n", ""]) {
      const metadata = { exit, output: text, truncated: false }, output = { title: "original title", output: text, metadata };
      await after({ tool: "bash", sessionID: "session", callID: "call", args: {} }, output);
      expect(output.output).toBe(`${text}\n\n<shell_metadata>\nExit code: ${exit}\n</shell_metadata>`);
      expect(output.metadata).toBe(metadata); expect(output.metadata).toEqual({ exit, output: text, truncated: false }); expect(output.title).toBe("original title");
    }
  });

  test("preserves unrelated tools and unknown, null, or noninteger exit status", async () => {
    const after = (await hooks())["tool.execute.after"]!;
    for (const tool of ["bash", "read", "atexit_cancel"]) for (const metadata of [undefined, null, {}, { exit: undefined }, { exit: null }, { exit: "0" }, { exit: 1.5 }, { exit: NaN }, { exit: Infinity }, ...(tool === "bash" ? [] : [{ exit: 0 }, { exit: 1 }])]) {
      const output = { title: "unchanged", output: "original output", metadata }, original = structuredClone(output);
      await after({ tool, sessionID: "session", callID: "call", args: {} }, output);
      expect(output).toEqual(original); expect(output.metadata).toBe(metadata);
    }
  });
});
