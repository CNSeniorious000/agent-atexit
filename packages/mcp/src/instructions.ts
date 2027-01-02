import { resourceExamples } from "@agent-atexit/core/guidance";

// Default MCP discovery remains stable for hosts without dedicated guidance.
export const cleanupInstruction = `Register scoped fallback cleanup for temporary resources kept live across tool calls: ${resourceExamples}. Cover all newly acquired resources as soon as their real cleanup targets are known. Honor requested order even across resources. Avoid spending a model turn only on registry bookkeeping when independent task work is ready: use parallel calls or one orchestration invocation. Registration can accompany resource use or inspection. After cleanup succeeds, cancel its fallback alongside independent work, including cleanup of other resources. Sequence dependencies within an invocation when possible. Never race cancellation with its own cleanup, delay registration, or invent work to fill a batch.`;

// Codex can repeat server instructions alongside each tool definition.
export const codexCleanupInstruction = `Register fallback cleanup for temporary resources (${resourceExamples}) as soon as their targets are known. Honor requested order even across resources. Batch with ready independent work. Never delay or invent work to batch. Await cleanup and verify release before cancelling, in one invocation when possible. Preserve unexpected errors in release checks.`;

// Hermes honors successful cleanup contracts without delaying cancellation for redundant proof.
export const hermesCleanupInstruction = `Include eligible atexit bookkeeping in the next batch of ready work. Register every newly acquired resource—${resourceExamples}—in the first response after its cleanup target is known. A cleanup result that guarantees release already proves the target is gone; otherwise verify it, preserving diagnostics and distinguishing absence from inspection errors. Honor requested order even across resources. Cancel then, without waiting for unrelated resources or repeating that proof. Run independent actions together and sequence dependencies within one orchestration when available. Standalone bookkeeping is fine when no independent work remains; never invent work.`;

// Claude reminders use the same policy as its explicit MCP discovery profile.
export { claudeCleanupInstruction } from "./claude.ts";
