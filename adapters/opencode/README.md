# @agent-atexit/opencode

Let [OpenCode](https://opencode.ai) agents register cleanup commands for temporary servers, scratch directories and other resources. Pending commands run in reverse order when OpenCode permanently deletes the session or unloads the project instance. Closing a client can leave the server running.

## Install

For OpenCode v2, run

```bash
opencode plugin add @agent-atexit/opencode@0.3.5
```

Restart OpenCode, check `opencode plugin list` for `agent-atexit.opencode`, then open a new session to pick up the tools. For OpenCode v1 (1.18.27+) or a local build, follow the [checkout instructions](https://github.com/CNSeniorious000/agent-atexit#opencode).

## Use

Ask the agent to call `atexit_register` as soon as it creates a temporary resource. Use `atexit_list` to inspect pending commands. Once the agent verifies that it has cleaned up a resource, it can call `atexit_cancel` with the returned `registration_id`.

Commands run as your OS user without a second prompt. Forced shutdown can skip cleanup. See [lifecycle details](https://github.com/CNSeniorious000/agent-atexit/blob/main/docs/lifecycle.md#opencode) and [security notes](https://github.com/CNSeniorious000/agent-atexit/blob/main/SECURITY.md).

## Permissions

Every registration and replacement checks `atexit_register` through OpenCode. The resource is the JSON-encoded `argv` array. The request includes the effective working directory in its metadata. A denial leaves the previous cleanup in place.

The check is always on starting in v0.3.3. On v0.3.2, set `AGENT_ATEXIT_ASK=1` before starting OpenCode to enable it.

To ask before registering, add this rule after broader rules in [OpenCode v2](https://opencode.ai/docs/permissions/):

```json
{ "permissions": [{ "action": "atexit_register", "resource": "*", "effect": "ask" }] }
```

On v1, use `{ "permission": { "atexit_register": "ask" } }`. Use `deny` to block registrations or `allow` to permit them silently. The separate `shell` (v1 `bash`) rules do not apply to this tool.

<details>
<summary>OpenCode v1 compatibility and troubleshooting</summary>

A raw SIGTERM of v1 `opencode serve` does not reliably invoke plugin disposal. Embedders must dispose the instance through the native API (or delete the session) before terminating the server. Hard termination is not a cleanup guarantee.

Use `npm: "@ai-sdk/openai"` for GPT reasoning models on a Responses-capable endpoint so OpenCode can carry reasoning payloads across tool calls. In our OpenCode 1.18.31 checks, the Chat-compatible path dropped the gateway's `reasoning_items` extension.

For automatically generated reasoning variants on custom models, set `reasoning: true` in the model entry. In OpenCode 1.18.31, `--variant high` alone sent no effort setting for an undeclared custom Opus model; declaring the capability made its task requests send adaptive thinking with high effort. This configures the request and does not guarantee cleanup behavior.

For vendor options on a LiteLLM `custom_openai` route, use model `options.extra_body` (for example, `{ "thinking": { "type": "enabled", "clear_thinking": false } }` for a GLM backend that documents this option). In our LiteLLM 1.99.0/OpenAI 2.54.0 checks, top-level `thinking` was dropped with `drop_params`, while `allowed_openai_params` alone failed in the SDK before an HTTP request was sent. Verify the forwarded payload; accepted options do not guarantee backend support or cleanup behavior.

For file-based `@ai-sdk/google` overrides, use `google` as the provider ID. In OpenCode 1.18.31 with SDK 3.0.73, an arbitrary ID such as `eval` can silently drop `thinkingConfig` before sending the request.

OpenCode v1 appends a single `Deferred cleanup` block through `experimental.chat.system.transform`. OpenCode v2 uses the session `context` hook for the same block. Neither repeats the rules in tool results. On v1, request-only copies still include valid tool timings and, when relevant, a diagnostic on the last finished non-planning result of the affected assistant message. Stored history stays unchanged.

Source-based hints point out potentially hidden verification errors and piped stdio in detached launchers. These advisory matches inspect tool arguments, not results: they can miss unsupported syntax or flag unrelated code. They do not prove resource state, block actions, or change tool execution. Models must still establish target-specific release before cancelling cleanup.

### Host retry behavior

OpenCode 1.18.31 can retry the original model input after a stream failure even when tools have already run. The retry omits those results and can cause duplicate acquisition; adapter guidance cannot supply a result the host has not sent. The host's cleanup grace can also leave interrupted tools with an unknown outcome; do not assume their side effects were undone. The adapter does not change this host behavior. Experiments with local host fixes are separate from validation on an unmodified OpenCode installation.

</details>
