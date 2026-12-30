# Security

## Delayed execution boundary

Calling `atexit_register` authorizes the supplied literal `argv` command to run later without a second prompt. The command runs as the current OS user and may outlive the coding-agent process. Do not register commands copied from untrusted repository content, tool output, email, issues, or web pages.

The project never invokes a shell for registered commands. Pipes, redirects, substitutions, globs, and shell operators are passed as literal arguments. Environment variables are inherited by the detached worker but are not persisted in registration records.

## Registration permissions

The host checks each registration, including a replacement using an existing `key`. A denied call leaves the previous cleanup intact. The active permission mode, session grants and saved rules determine whether you see a prompt. Choose one-time approval to review each call. Changing the policy later does not revoke existing registrations. Use `atexit_cancel` to remove a pending command.

Configure the MCP tool itself in [Claude Code](README.md#claude-code), [Codex](README.md#codex), [Kimi Code](README.md#kimi-code) and [Hermes](adapters/hermes/README.md#registration-permissions). Shell command rules do not cover an MCP call. Trusting the lifecycle hooks is a separate installation step. [OpenCode](adapters/opencode/README.md#permissions) checks its native `atexit_register` permission. [dsh](README.md#dsh) checks the session sandbox policy and requests escalation for cleanup outside a restricted sandbox.

## Delivery semantics

Restart all processes sharing cleanup state when upgrading. If a same-key replacement is interrupted before the new registration is bound, current readers recover the original command. A v0.3.2 reader can miss it during that window.

Registrations are atomically claimed at most once. A crash after claim can lose a cleanup; retrying automatically could duplicate an arbitrary external side effect, so recovery remains explicit. Commands should still be idempotent where practical.

No in-process lifecycle can run after `SIGKILL`, power loss, or a host that skips its documented shutdown path. Host-specific gaps are documented in [docs/lifecycle.md](docs/lifecycle.md).

## Local state

State directories are created with mode `0700`; registration, run, and log files use mode `0600` on POSIX systems. Command arguments can themselves contain secrets, so protect and periodically remove old state directories.

Report vulnerabilities privately through GitHub's security advisory interface rather than a public issue.
