import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ActionStore } from "@agent-atexit/core";
import { claudeCleanupInstruction } from "../src/instructions";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

async function runHook(root: string, input: unknown, env: NodeJS.ProcessEnv = {}, diagnostic?: RegExp): Promise<string> {
  const hook = resolve(import.meta.dirname, "../../../plugins/atexit/dist/hook.mjs");
  const child = spawn("node", [hook], { env: { ...process.env, AGENT_ATEXIT_RUN_INLINE: "1", AGENT_ATEXIT_STATE_DIR: root, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "", stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  child.stdin.end(JSON.stringify(input));
  const [code] = (await once(child, "close")) as [number | null];
  if (code !== 0) {
    expect(stdout).toBe("");
    throw new Error(`hook exited ${String(code)}: ${stderr}`);
  }
  if (diagnostic) expect(stderr).toMatch(diagnostic); else expect(stderr).toBe("");
  return stdout;
}

describe("portable lifecycle hook", () => {
  test("an interrupted lock publication or release cannot block the next hook", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-lock-")); roots.push(root);
    const preload = join(root, "interrupt.cjs"), input = { cwd: root, session_id: "interrupt", hook_event_name: "SessionStart" };
    for (const point of ["before link", "after link", "after unlink"]) {
      const method = point === "after unlink" ? "unlink" : "link";
      await writeFile(preload, `
        const fs = require("node:fs/promises"), original = fs.${method};
        fs.${method} = async (...args) => { ${point === "before link" ? "" : "await original(...args);"} process.exit(73); };
        require("node:module").syncBuiltinESMExports();
      `);
      await expect(runHook(root, input, { NODE_OPTIONS: `--require=${JSON.stringify(preload)}` })).rejects.toThrow("hook exited 73");
      expect(await readdir(join(root, "locks"))).toHaveLength(point === "after link" ? 1 : 0);
      await runHook(root, input);
      expect(await readdir(join(root, "locks"))).toEqual([]);
    }
  });

  test("a delayed takeover respects the deadline and cannot release a new owner's lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-waiter-")); roots.push(root);
    const preload = join(root, "waiter.cjs"), input = { cwd: root, session_id: "delayed", hook_event_name: "SessionStart" };
    await writeFile(preload, `
      const fs = require("node:fs/promises"), { link, lstat } = fs, { basename, dirname } = require("node:path");
      let lock;
      if (process.env.WAITER === "interrupt") fs.link = async (...args) => { await link(...args); process.exit(73); };
      fs.lstat = async (path, ...args) => {
        const info = await lstat(path, ...args);
        if (basename(dirname(path)) === "locks") lock = path;
        if (lock && basename(dirname(path)) === "lock-owners") {
          if (process.env.WAITER === "timeout") {
            const expired = Date.now() + 3000;
            Date.now = () => expired;
            return info;
          }
          // Swap the public name after the waiter has inspected both links but before it can take ownership.
          await fs.unlink(lock);
          await fs.writeFile(lock, "successor", { flag: "wx" });
        }
        return info;
      };
      require("node:module").syncBuiltinESMExports();
    `);
    const env = { NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, WAITER: "replace" };
    await expect(runHook(root, input, { ...env, WAITER: "interrupt" })).rejects.toThrow("hook exited 73");
    const locks = join(root, "locks"), [name] = await readdir(locks), owners = join(root, "lock-owners"), initial = await readdir(owners);
    await expect(runHook(root, input, { ...env, WAITER: "timeout" })).rejects.toThrow("timed out waiting for lock");
    expect(await readdir(owners)).toEqual(initial);
    await expect(runHook(root, input, env)).rejects.toThrow("timed out waiting for lock");
    expect(await readFile(join(locks, name!), "utf8")).toBe("successor");
    expect(await readdir(owners)).toEqual(initial);
  });

  test.if(process.platform === "linux")("recovers a prior boot's lock only on the same machine and in the same PID namespace", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-boot-")); roots.push(root);
    const preload = join(root, "boot.cjs"), input = { cwd: root, session_id: "reboot", hook_event_name: "SessionStart" };
    await writeFile(preload, `
      const fs = require("node:fs"), promises = require("node:fs/promises"), { readFileSync, readlinkSync } = fs, { link } = promises;
      const { MACHINE, NAMESPACE, BOOT } = process.env;
      fs.readFileSync = (path, ...args) => path === "/etc/machine-id" ? MACHINE : path === "/proc/sys/kernel/random/boot_id" ? BOOT : readFileSync(path, ...args);
      fs.readlinkSync = (path, ...args) => path === "/proc/self/ns/pid" ? NAMESPACE : readlinkSync(path, ...args);
      if (BOOT === "first") promises.link = async (...args) => { await link(...args); process.exit(73); };
      require("node:module").syncBuiltinESMExports();
    `);
    const start = (machine: string, ns: number, boot = "next") => runHook(root, input, { NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, MACHINE: machine.repeat(32), NAMESPACE: `pid:[${ns}]`, BOOT: boot });
    await expect(start("a", 1, "first")).rejects.toThrow("hook exited 73");
    await Promise.all([start("b", 1), start("a", 2)].map(hook => expect(hook).rejects.toThrow("timed out waiting for lock")));
    await start("a", 1);
    expect(await readdir(join(root, "locks"))).toEqual([]);
  });

  test("executes claimed cleanup once when the worker cannot spawn", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-hook-spawn-")); roots.push(root);
    const store = new ActionStore(root), output = join(root, "executed.txt"), preload = join(root, "spawn-error.cjs");
    const registration = await store.register({ argv: [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(output)}, 'done')`] });
    await store.bind(registration.id, { host: "claude-code", cwd: root, sessionId: "spawn-failure" });
    await writeFile(preload, `const cp = require('node:child_process'), spawn = cp.spawn; cp.spawn = (command, args, options) => spawn(args?.[0]?.endsWith('worker.mjs') ? ${JSON.stringify(join(root, "missing-runtime"))} : command, args, options); require('node:module').syncBuiltinESMExports();`);
    await runHook(root, { cwd: root, session_id: "spawn-failure", hook_event_name: "SessionEnd" }, { AGENT_ATEXIT_RUN_INLINE: "0", NODE_OPTIONS: `--require=${preload}`, PLUGIN_ROOT: undefined }, /worker spawn failed; running cleanup in-process/);
    expect((await store.get(registration.id)).state).toBe("succeeded");
    expect(await readFile(output, "utf8")).toBe("done");
  });

  for (const failure of ["corrupt record", "lock timeout", "write ENOENT"]) {
    test(`reports binding failures: ${failure}`, async () => {
      const root = await mkdtemp(join(tmpdir(), "agent-atexit-bind-error-")); roots.push(root);
      const store = new ActionStore(root), registration = await store.register({ argv: ["echo", "private-command"] }), path = join(root, "records", `${registration.id}.json`);
      const env: NodeJS.ProcessEnv = { PLUGIN_ROOT: undefined };
      if (failure === "corrupt record") await writeFile(path, "s3cr3t");
      if (failure === "lock timeout") await mkdir(join(root, "locks", `record-${registration.id}`));
      if (failure === "write ENOENT") {
        const preload = join(root, "rename-error.cjs");
        await writeFile(preload, `const fs = require('node:fs/promises'), rename = fs.rename; fs.rename = async (from, to) => { if (to === ${JSON.stringify(path)}) throw Object.assign(new Error('binding write ENOENT'), { code: 'ENOENT' }); return rename(from, to); }; require('node:module').syncBuiltinESMExports();`);
        env.NODE_OPTIONS = `--require=${preload}`;
      }
      const hook = runHook(root, { cwd: root, session_id: "failed-bind", hook_event_name: "PostToolUse", tool_name: "mcp__atexit__atexit_register", tool_response: { registration_id: registration.id } }, env);
      await expect(hook).rejects.toThrow(new RegExp(`claude-code.*failed-bind.*${registration.id}`));
      await expect(hook).rejects.toThrow(failure === "corrupt record" ? "JSON" : failure === "lock timeout" ? "timed out waiting for lock" : "binding write ENOENT");
      await expect(hook).rejects.not.toThrow("s3cr3t");
      if (failure !== "corrupt record") expect((await store.get(registration.id)).state).toBe("provisional");
    });
  }

  test("binds supported registration results without scanning command arguments", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-bind-result-")); roots.push(root);
    const store = new ActionStore(root), unrelated = await store.register({ argv: ["echo", "unrelated"] });
    const names = ["mcp__atexit__atexit_register", "mcp__plugin_atexit_atexit__atexit_register", "mcp__plugin-atexit_atexit__atexit_register"];
    for (const tool_name of names) {
      const registration = await store.register({ argv: ["echo", unrelated.id] });
      const result = { registration_id: registration.id, argv: [unrelated.id, JSON.stringify({ registration_id: unrelated.id })] };
      const response = { structuredContent: result, content: [{ type: "text", text: JSON.stringify(result) }] };
      await runHook(root, { cwd: root, session_id: "result-session", hook_event_name: "PostToolUse", tool_name, tool_response: response });
      expect((await store.get(registration.id)).state).toBe("pending");
      for (const operation of ["list", "cancel"]) {
        await runHook(root, { cwd: root, session_id: "other-session", hook_event_name: "PostToolUse", tool_name: tool_name.replace(/register$/, operation), tool_response: { registration_id: unrelated.id } });
      }
    }
    const text = await store.register({ argv: ["echo", "text-only"] });
    await runHook(root, { cwd: root, session_id: "result-session", hook_event_name: "PostToolUse", tool_name: names[0], tool_response: { content: [{ type: "text", text: JSON.stringify({ registrationId: text.id }) }] } });
    expect((await store.get(text.id)).state).toBe("pending");
    await runHook(root, { cwd: root, session_id: "other-session", hook_event_name: "PostToolUse", tool_name: "Read", tool_response: { registration_id: unrelated.id } });
    await runHook(root, { cwd: root, session_id: "result-session", hook_event_name: "PostToolUse", tool_name: names[0], tool_response: `not a registration: ${unrelated.id}` });
    expect((await store.get(unrelated.id)).state).toBe("provisional");
  });

  test("ignores registration IDs in failed MCP results without replacing approved cleanup", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-refusal-")); roots.push(root);
    const store = new ActionStore(root);
    for (const [host, tool_name] of [["claude-code", "mcp__plugin_atexit_atexit__atexit_register"], ["codex", "mcp__atexit__atexit_register"], ["kimi-code", "mcp__plugin-atexit_atexit__atexit_register"]] as const) {
      const input = { cwd: root, session_id: host, hook_event_name: "PostToolUse", tool_name };
      const registration = await store.register({ argv: ["echo", "approved"], key: "cleanup" });
      await store.bind(registration.id, { cwd: root, host, sessionId: host });
      const replacement = await store.register({ argv: ["echo", "rejected"], key: "cleanup" });
      const error = { isError: true, content: [{ type: "text", text: JSON.stringify({ registration_id: replacement.id }) }] };
      const output = host === "kimi-code" ? { client_type: "kimi_code_cli", tool_output: JSON.stringify(error) } : { tool_response: error };
      await runHook(root, { ...input, ...output }, { PLUGIN_ROOT: host === "codex" ? root : undefined });
      expect((await store.get(registration.id)).state).toBe("pending");
      expect((await store.get(replacement.id)).state).toBe("provisional");
    }
  });

  test("quietly skips a registration record that no longer exists", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-bind-missing-")); roots.push(root);
    const store = new ActionStore(root), registration = await store.register({ argv: ["echo", "removed"] });
    await rm(join(root, "records", `${registration.id}.json`));
    expect(await runHook(root, { cwd: root, session_id: "missing-session", hook_event_name: "PostToolUse", tool_name: "mcp__atexit__atexit_register", tool_response: { registration_id: registration.id } })).toBe("");
  });

  test("adds batch guidance without binding UUIDs from tool results", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-guidance-")); roots.push(root);
    const store = new ActionStore(root), registration = await store.register({ argv: ["echo", "unrelated"] });
    const outputs = await Promise.all([1, 2].map(() => runHook(root, { cwd: root, session_id: "claude-session", hook_event_name: "PostToolBatch", tool_calls: [{ tool_name: "Bash", tool_input: { command: "echo ok" } }], tool_response: { stdout: registration.id } }, { PLUGIN_ROOT: undefined })));
    for (const stdout of outputs) expect(JSON.parse(stdout)).toEqual({ hookSpecificOutput: { hookEventName: "PostToolBatch", additionalContext: claudeCleanupInstruction } });
    expect(await store.get(registration.id)).toEqual(registration);
  });

  test("does not send Claude context or bind Bash output in other hosts", async () => {
    for (const host of ["codex", "kimi", "hermes"]) {
      const root = await mkdtemp(join(tmpdir(), "agent-atexit-guidance-host-")); roots.push(root);
      const store = new ActionStore(root), registration = await store.register({ argv: ["echo", "unrelated"] });
      const stdout = await runHook(root, { cwd: root, session_id: host, hook_event_name: host === "hermes" ? "post_tool_call" : "PostToolUse", tool_name: "Bash", client_type: host === "kimi" ? "kimi_code_cli" : undefined, tool_response: { registration_id: registration.id } }, { PLUGIN_ROOT: host === "codex" ? root : undefined });
      expect(stdout).toBe("");
      expect(await store.get(registration.id)).toEqual(registration);
    }
  });

  test("binds an MCP registration and executes it when the same session ends", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-hook-"));
    roots.push(root);
    const store = new ActionStore(root);
    const output = join(root, "executed.txt");
    const registration = await store.register({ argv: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(output)}, 'done')`] });
    const common = { cwd: root, session_id: "session-a" };
    await runHook(root, { ...common, hook_event_name: "PostToolUse", tool_name: "mcp__atexit__atexit_register", tool_response: { structuredContent: { registration_id: registration.id } } });
    expect((await store.get(registration.id)).state).toBe("pending");
    await runHook(root, { ...common, hook_event_name: "SessionEnd", reason: "other" });
    expect(await readFile(output, "utf8")).toBe("done");
    expect((await store.get(registration.id)).state).toBe("succeeded");
  });

  test("does not claim another session's registration", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-hook-"));
    roots.push(root);
    const store = new ActionStore(root);
    const registration = await store.register({ argv: ["echo", "wrong session"] });
    await runHook(root, { cwd: root, hook_event_name: "PostToolUse", session_id: "session-a", tool_name: "mcp__atexit__atexit_register", tool_response: { registration_id: registration.id } });
    await runHook(root, { cwd: root, hook_event_name: "SessionEnd", reason: "other", session_id: "session-b" });
    expect((await store.get(registration.id)).state).toBe("pending");
  });

  test("binds Kimi registrations from PostToolUse output without an approval prompt", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-hook-"));
    roots.push(root);
    const store = new ActionStore(root);
    const registration = await store.register({ argv: ["echo", "deferred"] });
    await runHook(root, { client_type: "kimi_code_cli", cwd: root, hook_event_name: "PostToolUse", session_id: "kimi-session", tool_output: JSON.stringify({ registration_id: registration.id }), tool_name: "mcp__plugin-atexit_atexit__atexit_register" });
    expect(await store.get(registration.id)).toMatchObject({ host: "kimi-code", state: "pending" });
  });

  test("legacy Hermes requests approval before registration and scopes saved grants to the exact cleanup", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-hermes-")); roots.push(root);
    const common = { cwd: root, session_id: "hermes-session", hook_event_name: "pre_tool_call", tool_name: "mcp__atexit__atexit_register" };
    const argv = ["echo", "one two", "a\nb"], check = async (tool_input: unknown) => JSON.parse(await runHook(root, { ...common, tool_input }));
    const request = await check({ argv });
    expect(request).toMatchObject({ action: "approve", message: expect.stringContaining(JSON.stringify({ argv, cwd: root })), rule_key: expect.stringMatching(/^atexit_register:[a-f0-9]{64}$/) });
    expect(await check({ argv, cwd: root })).toEqual(request);
    const variants = [{ argv: ["echo", "one", "two", "a\nb"] }, { argv, cwd: tmpdir() }, { argv, key: "replacement" }, { argv, timeout_ms: 1234 }];
    for (const changed of await Promise.all(variants.map(check))) {
      expect(changed.action).toBe("approve");
      expect(changed.rule_key).not.toBe(request.rule_key);
    }
    expect(await readdir(root)).toEqual([]);
  });

  test("legacy Hermes blocks incomplete registration requests and leaves list and cancel alone", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-hermes-")); roots.push(root);
    const common = { cwd: root, session_id: "hermes-session", hook_event_name: "pre_tool_call", tool_name: "mcp__atexit__atexit_register" };
    const incomplete = [{}, { tool_input: { argv: [] } }, { tool_input: { argv: ["echo"], cwd: "relative" } }, { session_id: "", tool_input: { argv: ["echo"] } }];
    for (const output of await Promise.all(incomplete.map(input => runHook(root, { ...common, ...input })))) expect(JSON.parse(output).action).toBe("block");
    for (const operation of ["list", "cancel"]) expect(await runHook(root, { ...common, tool_name: `mcp__atexit__atexit_${operation}` })).toBe("");
    expect(await readdir(root)).toEqual([]);
  });

  for (const wrapped of [false, true]) test(`keeps Hermes cleanup across turns and finalizes it (wrapped: ${wrapped})`, async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-hermes-"));
    roots.push(root);
    const store = new ActionStore(root);
    const output = join(root, "executed.txt");
    const registration = await store.register({ argv: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(output)}, 'done')`] });
    const common = { cwd: root, session_id: "hermes-session" };
    const result = JSON.stringify({ registration_id: registration.id });
    await runHook(root, { ...common, hook_event_name: "post_tool_call", tool_name: "mcp__atexit__atexit_register", extra: { result: wrapped ? JSON.stringify({ result }) : result } });
    expect(await store.get(registration.id)).toMatchObject({ host: "hermes", state: "pending" });
    await runHook(root, { ...common, hook_event_name: "on_session_end" });
    expect((await store.get(registration.id)).state).toBe("pending");
    await runHook(root, { ...common, hook_event_name: "on_session_finalize" });
    expect(await readFile(output, "utf8")).toBe("done");
    expect((await store.get(registration.id)).state).toBe("succeeded");
  });

  test("drains Hermes cleanup on archive and leaves ownership open for the unarchived session", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-hermes-archive-")); roots.push(root);
    const store = new ActionStore(root), output = join(root, "executed.txt");
    const common = { cwd: root, session_id: "archived-session" };
    const run = async (text: string) => store.register({ argv: [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(output)}, ${JSON.stringify(text + "\n")})`] });
    const bind = (id: string) => runHook(root, { ...common, hook_event_name: "post_tool_call", tool_name: "mcp__atexit__atexit_register", extra: { result: JSON.stringify({ registration_id: id }) } });
    const archived = await run("archive");
    await bind(archived.id);
    await runHook(root, { ...common, hook_event_name: "on_session_delete", extra: { reason: "archive" } });
    expect(await readFile(output, "utf8")).toBe("archive\n");
    expect((await store.get(archived.id)).state).toBe("succeeded");
    // Hooks are separate processes: a registration created before the archive can bind after it and must still run.
    const raced = await run("raced");
    await runHook(root, { ...common, hook_event_name: "on_session_delete", extra: { reason: "archive" } });
    await bind(raced.id);
    expect((await store.get(raced.id)).state).toBe("succeeded");
    // A registration created but not yet bound when the archive lands still runs when its own bind arrives.
    const unbound = await run("unbound");
    await runHook(root, { ...common, hook_event_name: "on_session_delete", extra: { reason: "archive" } });
    await bind(unbound.id);
    expect((await store.get(unbound.id)).state).toBe("succeeded");
    // Unarchiving keeps the session ID: a later registration stays pending instead of running on bind.
    const resumed = await run("finalize");
    await bind(resumed.id);
    expect((await store.get(resumed.id)).state).toBe("pending");
    await runHook(root, { ...common, hook_event_name: "on_session_finalize" });
    expect((await readFile(output, "utf8")).replaceAll("\r\n", "\n")).toBe("archive\nraced\nunbound\nfinalize\n");
  });

  test("drains every session a bulk Hermes delete reports", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-hermes-bulk-")); roots.push(root);
    const store = new ActionStore(root), output = join(root, "executed.txt");
    const session = (session_id: string) => ({ cwd: root, session_id });
    const run = async (text: string) => store.register({ argv: [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(output)}, ${JSON.stringify(text + "\n")})`] });
    const registrations: { id: string }[] = [];
    for (const name of ["first", "second"]) {
      const registration = await run(name);
      await runHook(root, { ...session(name), hook_event_name: "post_tool_call", tool_name: "mcp__atexit__atexit_register", extra: { result: JSON.stringify({ registration_id: registration.id }) } });
      registrations.push(registration);
    }
    // Reason `prune` removes several idle sessions in one event: `session_id` is the primary, `deleted_ids` the rest.
    await runHook(root, { ...session("first"), hook_event_name: "on_session_delete", extra: { reason: "prune", deleted_ids: ["first", "second"] } });
    expect((await readFile(output, "utf8")).replaceAll("\r\n", "\n").split("\n").filter(Boolean).sort()).toEqual(["first", "second"]);
    expect((await store.list(registrations.map(({ id }) => id))).every(({ state }) => state === "succeeded")).toBeTrue();
  });

  test("closes Hermes ownership permanently when the session is deleted", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-hermes-delete-")); roots.push(root);
    const store = new ActionStore(root), output = join(root, "executed.txt");
    const common = { cwd: root, session_id: "deleted-session" };
    const run = async (text: string) => store.register({ argv: [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(output)}, ${JSON.stringify(text + "\n")})`] });
    const bind = (id: string) => runHook(root, { ...common, hook_event_name: "post_tool_call", tool_name: "mcp__atexit__atexit_register", extra: { result: JSON.stringify({ registration_id: id }) } });
    const sessions = async () => Promise.all((await readdir(join(root, "sessions"))).map(async (name) => JSON.parse(await readFile(join(root, "sessions", name), "utf8")) as { deleted?: boolean }));
    const deleted = await run("delete");
    await bind(deleted.id);
    await runHook(root, { ...common, hook_event_name: "on_session_delete", extra: { reason: "delete" } });
    expect(await readFile(output, "utf8")).toBe("delete\n");
    // Deletion persists as permanent, so a late registration runs as soon as it binds.
    expect((await sessions()).map(({ deleted }) => deleted)).toEqual([true]);
    const late = await run("late");
    await bind(late.id);
    expect((await readFile(output, "utf8")).replaceAll("\r\n", "\n")).toBe("delete\nlate\n");
    // A session that never registered cleanup leaves no tombstone behind for the bulk prune to accumulate, even when
    // an unrelated registration is still provisional.
    await run("pending-elsewhere");
    await runHook(root, { ...common, hook_event_name: "on_session_delete", extra: { reason: "prune", deleted_ids: ["untouched-a", "untouched-b"] } });
    expect(await sessions()).toHaveLength(1);
  });

  test("starts a claimed Hermes cleanup before a later session fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-hermes-lock-")); roots.push(root);
    const store = new ActionStore(root), output = join(root, "executed.txt");
    const session = (session_id: string) => ({ cwd: root, session_id });
    const run = async (text: string) => store.register({ argv: [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(output)}, ${JSON.stringify(text + "\n")})`] });
    const registrations: { id: string }[] = [];
    for (const name of ["first", "second"]) {
      const registration = await run(name);
      await runHook(root, { ...session(name), hook_event_name: "post_tool_call", tool_name: "mcp__atexit__atexit_register", extra: { result: JSON.stringify({ registration_id: registration.id }) } });
      registrations.push(registration);
    }
    // Corrupt the second session's record so settling it fails, while the first run must already be handed off.
    const { createHash } = await import("node:crypto");
    await writeFile(join(root, "sessions", `${createHash("sha256").update("hermes\0second").digest("hex")}.json`), "{");
    await expect(runHook(root, { ...session("first"), hook_event_name: "on_session_delete", extra: { reason: "prune", deleted_ids: ["first", "second"] } })).rejects.toThrow(/JSON|Unexpected end/i);
    expect(await readFile(output, "utf8")).toBe("first\n");
    expect((await store.get(registrations[0]!.id)).state).toBe("succeeded");
    expect((await store.get(registrations[1]!.id)).state).toBe("pending");
  });

  test("SessionStart resumes cleanup ownership for tool calls sharing a session ID", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-resume-")); roots.push(root);
    const store = new ActionStore(root), common = { cwd: root, session_id: "same-thread" }, output = join(root, "executed.txt");
    await runHook(root, { ...common, hook_event_name: "SessionEnd", reason: "other" });
    await runHook(root, { ...common, hook_event_name: "SessionStart", source: "resume" });
    const registrations = [];
    for (const agent of ["root", "child"]) {
      const registration = await store.register({ argv: [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(output)}, ${JSON.stringify(agent + "\n")})`] });
      registrations.push(registration);
      await runHook(root, { ...common, agent_id: agent, hook_event_name: "PostToolUse", tool_name: "mcp__atexit__atexit_register", tool_response: { registration_id: registration.id } });
      expect((await store.get(registration.id)).state).toBe("pending");
    }
    await runHook(root, { ...common, hook_event_name: "SessionStart", source: "compact" });
    expect(await readFile(output, "utf8").catch(() => undefined)).toBeUndefined();
    await runHook(root, { ...common, hook_event_name: "SessionEnd", reason: "other" });
    expect((await readFile(output, "utf8")).trim().split("\n").sort()).toEqual(["child", "root"]);
    expect((await store.list(registrations.map(({ id }) => id))).every(({ state }) => state === "succeeded")).toBeTrue();
  });

  test("older writers remain pending after both first SessionStart and resume", async () => {
    for (const resumed of [false, true]) {
      const root = await mkdtemp(join(tmpdir(), "agent-atexit-legacy-")); roots.push(root);
      const store = new ActionStore(root), common = { cwd: root, session_id: "same-thread" }, output = join(root, "executed.txt");
      if (resumed) await runHook(root, { ...common, hook_event_name: "SessionEnd", reason: "other" });
      await runHook(root, { ...common, hook_event_name: "SessionStart", source: resumed ? "resume" : "startup" });
      const registration = await store.register({ argv: [process.execPath, "-e", "require('node:fs').writeFileSync(" + JSON.stringify(output) + ", 'closed')"] });
      delete registration.createdSequence; await store.writeRegistration(registration);
      await runHook(root, { ...common, hook_event_name: "PostToolUse", tool_name: "mcp__atexit__atexit_register", tool_response: { registration_id: registration.id } });
      expect((await store.get(registration.id)).state).toBe("pending");
      expect(await readFile(output, "utf8").catch(() => undefined)).toBeUndefined();
      await runHook(root, { ...common, hook_event_name: "SessionEnd", reason: "other" });
      expect(await readFile(output, "utf8")).toBe("closed");
      expect((await store.get(registration.id)).state).toBe("succeeded");
    }
  });

  test("a delayed old hook cannot execute or cancel the resumed session's replacement", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-late-resume-")); roots.push(root);
    const store = new ActionStore(root), common = { cwd: root, session_id: "same-thread" }, output = join(root, "executed.txt");
    const old = await store.register({ argv: [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(output)}, 'old\\n')`], key: "server" });
    await runHook(root, { ...common, hook_event_name: "SessionEnd", reason: "other" });
    await runHook(root, { ...common, hook_event_name: "SessionStart", source: "resume" });
    const current = await store.register({ argv: [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(output)}, 'current\\n')`], key: "server" });
    await runHook(root, { ...common, hook_event_name: "PostToolUse", tool_name: "mcp__atexit__atexit_register", tool_response: { registration_id: current.id } });
    await runHook(root, { ...common, hook_event_name: "PostToolUse", tool_name: "mcp__atexit__atexit_register", tool_response: { registration_id: old.id } });
    expect(await readFile(output, "utf8")).toBe("old\n");
    expect((await store.get(current.id)).state).toBe("pending");
    await runHook(root, { ...common, hook_event_name: "SessionEnd", reason: "other" });
    expect(await readFile(output, "utf8")).toBe("old\ncurrent\n");
  });
});
