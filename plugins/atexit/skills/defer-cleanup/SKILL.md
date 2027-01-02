---
name: defer-cleanup
description: "Register fallback cleanup with atexit tools for temporary resources kept live across tool calls: servers, browsers, containers, VMs, worktrees, temp dirs."
---

# Deferred cleanup

Register scoped, runnable fallback cleanup for temporary resources kept live between tool calls: servers, browsers, containers, VMs, worktrees, temp dirs. Cover all newly acquired resources in the first response after their real cleanup targets are known. Registration may accompany creation when the target is already known and cleanup tolerates absence. Prefer direct argv; keep the fallback until normal cleanup succeeds.

Honor requested order even across resources. Avoid spending a model turn only on registry bookkeeping when independent task work is ready. Use parallel calls or one orchestration invocation: registration can accompany resource use or inspection. After normal cleanup succeeds, cancel its fallback alongside independent work, including cleanup of other resources. Cancellation removes the fallback without running it. Wait for the successful cleanup result before cancelling; never put both in the same parallel batch. Within an orchestration invocation, await cleanup and check success before cancelling. A standalone call is appropriate when nothing independent remains; do not invent work or delay registration to fill a batch.
