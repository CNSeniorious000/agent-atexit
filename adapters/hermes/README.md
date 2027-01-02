# Hermes

This adapter is experimental; see [Guidance delivery and limits](#guidance-delivery-and-limits).

From the repository root, build the MCP server and hooks and validate the [SDK plugin](agent-atexit). Use a Hermes build that supports `Plugin.system_prompt_section`. If validation fails, see [older hosts](#guidance-delivery-and-limits) before changing your configuration.

```bash
export HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"
bun run build
hermes plugins validate --require-sdk adapters/hermes/agent-atexit
```

Copy `adapters/hermes/agent-atexit/` to `$HERMES_HOME/plugins/agent-atexit/` and run `hermes plugins enable agent-atexit`. Merge [config.yaml](config.yaml) into the active profile, keeping your other plugins, approvals and hooks. Replace `/absolute/path/to/agent-atexit` with this checkout. Export `HERMES_HOME` in the host environment or use absolute paths. Hermes filters inherited MCP environment variables, so configure the same state directory explicitly for both MCP and hooks.

When upgrading, remove only `defer-cleanup` from `skills.auto_load`. You can keep the skill installed for on-demand use. Start a fresh session: the prompt should contain one `Plugin Context: agent-atexit.cleanup` section, not an auto-loaded skill. Tool discovery is separate. Use the names exposed by Hermes, e.g. `mcp__atexit__atexit_register`.

## Registration permissions

Use one of the following checks, including when upgrading an existing install. Rebuild the plugin, merge the configuration into your profile and restart Hermes.

- **Hermes 1.1+** uses [`approvals.tools`](https://hermesagent.com/docs/user-guide/security#per-tool-approval-policy-approvalstools). The template sets `mcp__atexit__atexit_register: ask`. Hermes checks the final arguments, including replacements, and blocks an unanswered request. Use `deny` to disable registration or `allow` to permit it without prompting, subject to stricter matching rules. Remove the legacy registration hook when upgrading to avoid two prompts.
- **Hermes 0.21.6 through 1.0.x** needs the `pre_tool_call` entry from [legacy-approval.yaml](legacy-approval.yaml) in the existing `hooks` section instead of `approvals.tools`. Replace the checkout path there too. The hook asks Hermes for approval and scopes saved decisions to the command, working directory, key and timeout. The host's approval mode still applies. Earlier builds can silently ignore an `approve` response, even with `fail_closed: true`.

Review and trust the shell hooks with `hermes hooks` or `--accept-hooks`. Untrusted hooks do not run, including the legacy approval check. Verify the updated configuration before relying on it. Approving a registration allows the command to run as your OS user at session end without another prompt. A refusal leaves any earlier cleanup in place.

## Session lifecycle

Hermes passes registration results to `post_tool_call`. `on_session_finalize` drains the same session. Avoid `on_session_end`, which fires after each turn while resources may still be needed.

`on_session_delete` covers sessions that never finalize interactively. Hermes reports `archive`, `delete`, `prune` or `empty_sweep` in `extra.reason`. This requires Hermes 0.22.3+. Older versions dispatch only `on_session_finalize`, so archive and delete there leave cleanup pending.

Archiving hides a session and preserves its ID. The hook records the archive point when the session carries cleanup state. Registrations created before that point run even if they bind later. Newer registrations stay pending. The `delete`, `prune` and `empty_sweep` events close ownership permanently for sessions with cleanup state. The hook drains each ID in `deleted_ids` without writing a record for every unrelated session in a bulk prune.

The event fires in the process that commits the change and only reaches scripts registered there. The gateway, Desktop and TUI register configured shell hooks; the standalone `hermes sessions archive` / `prune` CLI does not, so archiving or pruning from a terminal leaves cleanup pending. Archive from the gateway or Desktop when the cleanup has to run.

`plugins.hook_callback_timeout: 0` makes plugin callbacks run on their caller threads. Hermes 0.21.3 otherwise skips overlapping invocations of the same callback, which can lose a registration's session binding during parallel tool calls. This setting affects all plugin callbacks; the shell hooks above still enforce their own three-second command timeout.

Use the host's session-finalization lifecycle. Hermes 0.23.1 passed an interactive `hermes chat --cli --accept-hooks` → `/quit` smoke test on a clean upstream release. Its `chat --oneshot --cli` path left registrations pending after exit and gateway shutdown, so it does not currently provide a verified cleanup boundary. Hermes 0.21.3's separate top-level `hermes -z PROMPT` path also skips `on_session_finalize`.

Automatic background reviews can still be in flight when quiet one-shot sessions finalize; this adapter does not manage their requests or SDK clients.

Use a fresh session ID after finalization. Resuming a finalized session ID is unsupported: its closed state causes newly bound cleanup to execute immediately. Hermes's `on_session_start` is tied to prompt construction and can be skipped when restoring a cached prompt, so adding that hook alone does not provide a reliable reopen boundary.

## Guidance delivery and limits

The SDK plugin contributes only a stable session section. It does not register tools or run commands. The MCP server supplies tools; `--native-prompt` omits its duplicate discovery instructions. Shell hooks still own registration binding and cleanup. No Hermes source changes are required.

On older hosts without the section API, omit the `agent-atexit` entry from `plugins.enabled` and the `--native-prompt` flag from the MCP command. Keep `--hermes`. Some builds ignore MCP `initialize.instructions`; on those builds copy `plugins/atexit/skills/defer-cleanup` to `$HERMES_HOME/skills/` and use `hermes chat -s defer-cleanup` instead of the plugin. Never enable both paths together.

The [native smoke record](../../docs/testing.md#native-smoke-results) distinguishes clean-release lifecycle checks from model behavior. The 0.23.1 probe explicitly requested registration and verified the cleanup on disk; it does not validate autonomous resource recognition or batching.
