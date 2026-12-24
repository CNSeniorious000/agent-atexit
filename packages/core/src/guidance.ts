// One source for the wording every JS host interpolates. The Kimi manifest and the cleanup skill are static copies, so scripts/validate.ts keeps them from drifting.
export const resourceExamples = "servers, browsers, containers, VMs, worktrees, temp dirs";
export const registerGuidance = "Register session-exit cleanup as soon as the target is known. Register before creation only if cleanup tolerates absence.";
export const cancelGuidance = "Cancel a provisional or pending fallback without running it. First confirm the exact target was released or never created.";
export const listGuidance = "Check registration states by ID. Set details to include argv, cwd, key and timeout_ms.";
export const argvGuidance = "Executable followed by literal arguments. No shell.";
export const keyGuidance = "Replaces pending cleanup with this key in this session.";
export const timeoutGuidance = "Execution timeout in ms. Default 30000.";
// Advertise format: uuid without repeating Zod's regex in every tool. Runtime validation stays intact.
export const registrationIdMeta = { description: "ID from atexit_register.", pattern: undefined };
