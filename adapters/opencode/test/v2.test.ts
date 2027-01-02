import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { expectDone, removeStateRoot } from "./state-root";

for (const lifecycle of ["dispose", "session.deleted"] as const) test(`native v2 entry registers tools and drains on ${lifecycle}`, async () => {
  // Bundled plugin modules own process-wide stores; isolate native generations like their hosts do.
  if (!process.env.ATEXIT_V2_TEST_CHILD) {
    const child = Bun.spawn([process.execPath, "test", import.meta.path, "--test-name-pattern", lifecycle], { env: { ...process.env, ATEXIT_V2_TEST_CHILD: "1" }, stdout: "pipe", stderr: "pipe" });
    const [code, output] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (code) throw new Error(output);
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "atexit-v2-")), saved = process.env.AGENT_ATEXIT_STATE_DIR;
  process.env.AGENT_ATEXIT_STATE_DIR = root;
  const tools = new Map<string, any>(), hooks = new Map<string, any>(), permissions: unknown[] = [];
  let send: (event: unknown) => void = () => {};
  const plugin = (await import(pathToFileURL(resolve(import.meta.dirname, "../dist/server.js")).href + "?test=" + crypto.randomUUID())).default;
  try {
    expect(typeof plugin.server).toBe("function"); expect(typeof plugin.setup).toBe("function");
    const cleanup = await plugin.setup({
      location: { directory: root, project: { directory: root } },
      tool: { transform: async (fn: any) => fn({ add: (tool: any) => tools.set(tool.name, tool) }) },
      session: { hook: async (name: string, fn: any) => hooks.set(name, fn) },
      permission: { assert: async (request: unknown) => { permissions.push(request); if (permissions.length > 1) throw new Error("permission denied"); } },
      event: { async *subscribe({ signal }: { signal: AbortSignal }) {
        while (!signal.aborted) {
          const event = await new Promise(resolve => { send = resolve; signal.addEventListener("abort", () => resolve(null), { once: true }); });
          if (event) yield event;
        }
      } },
    });
    expect([...tools.keys()].sort()).toEqual(["atexit_cancel", "atexit_list", "atexit_register"]);
    expect(tools.get("atexit_register").options).toEqual({ codemode: false });
    const context = { sessionID: "session-a", messageID: "message-a", id: "call-a", agent: "build", signal: new AbortController().signal };
    const output = root + "/done";
    const argv = ["node", "-e", `require('fs').appendFileSync(${JSON.stringify(output)}, 'done')`], register = tools.get("atexit_register");
    const result = await register.execute({ argv, key: "cleanup" }, context);
    expect(JSON.parse(result.content).state).toBe("pending");
    expect(permissions).toEqual([{ sessionID: "session-a", agent: "build", action: "atexit_register", resources: [JSON.stringify(argv)], metadata: { argv, cwd: root }, save: [], source: { type: "tool", messageID: "message-a", id: "call-a" } }]);
    await expect(register.execute({ argv: ["node", "--version"], key: "cleanup" }, { ...context, id: "call-b" })).rejects.toThrow("permission denied");
    const host = { type: "text", text: "host instructions" }, event = { system: [host] };
    await hooks.get("context")(event); await hooks.get("context")(event);
    expect(event.system).toEqual([host, { type: "text", text: expect.stringContaining("Cancel only after an earlier result") }]);
    expect(event.system[1]!.text).toContain("Honor requested order even across resources.");
    expect(event.system[1]!.text).toContain("Batch with ready independent work");
    expect(event.system[1]!.text).toContain("Never race dependent actions");
    if (lifecycle === "session.deleted") send({ type: lifecycle, data: { sessionID: "session-a" } });
    else await cleanup();
    await expectDone(output);
    if (lifecycle === "session.deleted") await cleanup();
    expect(permissions).toHaveLength(2);
  } finally {
    if (saved === undefined) delete process.env.AGENT_ATEXIT_STATE_DIR; else process.env.AGENT_ATEXIT_STATE_DIR = saved;
    await removeStateRoot(root);
  }
});
