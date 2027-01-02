"""Standing guidance only. The MCP server and lifecycle hooks own cleanup."""

from hermes_sdk import Plugin

plugin = Plugin()
plugin.system_prompt_section(
    "agent-atexit.cleanup",
    "Use mcp__atexit__atexit_register for temporary resources kept live across calls "
    "(servers, browsers, containers, VMs, worktrees, temp dirs). Cover every new resource in the "
    "first response after its cleanup target is known. Prefer direct argv. Register before creation "
    "only if cleanup tolerates absence. Release resources normally. Cancel with mcp__atexit__atexit_cancel only "
    "after a result proves that exact target was released. A successful cleanup that guarantees "
    "release suffices; otherwise verify it without hiding errors. "
    "Honor requested order even across resources. Batch eligible bookkeeping with "
    "ready independent work, including cleanup of other resources. Never race cancellation with "
    "its own cleanup or verification. Within an orchestration, await and check results first. "
    "Don't invent work or delay registration to fill a batch.",
)