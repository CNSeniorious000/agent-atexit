import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ActionStore, resolveStateRoot } from "@agent-atexit/core";
import { cancellationResult, listResult, registrationResult } from "@agent-atexit/core/results";
import { argvGuidance, cancelGuidance, keyGuidance, listGuidance, registerGuidance, registrationIdMeta, resourceExamples, timeoutGuidance } from "@agent-atexit/core/guidance";
import { z } from "zod";
import { cleanupInstruction, codexCleanupInstruction, hermesCleanupInstruction, claudeCleanupInstruction } from "./instructions";

const codex = process.argv.includes("--codex"), hermes = process.argv.includes("--hermes");
const claude = !codex && !hermes && process.argv.includes("--claude");
const stateRoot = resolveStateRoot();
const store = new ActionStore(stateRoot);
// Shipped native adapters own their standing rules. Keep discovery guidance for MCP-only clients.
const instructions = codex ? codexCleanupInstruction : hermes ? hermesCleanupInstruction : claude ? claudeCleanupInstruction : cleanupInstruction;
const server = new McpServer({ name: "agent-atexit", version: "0.3.5" }, process.argv.includes("--native-prompt") ? {} : { instructions });
const registrationId = z.uuid().meta(registrationIdMeta);

function toolResult(value: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value };
}

server.registerTool("atexit_register", {
  annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true, readOnlyHint: false },
  description: registerGuidance + " The host binds provisional registrations after this call." + (codex ? " Use a verified executable." : claude ? ` Cover temporary resources such as ${resourceExamples}.` : ""),
  inputSchema: {
    argv: z.array(z.string()).min(1).describe(argvGuidance),
    cwd: z.string().optional().describe("Absolute path. Defaults to the session cwd."),
    key: z.string().min(1).max(128).optional().describe(keyGuidance),
    timeout_ms: z.number().int().min(100).max(86_400_000).optional().describe(timeoutGuidance),
  },
  _meta: { "anthropic/alwaysLoad": true },
}, async ({ argv, cwd, key, timeout_ms }) => {
  if (!argv[0]) throw new Error("Executable must not be empty.");
  const literalArgv = argv as [string, ...string[]];
  const registration = await store.register({ argv: literalArgv, ...(cwd === undefined ? {} : { cwd }), ...(key === undefined ? {} : { key }), ...(timeout_ms === undefined ? {} : { timeoutMs: timeout_ms }) });
  return toolResult(registrationResult(registration));
});

server.registerTool("atexit_cancel", {
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false, readOnlyHint: false },
  description: cancelGuidance + (codex ? " A stop acknowledgment or failed check is inconclusive." : " A successful cleanup that guarantees release suffices."),
  inputSchema: { registration_id: registrationId },
  _meta: { "anthropic/alwaysLoad": true },
}, async ({ registration_id }) => {
  return toolResult(cancellationResult(await store.cancel(registration_id)));
});

server.registerTool("atexit_list", {
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false, readOnlyHint: true },
  description: listGuidance,
  inputSchema: { registration_ids: z.array(registrationId).min(1).max(100), details: z.boolean().optional() },
  _meta: { "anthropic/alwaysLoad": true },
}, async ({ registration_ids, details }) => {
  return toolResult(listResult(await store.list(registration_ids), details));
});

await server.connect(new StdioServerTransport());
