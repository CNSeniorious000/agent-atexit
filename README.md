# agent-atexit

`agent-atexit` gives coding agents a small, explicit cleanup registry. An agent can register literal `argv` commands during a session, inspect or cancel them by capability ID, and have pending commands launched when the host's supported exit lifecycle fires.

> [!WARNING]
> Registering a command authorizes delayed execution with your user account's permissions. The adapters do not add an approval prompt by default; host permission policy still applies.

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
| Hermes (experimental) | bundled MCP server and shell hooks | `on_session_finalize`, `on_session_delete` (archive/delete/prune) | Interactive `/quit` verified on 0.23.1; archive drains, delete closes ownership; [one-shot limitations](adapters/hermes/README.md) |

Every adapter hands claimed work to a detached worker immediately because host shutdown budgets are not long-command runtimes. `SIGKILL`, power loss, host bugs, and forceful process-tree termination can still prevent execution.

## Install

### Claude Code

```bash
claude plugin marketplace add CNSeniorious000/agent-atexit
claude plugin install atexit@agent-atexit --scope user
```

For local development:

```bash
claude --plugin-dir ./plugins/atexit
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

### Kimi Code

Inside Kimi Code, install the release ZIP and reload:

```text
/plugins install https://github.com/CNSeniorious000/agent-atexit/releases/download/v0.3.0/agent-atexit-kimi.zip
/reload
```

Kimi installs plugins per user. The adapter stores state under `$KIMI_CODE_HOME/atexit/` because Kimi does not provide a plugin-specific writable data directory, and binds registrations to the current session through `PostToolUse`.

### OpenCode

Native v2 loads plugins from the `plugins` array in the user config file, `~/.config/opencode/opencode.json`. Build the adapter, then point the entry at the emitted directory:

```bash
bun run build
```

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/agent-atexit/adapters/opencode/dist"]
}
```

Use an absolute path: the config file lives outside the checkout. The entry must name a directory that contains `server.js` or `index.js` directly; native v2 does not read the package `exports` map, so `adapters/opencode` instead of `adapters/opencode/dist` loads nothing and reports nothing. Reload or restart OpenCode so it rereads the config, confirm the loaded source with `opencode plugin list`, then start a new session, because an existing session keeps the tool schema it was created with.

OpenCode v1 (1.18.27+) still takes the checkout path through its own CLI:

```bash
opencode plugin ./adapters/opencode -g
```

The npm package is built but will not be published before explicit registry authorization. After publication, `opencode plugin add @agent-atexit/opencode@0.3.0` installs it from the registry. Registration is immediate by default; set `AGENT_ATEXIT_ASK=1` to ask through OpenCode's permission system before each registration.

### dsh

Build the tarball, then install it separately into every desired profile:

```bash
bun run pack:npm
dsh plugin --profile web add ./artifacts/agent-atexit-dsh-0.3.0.tgz
```

After registry publication, the stable form will be `dsh plugin --profile web add @agent-atexit/dsh`. Restart the profile after add, update, or remove.

Registration is immediate by default. To require approval for every `atexit_register`, add this override to the profile's `cordis.patch.yml`:

```yaml
- id: atexit
  config:
    ask: true
```

### Hermes

Merge the [Hermes configuration](adapters/hermes/config.yaml) and install the cleanup skill following [the adapter instructions](adapters/hermes/README.md). The configuration explicitly shares MCP/hook state and prevents Hermes from dropping overlapping lifecycle callbacks.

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

## License

MIT
