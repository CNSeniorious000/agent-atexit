import { expect } from "bun:test";
import { readFile, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const TRANSIENT = ["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"];

// The worker can create the file before its first write becomes visible.
export function expectDone(path: string) {
  return expect.poll(() => readFile(path, "utf8"), { interval: 20, timeout: 2_000 }).toBe("done");
}

// Detached workers keep releasing state-dir handles (command log, spawned cwd) after publishing a result.
// Windows rejects those deletes until the worker exits, so retry like the store does for state file contention.
export async function removeStateRoot(root: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rm(root, { recursive: true, force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt === 20 || !TRANSIENT.includes(code ?? "")) throw error;
      await delay(25);
    }
  }
}
