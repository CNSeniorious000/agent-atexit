# @agent-atexit/dsh

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) agents can schedule cleanup when they start a temporary server or create a scratch directory. Pending commands run in reverse order when DSH archives the session or disposes its agent.

## Install

Install the plugin in each profile that needs it, then restart that profile and open a new session.

```bash
dsh plugin --profile web add @agent-atexit/dsh@0.3.5
```

## Use

The shared `agent-atexit.cleanup` section describes only the registration and cancellation tools available to the current agent. If neither is available, the section is empty. Older SDKs use the optional `systemPrompt` service for the same scoped guidance.

Ask the agent to register a fallback with `atexit_register` as soon as it creates a temporary resource. Use `atexit_list` to see pending commands. After the agent cleans up the resource and verifies success, it can call `atexit_cancel` with the returned `registration_id`.

Cleanup runs as your OS user outside the sandbox, without a second prompt. The plugin checks DSH's sandbox policy on each registration. In `read-only` and `workspace-write`, DSH shows the exact `argv` and working directory for approval. Rejection, cancellation or missing approval leaves the command unregistered.

To require approval even in full access, add this override to the profile's `cordis.patch.yml` and restart the profile. With `approval: never`, DSH automatically rejects these requests.

```yaml
- id: atexit
  config:
    ask: true
```

Forced shutdown can skip cleanup. See [lifecycle details](https://github.com/CNSeniorious000/agent-atexit/blob/main/docs/lifecycle.md#dsh) and [security notes](https://github.com/CNSeniorious000/agent-atexit/blob/main/SECURITY.md).
