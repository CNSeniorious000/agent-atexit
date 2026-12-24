import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { ActionStore, executeRun, resolveStateRoot, sessionKey, type RunRecord, type SessionBinding } from "../../../packages/core/src/index.ts";
import { cancellationResult, listResult, registrationResult } from "../../../packages/core/src/results.ts";
import { argvGuidance, cancelGuidance, keyGuidance, listGuidance, registerGuidance, resourceExamples, timeoutGuidance } from "../../../packages/core/src/guidance.ts";

export const name = "atexit";
export const inject = ["tools"];
export interface Config { ask?: boolean }
export const Config = z.object({ ask: z.boolean().default(false).description("Ask for host approval before registering each deferred command.") });

interface WorkspaceDomainChange {
  domain?: unknown;
  operation?: unknown;
  table?: unknown;
  value?: unknown;
}

interface WorkspaceDomainEvents {
  on(name: "domain/changed", listener: (change: WorkspaceDomainChange) => void, options: { global: true }): () => boolean;
}

function archivedSessionIds(change: WorkspaceDomainChange): string[] {
  if (change.domain !== "workspace" || change.table !== "" || change.operation !== "put" || typeof change.value !== "object" || change.value === null) return [];
  const ids = (change.value as { archivedSessionIds?: unknown }).archivedSessionIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

export function apply(ctx: Context, config: Config = {}): void {
  const root = resolveStateRoot();
  const store = new ActionStore(root);
  const agents = new WeakMap<Agent, SessionBinding>();
  const sessions = new Map<string, SessionBinding>();
  let currentDirectory: ((agent: Agent) => string) | undefined;
  ctx.inject(["workingDirectory"], (scoped) => {
    const read = (agent: Agent) => (scoped as unknown as { workingDirectory: { get(session: Agent["session"]): string } }).workingDirectory.get(agent.session);
    currentDirectory = read;
    return () => { if (currentDirectory === read) currentDirectory = undefined; };
  });

  const startRun = async (run: RunRecord): Promise<void> => {
    const worker = fileURLToPath(new URL("./worker.js", import.meta.url));
    const child = spawn(process.execPath, [worker, "--state-dir", root, "--run-id", run.id], { detached: true, env: { ...process.env, AGENT_ATEXIT_STATE_DIR: root }, stdio: "ignore" });
    await new Promise<void>((resolve, reject) => { child.once("spawn", () => { child.unref(); resolve(); }); child.once("error", reject); }).catch(async error => {
      // The run is already claimed; a failed spawn must not strand it or crash the host.
      ctx.logger.warn(`agent-atexit worker spawn failed; running cleanup in-process: ${String(error)}`);
      await executeRun(root, run.id);
    });
  };
  const closeSession = async (binding: SessionBinding): Promise<void> => {
    const run = await store.closeAndClaim(binding);
    if (run) await startRun(run);
  };
  const closeFromEvent = (binding: SessionBinding): void => {
    void closeSession(binding).catch((error) => ctx.logger.warn(`agent-atexit: failed to close session ${binding.sessionId}: ${String(error)}`));
  };
  const bindingFor = (agent: Agent): SessionBinding => {
    const existing = agents.get(agent);
    if (existing) return existing;
    const binding = { cwd: agent.session.header.cwd ?? process.cwd(), host: "dsh", sessionId: String(agent.session.id) };
    agents.set(agent, binding);
    sessions.set(binding.sessionId, binding);
    agent.ctx.effect(() => () => closeSession(binding), "agent-atexit: session cleanup");
    return binding;
  };

  ctx.on("agent/created", async ({ agent }) => { await store.openSession(bindingFor(agent)); }, { global: true });
  ctx.on("session/disposed", (session) => {
    const id = String(session.id);
    const binding = sessions.get(id);
    if (binding) closeFromEvent(binding);
    sessions.delete(id);
  }, { global: true });
  // dsh archive is a durable visibility change, not Agent disposal. Bridge its workspace-domain signal so archived sessions still drain.
  (ctx as unknown as WorkspaceDomainEvents).on("domain/changed", (change) => {
    for (const id of archivedSessionIds(change)) {
      const binding = sessions.get(id);
      if (binding) closeFromEvent(binding);
      sessions.delete(id);
    }
  }, { global: true });
  ctx.on("tools/pre-execute", (exec, next) => config.ask && exec.name === "atexit_register" ? Promise.resolve({ kind: "ask", reason: "Authorize this exact argv command to execute later when the current agent session exits." }) : next(), { global: true });
  const summary = { registration_id: { type: "string", required: true }, state: { type: "string", required: true } } as const;
  ctx.tools.register(defineTool({
    name: "atexit_register",
    description: `${registerGuidance} Cover temporary resources such as ${resourceExamples}. Batch with ready independent work.`,
    parameters: {
      argv: { type: "array", required: true, items: { type: "string" }, description: argvGuidance },
      cwd: { type: "string", description: "Absolute path. Defaults to the effective working directory." },
      key: { type: "string", description: keyGuidance },
      timeout_ms: { type: "integer", description: timeoutGuidance },
    },
    output: {
      schema: { type: "object", additionalProperties: false, properties: summary },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error("atexit_register requires an owning agent session");
      const input = args as { argv: string[]; cwd?: string; key?: string; timeout_ms?: number };
      const binding = bindingFor(exec.agent);
      // Ownership stays tied to the original session; each new command captures the effective directory at registration time.
      const registration = await store.register({ argv: input.argv as [string, ...string[]], cwd: input.cwd ?? currentDirectory?.(exec.agent) ?? binding.cwd, ...(input.key === undefined ? {} : { key: input.key }), ...(input.timeout_ms === undefined ? {} : { timeoutMs: input.timeout_ms }) });
      const result = await store.bind(registration.id, binding);
      if (result.lateRun) await startRun(result.lateRun);
      return registrationResult(result.registration);
    },
  }));
  ctx.tools.register(defineTool({
    name: "atexit_cancel",
    description: cancelGuidance + " A stop acknowledgment alone is insufficient. Batch with independent work, never with this target's cleanup or verification.",
    parameters: { registration_id: { type: "string", required: true } },
    output: {
      schema: { type: "object", additionalProperties: false, properties: { cancelled: { type: "boolean", required: true }, state: summary.state } },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
    },
    async execute(args) {
      const input = args as { registration_id: string };
      return cancellationResult(await store.cancel(input.registration_id));
    },
  }));
  ctx.tools.register(defineTool({
    name: "atexit_list",
    description: listGuidance,
    parameters: { registration_ids: { type: "array", required: true, items: { type: "string" } }, details: { type: "boolean" } },
    output: {
      schema: { type: "object", additionalProperties: false, properties: {
        registrations: { type: "array", required: true, items: { type: "object", additionalProperties: false, properties: {
          ...summary, argv: { type: "array", items: { type: "string" } }, cwd: { type: "string" }, key: { type: "string" }, timeout_ms: { type: "integer" },
        } } },
      } },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const input = args as { registration_ids: string[]; details?: boolean };
      // An omitted filter would make ActionStore.list enumerate every session.
      const records = await store.list(input.registration_ids ?? []);
      if (input.details) {
        if (!exec.agent) throw new Error("Cleanup details require an owning agent session");
        const owner = sessionKey("dsh", String(exec.agent.session.id));
        if (records.some(record => record.sessionKey !== owner)) throw new Error("Registration does not belong to this session");
      }
      return listResult(records, input.details);
    },
  }));
}
