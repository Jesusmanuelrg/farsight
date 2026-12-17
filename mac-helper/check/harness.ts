// What every check here does: run the helper, read its records, wait for something, say PASS or FAIL.
import { join } from "node:path";
import { createRecordParser, type HelperRecord } from "../../bridge/src/parse.ts";
import type { HelperCommand } from "../../shared/protocol.ts";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const failures: string[] = [];

// HELPER names another build to check, as it does for the bridge.
const bin = process.env.HELPER ?? join(import.meta.dir, "..", ".build", "release", "mac-helper");

export function startHelper(onRecord: (record: HelperRecord) => void) {
  const proc = Bun.spawn([bin], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const feed = createRecordParser((record) => {
    if (record.type === "log") console.error(`helper: ${record.text}`);
    onRecord(record);
  });
  const read = (async () => {
    try {
      for await (const chunk of proc.stdout) feed(chunk);
    } catch (error) {
      failures.push(`stdout is not the record format: ${error}`);
    }
  })();
  return {
    proc,
    send(...commands: HelperCommand[]) {
      proc.stdin.write(commands.map((command) => JSON.stringify(command) + "\n").join(""));
      proc.stdin.flush();
    },
    // The end of stdin is how a helper is told to leave. Its exit code, or null for one that had to be killed.
    async stop() {
      proc.stdin.end();
      const code = await Promise.race([proc.exited, sleep(3000).then(() => null)]);
      if (code === null) proc.kill("SIGKILL");
      await read;
      return code;
    },
  };
}

// With `what`, running out of time is a failure of the check.
export async function until(ok: () => boolean, ms: number, what?: string) {
  const deadline = performance.now() + ms;
  while (!ok() && performance.now() < deadline) await sleep(5);
  if (!ok() && what) failures.push(`timed out waiting for ${what}`);
  return ok();
}

export function finish(): never {
  console.log(failures.length ? `FAIL\n  ${failures.join("\n  ")}` : "PASS");
  process.exit(failures.length ? 1 : 0);
}
