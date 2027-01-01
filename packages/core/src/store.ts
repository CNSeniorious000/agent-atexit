import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { chmod, link, lstat, mkdir, open, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { hostname, networkInterfaces } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { sessionKey } from "./paths.ts";
import type { BindResult, CancelResult, RegisterInput, RegistrationRecord, RunRecord, SessionBinding } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1_000;
const SCAN_BATCH = 64;

type StoredRegistration = RegistrationRecord & { replacementId?: string };
type RecordIndex = Record<string, { sessionKey?: string; settled: boolean }>;

// A damaged but parseable session key could otherwise hide a pending cleanup.
function indexChecksum(index: RecordIndex): string {
  return createHash("sha256").update(JSON.stringify(index)).digest("hex");
}

interface SessionRecord {
  generation?: string;
  openOrder?: number;
  deleted?: boolean;
  closedAt?: string;
  openedSequence?: number;
  archivedSequence?: number;
  cwd: string;
  host: string;
  sessionKey: string;
}

export function validateRegisterInput(input: RegisterInput): void {
  if (!Array.isArray(input.argv) || input.argv.length === 0 || input.argv[0].length === 0 || input.argv.some((part) => typeof part !== "string")) throw new Error("argv must start with a non-empty executable string");
  if (input.cwd !== undefined && !isAbsolute(input.cwd)) throw new Error("cwd must be an absolute path");
  if (input.key !== undefined && (input.key.length === 0 || input.key.length > 128)) throw new Error("key must contain 1-128 characters");
  if (input.timeoutMs !== undefined && (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 100 || input.timeoutMs > MAX_TIMEOUT_MS)) throw new Error(`timeoutMs must be an integer from 100 to ${MAX_TIMEOUT_MS}`);
}

async function atomicWrite(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  try {
    await chmod(temporary, 0o600);
    // Never unlink the destination. Readers need an atomic snapshot.
    await retryWindowsBusy(() => rename(temporary, path));
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

async function retryWindowsBusy(operation: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { return await operation(); }
    catch (error) {
      if (!windowsBusy(error) || attempt === 20) throw error;
      await delay(25);
    }
  }
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code) : undefined;
}

function sortRegistrations(registrations: RegistrationRecord[]): RegistrationRecord[] {
  // 旧 writer 的序号不可比较；整组回退，避免逐对回退破坏比较器的传递性。
  const sequenced = registrations.every((registration) => registration.createdSequence !== undefined);
  return registrations.sort((left, right) => (sequenced ? right.createdSequence! - left.createdSequence! : 0) || right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
}

function processExited(pid: number): boolean {
  // PID reuse and permission errors are ambiguous. Only ESRCH proves the owner is gone.
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > (process.platform === "win32" ? 0xffffffff : 0x7fffffff)) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return errorCode(error) === "ESRCH"; }
}

function abandonedGeneration({ generationOwner: owner }: RegistrationRecord): boolean {
  return owner?.scope === scope && owner.hostname === hostname() && processExited(owner.pid);
}

function linuxHostId(): string {
  try {
    const id = readFileSync("/etc/machine-id", "utf8").trim();
    if (/^[a-f0-9]{32}$/.test(id) && id !== "0".repeat(32)) return id;
  } catch { /* Minimal container images may have no machine ID. Limit recovery to this boot. */ }
  return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
}

function ownerScope(): string {
  // Hostnames can repeat across machines, and containers can have disjoint PID namespaces on one machine.
  const hash = createHmac("sha256", "agent-atexit/lock-owner").update(`${process.platform}\0${hostname()}\0`);
  try {
    if (process.platform === "linux") return hash.update(linuxHostId()).update("\0").update(readlinkSync("/proc/self/ns/pid")).digest("hex");
    const addresses = Object.values(networkInterfaces()).flatMap(entries => entries?.filter(n => !n.internal && n.mac !== "00:00:00:00:00:00").map(n => n.mac) ?? []);
    if (addresses.length) return hash.update([...new Set(addresses)].sort().join(",")).digest("hex");
  } catch { /* Without a comparable process namespace, only manual recovery is safe. */ }
  return randomBytes(32).toString("hex");
}

const scope = ownerScope();

function windowsBusy(error: unknown): boolean {
  return process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(errorCode(error) ?? "");
}

async function abandonedOwner(directory: string, path: string): Promise<{ id: string; previous: string } | undefined> {
  try {
    // Older locks are directories with no owner information. Never replace one, even when empty.
    const lock = await lstat(path, { bigint: true });
    if (!lock.isFile() || lock.size !== 32n) return;
    const id = await readFile(path, "utf8");
    if (!/^[a-f0-9]{32}$/.test(id)) return;
    const owners = (await readdir(directory)).filter(name => name.startsWith(`${id}.`));
    if (owners.length !== 1) return;
    const match = /^([a-f0-9]{64})\.([1-9]\d*)\.[a-f0-9]{32}$/.exec(owners[0]!.slice(id.length + 1));
    if (!match || match[1] !== scope || !processExited(Number(match[2]))) return;
    // The owner might have unlinked the public name before exiting. Check the two links after ESRCH.
    const previous = join(directory, owners[0]!);
    const owner = await lstat(previous, { bigint: true });
    if (owner.nlink !== 2n || owner.dev !== lock.dev || owner.ino !== lock.ino) return;
    return { id, previous };
  } catch (error) {
    if (errorCode(error) !== "ENOENT" && !windowsBusy(error)) throw error;
  }
}

async function takeAbandonedLock(directory: string, path: string, candidate: string, deadline: number): Promise<string[] | undefined> {
  const first = await abandonedOwner(directory, path);
  if (!first) return;
  const chain = [path];
  let owner = first;
  while (Date.now() <= deadline) {
    // Competing renames can follow the same open file on Windows. Only one link can fill a given successor slot.
    const next = join(directory, `next-${owner.id}`);
    if (chain.includes(next)) return;
    chain.push(owner.previous, next);
    try { await link(candidate, next); }
    catch (error) {
      if (errorCode(error) !== "EEXIST" && !windowsBusy(error)) throw error;
      const successor = await abandonedOwner(directory, next);
      if (!successor) return;
      owner = successor;
      continue;
    }
    // A delayed waiter can recreate a slot after release. It must never unlock a different generation.
    let current = false;
    try {
      current = await readFile(path, "utf8") === first.id;
      if (current) return chain;
    } catch (error) {
      if (!["ENOENT", "EISDIR"].includes(errorCode(error) ?? "") && !windowsBusy(error)) throw error;
    } finally {
      if (!current) await retryWindowsBusy(() => unlink(next));
    }
    return;
  }
}

export class ActionStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  async init(): Promise<void> {
    await Promise.all(["records", "runs", "locks", "lock-owners", "sessions", "logs"].map((directory) => mkdir(join(this.root, directory), { recursive: true, mode: 0o700 })));
    await chmod(this.root, 0o700);
  }

  async register(input: RegisterInput): Promise<RegistrationRecord> {
    const registration = await this.prepareRegistration(input);
    await this.writeRegistration(registration);
    return registration;
  }

  // Native hosts know the owner up front, so no provisional record has to survive between calls.
  async registerAndBind(input: RegisterInput, binding: SessionBinding, signal: AbortSignal): Promise<BindResult> {
    return this.bindRecord(await this.prepareRegistration(input), binding, signal);
  }

  private async prepareRegistration(input: RegisterInput): Promise<RegistrationRecord> {
    validateRegisterInput(input);
    await this.init();
    return {
      argv: [...input.argv] as [string, ...string[]],
      createdAt: new Date().toISOString(),
      createdSequence: await this.nextSequence(),
      id: randomUUID(),
      state: "provisional",
      timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.key === undefined ? {} : { key: input.key }),
    };
  }

  async bind(id: string, binding: SessionBinding): Promise<BindResult> {
    await this.init();
    return this.withRecordLock(id, async () => {
      const current = await this.get(id);
      if (current.state !== "provisional") return { registration: current };
      return this.bindRecord(current, binding);
    });
  }

  private async bindRecord(current: RegistrationRecord, binding: SessionBinding, signal?: AbortSignal): Promise<BindResult> {
    const key = sessionKey(binding.host, binding.sessionId);
    return this.withSessionLock(key, async () => {
      const session = await this.getSession(key);
      // Old writers have no comparable sequence; keep their cleanup pending without letting it replace a current fallback.
      // An archive keeps ownership open, so a registration created before it but bound after it (hooks are separate
      // processes) would otherwise stay pending forever.
      const late = Boolean(session?.closedAt) || (binding.generation !== undefined && session?.generation !== binding.generation) || (session?.openedSequence !== undefined && current.createdSequence !== undefined && current.createdSequence < session.openedSequence) || (session?.archivedSequence !== undefined && current.createdSequence !== undefined && current.createdSequence < session.archivedSequence);
      const order = current.createdSequence;
      const matches = current.key && order !== undefined && !late ? (await this.scanRecords(key, current)).pending : [];
      // Binding can run out of order. An earlier call must never evict a newer pending command.
      const superseded = order !== undefined && matches.some(record => record.createdSequence !== undefined && record.createdSequence > order);
      const replaced = superseded ? [] : matches;
      const now = new Date().toISOString();
      const registration: RegistrationRecord = { ...current, ...(binding.generation === undefined ? {} : { generation: binding.generation, generationOwner: { pid: process.pid, hostname: hostname(), scope } }), boundAt: now, cwd: current.cwd ?? binding.cwd, host: binding.host, sessionKey: key, ...(superseded ? { state: "cancelled", cancelledAt: now } : { state: "pending" }) };
      signal?.throwIfAborted();
      // Older workers claim every pending file. Retire the old files first, but let get() recover them until the new binding commits.
      const staged: RegistrationRecord[] = [];
      let committed = false;
      try {
        for (const record of replaced) {
          await this.writeRegistration({ ...record, state: "cancelled", cancelledAt: now, replacementId: current.id });
          staged.push(record);
        }
        signal?.throwIfAborted();
        await this.writeRegistration(registration);
        committed = true;
      } finally {
        // Remove the temporary links and restore plain pending files on failure. A remaining link is safe to read.
        for (const record of staged) {
          await this.writeRegistration(committed ? { ...record, state: "cancelled", cancelledAt: now } : record).catch(error => console.error("atexit: could not finalize replacement", record.id, error));
        }
      }
      if (!late) return { registration };
      const lateRun = await this.claimPendingLocked(key, binding.host, current.id);
      return { registration: await this.get(current.id), ...(lateRun === undefined ? {} : { lateRun }) };
    });
  }

  async openSession(binding: SessionBinding): Promise<void> {
    await this.init();
    // Reserve before waiting for the session lock: lock acquisition can reverse competing opens.
    const openOrder = binding.generation === undefined ? undefined : await this.nextSequence();
    const key = sessionKey(binding.host, binding.sessionId);
    await this.withSessionLock(key, async () => {
      const session = await this.getSession(key);
      if (session?.deleted || (openOrder !== undefined && session?.openOrder !== undefined && openOrder < session.openOrder) || (session && !session.closedAt && (binding.generation === undefined || binding.generation === session.generation))) return;
      // SessionStart is the only reopen signal; register never revives a closed session. Duplicate starts are harmless.
      // Generationless writers also need a sequence fence when a new owner takes over a live session.
      await atomicWrite(this.sessionPath(key), { ...(binding.generation === undefined ? {} : { generation: binding.generation, openOrder }), ...(session?.closedAt || session?.generation !== binding.generation ? { openedSequence: await this.nextSequence() } : {}), cwd: binding.cwd, host: binding.host, sessionKey: key });
    });
  }

  async closeAndClaim(binding: SessionBinding, permanent = false): Promise<RunRecord | undefined> {
    await this.init();
    const key = sessionKey(binding.host, binding.sessionId);
    return this.withSessionLock(key, async () => this.closeAndClaimLocked(key, binding, permanent, await this.getSession(key)));
  }

  // Claim sessions that Hermes archived or removed. Archive keeps ownership open, so it records the archive point and
  // a registration created before it still runs when its own hook binds afterwards; delete and prune close ownership
  // permanently. One registration scan serves the whole event: a bulk prune arrives as a single on_session_delete with
  // a three-second hook budget, and rescanning per session would exhaust it before the last ID. Sessions that carry no
  // cleanup state and no provisional registration are skipped, so a sweep over never-used sessions leaves nothing.
  async settle(bindings: SessionBinding[], mode: "archive" | "delete", onRun?: (run: RunRecord) => Promise<void>): Promise<RunRecord[]> {
    await this.init();
    if (!bindings.length) return [];
    const { trackedKeys, provisional } = await this.scanRecords();
    // A provisional registration has no session key until its own bind arrives, so it keeps the single session the
    // event names. A bulk sweep removes idle rows that have no tool call in flight, and one provisional record must not
    // leave a record for every ID in it.
    const unbound = bindings.length === 1 && provisional;
    const runs: RunRecord[] = [];
    for (const binding of bindings) {
      const key = sessionKey(binding.host, binding.sessionId);
      if (!(trackedKeys.has(key) || unbound || (await this.getSession(key)))) continue;
      const run = await this.withSessionLock(key, async () => {
        const session = await this.getSession(key);
        if (mode === "delete") return this.closeAndClaimLocked(key, binding, true, session);
        // Write the fence before claiming: a failed fence write must not leave a claimed run that never starts.
        await atomicWrite(this.sessionPath(key), { ...session, archivedSequence: await this.nextSequence(), cwd: binding.cwd, host: binding.host, sessionKey: key });
        return this.claimPendingLocked(key, binding.host, undefined, binding.generation, session?.generation === binding.generation);
      });
      if (!run) continue;
      runs.push(run);
      // Hand off each run as it is claimed: a later session's failure must not strand the runs claimed before it,
      // because the next event only claims `pending` records.
      if (onRun) await onRun(run);
    }
    return runs;
  }

  async cancel(id: string): Promise<CancelResult> {
    await this.init();
    return this.withRecordLock(id, async () => {
      let registration = await this.get(id);
      if (registration.state !== "provisional" && registration.state !== "pending") return { cancelled: false, registration };
      if (registration.sessionKey) {
        registration = await this.withSessionLock(registration.sessionKey, async () => {
          const latest = await this.get(id);
          if (latest.state !== "pending") return latest;
          const cancelled: RegistrationRecord = { ...latest, cancelledAt: new Date().toISOString(), state: "cancelled" };
          await this.writeRegistration(cancelled);
          return cancelled;
        });
      } else {
        registration = { ...registration, cancelledAt: new Date().toISOString(), state: "cancelled" };
        await this.writeRegistration(registration);
      }
      return { cancelled: registration.state === "cancelled", registration };
    });
  }

  async get(id: string): Promise<RegistrationRecord> {
    try {
      const { replacementId, ...record } = await readJson<StoredRegistration>(this.recordPath(id));
      if (replacementId && record.state === "cancelled") {
        // A failed write leaves the successor absent (native) or provisional (MCP). Read one hop only.
        const next = await readJson<RegistrationRecord>(this.recordPath(replacementId)).catch(error => { if (errorCode(error) !== "ENOENT") throw error; });
        if (!next?.boundAt || next.sessionKey !== record.sessionKey || next.key !== record.key) {
          delete record.cancelledAt;
          record.state = "pending";
        }
      }
      return record;
    } catch (error) {
      if (errorCode(error) === "ENOENT") throw Object.assign(new Error(`unknown registration: ${id}`), { code: "REGISTRATION_NOT_FOUND" });
      throw error;
    }
  }

  async list(ids?: readonly string[]): Promise<RegistrationRecord[]> {
    await this.init();
    const selected = ids ?? await this.recordIds();
    const registrations = await Promise.all(selected.map(async (id) => this.get(id).catch(() => undefined)));
    return sortRegistrations(registrations.filter((registration): registration is RegistrationRecord => registration !== undefined));
  }

  private async recordIds(): Promise<string[]> {
    return (await readdir(join(this.root, "records"))).filter(name => /^[a-f0-9-]{36}\.json$/.test(name)).map(name => name.slice(0, -5));
  }

  // Hermes needs all tracked sessions, including ones with only finished commands. A scoped scan runs
  // under the session lock and also resolves pending commands for replacement or disposal.
  private async scanRecords(key?: string, replacing?: RegistrationRecord) {
    const path = join(this.root, "record-index.json");
    const [all, saved] = await Promise.all([this.recordIds(), readJson<{ records: RecordIndex; checksum: string }>(path).catch(() => undefined)]);
    const index = saved?.records && saved.checksum === indexChecksum(saved.records) ? saved.records : {};
    const trackedKeys = new Set<string>(), pending: RegistrationRecord[] = [];
    let provisional = false, changes = 0, unreadable = 0;
    const skipUnreadable = () => { unreadable++; return undefined; };
    // Always enumerate on disk. Older writers never update this cache and concurrent snapshots can lose hints.
    const ids = all.filter(id => {
      const hint = index[id];
      if (!hint) return true;
      if (key === undefined && hint.sessionKey) trackedKeys.add(hint.sessionKey);
      return !hint.settled && (!hint.sessionKey || hint.sessionKey === key);
    });
    for (let i = 0; i < ids.length; i += SCAN_BATCH) {
      await Promise.all(ids.slice(i, i + SCAN_BATCH).map(async id => {
        const record = await readJson<StoredRegistration>(this.recordPath(id)).catch(() => undefined);
        if (record?.id !== id) return skipUnreadable();
        if (record.state === "provisional") { provisional = true; return; }
        const { sessionKey } = record;
        if (key === undefined && sessionKey) trackedKeys.add(sessionKey);
        // A UUID binds once. A staged cancellation can still roll back, so keep checking its successor.
        const settled = !record.replacementId && (record.state === "cancelled" || record.state === "succeeded" || record.state === "failed");
        if ((settled || sessionKey) && (index[id]?.settled !== settled || index[id]?.sessionKey !== sessionKey)) {
          index[id] = sessionKey ? { sessionKey, settled } : { settled };
          changes++;
        }
        if (key === undefined || key !== sessionKey || settled) return;
        if (replacing && (record.id === replacing.id || record.key !== replacing.key)) return;
        const current = record.replacementId ? await this.get(id).catch(skipUnreadable) : record;
        if (current?.state === "pending") pending.push(current);
      }));
    }
    // Disposal can still run healthy commands. Replacing an unreadable candidate could let both commands run later.
    if (unreadable && replacing) throw new Error("cannot safely replace cleanup while registration records are unreadable");
    if (unreadable) console.error("atexit: skipped unreadable cleanup records", unreadable);
    // Amortize snapshot writes. A missing or unwritable index only costs extra reads.
    if (changes >= SCAN_BATCH) await atomicWrite(path, { records: index, checksum: indexChecksum(index) }).catch(() => {});
    return { pending, trackedKeys, provisional };
  }

  async getRun(id: string): Promise<RunRecord> {
    return readJson<RunRecord>(this.runPath(id));
  }

  async writeRun(run: RunRecord): Promise<void> {
    await atomicWrite(this.runPath(run.id), run);
  }

  async writeRegistration(registration: StoredRegistration): Promise<void> {
    await atomicWrite(this.recordPath(registration.id), registration);
  }

  async acquireRun(id: string): Promise<Awaited<ReturnType<typeof open>> | undefined> {
    // Validate the ID before using it in the lock filename, even though the JSON path is not needed here.
    this.runPath(id);
    try {
      return await open(join(this.root, "runs", `${id}.lock`), "wx", 0o600);
    } catch (error) {
      if (errorCode(error) === "EEXIST") return undefined;
      throw error;
    }
  }

  logPath(id: string): string {
    return join(this.root, "logs", `${id}.log`);
  }

  private async closeAndClaimLocked(key: string, binding: SessionBinding, permanent: boolean, session: SessionRecord | undefined): Promise<RunRecord | undefined> {
    // A superseded instance may drain only its own generation, never close the current owner.
    if (permanent || binding.generation === undefined || !session || session.generation === binding.generation) await atomicWrite(this.sessionPath(key), { ...session, ...(permanent ? { deleted: true } : {}), closedAt: new Date().toISOString(), cwd: binding.cwd, host: binding.host, sessionKey: key });
    // Only the current owner recovers legacy or abandoned records; stale instances must not drain them.
    return this.claimPendingLocked(key, binding.host, undefined, permanent ? undefined : binding.generation, session?.generation === binding.generation);
  }

  private async claimPendingLocked(key: string, host: string, onlyId?: string, generation?: string, recoverOrphans = false): Promise<RunRecord | undefined> {
    const candidates = onlyId === undefined ? (await this.scanRecords(key)).pending : [await this.get(onlyId)];
    const pending = sortRegistrations(candidates.filter(record => {
      if (record.sessionKey !== key || record.state !== "pending") return false;
      return generation === undefined || record.generation === generation || (recoverOrphans && (record.generation === undefined || abandonedGeneration(record)));
    }));
    if (pending.length === 0) return undefined;
    const now = new Date().toISOString();
    const run: RunRecord = { actionIds: pending.map((registration) => registration.id), createdAt: now, host, id: randomUUID(), sessionKey: key, state: "claimed" };
    for (const registration of pending) await this.writeRegistration({ ...registration, claimedAt: now, runId: run.id, state: "claimed" });
    await this.writeRun(run);
    return run;
  }

  private async getSession(key: string): Promise<SessionRecord | undefined> {
    try {
      return await readJson<SessionRecord>(this.sessionPath(key));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      throw error;
    }
  }

  private async nextSequence(): Promise<number> {
    // Permanent tickets survive allocator crashes. The hint may lag after concurrent writes; existing tickets prevent reuse.
    // This namespace is separate from the old order.json counter, which a still-running older MCP server may write.
    const tickets = join(this.root, "orders"), hint = join(this.root, "sequence.json");
    await mkdir(tickets, { recursive: true, mode: 0o700 });
    let order = await readJson<number>(hint).catch((error: unknown) => { if (errorCode(error) === "ENOENT") return 0; throw error; });
    while (true) {
      order += 1;
      if (!Number.isSafeInteger(order) || order < 1) throw new Error("invalid registration order");
      try { await mkdir(join(tickets, String(order)), { mode: 0o700 }); break; }
      catch (error) { if (errorCode(error) !== "EEXIST") throw error; }
    }
    await atomicWrite(hint, order);
    return order;
  }

  private async withRecordLock<T>(id: string, operation: () => Promise<T>): Promise<T> {
    // IDs also name lock paths. Reject traversal before attempting to acquire a lock.
    this.recordPath(id);
    return this.withLock(`record-${id}`, operation);
  }

  private async withSessionLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    return this.withLock(`session-${key}`, operation);
  }

  private async withLock<T>(name: string, operation: () => Promise<T>): Promise<T> {
    const path = join(this.root, "locks", name);
    const id = randomBytes(16).toString("hex"), marker = `${scope}.${process.pid}.${id}`;
    const directory = join(this.root, "lock-owners"), candidate = join(directory, `${id}.${marker}`);
    const deadline = Date.now() + 2_000;
    let owned: string[] | undefined;
    await writeFile(candidate, id, { flag: "wx", mode: 0o600 });
    try {
      while (!owned && Date.now() <= deadline) {
        try {
          // link publishes the complete marker atomically and cannot replace an existing lock.
          await link(candidate, path);
          owned = [path];
        } catch (error) {
          if (errorCode(error) !== "EEXIST" && !windowsBusy(error)) throw error;
          owned = await takeAbandonedLock(directory, path, candidate, deadline);
          if (!owned) await delay(10);
        }
      }
      if (!owned || Date.now() > deadline) throw new Error(`timed out waiting for lock: ${name}`);
      return await operation();
    } finally {
      // Keep all successor slots occupied until the public name is gone.
      for (const file of owned ?? []) await retryWindowsBusy(() => unlink(file));
      await retryWindowsBusy(() => unlink(candidate));
    }
  }

  private recordPath(id: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error(`invalid registration id: ${id}`);
    return join(this.root, "records", `${id}.json`);
  }

  private runPath(id: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error(`invalid run id: ${id}`);
    return join(this.root, "runs", `${id}.json`);
  }

  private sessionPath(key: string): string {
    return join(this.root, "sessions", `${key}.json`);
  }
}
