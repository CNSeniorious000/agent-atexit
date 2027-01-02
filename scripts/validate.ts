import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { resourceExamples } from "../packages/core/src/guidance.ts";
import { cleanupInstruction } from "../packages/mcp/src/instructions.ts";

const root = resolve(import.meta.dirname, "..");
const readJson = async (path: string) => JSON.parse(await readFile(resolve(root, path), "utf8")) as Record<string, unknown>;
const expectedVersion = (await readJson("package.json")).version;
if (typeof expectedVersion !== "string" || !expectedVersion) throw new Error("root package must declare a release version");
const manifests = [
  "plugins/atexit/.claude-plugin/plugin.json",
  "plugins/atexit/.codex-plugin/plugin.json",
  "adapters/kimi-code/kimi.plugin.json",
  "adapters/opencode/package.json",
  "adapters/dsh/package.json",
];

for (const path of manifests) {
  const manifest = await readJson(path);
  if (manifest.version !== expectedVersion) throw new Error(`${path} must use version ${expectedVersion}`);
  if (manifest.name !== "atexit" && manifest.name !== "@agent-atexit/opencode" && manifest.name !== "@agent-atexit/dsh") throw new Error(`${path} has an unexpected name`);
}
// Frozen installs permit workspace-version drift, so validate release metadata explicitly.
const lock = Bun.JSON5.parse(await readFile(resolve(root, "bun.lock"), "utf8")) as { workspaces: Record<string, { version?: string }> };
for (const [path, workspace] of Object.entries(lock.workspaces)) {
  if (!path) continue;
  if ((await readJson(`${path}/package.json`)).version !== expectedVersion || workspace.version !== expectedVersion) throw new Error(`${path} manifest and lockfile must use version ${expectedVersion}`);
}
const marketplace = await readJson(".claude-plugin/marketplace.json") as { metadata: { version: string }; plugins: { version: string }[] };
if (!marketplace.plugins.length || [marketplace.metadata.version, ...marketplace.plugins.map((plugin) => plugin.version)].some((version) => version !== expectedVersion)) throw new Error("Claude marketplace must list plugins using the release version");
const kimiMarketplace = await readJson("kimi-marketplace.json") as { plugins: { version: string; source: string }[] };
if (!kimiMarketplace.plugins.length || kimiMarketplace.plugins.some((plugin) => plugin.version !== expectedVersion || plugin.source !== `https://github.com/CNSeniorious000/agent-atexit/releases/download/v${expectedVersion}/agent-atexit-kimi.zip`)) throw new Error("Kimi marketplace must list plugins referencing the release version and artifact");
for (const path of ["packages/mcp/src/server.ts", "plugins/atexit/dist/mcp.mjs"]) {
  const server = await readFile(resolve(root, path), "utf8");
  const version = server.match(/name:\s*"agent-atexit",\s*version:\s*"([^"]+)"/)?.[1];
  if (version !== expectedVersion) throw new Error(`${path} MCP server must use version ${expectedVersion}`);
}
const codexMcp = await readJson("plugins/atexit/.mcp.codex.json");
const claudeMcp = await readJson("plugins/atexit/.mcp.claude.json");
if (!("mcpServers" in codexMcp)) throw new Error("Codex MCP config must contain an mcpServers map");
if (!("mcpServers" in claudeMcp)) throw new Error("Claude MCP config must contain an mcpServers map");
const hooks = await readJson("plugins/atexit/hooks/hooks.json") as { hooks?: Record<string, unknown> };
if (!hooks.hooks?.SessionStart || !hooks.hooks?.PostToolUse || !hooks.hooks?.SessionEnd) throw new Error("portable hooks must open sessions, bind registrations, and close sessions");
const kimi = await readJson("adapters/kimi-code/kimi.plugin.json") as { hooks?: { event?: string }[]; systemPrompt?: string };
if (["SessionStart", "PostToolUse", "SessionEnd"].some((event) => !kimi.hooks?.some((hook) => hook.event === event))) throw new Error("Kimi hooks must open sessions, bind registrations, and close sessions");
// The native Kimi field carries the default policy instead of a second copy through MCP.
if (typeof kimi.systemPrompt !== "string" || kimi.systemPrompt !== cleanupInstruction || !/register.*fallback cleanup/is.test(kimi.systemPrompt) || !/cleanup succeeds.*cancel/is.test(kimi.systemPrompt)) throw new Error("Kimi system prompt must cover fallback registration and cancellation after successful cleanup");
// The description drives skill triggering and the body is what hosts load, so both must carry the scope. Parsing the frontmatter also rejects a description that hosts cannot read at all.
const skill = await readFile(resolve(root, "plugins/atexit/skills/defer-cleanup/SKILL.md"), "utf8");
const sections = skill.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/);
if (!sections) throw new Error("cleanup skill must have YAML frontmatter");
const metadata = Bun.YAML.parse(sections[1]!) as { name?: unknown; description?: unknown } | null;
if (metadata?.name !== "defer-cleanup" || typeof metadata.description !== "string") throw new Error("cleanup skill must declare its name and a string description");
const skillText = `${metadata.description}\n${sections[2]!}`;
if (!metadata.description.includes(resourceExamples) || !sections[2]!.includes(resourceExamples) || !/register[\s\S]*fallback cleanup/i.test(skillText) || !/cleanup succeeds[\s\S]*cancel/i.test(skillText)) throw new Error("cleanup skill must cover the resource scope, fallback registration, and cancellation after successful cleanup");
type HermesHooks = Record<string, { command?: string; matcher?: string; timeout?: number; fail_closed?: boolean }[]>;
const hermes = Bun.YAML.parse(await readFile(resolve(root, "adapters/hermes/config.yaml"), "utf8")) as { approvals?: { tools?: Record<string, string> }; skills?: { auto_load?: string[] }; plugins?: { enabled?: string[]; hook_callback_timeout?: number }; mcp_servers?: { atexit?: { command?: string; args?: string[]; env?: { AGENT_ATEXIT_STATE_DIR?: string } } }; hooks?: HermesHooks };
const legacy = Bun.YAML.parse(await readFile(resolve(root, "adapters/hermes/legacy-approval.yaml"), "utf8")) as { hooks?: HermesHooks };
if (!hermes.plugins?.enabled?.includes("agent-atexit") || hermes.skills?.auto_load?.includes("defer-cleanup")) throw new Error("Hermes must use its prompt plugin instead of auto-loading the cleanup skill");
const hermesPlugin = Bun.YAML.parse(await readFile(resolve(root, "adapters/hermes/agent-atexit/plugin.yaml"), "utf8")) as { name?: string; version?: string };
if (hermesPlugin.name !== "agent-atexit" || hermesPlugin.version !== expectedVersion) throw new Error("Hermes plugin name or version mismatch");
await access(resolve(root, "adapters/hermes/agent-atexit/__init__.py"));
if (!hermes.mcp_servers?.atexit?.env?.AGENT_ATEXIT_STATE_DIR || !hermes.hooks?.post_tool_call?.length || !hermes.hooks?.on_session_finalize?.length || !hermes.hooks?.on_session_delete?.length) throw new Error("Hermes config must provide shared state and registration/finalization/deletion hooks");
const hermesMcp = hermes.mcp_servers.atexit, hermesState = hermesMcp.env!.AGENT_ATEXIT_STATE_DIR!;
if (hermes.approvals?.tools?.mcp__atexit__atexit_register !== "ask" || hermes.hooks.pre_tool_call) throw new Error("Hermes must use its per-tool registration policy without a second prompt");
if (legacy.hooks?.pre_tool_call?.length !== 1 || legacy.hooks.pre_tool_call[0]?.fail_closed !== true) throw new Error("Legacy Hermes must require a fail-closed registration check");
if (hermesMcp.command !== "node" || hermesMcp.args?.length !== 3 || !hermesMcp.args[0]?.endsWith("/mcp.mjs") || hermesMcp.args[1] !== "--hermes" || hermesMcp.args[2] !== "--native-prompt") throw new Error("Hermes must launch the portable server without duplicating the native prompt");
// Validate the shipped template as one unit: a hook using another state directory silently loses registrations.
const hermesHookCommand = `env "AGENT_ATEXIT_STATE_DIR=${hermesState}" node "${hermesMcp.args[0].replace(/mcp\.mjs$/, "hook.mjs")}"`;
for (const [event, entries] of Object.entries({ ...hermes.hooks, ...legacy.hooks })) for (const hook of entries) {
  if (hook.command !== hermesHookCommand || hook.timeout !== 3) throw new Error(`Hermes ${event} must run the portable hook with shared state and a 3-second budget`);
  if (hook.matcher !== (event.endsWith("_tool_call") ? "^mcp__atexit__atexit_register$" : undefined)) throw new Error(`Hermes ${event} has an unexpected matcher`);
}
if (hermes.plugins?.hook_callback_timeout !== 0) throw new Error("Hermes must preserve overlapping lifecycle callbacks");
await Promise.all(["plugins/atexit/dist/mcp.mjs", "plugins/atexit/dist/hook.mjs", "plugins/atexit/dist/worker.mjs", "plugins/atexit/dist/prompt.js", "adapters/opencode/dist/server.js", "adapters/dsh/dist/index.js"].map((path) => access(resolve(root, path))));
