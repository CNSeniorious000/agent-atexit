import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { ActionStore, sessionKey } from "../../../packages/core/src/index.ts";

const roots: string[] = [];
const fullAccess = (name: string) => name === "sandboxPolicy" ? { resolve: () => ({ mode: "danger-full-access" }) } : undefined;
const signal = new AbortController().signal;

afterEach(async () => {
  delete process.env.AGENT_ATEXIT_STATE_DIR;
  // Detached workers may still be releasing file handles after publishing the command result.
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 50 })));
});

async function waitForFile(path: string, expected: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await readFile(path, "utf8").catch(() => undefined);
    if (value === expected) return value;
    await delay(20);
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function waitForCleanup(root: string, id: string): Promise<void> {
  const store = new ActionStore(root);
  for (let attempt = 0; attempt < 100 && (await store.get(id)).state !== "succeeded"; attempt++) await delay(20);
  expect((await store.get(id)).state).toBe("succeeded");
}

describe("dsh adapter", () => {
  test("shows one cleanup section for the tools visible to each agent", async () => {
    const plugin = await import(pathToFileURL(resolve(import.meta.dirname, "../dist/index.js")).href);
    type Tool = { name: string; guidance?: { section: string; text: (available: string[]) => string } };
    const tools = new Map<string, Tool>();
    const sections: { name: string; text: (context: { scope: Map<string, Tool> }) => string }[] = [];
    plugin.apply({
      inject: (names: string[], setup: (ctx: unknown) => void) => {
        if (names.includes("systemPrompt")) setup({ systemPrompt: { section: (s: typeof sections[number]) => sections.push(s) } });
      },
      on: () => undefined,
      tools: { register: (tool: Tool) => tools.set(tool.name, tool), get: (name: string, scope: Map<string, Tool>) => scope.get(name) },
    });
    const register = tools.get("atexit_register")!, cancel = tools.get("atexit_cancel")!, list = tools.get("atexit_list")!;
    const guidance = register.guidance;
    expect(cancel.guidance).toBe(guidance);
    expect(list.guidance).toBeUndefined();
    expect(sections).toHaveLength(guidance ? 0 : 1);
    expect(guidance?.section ?? sections[0]!.name).toBe("agent-atexit.cleanup");
    for (const visible of [[register, cancel, list], [register, cancel], [register], [cancel], [list], []]) {
      const scope = new Map(visible.map(tool => [tool.name, tool]));
      const text = guidance ? guidance.text([...scope.keys()]) : sections[0]!.text({ scope });
      expect(text.includes(register.name)).toBe(scope.has(register.name));
      expect(text.includes(cancel.name)).toBe(scope.has(cancel.name));
      if (!scope.has(register.name) && !scope.has(cancel.name)) {
        expect(text).toBe("");
        continue;
      }
      expect(text.match(/Honor requested order even across resources\./g)).toHaveLength(1);
      expect(text).toContain("Batch with ready independent work");
      if (scope.has(cancel.name)) expect(text).toContain("only after verifying release");
    }
  });

  for (const mode of ["missing PATH", "spawn failure"]) test(`drains cleanup with ${mode}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-dsh-worker-")); roots.push(root);
    process.env.AGENT_ATEXIT_STATE_DIR = root;
    const plugin = await import(pathToFileURL(resolve(import.meta.dirname, "../dist/index.js")).href);
    const tools = new Map<string, any>(), warnings: string[] = [];
    plugin.apply({ get: fullAccess, inject: () => undefined, on: () => undefined, logger: { warn: (message: string) => warnings.push(message) }, tools: { register: (tool: any) => tools.set(tool.name, tool) } });
    let dispose!: () => Promise<void>;
    const agent = { ctx: { effect: (setup: () => () => Promise<void>) => { dispose = setup(); } }, session: { id: "worker-session", header: { cwd: root } } };
    const output = join(root, "executed.txt"), executable = process.execPath, path = process.env.PATH;
    const result = await tools.get("atexit_register").execute({ argv: [executable, "-e", `require('node:fs').writeFileSync(${JSON.stringify(output)}, 'done')`] }, { agent, signal });
    try {
      if (mode === "missing PATH") process.env.PATH = root;
      else process.execPath = join(root, "missing-runtime");
      await dispose();
      await waitForCleanup(root, result.registration_id);
      expect(await readFile(output, "utf8")).toBe("done");
      expect(warnings.length).toBe(mode === "spawn failure" ? 1 : 0);
    } finally {
      process.execPath = executable;
      if (path === undefined) delete process.env.PATH; else process.env.PATH = path;
    }
  });

  test("captures the effective directory per registration without changing session ownership", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-dsh-cwd-"));
    roots.push(root);
    process.env.AGENT_ATEXIT_STATE_DIR = root;
    const plugin = await import(pathToFileURL(resolve(import.meta.dirname, "../dist/index.js")).href);
    const tools = new Map<string, any>();
    const agent = { ctx: { effect: () => undefined }, session: { id: "directory-session", header: { cwd: root } } };
    let cwd = join(root, "first"), reads = 0;
    let detach!: () => void;
    plugin.apply({
      get: fullAccess,
      on: () => undefined,
      inject: (names: string[], callback: (scoped: unknown) => () => void) => {
        if (!names.includes("workingDirectory")) return;
        detach = callback({ workingDirectory: { get: (session: unknown) => { expect(session).toBe(agent.session); reads++; return cwd; } } });
      },
      tools: { register: (tool: any) => tools.set(tool.name, tool) },
    });
    const register = (override?: string) => tools.get("atexit_register").execute({ argv: ["true"], ...(override === undefined ? {} : { cwd: override }) }, { agent, signal });
    const first = await register();
    cwd = join(root, "second");
    const second = await register();
    const explicit = await register(join(root, "explicit"));
    detach();
    const legacy = await register();
    const ids = [first, second, explicit, legacy].map((result) => result.registration_id);
    const listed = await new ActionStore(root).list(ids);
    const records = ids.map((id) => listed.find((record) => record.id === id)!);
    expect(records.map((record) => record.cwd)).toEqual([join(root, "first"), join(root, "second"), join(root, "explicit"), root]);
    expect(reads).toBe(2);
    expect(records.every((record) => record.sessionKey === sessionKey("dsh", "directory-session") && record.host === "dsh")).toBe(true);
    const list = tools.get("atexit_list");
    expect(first).toEqual({ registration_id: ids[0], state: "pending" });
    expect(tools.get("atexit_register").output.render({}, first)).toEqual([{ type: "text", text: JSON.stringify(first) }]);
    expect(await list.execute({ registration_ids: [ids[0]] })).toEqual({ registrations: [first] });
    const details = { registration_ids: [ids[0]], details: true };
    expect(await list.execute(details, { agent })).toEqual({ registrations: [{ ...first, argv: ["true"], cwd: join(root, "first"), timeout_ms: 30000 }] });
    await expect(list.execute(details, { agent: { session: { id: "other" } } })).rejects.toThrow("does not belong");
    await expect(list.execute(details, {})).rejects.toThrow("owning agent");
    for (const registration_id of ids) expect(await tools.get("atexit_cancel").execute({ registration_id })).toEqual({ cancelled: true, state: "cancelled" });
  });

  test("asks once per restricted registration and drains only the approved command without asking again", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-dsh-"));
    roots.push(root);
    process.env.AGENT_ATEXIT_STATE_DIR = root;
    const url = pathToFileURL(resolve(import.meta.dirname, "../dist/index.js"));
    url.searchParams.set("test", crypto.randomUUID());
    const plugin = await import(url.href) as { apply(ctx: unknown, config?: { ask?: boolean }): void };
    const tools = new Map<string, { execute(args: unknown, exec: unknown): Promise<unknown> }>();
    const requests: { reason: string }[] = [];
    const session = { header: { cwd: root }, id: "session-a" };
    const policy = { resolve: (options: unknown) => { expect(options).toEqual({ session }); return { mode: "workspace-write" }; } };
    const approval = { request: async (request: { reason: string }) => { requests.push(request); return requests.length === 1 ? "allowed-once" : "rejected"; } };
    const ctx = {
      get: (name: string) => name === "sandboxPolicy" ? policy : name === "approval" ? approval : undefined,
      inject: () => undefined,
      on: () => undefined,
      tools: { register: (definition: { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }) => { tools.set(definition.name, definition); return () => undefined; } },
    };
    plugin.apply(ctx);
    let disposer: (() => Promise<void>) | undefined;
    const agent = {
      ctx: { effect: (setup: () => () => Promise<void>) => { disposer = setup(); return () => undefined; } },
      session,
    };
    const output = join(root, "executed.txt");
    const argv = ["node", "-e", `require('node:fs').writeFileSync(${JSON.stringify(output)}, 'done')`];
    const register = (callId: string, command = argv) => tools.get("atexit_register")!.execute({ argv: command, key: "cleanup" }, { agent, signal, callId, parent: { token: Symbol() } });
    await expect(register("invalid", [])).rejects.toThrow("argv");
    await expect(tools.get("atexit_register")!.execute({ argv, cwd: "relative" }, { agent, signal })).rejects.toThrow("absolute path");
    expect(requests).toHaveLength(0);
    const submitted = [...argv];
    const pending = register("first", submitted);
    submitted[0] = "changed-while-awaiting-approval";
    const result = await pending;
    expect(result).toMatchObject({ state: "pending" });
    expect(requests[0]).toMatchObject({ agent, signal, toolName: "atexit_register", callId: "first" });
    expect(requests[0]!.reason).toContain(JSON.stringify(argv));
    expect(requests[0]!.reason).toContain(JSON.stringify(root));
    await expect(register("replacement")).rejects.toThrow("rejected");
    expect(await new ActionStore(root).list()).toMatchObject([{ state: "pending", key: "cleanup", argv, cwd: root }]);
    await disposer!();
    await waitForCleanup(root, (result as { registration_id: string }).registration_id);
    expect(await waitForFile(output, "done")).toBe("done");
    expect(requests).toHaveLength(2);
  });

  test("reopens a resumed session before accepting new registrations", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-dsh-resume-")); roots.push(root);
    process.env.AGENT_ATEXIT_STATE_DIR = root;
    const plugin = await import(pathToFileURL(resolve(import.meta.dirname, "../dist/index.js")).href);
    const tools = new Map<string, any>(), listeners = new Map<string, (...args: any[]) => unknown>();
    plugin.apply({ get: fullAccess, inject: () => undefined, on: (event: string, callback: (...args: any[]) => unknown) => listeners.set(event, callback), tools: { register: (tool: any) => tools.set(tool.name, tool) } });
    let disposer!: () => Promise<void>;
    const createAgent = () => ({ ctx: { effect: (setup: () => () => Promise<void>) => { disposer = setup(); } }, session: { id: "resumed-session", header: { cwd: root } } });
    const register = (agent: ReturnType<typeof createAgent>, output: string) => tools.get("atexit_register").execute({ argv: ["node", "-e", `require('node:fs').writeFileSync(${JSON.stringify(output)}, 'done')`] }, { agent, signal });
    const first = createAgent(), firstOutput = join(root, "first.txt");
    await listeners.get("agent/created")?.({ agent: first, source: "startup" });
    const firstResult = await register(first, firstOutput);
    await disposer();
    await waitForCleanup(root, firstResult.registration_id);
    expect(await waitForFile(firstOutput, "done")).toBe("done");
    const resumed = createAgent(), secondOutput = join(root, "second.txt");
    await listeners.get("agent/created")?.({ agent: resumed, source: "resume" });
    const result = await register(resumed, secondOutput);
    if (result.state !== "pending") await waitForFile(secondOutput, "done");
    expect(result.state).toBe("pending");
    expect(await readFile(secondOutput, "utf8").catch(() => undefined)).toBeUndefined();
    await disposer();
    await waitForCleanup(root, result.registration_id);
    expect(await waitForFile(secondOutput, "done")).toBe("done");
  });

  test("fails closed on missing policy, missing approval, cancellation and explicit ask in full access", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-dsh-denial-")); roots.push(root);
    process.env.AGENT_ATEXIT_STATE_DIR = root;
    const plugin = await import(pathToFileURL(resolve(import.meta.dirname, "../dist/index.js")).href);
    const agent = { ctx: { effect: () => undefined }, session: { id: "reject", header: { cwd: root } } };
    const services = new Map<string, unknown>();
    const controller = new AbortController();
    const register = (ask = false) => {
      const tools = new Map<string, any>();
      plugin.apply({ get: (name: string) => services.get(name), inject: () => undefined, on: () => undefined, tools: { register: (tool: any) => tools.set(tool.name, tool) } }, { ask });
      return tools.get("atexit_register").execute({ argv: ["true"] }, { agent, signal: controller.signal, callId: "reject" });
    };
    await expect(register()).rejects.toThrow("sandbox");
    services.set("sandboxPolicy", { resolve: () => ({ mode: "read-only" }) });
    await expect(register()).rejects.toThrow("no approval service");
    services.set("approval", { request: async () => "unavailable" });
    await expect(register()).rejects.toThrow("no approval channel");
    services.set("approval", { request: async () => "cancelled" });
    await expect(register()).rejects.toThrow("cancelled");
    services.set("sandboxPolicy", fullAccess("sandboxPolicy"));
    await expect(register(true)).rejects.toThrow("cancelled");
    services.set("approval", { request: async () => { controller.abort(new Error("turn ended")); return "allowed-once"; } });
    await expect(register(true)).rejects.toThrow("turn ended");
    expect(await new ActionStore(root).list()).toEqual([]);
  });

  test("aborting while waiting to bind keeps the previous fallback", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-dsh-abort-")); roots.push(root);
    process.env.AGENT_ATEXIT_STATE_DIR = root;
    const plugin = await import(pathToFileURL(resolve(import.meta.dirname, "../dist/index.js")).href);
    const tools = new Map<string, any>(), controller = new AbortController(), store = new ActionStore(root);
    plugin.apply({ get: fullAccess, inject: () => undefined, on: () => undefined, tools: { register: (tool: any) => tools.set(tool.name, tool) } });
    const agent = { ctx: { effect: () => undefined }, session: { id: "abort", header: { cwd: root } } };
    const register = (arg: string) => tools.get("atexit_register").execute({ argv: ["echo", arg], key: "cleanup" }, { agent, signal: controller.signal });
    await register("first");
    const lock = join(root, "locks", `session-${sessionKey("dsh", agent.session.id)}`);
    await mkdir(lock);
    const replacement = register("replacement");
    // The second sequence ticket proves the replacement is in flight while the session lock is held.
    await waitForFile(join(root, "sequence.json"), "2\n");
    expect((await store.list()).map(record => record.state)).toEqual(["pending"]);
    controller.abort(new Error("turn ended"));
    await rm(lock, { recursive: true });
    await expect(replacement).rejects.toThrow("turn ended");
    expect(await store.list()).toMatchObject([{ state: "pending", argv: ["echo", "first"] }]);
  });

  test("drains an archived session once even when approval arrives after archive", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-dsh-"));
    roots.push(root);
    process.env.AGENT_ATEXIT_STATE_DIR = root;
    const url = pathToFileURL(resolve(import.meta.dirname, "../dist/index.js"));
    url.searchParams.set("test", crypto.randomUUID());
    const plugin = await import(url.href) as { apply(ctx: unknown): void };
    const tools = new Map<string, { execute(args: unknown, exec: unknown): Promise<unknown> }>();
    const listeners = new Map<string, (...args: unknown[]) => unknown>();
    const late = Promise.withResolvers<string>();
    let asks = 0;
    const approval = { request: async () => ++asks === 1 ? "allowed-once" : late.promise };
    const ctx = {
      get: (name: string) => name === "sandboxPolicy" ? { resolve: () => ({ mode: "read-only" }) } : name === "approval" ? approval : undefined,
      inject: () => undefined,
      logger: { warn: () => undefined },
      on: (event: string, callback: (...args: unknown[]) => unknown) => { listeners.set(event, callback); return () => true; },
      tools: { register: (definition: { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }) => { tools.set(definition.name, definition); return () => undefined; } },
    };
    plugin.apply(ctx);
    let disposer: (() => Promise<void>) | undefined;
    const agent = {
      ctx: { effect: (setup: () => () => Promise<void>) => { disposer = setup(); return () => undefined; } },
      session: { header: { cwd: root }, id: "session-archive" },
    };
    const output = join(root, "executed.txt");
    const register = (callId: string) => tools.get("atexit_register")!.execute({ argv: ["node", "-e", `require('node:fs').appendFileSync(${JSON.stringify(output)}, ${JSON.stringify(callId)})`] }, { agent, signal, callId });
    await register("first");
    const pending = register("late");
    expect(asks).toBe(2);
    expect(await readFile(output, "utf8").catch(() => undefined)).toBeUndefined();
    const archive = { domain: "workspace", operation: "put", table: "", value: { archivedSessionIds: ["session-archive"] } };
    listeners.get("domain/changed")!(archive);
    expect(await waitForFile(output, "first")).toBe("first");
    late.resolve("allowed-once");
    await pending;
    expect(await waitForFile(output, "firstlate")).toBe("firstlate");
    listeners.get("domain/changed")!(archive);
    listeners.get("session/disposed")!({ id: "session-archive" });
    await disposer!();
    await delay(100);
    expect(await readFile(output, "utf8")).toBe("firstlate");
    expect(asks).toBe(2);
  });
});
