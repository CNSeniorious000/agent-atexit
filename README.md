# agent-atexit

`agent-atexit` gives coding agents a small, explicit cleanup registry. An agent can register literal `argv` commands during a session, inspect or cancel them by capability ID, and have pending commands launched when the host's supported exit lifecycle fires.

> [!WARNING]
> Registration authorizes the command to run later as your OS user without another prompt. Configure the [registration permission](SECURITY.md#registration-permissions) in your host. A host can allow calls silently.

## Tools

- `atexit_register({ argv, cwd?, key?, timeout_ms? })` returns `{ registration_id, state }`. MCP returns `provisional` before the host hook binds the command. Native adapters bind before returning.
- `atexit_cancel({ registration_id })` returns `{ cancelled, state }` without running the command. Repeating a successful cancellation returns `{ cancelled: false, state: "cancelled" }`.
- `atexit_list({ registration_ids, details? })` returns `{ registrations: [{ registration_id, state }] }` for the supplied IDs. Pass `details: true` to include `argv`, `timeout_ms` and any `cwd` or `key`.

Pass the executable and literal arguments in `argv`. No shell is invoked. An optional `key` replaces pending cleanup with that key in the same session. The timeout defaults to 30 seconds.

The core persists registrations before returning success, binds them to the host's real session identity, atomically claims them at exit, and writes one log per command. Claimed runs carry a durable run lock: after a crash, the project prefers a missed cleanup over executing an arbitrary command twice.

## Host support

| Host | Tool integration | Exit trigger | Current guarantee |
| --- | --- | --- | --- |
| Claude Code | bundled MCP server | `SessionEnd` | Clean session exits; plugin hook budget is short |
| Codex | bundled MCP server | `SessionEnd` | Root-thread close/archive/delete or Codex's idle unload |
| Kimi Code | bundled MCP server | `SessionEnd` | `exit` and `archive`; `SIGHUP` emergency exit can bypass cleanup |
| OpenCode | native plugin tools | plugin `dispose` and `session.deleted` | Instance unload and permanent session deletion, not a logical session-close event |
| dsh | native `ctx.tools` tools | workspace archive or per-agent `ctx.effect` disposer | Web archive and Agent teardown; whole-process teardown has a five-second grace |
| Hermes (experimental) | bundled MCP server and shell hooks | `on_session_finalize`, `on_session_delete` (archive/delete/prune/empty_sweep) | Interactive `/quit` verified on 0.23.1; archive drains, delete closes ownership; [one-shot limitations](adapters/hermes/README.md) |

Every adapter hands claimed work to a detached worker immediately because host shutdown budgets are not long-command runtimes. `SIGKILL`, power loss, host bugs, and forceful process-tree termination can still prevent execution.

## Install

### Claude Code

```bash
claude plugin marketplace add CNSeniorious000/agent-atexit
claude plugin install atexit@agent-atexit --scope user
```

Claude Code adds a session section through the [mods API](https://code.claude.com/docs/en/plugins/mods). Use a version that supports `prompt.compose` and allows the plugin to contribute to the system prompt. See [guidance delivery](docs/lifecycle.md#guidance-delivery) for compatibility limits.

For local development:

```bash
claude --plugin-dir ./plugins/atexit
```

To review registrations in Claude Code, merge this rule into `~/.claude/settings.json`. Use `deny` to block calls. Claude Code 2.1.352+ also supports [parameter rules](https://code.claude.com/docs/en/permissions#match-a-parameter-on-an-mcp-tool). For example, `mcp__plugin_atexit_atexit__atexit_register(argv:docker)` matches `docker` in any argument position.

```json
{ "permissions": { "ask": ["mcp__plugin_atexit_atexit__atexit_register"] } }
```

### Codex

```bash
codex plugin marketplace add CNSeniorious000/agent-atexit --ref main
codex plugin add atexit@agent-atexit
```

For a local checkout, run from the repository root:

```bash
bun run build
codex plugin marketplace add .
codex plugin add atexit@agent-atexit
```

Codex installs a cached copy. After local edits, rebuild and rerun `codex plugin add atexit@agent-atexit`, then start a fresh Codex process to load the updated tools and skill.

Review and trust the bundled hooks with `/hooks`; Codex intentionally does not trust changed plugin hooks automatically.

To request approval for registrations, set the plugin tool's policy in `~/.codex/config.toml` and start a new session. Use an interactive approval policy. In a read-only `codex exec` run with `approval_policy = "never"`, Codex rejects calls that require approval.

```toml
[plugins."atexit@agent-atexit".mcp_servers.atexit.tools.atexit_register]
approval_mode = "prompt"
```

### Kimi Code

Inside Kimi Code, install the release ZIP and reload:

```text
/plugins install https://github.com/CNSeniorious000/agent-atexit/releases/download/v0.3.5/agent-atexit-kimi.zip
/reload
```

Kimi installs plugins per user. The adapter stores state under `$KIMI_CODE_HOME/atexit/` because Kimi does not provide a plugin-specific writable data directory, and binds registrations to the current session through `PostToolUse`.

Add this [tool rule](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/mcp.html#tool-naming-and-permissions) to `$KIMI_CODE_HOME/config.toml` (default `~/.kimi-code/config.toml`) for interactive approval. Choose **Approve once** to review the next registration too. In Kimi Code 2.11.1, `kimi -p` allowed `ask` without prompting. Use `decision = "deny"` to block unattended registration.

```toml
[[permission.rules]]
pattern = "mcp__plugin-atexit_atexit__atexit_register"
decision = "ask"
```

### OpenCode

OpenCode v2 can install the [adapter from npm](https://www.npmjs.com/package/@agent-atexit/opencode).

```bash
opencode plugin add @agent-atexit/opencode@0.3.5
```

For local development, build the adapter and add its `dist` directory to the `plugins` array in `~/.config/opencode/opencode.json`.

```bash
bun run build
```

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/agent-atexit/adapters/opencode/dist"]
}
```

Use an absolute path because the config file lives outside the checkout. For local directories, OpenCode v2 looks for `server.js` or `index.js` directly and ignores the package `exports` map. Pointing it at `adapters/opencode` silently skips the plugin.

Restart OpenCode and run `opencode plugin list` to confirm that the adapter loaded. Start a new session to pick up the tools.

OpenCode v1 (1.18.27+) still takes the checkout path through its own CLI:

```bash
opencode plugin ./adapters/opencode -g
```

Starting in v0.3.3, the adapter checks OpenCode's `atexit_register` permission on every registration, including replacements. The default build agent can allow calls silently. See [OpenCode permission rules](adapters/opencode/README.md#permissions) to require confirmation or deny registration.

### dsh

Install the [dsh adapter](https://www.npmjs.com/package/@agent-atexit/dsh) from npm separately for each profile. This example uses the web profile.

```bash
dsh plugin --profile web add @agent-atexit/dsh@0.3.5
```

To install a local build instead, run these commands from the repository root.

```bash
bun run pack:npm
dsh plugin --profile web add ./artifacts/agent-atexit-dsh-0.3.5.tgz
```

Restart the profile after installing, updating, or removing the plugin.

The plugin checks the session's dsh sandbox policy on every `atexit_register`. In `read-only` and `workspace-write`, dsh asks for approval to run the displayed `argv` in the displayed `cwd` outside the sandbox. A denied or unanswered request leaves existing registrations intact. Full-access sessions follow the host's tool policy without an extra prompt.

To require approval even in full access, add this override to the profile's `cordis.patch.yml` and restart the profile. With `approval: never`, dsh automatically rejects these requests.

```yaml
- id: atexit
  config:
    ask: true
```

### Hermes

Install the [Hermes prompt plugin](adapters/hermes/README.md) and merge the [configuration](adapters/hermes/config.yaml). Remove `defer-cleanup` from `skills.auto_load` when upgrading. Hermes 1.1+ checks each registration through `approvals.tools`. Hermes 0.21.6 through 1.0.x needs the [legacy approval hook](adapters/hermes/README.md#registration-permissions). Existing installs must update their configuration to enable the check.

## Development

Requires Bun 1.4+ and Node.js 18+:

```bash
bun install
bun run check
bun run artifacts
```

`bun run check` type-checks, builds every runtime, validates manifests, and runs the focused suite. `bun run artifacts` creates the Kimi ZIP plus prebuilt OpenCode and dsh tarballs without publishing them.

See [compatibility testing](docs/testing.md) for the OS/runtime and SDK matrices, native smoke results, known host limitations and the repeatable smoke procedure.

Run `bun run watch` to rebuild every host adapter on source changes. It does not serve a host; launch the desired coding agent separately. Linked hosts can reload their rebuilt plugin according to their own lifecycle; dsh profiles whose server HMR watches `adapters/dsh/dist` reload automatically. Start new dsh sessions after a reload because in-memory session bindings are not migrated between plugin instances.

See [docs/lifecycle.md](docs/lifecycle.md) for the state machine and exact host limitations, and [SECURITY.md](SECURITY.md) before enabling the plugin.

## Releases

Keep workspace versions, plugin manifests, the lockfile and README install commands in sync. Run `bun run check`, `bun run artifacts` and `bun run release:check vX.Y.Z` before tagging the merged commit.

Tag a commit on `main` with `v` followed by the exact package version, including any prerelease suffix. A version like `0.3.5-rc.1` requires the tag `v0.3.5-rc.1` and produces only a GitHub prerelease. A stable tag creates a GitHub Release and publishes the same two verified tarballs to npm with provenance.

Both npm packages must trust `CNSeniorious000/agent-atexit` and the `release.yml` workflow for direct publishing. After a partial publish, rerun the failed job. It checks the integrity of any version already on npm before skipping it. A separate read-only job retries downloads while npm propagates the release, then checks both tarballs against npm integrity metadata and the build checksums. Rerun just that job if verification fails.

## License

MIT
