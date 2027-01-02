import { claudeCleanupInstruction } from "./claude.ts";

type Section = { id: string; text: string; scope: "shared" | "session" };
type Prompt = { sections: readonly Section[] };
type Compose = (ctx: unknown, event: unknown, next: (event: unknown) => Promise<Prompt>) => Promise<Prompt>;

const id = "agent-atexit.cleanup";

export function register(on: (name: "prompt.compose", handler: Compose) => void) {
  on("prompt.compose", async (_ctx, event, next) => {
    const prompt = await next(event);
    if (prompt.sections.some(section => section.id === id)) return prompt;
    return { ...prompt, sections: [...prompt.sections, { id, text: claudeCleanupInstruction, scope: "session" }] };
  });
}