import { expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resourceExamples } from "@agent-atexit/core/guidance";
import { claudeCleanupInstruction } from "../src/instructions";

const plugin = resolve(import.meta.dirname, "../../../plugins/atexit");

const python = Bun.which(process.platform === "win32" ? "python" : "python3");
test.skipIf(!python)("Hermes declares one section using the exposed MCP tool names", async () => {
  // Record the public declaration without installing Hermes or loading a user's profile.
  const entry = resolve(plugin, "../../adapters/hermes/agent-atexit/__init__.py");
  const child = Bun.spawn([python!, "-I", "-S", "-B", "-c", `
import json, runpy, sys, types
sections = []
class Plugin:
    def system_prompt_section(self, id, content):
        sections.append([id, content])
sys.modules["hermes_sdk"] = types.SimpleNamespace(Plugin=Plugin)
runpy.run_path(sys.argv[1])
print(json.dumps(sections))
`, entry], { stdout: "pipe", stderr: "pipe" });
  const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code, errors).toBe(0);
  const sections = JSON.parse(output);
  expect(sections).toEqual([["agent-atexit.cleanup", expect.stringContaining(resourceExamples)]]);
  expect(sections[0][1]).toMatch(/mcp__atexit__atexit_register.*mcp__atexit__atexit_cancel/s);
  expect(sections[0][1]).toContain("Honor requested order even across resources.");
  expect(sections[0][1]).toContain("ready independent work");
});

test("Claude composes one session section after the host and other mods", async () => {
  const manifest = await Bun.file(resolve(plugin, ".claude-plugin/plugin.json")).json();
  const path = resolve(plugin, manifest.hooks);
  const config = await Bun.file(path).json();
  expect(config.modules).toHaveLength(1);
  const mod = await import(pathToFileURL(resolve(dirname(path), config.modules[0])).href);
  const hooks = new Map();
  mod.register((name: string, callback: unknown) => hooks.set(name, callback));
  expect([...hooks.keys()]).toEqual(["prompt.compose"]);
  const event = {}, host = Object.freeze([{ id: "intro", text: "host", scope: "shared" }, { id: "other", text: "other", scope: "session" }]);
  const compose = (sections: typeof host) => hooks.get("prompt.compose")({}, event, async (input: unknown) => {
    expect(input).toBe(event);
    return { sections };
  });
  const result = await compose(host);
  expect(result.sections.at(-1).text).toMatch(/atexit_register.*atexit_cancel/s);
  expect(result.sections.at(-1).text).toContain("Honor requested order even across resources.");
  expect(result.sections.at(-1).text).toContain("ready independent work");
  expect(result.sections).toEqual([...host, { id: "agent-atexit.cleanup", text: claudeCleanupInstruction, scope: "session" }]);
  expect(await compose(result.sections)).toEqual(result);
  const collision = [...host, { id: "agent-atexit.cleanup", text: "existing section", scope: "session" }];
  expect((await compose(collision)).sections).toEqual(collision);
});
