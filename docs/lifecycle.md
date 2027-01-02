# Lifecycle contract

## State machine

```text
provisional -> pending -> claimed -> running -> succeeded | failed
      |           |
      +-----------+-----------------------------> cancelled
```

1. `atexit_register` persists a provisional record before returning its capability ID.
2. Native adapters bind immediately. MCP adapters use the host's post-tool payload to bind the returned registration ID to the authoritative session ID.
3. Session close is serialized with binding through a per-session filesystem lock. A binding arriving after close is claimed as a late run instead of being stranded.
4. Claim writes `claimed` to every selected registration before publishing a run record. This ordering is deliberately at-most-once: a crash may lose work but cannot make a later close claim the same action again.
5. A detached worker acquires a persistent `run.lock`, executes registrations in reverse creation order, and records command status plus output logs.

If the worker cannot start, the adapter reports the spawn failure and attempts the claimed run in-process. The host's shutdown budget still applies; this fallback cannot guarantee completion of a long command.

## Registration lookup

Replacement and session cleanup enumerate record filenames and use `record-index.json` to skip unrelated or finished commands. The first scan reads existing records in batches. Later scans still inspect unseen files, provisional registrations and possible matches, including replacements interrupted before commit. Writers that predate the index can keep writing individual records.

During same-key replacement, an unreadable candidate stops the bind and leaves the previous command in place. A file with no known owner can therefore block replacements across sessions. Late binds claim only the arriving registration and skip the replacement scan. Session cleanup reports unreadable records and still claims the commands it can read.

The index contains registration IDs, hashed session keys, completion flags and a checksum. It is disposable. A scan writes a snapshot when it finds at least 64 new or changed entries. Smaller stores read records directly. Missing or damaged indexes are rebuilt on the same schedule. When restoring individual records from backup, discard the index as well. Explicit history queries still read the original files.

## Lock recovery

Keep the state directory on a local filesystem that supports hard links. A session or registration lock is published by linking a complete `lock-owners/` marker into `locks/`. Only the public link holds the lock. A crash before publication or after release can leave an unused marker that blocks nothing.

Locks never expire by age. A waiter can take over only if the owner matches the local host and the OS reports that its PID no longer exists. The fingerprint includes the hostname. Linux also checks the machine ID and PID namespace, falling back to same-boot recovery when the machine ID is unavailable. Other platforms include the nonzero MAC addresses of non-internal interfaces. If no usable fingerprint is available, recovery requires manual intervention.

Waiters compete to link their marker into one successor slot per abandoned owner. If a successor also exits, the next waiter follows the chain. The winner checks that the public lock still has the original ID before continuing. A retried bind can finish a provisional registration. Session close claims only pending commands.

Live or uncertain owners still cause a timeout after two seconds. Examples include reused PIDs, a changed host fingerprint and older lock directories without markers. Stop **all** processes sharing the state directory before manually removing a confirmed abandoned lock or upgrading from an older writer. Never remove persistent `runs/*.lock` files. They prevent replaying commands.

## MCP binding failures

Only recognized `atexit_register` tool results establish ownership; UUIDs in unrelated output or command arguments do not. Binding failures produce a nonzero hook exit and a stderr diagnostic with the host, session and registration ID. A missing target record is skipped, but write failures (including `ENOENT`) are reported.

Registration success means the provisional record was persisted, not that the hook bound it. If the host omits the post-tool event or does not trust the hook, cleanup remains unbound and cannot safely run at session exit. The MCP server and hook must use the same state directory; a missing record alone cannot distinguish a different directory from a deleted record. Inspect the registration state and host hook diagnostics rather than assuming binding succeeded.

## Isolation

Raw session IDs are hashed together with the host name before they become storage keys. List requires explicit registration IDs, which are random capabilities, so one session cannot enumerate another session's command lines.

## Guidance delivery

Each adapter adds the cleanup policy once, without rewriting host instructions. Tool descriptions explain individual calls. Hooks handle lifecycle events and, where supported, report concrete problems in tool arguments. None of these prompts enforce permissions.

- **Claude Code:** a `prompt.compose` mod appends the session section `agent-atexit.cleanup` after the host and other mods. It leaves an existing section with that ID alone. Older clients or managed policies that disallow prompt mods may omit the section. The plugin does not try to bypass those restrictions.
- **Hermes:** an [SDK plugin](../adapters/hermes/README.md) registers `agent-atexit.cleanup` for new sessions. Do not also auto-load the skill.
- **OpenCode:** v1 uses `experimental.chat.system.transform`; v2 adds a text block through the session `context` hook. Reapplying either hook to the same prompt does not add a second copy.
- **dsh:** registration and cancellation share one guidance section. The current agent sees instructions only for the tools it can use. Older SDKs use the optional `systemPrompt` service and check visibility when assembling the section.
- **Kimi Code:** the manifest's `systemPrompt` field supplies plugin instructions. Kimi delivers them as a reminder to the main agent, not a modification to the host's system prompt template.
- **Codex and standalone MCP clients:** `initialize.instructions` carries the policy. The Claude, Hermes and Kimi configurations pass `--native-prompt` to omit that second channel. Existing MCP commands without the flag keep their instructions.

## Host-specific behavior

### Claude Code

The plugin uses a scoped MCP server and `SessionStart`/`PostToolUse`/`SessionEnd` command hooks. `PostToolBatch` emits only source-location hints when authored commands or code appear to discard errors. These hints are advisory, not shell parsing or proof of release; they do not quote source text or inspect tool results. The hook adds context to the next request without a separate model invocation or changing registration ownership. `SessionEnd` has a short global budget, and plugin-provided timeout fields do not increase it. `/clear` and interactive session switches have host-defined end reasons, so registrations bind to the exact `session_id` supplied by the hook rather than an MCP process environment that may outlive `/clear`.

### Codex

Codex uses the same hook script and a plugin-relative bundled MCP command. The legacy bundled-MCP format does not expose `PLUGIN_DATA` to the server, so both the MCP server and Codex hook deliberately use the XDG state fallback. [SessionStart](https://learn.chatgpt.com/docs/hooks#sessionstart) explicitly opens or resumes cleanup ownership; duplicate starts while open preserve that ownership. [SessionEnd](https://learn.chatgpt.com/docs/hooks#sessionend) is root-only and fires on normal app exit, when an open conversation is archived or deleted, or after a closed thread has been idle for 30 minutes. Subagent hooks share the parent `session_id`. Plugin hooks require hash-based user trust. SessionEnd is synchronous and capped at three seconds.

Registrations and true reopen boundaries use permanent sequence tickets, not timestamps or a global allocator lock. Tickets are permanent filesystem entries; their count grows with registrations and reopens, and a regressed hint costs extra probes over existing tickets. A first SessionStart creates no reopen boundary. A delayed registration with a known pre-resume sequence is claimed alone and cannot replace a new same-key fallback. Records from older MCP servers have no comparable sequence: while the session is open, they remain pending until cancellation or SessionEnd and cannot replace another fallback. Their original incarnation cannot be recovered from the old format. Hooks also supply no incarnation token: an old tool that only creates its registration after resume, or an old SessionEnd delivered after the new SessionStart, cannot be distinguished from the new incarnation by session ID alone.

### Kimi Code

Kimi's workspace MCP connection is not session-scoped and tool calls carry no protocol-level session ID. The adapter uses Kimi's `PostToolUse` payload to bind the returned registration ID to the authoritative session ID without adding an approval prompt. `SessionStart` reopens ownership when resuming a finalized session ID. `SessionEnd` reports `exit` or `archive`. The TUI's emergency `SIGHUP` path can bypass cleanup, and non-interactive shutdown is separately bounded. Kimi 2.6.2's TUI passed native exit/resume checks; its `-p` mode omitted the plugin tools from the model schema in the [native smoke tests](testing.md#native-smoke-results).

### OpenCode

When a resumed instance closes, it can recover pending commands from another generation only after the same host fingerprint and PID checks used for locks. Older generation owners without a fingerprint are ambiguous. Their commands stay pending on resume. This does not change how commands without a generation are claimed.

The native tool context supplies `sessionID`, so no MCP binding bridge is needed. `Hooks.dispose()` means project/directory instance unload, not logical session end; a single instance can own multiple sessions. `session.deleted` means permanent deletion, while deprecated `session.idle` fires after turns and is never treated as exit. Desktop and attached/long-lived server paths can outlive a client, so the adapter does not claim full process-exit coverage.

### dsh

Each `atexit_register` resolves the owning session's sandbox policy. The worker runs outside the sandbox, so restricted sessions need a separate dsh `approveEscalation` grant for each command, including replacements. The request shows the literal `argv` and effective `cwd` before anything is stored. Missing policy or a failed approval returns a tool error. In `danger-full-access`, the usual host tool checks apply and `ask: true` additionally requires explicit approval.

The adapter installs exactly one async disposer in the owning Agent's `ctx.effect` because separate Cordis effects may complete concurrently. It drains commands serially without asking again. In profiles with the workspace domain, a durable `domain/changed` event also drains a session when its ID enters `archivedSessionIds`. The `session/disposed` event is an additional idempotent fallback.

### Hermes

Shell hooks bind `post_tool_call` results using Hermes's session ID and drain at `on_session_finalize`. `on_session_end` is a turn boundary and never triggers cleanup. `on_session_delete` (Hermes 0.22.3+) adds the sessions that never finalize interactively: archive, delete, prune and the empty-session sweep carry `reason` in the payload's `extra` and every removed ID in `deleted_ids`; archive drains without closing ownership because Hermes can unarchive and resume the same session ID, so it records the archive point whenever the session carries cleanup state, and a registration created before that point still runs when its own hook binds afterwards, while one created after it stays pending; delete, prune and the sweep close ownership permanently, and only for sessions that carry cleanup state so a bulk prune leaves no record per session. The event only reaches scripts registered in the process that commits the change: gateway, Desktop and TUI register configured shell hooks, the standalone `hermes sessions archive`/`prune` CLI does not, and that path therefore leaves cleanup pending. Hermes 0.21.3's separate top-level `hermes -z PROMPT` path skips finalization. The [adapter configuration](../adapters/hermes/config.yaml) explicitly shares the state directory because MCP filters inherited environment variables. It disables Hermes's outer callback timeout to prevent concurrent callback suppression; each shell command retains its own timeout. This changes callback execution for all plugins in the configured profile.

Hermes 0.23.1 may wrap the serialized MCP result in another `result` envelope; both shapes bind. The clean-release smoke passed interactive `chat --cli` → `/quit`, but `chat --oneshot --cli` left cleanup pending after exit. See [native smoke results](testing.md#native-smoke-results); behavior observed in 0.21.x does not establish newer gateway lifecycle coverage.

Resuming a finalized session ID is unsupported: its closed state makes newly bound cleanup run immediately. Start a fresh session instead. Hermes can restore a cached prompt without emitting `on_session_start`, so that event alone cannot reopen ownership reliably. Automatic background reviews can still be in flight when quiet one-shot sessions finalize; this adapter does not manage their requests or SDK clients.
