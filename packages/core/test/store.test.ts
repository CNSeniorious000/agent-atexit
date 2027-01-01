import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { cp, link, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionStore, executeRun, sessionKey } from "../src/index.ts";

const roots: string[] = [];

async function makeStore(): Promise<{ root: string; store: ActionStore }> {
  const root = await mkdtemp(join(tmpdir(), "agent-atexit-test-"));
  roots.push(root);
  return { root, store: new ActionStore(root) };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("ActionStore", () => {
  test("does not evict a live lock owner based on directory age", async () => {
    const { root, store } = await makeStore(); await store.init();
    const internals = store as unknown as { withLock: <T>(name: string, operation: () => Promise<T>) => Promise<T> };
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), path = join(root, "locks", "long-operation");
    const owner = internals.withLock("long-operation", async () => { entered.resolve(); await release.promise; });
    try {
      await entered.promise;
      const old = new Date(Date.now() - 60_000); await utimes(path, old, old);
      await expect(internals.withLock("long-operation", async () => "overlap")).rejects.toThrow("timed out waiting for lock");
      expect(await readdir(join(root, "locks"))).toEqual(["long-operation"]);
    } finally { release.resolve(); await owner; }
    expect(await internals.withLock("long-operation", async () => "successor")).toBe("successor");
    expect(await readdir(join(root, "locks"))).toEqual([]);
  });

  test("leaves old locks with unknown owners untouched", async () => {
    const { root, store } = await makeStore(); await store.init();
    const foreign = `${"0".repeat(64)}.2147483647.${"1".repeat(32)}`;
    await Promise.all([undefined, foreign, "malformed"].map(async marker => {
      const { id } = await store.register({ argv: ["echo", "pending"] }), path = join(root, "locks", `record-${id}`);
      const token = id.replaceAll("-", "");
      if (marker) {
        const owner = join(root, "lock-owners", `${token}.${marker}`);
        await writeFile(owner, token);
        await link(owner, path);
      } else await mkdir(path);
      const old = new Date(Date.now() - 60_000); await utimes(path, old, old);
      await expect(store.cancel(id)).rejects.toThrow("timed out waiting for lock");
      expect((await store.get(id)).state).toBe("provisional");
      if (marker) expect(await readFile(path, "utf8")).toBe(token);
      else expect(await readdir(path)).toEqual([]);
    }));
  });

  test("recovers both locks after a binder exits and lets only one waiter bind", async () => {
    const { root, store } = await makeStore(), binding = { cwd: root, host: "codex", sessionId: "interrupted" };
    const { id } = await store.register({ argv: ["echo", "cleanup"] });
    const source = new URL("../src/store.ts", import.meta.url).href;
    // Exit at the commit point, while bind() owns both the record and the session lock.
    const interruptedBind = `
      const { ActionStore } = await import(${JSON.stringify(source)});
      const store = new ActionStore(${JSON.stringify(root)});
      store.writeRegistration = () => process.exit(73);
      await store.bind(${JSON.stringify(id)}, ${JSON.stringify(binding)});
    `;
    // The process taking over both locks can itself be interrupted.
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await Bun.spawn([process.execPath, "-e", interruptedBind]).exited).toBe(73);
      expect(await readdir(join(root, "locks"))).toHaveLength(2);
    }
    await store.openSession(binding);
    expect((await store.get(id)).state).toBe("provisional");

    let writes = 0;
    const write = store.writeRegistration.bind(store);
    store.writeRegistration = async record => { writes++; await Bun.sleep(20); await write(record); };
    await Promise.all(Array.from({ length: 8 }, () => store.bind(id, binding)));
    expect(writes).toBe(1);
    expect((await store.get(id)).state).toBe("pending");
    expect(await readdir(join(root, "locks"))).toEqual([]);
    expect(await readdir(join(root, "lock-owners"))).toEqual([]);
  });

  test("competing processes replace and drain the same key once after interrupted takeovers", async () => {
    const { root, store } = await makeStore(), peers = 8;
    const spawn = (mode: string) => Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "compete.ts"), root, mode], { stderr: "inherit" });
    for (let i = 0; i < 2; i++) expect(await spawn("interrupt").exited).toBe(73);
    const children = Array.from({ length: peers }, () => spawn(String(peers)));
    try {
      await Promise.all(children.map(async child => { expect(await child.exited).toBe(0); }));
    } finally {
      for (const child of children) child.kill();
      await Promise.all(children.map(child => child.exited));
    }
    const records = await store.list();
    expect(records.map(record => record.state)).toEqual(["succeeded", ...Array(peers - 1).fill("cancelled")]);
    const newest = records.reduce((a, b) => a.createdSequence! > b.createdSequence! ? a : b);
    expect(newest.state).toBe("succeeded");
    expect(await readFile(join(root, "executed"), "utf8")).toBe(await readFile(join(root, newest.id), "utf8"));
    expect(await readdir(join(root, "locks"))).toEqual([]);
    expect(await readdir(join(root, "lock-owners"))).toEqual([]);
  }, 20_000);

  test("lists and claims by registration sequence when timestamps tie or the clock moves backward", async () => {
    for (const secondTime of ["2026-01-02T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]) {
      const { root, store } = await makeStore(), binding = { cwd: root, host: "test", sessionId: "ordered" };
      await store.init();
      const first = { id: "ffffffff-ffff-4fff-8fff-ffffffffffff", createdAt: "2026-01-02T00:00:00.000Z", createdSequence: 1, argv: ["echo", "first"] as [string, ...string[]], state: "provisional" as const, timeoutMs: 1_000 };
      const second = { ...first, id: "00000000-0000-4000-8000-000000000000", createdAt: secondTime, createdSequence: 2, argv: ["echo", "second"] as [string, ...string[]] };
      await store.writeRegistration(first); await store.writeRegistration(second);
      await store.bind(first.id, binding); await store.bind(second.id, binding);
      expect((await store.list()).map(({ id }) => id)).toEqual([second.id, first.id]);
      const { createdSequence, ...unrelated } = await store.register({ argv: ["echo", "unrelated"] });
      await store.writeRegistration(unrelated);
      await store.bind(unrelated.id, { ...binding, sessionId: "other" });
      expect((await store.closeAndClaim(binding))?.actionIds).toEqual([second.id, first.id]);
    }
  });

  test("keeps timestamp ordering for legacy records without registration sequences", async () => {
    const { root, store } = await makeStore(), binding = { cwd: root, host: "test", sessionId: "legacy-order" };
    const { createdSequence: firstSequence, ...first } = await store.register({ argv: ["echo", "first"] });
    const { createdSequence: secondSequence, ...second } = await store.register({ argv: ["echo", "second"] });
    await store.writeRegistration({ ...first, createdAt: "2026-01-01T00:00:00.000Z" });
    await store.writeRegistration({ ...second, createdAt: "2026-01-02T00:00:00.000Z" });
    await store.bind(first.id, binding); await store.bind(second.id, binding);
    expect((await store.closeAndClaim(binding))?.actionIds).toEqual([second.id, first.id]);
  });

  test("keeps timestamp ordering when legacy and current writers share a session", async () => {
    for (const legacyTime of ["2026-01-01T00:00:00.000Z", "2026-01-03T00:00:00.000Z"]) {
      const { root, store } = await makeStore(), binding = { cwd: root, host: "test", sessionId: "mixed-order" };
      const current = await store.register({ argv: ["echo", "current"] });
      const { createdSequence, ...legacy } = await store.register({ argv: ["echo", "legacy"] });
      await store.writeRegistration({ ...current, createdAt: "2026-01-02T00:00:00.000Z" });
      await store.writeRegistration({ ...legacy, createdAt: legacyTime });
      await store.bind(current.id, binding); await store.bind(legacy.id, binding);
      const expected = legacyTime > "2026-01-02T00:00:00.000Z" ? [legacy.id, current.id] : [current.id, legacy.id];
      expect((await store.list()).map(({ id }) => id)).toEqual(expected);
      expect((await store.closeAndClaim(binding))?.actionIds).toEqual(expected);
    }
  });

  test("resume recovers a killed owner's pending cleanup while preserving live owners and at-most-once execution", async () => {
    const { root, store } = await makeStore(), binding = { cwd: root, host: "opencode", sessionId: "crashed" }, output = join(root, "executed.txt");
    const source = new URL("../src/store.ts", import.meta.url).href;
    const argv = [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(output)}, 'once')`];
    const code = `const { ActionStore } = await import(${JSON.stringify(source)}); const store = new ActionStore(${JSON.stringify(root)}), binding = ${JSON.stringify({ ...binding, generation: "child" })}; await store.openSession(binding); const registration = await store.register({argv:${JSON.stringify(argv)}}); await store.bind(registration.id, binding); console.log(registration.id); setInterval(() => {}, 1000);`;
    const child = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "pipe" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reader = child.stdout.getReader();
      const ready = await Promise.race([reader.read(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("child did not bind cleanup")), 2_000); })]);
      reader.releaseLock(); clearTimeout(timer);
      const id = new TextDecoder().decode(ready.value).trim(), live = { ...binding, generation: "live" };
      const registration = await store.get(id), { pid, hostname } = registration.generationOwner!;
      expect(pid).toBe(child.pid);
      await store.openSession(live);
      expect(await store.closeAndClaim(live)).toBeUndefined();
      expect((await store.get(id)).state).toBe("pending");
      child.kill("SIGKILL"); await child.exited;
      const resumed = { ...binding, generation: "resumed" };
      await store.openSession(resumed);
      expect(await store.closeAndClaim(live)).toBeUndefined();
      // A PID missing here may still be live in another namespace with the same hostname.
      for (const generationOwner of [{ pid, hostname }, { pid, hostname, scope: "0".repeat(64) }]) {
        await store.writeRegistration({ ...registration, generationOwner });
        expect(await store.closeAndClaim(resumed)).toBeUndefined();
      }
      await store.writeRegistration(registration);
      const run = await store.closeAndClaim(resumed);
      expect(run?.actionIds).toEqual([id]);
      expect(await store.closeAndClaim(resumed)).toBeUndefined();
      await executeRun(root, run!.id); await executeRun(root, run!.id);
      expect(await readFile(output, "utf8")).toBe("once");
    } finally { clearTimeout(timer); child.kill("SIGKILL"); await child.exited; }
  });

  test("generation takeover fences delayed generationless bindings without invalidating duplicate starts", async () => {
    for (const previous of ["absent", "legacy", "generation"]) {
      const { root, store } = await makeStore(), binding = { cwd: root, host: "opencode", sessionId: "takeover" }, current = { ...binding, generation: "current" };
      if (previous !== "absent") await store.openSession(previous === "legacy" ? binding : { ...binding, generation: "old" });
      const stale = await store.register({ argv: ["echo", "stale"], key: "server" });
      await store.openSession(current);
      const registration = await store.register({ argv: ["echo", "current"], key: "server" });
      await store.openSession(current);
      expect((await store.bind(registration.id, current)).registration.state).toBe("pending");
      expect((await store.bind(stale.id, binding)).lateRun?.actionIds).toEqual([stale.id]);
      expect((await store.get(registration.id)).state).toBe("pending");
      expect((await store.closeAndClaim(current))?.actionIds).toEqual([registration.id]);
    }
  });

  test("the current generation recovers legacy pending records without letting a stale owner drain them", async () => {
    const { root, store } = await makeStore(), binding = { cwd: root, host: "opencode", sessionId: "upgrade" };
    const legacy = await store.register({ argv: ["echo", "legacy"] });
    await store.bind(legacy.id, binding);
    const old = { ...binding, generation: "old" }, current = { ...binding, generation: "current" };
    await store.openSession(old); await store.openSession(current);
    const registration = await store.register({ argv: ["echo", "current"] });
    await store.bind(registration.id, current);
    expect(await store.closeAndClaim(old)).toBeUndefined();
    expect((await store.get(legacy.id)).state).toBe("pending");
    expect(new Set((await store.closeAndClaim(current))?.actionIds)).toEqual(new Set([legacy.id, registration.id]));
    expect(await store.closeAndClaim(current)).toBeUndefined();
  });

  test("a delayed open cannot overwrite a newer generation even after it closes", async () => {
    for (const closeNewer of [false, true]) {
      const { root, store } = await makeStore(), newer = new ActionStore(root), binding = { cwd: root, host: "opencode", sessionId: "reversed" };
      const old = { ...binding, generation: "old" }, current = { ...binding, generation: "current" };
      // Pause after ticket allocation but before lock acquisition to deterministically reverse the opens.
      const internals = store as unknown as { withSessionLock: <T>(key: string, operation: () => Promise<T>) => Promise<T> };
      const lock = internals.withSessionLock.bind(store), reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      internals.withSessionLock = async (key, operation) => { reached.resolve(); await release.promise; return lock(key, operation); };
      const opening = store.openSession(old);
      try {
        await reached.promise; await newer.openSession(current);
        if (closeNewer) await newer.closeAndClaim(current);
      } finally { release.resolve(); await opening; }
      const registration = await newer.register({ argv: ["echo", "current"] });
      const bound = await newer.bind(registration.id, current);
      expect(bound.registration.state).toBe(closeNewer ? "claimed" : "pending");
      const stale = await store.register({ argv: ["echo", "stale"] });
      expect((await store.bind(stale.id, old)).lateRun?.actionIds).toEqual([stale.id]);
      expect(await store.closeAndClaim(old)).toBeUndefined();
      if (!closeNewer) expect((await newer.closeAndClaim(current))?.actionIds).toEqual([registration.id]);
    }
  });

  test("rejects traversal IDs before lock recovery or run-lock creation touches sibling files", async () => {
    const { root } = await makeStore(), store = new ActionStore(join(root, "state")), victim = join(root, "victim");
    await store.init(); await mkdir(victim); await writeFile(join(victim, "keep.txt"), "untouched");
    const old = new Date(Date.now() - 60_000); await utimes(victim, old, old);
    const invalid = "../../../../victim", binding = { cwd: root, host: "test", sessionId: "invalid-id" };
    for (const operation of [() => store.cancel(invalid), () => store.bind(invalid, binding), () => store.acquireRun("../../victim/injected")]) {
      await expect(operation()).rejects.toThrow("invalid");
      expect(await readFile(join(victim, "keep.txt"), "utf8")).toBe("untouched");
      expect(await readdir(victim)).toEqual(["keep.txt"]);
    }
    expect(await readdir(join(root, "state/locks"))).toEqual([]);
    expect(await readdir(join(root, "state/runs"))).toEqual([]);
  });

  test("registers, binds, lists, and cancels a command", async () => {
    const { store } = await makeStore();
    const provisional = await store.register({ argv: ["echo", "hello"], key: "server" });
    expect(provisional.state).toBe("provisional");
    const bound = await store.bind(provisional.id, { cwd: "/tmp", host: "test", sessionId: "session-a" });
    expect(bound.registration).toMatchObject({ cwd: "/tmp", host: "test", state: "pending" });
    expect((await store.list([provisional.id]))[0]?.id).toBe(provisional.id);
    expect((await store.cancel(provisional.id)).cancelled).toBeTrue();
    expect((await store.closeAndClaim({ cwd: "/tmp", host: "test", sessionId: "session-a" }))).toBeUndefined();
  });

  test("replaces an older pending action with the same key", async () => {
    const { store } = await makeStore();
    const binding = { cwd: "/tmp", host: "test", sessionId: "session-a" };
    const first = await store.register({ argv: ["echo", "first"], key: "server" });
    await store.bind(first.id, binding);
    const second = await store.register({ argv: ["echo", "second"], key: "server" });
    await store.bind(second.id, binding);
    expect((await store.get(first.id)).state).toBe("cancelled");
    expect((await store.get(second.id)).state).toBe("pending");
  });

  test("a warm index skips unrelated history but still discovers provisional and legacy writes", async () => {
    const { root, store } = await makeStore(), binding = { cwd: root, host: "test", sessionId: "target" };
    const key = sessionKey(binding.host, binding.sessionId), other = sessionKey(binding.host, "other");
    const first = await store.register({ argv: ["echo", "first"], key: "server" });
    const pending = { ...first, state: "pending" as const, boundAt: first.createdAt };
    const history = Array.from({ length: 64 }, (_, i) => ({ ...pending, id: crypto.randomUUID(), sessionKey: i ? other : key, state: i ? "pending" as const : "cancelled" as const }));
    await Promise.all(history.map(record => store.writeRegistration(record)));
    const unbound = { ...binding, sessionId: "unbound" };
    await store.settle([unbound], "delete");
    const fence = join(root, "sessions", sessionKey(unbound.host, unbound.sessionId) + ".json");
    expect(JSON.parse(await readFile(fence, "utf8")).deleted).toBe(true);
    const { records: index } = JSON.parse(await readFile(join(root, "record-index.json"), "utf8"));
    expect(index[first.id]).toBeUndefined();
    expect(index[history[0]!.id]).toEqual({ sessionKey: key, settled: true });
    expect(index[history[1]!.id]).toEqual({ sessionKey: other, settled: false });

    // A pre-index writer can bind a provisional record or publish a new one between two hook processes.
    const legacy = { ...pending, id: crypto.randomUUID(), sessionKey: key, key: "other" };
    await store.writeRegistration({ ...pending, sessionKey: key });
    await store.writeRegistration(legacy);
    const fresh = new ActionStore(root);
    const reads = spyOn(await import("node:fs/promises"), "readFile");
    try {
      const { registration } = await fresh.registerAndBind({ argv: ["echo", "second"], key: "server" }, binding, new AbortController().signal);
      expect((await fresh.closeAndClaim(binding))?.actionIds).toEqual([registration.id, legacy.id]);
      const paths = reads.mock.calls.map(([path]) => String(path)).filter(path => path.startsWith(join(root, "records")));
      expect(new Set(paths)).toEqual(new Set([first, legacy, registration].map(record => join(root, "records", record.id + ".json"))));
    } finally { reads.mockRestore(); }
    expect((await fresh.get(first.id)).state).toBe("cancelled");
    expect(await fresh.list()).toHaveLength(history.length + 3);
    expect((await fresh.closeAndClaim({ ...binding, sessionId: "other" }))?.actionIds).toHaveLength(history.length - 1);
  });

  test("a transient read failure cannot leave two cleanups pending for one key", async () => {
    const { root, store } = await makeStore(), binding = { cwd: root, host: "test", sessionId: "replace" };
    const signal = new AbortController().signal;
    const { registration } = await store.registerAndBind({ argv: ["echo", "first"], key: "server" }, binding, signal);
    const path = join(root, "records", registration.id + ".json");
    const replace = () => store.registerAndBind({ argv: ["echo", "second"], key: "server" }, binding, signal);
    await writeFile(path, "null");
    await expect(replace()).rejects.toThrow("cannot safely replace");
    await rm(path);
    await mkdir(path);
    await expect(replace()).rejects.toThrow("cannot safely replace");
    await rm(path, { recursive: true });
    await store.writeRegistration(registration);
    expect((await store.closeAndClaim(binding))?.actionIds).toEqual([registration.id]);
  });

  test("unreadable records and successors do not block disposal of healthy commands", async () => {
    const { root, store } = await makeStore(), binding = { cwd: root, host: "hermes", sessionId: "healthy" };
    const signal = new AbortController().signal;
    const first = await store.registerAndBind({ argv: ["echo", "first"], key: "server" }, binding, signal);
    // A directory rejects readFile even when the test process can read permission-restricted files.
    const unreadable = crypto.randomUUID();
    await mkdir(join(root, "records", unreadable + ".json"));
    await store.writeRegistration({ ...first.registration, id: crypto.randomUUID(), state: "cancelled", replacementId: unreadable });
    const runs = await store.settle([binding], "archive");
    expect(runs.map(run => run.actionIds)).toEqual([[first.registration.id]]);
  });

  test("an indexed cancellation with a missing successor remains recoverable after a restart", async () => {
    const { root, store } = await makeStore(), binding = { cwd: root, host: "test", sessionId: "staged" };
    const { registration } = await store.registerAndBind({ argv: ["echo", "original"], key: "server" }, binding, new AbortController().signal);
    await store.writeRegistration({ ...registration, state: "cancelled", replacementId: crypto.randomUUID() });
    await Promise.all(Array.from({ length: 64 }, () => store.writeRegistration({ ...registration, id: crypto.randomUUID(), state: "cancelled" })));
    await store.closeAndClaim({ ...binding, sessionId: "other" });
    const fresh = new ActionStore(root);
    expect((await fresh.closeAndClaim(binding))?.actionIds).toEqual([registration.id]);
    expect(await fresh.closeAndClaim(binding)).toBeUndefined();
  });

  test("missing or corrupt hints cannot suppress cleanup or a Hermes delete fence", async () => {
    const { root, store } = await makeStore(), binding = { cwd: root, host: "hermes", sessionId: "deleted" };
    const signal = new AbortController().signal, input = { argv: ["echo", "test"] as [string, string] };
    const { registration } = await store.registerAndBind(input, binding, signal);
    await Promise.all(Array.from({ length: 64 }, () => store.writeRegistration({ ...registration, id: crypto.randomUUID(), state: "cancelled" })));
    await writeFile(join(root, "record-index.json"), "{");
    expect((await store.closeAndClaim(binding))?.actionIds).toEqual([registration.id]);
    // A sweep must preserve the delete fence even when the session has no pending records or session file.
    await rm(join(root, "sessions", registration.sessionKey! + ".json"));
    await new ActionStore(root).settle([binding, { ...binding, sessionId: "unused" }], "delete");
    expect(await readdir(join(root, "sessions"))).toEqual([registration.sessionKey + ".json"]);
    await store.openSession(binding);
    const late = await store.registerAndBind(input, binding, signal);
    expect(late.lateRun?.actionIds).toEqual([late.registration.id]);
  });

  test("a damaged owner hint or a failed cache write cannot hide a pending registration", async () => {
    const { root, store } = await makeStore(), binding = { cwd: root, host: "test", sessionId: "session" };
    const path = join(root, "record-index.json");
    const { registration } = await store.registerAndBind({ argv: ["echo", "pending"] }, binding, new AbortController().signal);
    await Promise.all(Array.from({ length: 64 }, () => store.writeRegistration({ ...registration, id: crypto.randomUUID(), state: "cancelled" })));
    await store.closeAndClaim({ ...binding, sessionId: "other" });
    const snapshot = JSON.parse(await readFile(path, "utf8"));
    snapshot.records[registration.id].sessionKey = sessionKey("test", "other");
    await writeFile(path, JSON.stringify(snapshot));
    expect((await new ActionStore(root).closeAndClaim(binding))?.actionIds).toEqual([registration.id]);
    await rm(path);
    await mkdir(path);
    const next = { ...binding, sessionId: "next" };
    const result = await store.registerAndBind({ argv: ["echo", "other"] }, next, new AbortController().signal);
    expect((await store.closeAndClaim(next))?.actionIds).toEqual([result.registration.id]);
    expect((await readdir(root)).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });

  test("a delayed bind cannot displace a newer cleanup with the same key", async () => {
    const { store } = await makeStore(), binding = { cwd: "/tmp", host: "test", sessionId: "session-a" };
    const older = await store.register({ argv: ["echo", "older"], key: "server" });
    const newer = await store.register({ argv: ["echo", "newer"], key: "server" });
    await store.bind(newer.id, binding);
    expect((await store.bind(older.id, binding)).registration.state).toBe("cancelled");
    expect((await store.closeAndClaim(binding))?.actionIds).toEqual([newer.id]);
  });

  test("a failed replacement write preserves the previous cleanup", async () => {
    const { root, store } = await makeStore(), binding = { cwd: "/tmp", host: "test", sessionId: "session-a" };
    const signal = new AbortController().signal;
    const { registration } = await store.registerAndBind({ argv: ["echo", "original"], key: "server" }, binding, signal);
    const write = store.writeRegistration.bind(store);
    store.writeRegistration = async record => {
      if (record.id !== registration.id && record.state === "pending") throw new Error("replacement write failed");
      await write(record);
    };
    await expect(store.registerAndBind({ argv: ["echo", "replacement"], key: "server" }, binding, signal)).rejects.toThrow("replacement write failed");
    expect(JSON.parse(await readFile(join(root, "records", registration.id + ".json"), "utf8"))).toEqual(registration);
    expect((await store.closeAndClaim(binding))?.actionIds).toEqual([registration.id]);
  });

  test("an interrupted replacement takes effect only once the successor is bound", async () => {
    const { root, store } = await makeStore(), before = await makeStore(), after = await makeStore();
    const binding = { cwd: "/tmp", host: "test", sessionId: "session-a" };
    const first = await store.register({ argv: ["echo", "original"], key: "server" });
    await store.bind(first.id, binding);
    const next = await store.register({ argv: ["echo", "replacement"], key: "server" });
    // Capture what a restarted worker sees on each side of the atomic write, before any finalization.
    const write = store.writeRegistration.bind(store);
    store.writeRegistration = async record => {
      if (record.id !== next.id) return write(record);
      await cp(join(root, "records"), join(before.root, "records"), { recursive: true });
      await write(record);
      await cp(join(root, "records"), join(after.root, "records"), { recursive: true });
    };
    await store.bind(next.id, binding);
    expect(JSON.parse(await readFile(join(root, "records", first.id + ".json"), "utf8"))).not.toHaveProperty("replacementId");
    expect((await before.store.closeAndClaim(binding))?.actionIds).toEqual([first.id]);
    // Older workers claim every pending file without inspecting replacement links.
    expect(JSON.parse(await readFile(join(after.root, "records", first.id + ".json"), "utf8")).state).toBe("cancelled");
    expect((await after.store.closeAndClaim(binding))?.actionIds).toEqual([next.id]);
  });

  test("claims a session once under concurrent close calls", async () => {
    const { store } = await makeStore();
    const binding = { cwd: "/tmp", host: "test", sessionId: "session-a" };
    const registrations = await Promise.all(["a", "b", "c"].map(async (value) => store.register({ argv: ["echo", value] })));
    await Promise.all(registrations.map(async (registration) => store.bind(registration.id, binding)));
    const runs = (await Promise.all([store.closeAndClaim(binding), store.closeAndClaim(binding)])).filter((run) => run !== undefined);
    expect(runs).toHaveLength(1);
    expect(new Set(runs[0]!.actionIds)).toEqual(new Set(registrations.map((registration) => registration.id)));
    expect((await store.closeAndClaim(binding))).toBeUndefined();
  });

  test("claims a late binding after the session is already closed", async () => {
    const { store } = await makeStore();
    const binding = { cwd: "/tmp", host: "test", sessionId: "session-a" };
    await store.closeAndClaim(binding);
    const registration = await store.register({ argv: ["echo", "late"] });
    const result = await store.bind(registration.id, binding);
    expect(result.lateRun?.actionIds).toEqual([registration.id]);
    expect(result.registration.state).toBe("claimed");
  });

  test("keeps delayed pre-resume cleanup separate from the same-key replacement with identical or backward timestamps", async () => {
    try {
      for (const resumedTime of ["2026-09-17T00:00:00Z", "2025-01-01T00:00:00Z"]) {
        setSystemTime(new Date("2026-09-17T00:00:00Z"));
        const { root, store } = await makeStore(), binding = { cwd: root, host: "test", sessionId: "resumed" }, output = join(root, "executed.txt");
        await store.closeAndClaim(binding);
        const old = await store.register({ argv: [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(output)}, 'old\\n')`], key: "server" });
        await store.openSession(binding);
        setSystemTime(new Date(resumedTime));
        const current = await store.register({ argv: [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(output)}, 'current\\n')`], key: "server" });
        expect(current.createdAt <= old.createdAt).toBeTrue();
        expect(current.createdSequence! > old.createdSequence!).toBeTrue();
        expect((await store.bind(current.id, binding)).registration.state).toBe("pending");
        const late = await store.bind(old.id, binding);
        expect(late.lateRun?.actionIds).toEqual([old.id]);
        expect((await store.get(current.id)).state).toBe("pending");
        await executeRun(root, late.lateRun!.id);
        expect(await readFile(output, "utf8")).toBe("old\n");
        const run = await store.closeAndClaim(binding);
        expect(run?.actionIds).toEqual([current.id]);
        await executeRun(root, run!.id);
        expect(await readFile(output, "utf8")).toBe("old\ncurrent\n");
      }
    } finally { setSystemTime(); }
  });

  test("keeps unknown legacy cleanup pending at first start and resume without replacing a current fallback", async () => {
    for (const resumed of [false, true]) for (const oldOrder of [undefined, 10_000]) {
      const { root, store } = await makeStore(), binding = { cwd: root, host: "test", sessionId: "mixed" }, output = join(root, "executed.txt");
      if (resumed) await store.closeAndClaim(binding);
      await store.openSession(binding);
      const session = JSON.parse(await readFile(join(root, "sessions", sessionKey(binding.host, binding.sessionId) + ".json"), "utf8")) as { openedSequence?: number };
      expect(session.openedSequence !== undefined).toBe(resumed);
      const current = await store.register({ argv: [process.execPath, "-e", "require('node:fs').appendFileSync(" + JSON.stringify(output) + ", 'current\\n')"], key: "server" });
      await store.bind(current.id, binding);
      const legacy = { ...await store.register({ argv: [process.execPath, "-e", "require('node:fs').appendFileSync(" + JSON.stringify(output) + ", 'legacy\\n')"], key: "server" }), createdOrder: oldOrder };
      delete legacy.createdSequence; await store.writeRegistration(legacy);
      if (oldOrder !== undefined) await writeFile(join(root, "order.json"), String(oldOrder));
      const bound = await store.bind(legacy.id, binding);
      expect(bound.lateRun).toBeUndefined(); expect(bound.registration.state).toBe("pending");
      expect((await store.get(current.id)).state).toBe("pending");
      expect(await readFile(output, "utf8").catch(() => undefined)).toBeUndefined();
      await executeRun(root, (await store.closeAndClaim(binding))!.id);
      expect((await readFile(output, "utf8")).trim().split("\n").sort()).toEqual(["current", "legacy"]);
    }
  });

  test("allocates unique sequences across processes and survives a rolled-back hint and old counter writes", async () => {
    const { root, store } = await makeStore(), source = new URL("../src/store.ts", import.meta.url).href;
    const code = "const { ActionStore } = await import(" + JSON.stringify(source) + "); const store = new ActionStore(" + JSON.stringify(root) + "); console.log(JSON.stringify((await Promise.all(Array.from({length:6}, () => store.register({argv:['echo','deferred']})))).map(record => record.createdSequence)));";
    const children = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "pipe" }));
    try {
      const batches = await Promise.all(children.map(async (child) => {
        const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        expect(stderr).toBe(""); expect(code).toBe(0); return JSON.parse(stdout) as number[];
      }));
      const sequences = batches.flat();
      expect(new Set(sequences).size).toBe(24);
      await writeFile(join(root, "sequence.json"), "0\n"); await writeFile(join(root, "order.json"), "999999\n");
      const registration = await store.register({ argv: ["echo", "after rollback"] });
      expect(registration.createdSequence).toBe(Math.max(...sequences) + 1);
      expect(await readFile(join(root, "order.json"), "utf8")).toBe("999999\n");
    } finally { for (const child of children) child.kill(); await Promise.all(children.map((child) => child.exited)); }
  });

  test("a killed allocator leaves a consumed ticket without blocking another session", async () => {
    const { root, store } = await makeStore(), binding = { cwd: root, host: "test", sessionId: "resumed" }, source = new URL("../src/store.ts", import.meta.url).href;
    await store.closeAndClaim(binding);
    const code = [
      "import { mock } from 'bun:test'; import * as fs from 'node:fs/promises'; const rename = fs.rename;",
      "mock.module('node:fs/promises', () => ({ ...fs, rename: async (...args) => { if (args[1] === " + JSON.stringify(join(root, "sequence.json")) + ") { console.log('reserved'); setInterval(() => {}, 1000); await new Promise(() => {}); } return rename(...args); } }));",
      "const { ActionStore } = await import(" + JSON.stringify(source) + "); await new ActionStore(" + JSON.stringify(root) + ").register({argv:['echo','interrupted']});",
    ].join("\n");
    const child = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "pipe" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reader = child.stdout.getReader();
      const ready = await Promise.race([reader.read(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("allocator did not reserve a ticket")), 2_000); })]);
      reader.releaseLock(); expect(new TextDecoder().decode(ready.value).trim()).toBe("reserved");
      child.kill("SIGKILL"); await child.exited;
      const started = performance.now(), current = await store.register({ argv: ["echo", "current"] });
      await store.openSession(binding);
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(current.createdSequence).toBe(2);
      expect(await readdir(join(root, "orders"))).toHaveLength(3);
      expect(await readdir(join(root, "locks"))).toEqual([]);
    } finally { clearTimeout(timer); child.kill("SIGKILL"); await child.exited; }
  });

  test("duplicate SessionStart preserves a live provisional registration", async () => {
    const { root, store } = await makeStore(), binding = { cwd: root, host: "test", sessionId: "live" }, output = join(root, "executed.txt");
    await store.openSession(binding);
    const registration = await store.register({ argv: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(output)}, 'closed')`] });
    await store.openSession(binding);
    const bound = await store.bind(registration.id, binding);
    expect(bound.registration.state).toBe("pending");
    expect(bound.lateRun).toBeUndefined();
    expect(await readFile(output, "utf8").catch(() => undefined)).toBeUndefined();
    await executeRun(root, (await store.closeAndClaim(binding))!.id);
    expect(await readFile(output, "utf8")).toBe("closed");
  });

  test("a resumed session still claims concurrent bind and close exactly once", async () => {
    const { root, store } = await makeStore(), binding = { cwd: root, host: "test", sessionId: "racing" }, output = join(root, "executed.txt");
    await store.closeAndClaim(binding); await store.openSession(binding);
    const registration = await store.register({ argv: [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(output)}, 'once')`] });
    const [bound, closed] = await Promise.all([store.bind(registration.id, binding), store.closeAndClaim(binding)]);
    const runs = [bound.lateRun, closed].filter((run) => run !== undefined);
    expect(runs).toHaveLength(1); expect(runs[0]!.actionIds).toEqual([registration.id]);
    await executeRun(root, runs[0]!.id);
    expect(await readFile(output, "utf8")).toBe("once");
    expect(await store.closeAndClaim(binding)).toBeUndefined();
  });
});

describe("executeRun", () => {
  test("executes commands in LIFO order and never starts a run twice", async () => {
    const { root, store } = await makeStore();
    const output = join(root, "order.txt");
    const binding = { cwd: root, host: "test", sessionId: "session-a" };
    const first = await store.register({ argv: [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(output)}, 'first\\n')`] });
    await store.bind(first.id, binding);
    await new Promise((resolve) => setTimeout(resolve, 2));
    const second = await store.register({ argv: [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(output)}, 'second\\n')`] });
    await store.bind(second.id, binding);
    const run = await store.closeAndClaim(binding);
    expect(run).toBeDefined();
    expect((await executeRun(root, run!.id)).alreadyStarted).toBeFalse();
    expect(await readFile(output, "utf8")).toBe("second\nfirst\n");
    expect((await store.get(second.id)).state).toBe("succeeded");
    expect(await readFile(store.logPath(second.id), "utf8")).toContain(JSON.stringify(second.argv));
    expect((await executeRun(root, run!.id)).alreadyStarted).toBeTrue();
    expect(await readFile(output, "utf8")).toBe("second\nfirst\n");
  });

  test("does not retry a claimed run after a crash marker", async () => {
    const { root, store } = await makeStore();
    const output = join(root, "should-not-exist.txt");
    const binding = { cwd: root, host: "test", sessionId: "session-a" };
    const registration = await store.register({ argv: [process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(output)}, 'duplicate')`] });
    await store.bind(registration.id, binding);
    const run = await store.closeAndClaim(binding);
    expect(run).toBeDefined();
    await (await store.acquireRun(run!.id))!.close();
    expect((await executeRun(root, run!.id)).alreadyStarted).toBeTrue();
    expect(await readFile(output, "utf8").catch(() => undefined)).toBeUndefined();
    expect((await store.get(registration.id)).state).toBe("claimed");
  });
});
