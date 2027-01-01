import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ActionStore, executeRun } from "../../src/index.ts";

const root = process.argv[2]!, peers = process.argv[3]!;
const store = new ActionStore(root), binding = { cwd: root, host: "dsh", sessionId: "shared" };
const signal = AbortSignal.timeout(10_000);

async function barrier(phase: string) {
  const dir = join(root, phase);
  await mkdir(join(dir, String(process.pid)), { recursive: true });
  while ((await readdir(dir)).length < Number(peers)) {
    signal.throwIfAborted();
    await Bun.sleep(10);
  }
}

if (peers === "interrupt") store.writeRegistration = () => process.exit(73);
else await barrier("ready");
const token = String(process.pid);
const argv: [string, ...string[]] = [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(join(root, "executed"))}, '${token}')`];
const { registration } = await store.registerAndBind({ argv, key: "server" }, binding, signal);
await writeFile(join(root, registration.id), token);
// Closing before the last registration commits would test late binding instead of competing claims.
await barrier("bound");
const run = await store.closeAndClaim(binding);
if (run) await executeRun(root, run.id);
