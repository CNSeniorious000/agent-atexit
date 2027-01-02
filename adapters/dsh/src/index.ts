import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { approveEscalation } from "@deepseek-ai/dsh-sandbox";
import type {} from "@deepseek-ai/dsh-sandbox-policy";
import type {} from "@deepseek-ai/dsh-user-approval";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { executeRun, resolveStateRoot, sessionKey, type RunRecord, type SessionBinding } from "../../../packages/core/src/index.ts";
import { ActionStore, validateRegisterInput } from "../../../packages/core/src/store.ts";
import { cancellationResult, listResult, registrationResult } from "../../../packages/core/src/results.ts";
import { argvGuidance, cancelGuidance, keyGuidance, listGuidance, registerGuidance, resourceExamples, timeoutGuidance } from "../../../packages/core/src/guidance.ts";

export const name = "atexit";
export const inject = ["tools"];
export interface Config { ask?: boolean }
export const Config = z.object({ ask: z.boolean().default(false).description("Require approval for each registration even in full-access sessions.") });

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

const cleanupOptions = {
  guidance: {
    section: "agent-atexit.cleanup",
    order: "MCP_SERVERS",
    text(available: readonly string[]) {
      const register = available.includes("atexit_register"), cancel = available.includes("atexit_cancel");
      if (!register && !cancel) return "";
      const acquire = register ? `Register fallback cleanup with atexit_register for temporary resources kept live across calls (${resourceExamples}) as soon as their targets are known. ` : "";
      const release = cancel ? "Release resources normally and cancel with atexit_cancel only after verifying release." : "Release resources normally and verify release.";
      return `${acquire}${release} Honor requested order even across resources. Batch with ready independent work, never with the same target's cleanup or verification.`;
    },
  },
} as const;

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
  const summary = { registration_id: { type: "string", required: true }, state: { type: "string", required: true } } as const;
  const register = defineTool({
    ...cleanupOptions,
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
      const { argv, cwd, key, timeout_ms } = args as { argv: string[]; cwd?: string; key?: string; timeout_ms?: number };
      const binding = bindingFor(exec.agent);
      const command = { argv: argv.slice() as [string, ...string[]], cwd: cwd ?? currentDirectory?.(exec.agent) ?? binding.cwd };
      const input = { ...command, ...(key === undefined ? {} : { key }), ...(timeout_ms === undefined ? {} : { timeoutMs: timeout_ms }) };
      validateRegisterInput(input);
      // The detached worker runs outside the sandbox and outlives any temporary escalation granted to a parent call.
      const effectiveMode = ctx.get("sandboxPolicy")?.resolve({ session: exec.agent.session }).mode;
      if (!effectiveMode) throw new Error("atexit_register requires the dsh sandbox policy");
      if (effectiveMode !== "danger-full-access" || config.ask) {
        const reason = `Run this cleanup as your OS user when the session is archived or disposed: ${JSON.stringify(command)}`;
        const request = { agent: exec.agent, toolName: "atexit_register", callId: exec.callId, signal: exec.signal };
        const approver = ctx.get("approval");
        if (effectiveMode !== "danger-full-access") {
          await approveEscalation({ requestedMode: "danger-full-access", effectiveMode, subject: "command", justification: reason }, { ...request, approver });
        } else {
          const outcome = await approver?.request({ ...request, reason });
          if (outcome !== "allowed-once") throw new Error(`atexit_register approval ${outcome ?? "unavailable"}`);
        }
      }
      exec.signal.throwIfAborted();
      const result = await store.registerAndBind(input, binding, exec.signal);
      if (result.lateRun) await startRun(result.lateRun);
      return registrationResult(result.registration);
    },
  });
  ctx.tools.register(register);
  const cancel = defineTool({
    ...cleanupOptions,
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
  });
  ctx.tools.register(cancel);
  // Older SDKs drop guidance in defineTool. Resolve their scoped registrations at assembly time.
  if (!("guidance" in register)) ctx.inject(["systemPrompt"], (scoped) => {
    scoped.systemPrompt.section({
      name: cleanupOptions.guidance.section,
      order: 3200,
      text: ({ scope }) => cleanupOptions.guidance.text([register, cancel]
        .filter(tool => ctx.tools.get(tool.name, scope) === tool)
        .map(tool => tool.name)),
    });
  });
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
