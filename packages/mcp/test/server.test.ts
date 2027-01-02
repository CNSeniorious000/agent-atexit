import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { cleanupInstruction, codexCleanupInstruction, hermesCleanupInstruction, claudeCleanupInstruction } from "../src/instructions";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("agent-atexit MCP server", () => {
  const guidancePolicies = {
    default: { text: cleanupInstruction, order: "Honor requested order even across resources.", batch: "when independent task work is ready: use parallel calls or one orchestration invocation." },
    codex: { text: codexCleanupInstruction, order: "Honor requested order even across resources.", batch: "Batch with ready independent work." },
    hermes: { text: hermesCleanupInstruction, order: "Honor requested order even across resources.", batch: "Run independent actions together and sequence dependencies within one orchestration when available." },
    claude: { text: claudeCleanupInstruction, order: "Honor requested order even across resources.", batch: "Pair eligible bookkeeping with the next ready independent work." },
  } as const;
  for (const [host, policy] of Object.entries(guidancePolicies)) {
    test(host + " guidance preserves requested order and independent batching", () => {
      expect(policy.text).toContain(policy.order);
      expect(policy.text).toContain(policy.batch);
      expect(policy.text).not.toMatch(/(?:never|do not|don't)\s+(?:honor|preserve|follow)\s+requested order/i);
      expect(policy.text).not.toMatch(/(?:never|do not|don't)\s+(?:batch|run|pair)\b.*\bindependent\b/i);
    });
  }

  test("selects host guidance through shipped configs without changing shared tool contracts", async () => {
    const pluginRoot = resolve(import.meta.dirname, "../../../plugins/atexit");
    const snapshots = [];
    for (const [host, instructions] of [["kimi", cleanupInstruction], ["codex", codexCleanupInstruction], ["claude", claudeCleanupInstruction], ["hermes", hermesCleanupInstruction]]) {
      let config: { command: string; args: string[]; cwd?: string };
      if (host === "kimi") {
        const cwd = resolve(pluginRoot, "../../adapters/kimi-code");
        config = { cwd, ...JSON.parse(await readFile(join(cwd, "kimi.plugin.json"), "utf8")).mcpServers.atexit };
      } else if (host === "hermes") {
        const hermes = Bun.YAML.parse(await readFile(resolve(pluginRoot, "../../adapters/hermes/config.yaml"), "utf8")) as { mcp_servers: { atexit: typeof config } };
        config = hermes.mcp_servers.atexit;
      } else {
        const manifest = JSON.parse(await readFile(join(pluginRoot, `.${host}-plugin/plugin.json`), "utf8"));
        config = JSON.parse(await readFile(resolve(pluginRoot, manifest.mcpServers), "utf8")).mcpServers.atexit;
      }
      const root = await mkdtemp(join(tmpdir(), "agent-atexit-guidance-")); roots.push(root);
      const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
      const args = (config.args as string[]).map((arg) => arg.replace("${CLAUDE_PLUGIN_ROOT}", pluginRoot).replace("/absolute/path/to/agent-atexit", resolve(pluginRoot, "../..")));
      const transport = new StdioClientTransport({ command: config.command, args, cwd: resolve(pluginRoot, config.cwd ?? "."), env: { ...env, AGENT_ATEXIT_STATE_DIR: root } });
      const client = new Client({ name: "agent-atexit-guidance-test", version: "0.1.0" });
      try {
        await client.connect(transport);
        expect(client.getInstructions()).toBe(instructions);
        const { tools } = await client.listTools();
        expect(tools.find(tool => tool.name === "atexit_register")?.annotations).toMatchObject({ destructiveHint: true, idempotentHint: false, openWorldHint: true, readOnlyHint: false });
        snapshots.push(tools);
      } finally {
        await client.close();
      }
    }
    const [kimiTools, codexTools, claudeTools, hermesTools] = snapshots;
    expect(hermesTools).toEqual(kimiTools);
    expect(codexTools!.map(({ description, ...contract }) => contract)).toEqual(claudeTools!.map(({ description, ...contract }) => contract));
    expect(codexTools!.filter((tool, i) => tool.description !== claudeTools![i]!.description).map(({ name }) => name).toSorted()).toEqual(["atexit_cancel", "atexit_register"]);
  });

  test("registers, lists, and cancels by capability ID", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-atexit-mcp-"));
    roots.push(root);
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const transport = new StdioClientTransport({ args: [resolve(import.meta.dirname, "../../../plugins/atexit/dist/mcp.mjs")], command: "node", env: { ...env, AGENT_ATEXIT_STATE_DIR: root } });
    const client = new Client({ name: "agent-atexit-test", version: "0.1.0" });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name).toSorted()).toEqual(["atexit_cancel", "atexit_list", "atexit_register"]);
      const idSchema = tools.tools.find(tool => tool.name === "atexit_cancel")!.inputSchema.properties!.registration_id;
      expect(idSchema).toMatchObject({ type: "string", format: "uuid" });
      expect(idSchema).not.toHaveProperty("pattern");
      const listIds = tools.tools.find(tool => tool.name === "atexit_list")!.inputSchema.properties!.registration_ids;
      expect(listIds).toHaveProperty("items", idSchema);
      expect((await client.callTool({ name: "atexit_cancel", arguments: { registration_id: "invalid" } })).isError).toBe(true);
      expect((await client.callTool({ name: "atexit_list", arguments: { registration_ids: ["invalid"] } })).isError).toBe(true);
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).not.toBe(true);
        expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.structuredContent) }]);
        return result.structuredContent as Record<string, unknown>;
      };
      const command = { argv: ["echo", "private".repeat(1000)], cwd: root, key: "probe", timeout_ms: 1200 };
      const registered = await call("atexit_register", command);
      const id = registered.registration_id;
      expect(id).toBeString();
      expect(registered).toEqual({ registration_id: id, state: "provisional" });
      expect(await call("atexit_list", { registration_ids: [id] })).toEqual({ registrations: [registered] });
      expect(await call("atexit_list", { registration_ids: [id], details: true })).toEqual({ registrations: [{ ...registered, ...command }] });
      expect(await call("atexit_cancel", { registration_id: id })).toEqual({ cancelled: true, state: "cancelled" });
      expect(await call("atexit_cancel", { registration_id: id })).toEqual({ cancelled: false, state: "cancelled" });
      expect(await call("atexit_list", { registration_ids: [id], details: false })).toEqual({ registrations: [{ registration_id: id, state: "cancelled" }] });
    } finally {
      await client.close();
    }
  });
});
