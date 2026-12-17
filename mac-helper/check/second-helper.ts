// A second helper must leave at once without disturbing the first, and a crashed helper must not block the next.
// Usage: bun check/second-helper.ts   (from app/mac-helper, after `swift build -c release`). Captures for about 6 s.
import { join } from "node:path";
import { createRecordParser } from "../../bridge/src/parse.ts";
import { HELPER_EXIT_BUSY } from "../../shared/protocol.ts";

const bin = join(import.meta.dir, "..", ".build", "release", "mac-helper");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const failures: string[] = [];

function start(name: string) {
  const proc = Bun.spawn([bin], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const seen = { frames: 0, logs: [] as string[], exit: null as number | null };
  proc.exited.then((code) => (seen.exit = code));
  const feed = createRecordParser((record) => {
    if (record.type === "video") seen.frames++;
    if (record.type === "log") seen.logs.push(record.text);
  });
  (async () => {
    for await (const chunk of proc.stdout) feed(chunk);
  })();
  return { name, proc, seen };
}
async function until(ok: () => boolean, ms: number) {
  const deadline = Date.now() + ms;
  while (!ok() && Date.now() < deadline) await sleep(10);
  return ok();
}

const first = start("first");
if (!(await until(() => first.seen.frames > 0, 4000))) failures.push("first helper sent no frame");

const second = start("second");
const left = await until(() => second.seen.exit !== null, 1500);
console.log(`second helper: exit ${second.seen.exit}, logs ${JSON.stringify(second.seen.logs)}`);
if (!left) failures.push("second helper is still running after 1.5 s");
else if (second.seen.exit !== HELPER_EXIT_BUSY) failures.push(`second helper exit code ${second.seen.exit}, expected ${HELPER_EXIT_BUSY}`);
if (!second.seen.logs.some((l) => l.includes("already capturing"))) failures.push("second helper logged no 'already capturing' record");
second.proc.kill("SIGKILL");

await sleep(1500);
console.log(`first helper 1.5 s later: exit ${first.seen.exit}, logs ${JSON.stringify(first.seen.logs)}`);
if (first.seen.exit !== null) failures.push(`first helper died with exit ${first.seen.exit}`);

// A crash must release the guard: the next helper captures.
first.proc.kill("SIGKILL");
await first.proc.exited;
const third = start("third");
const captures = await until(() => third.seen.frames > 0 || third.seen.exit !== null, 4000);
console.log(`helper after a SIGKILL of the first: exit ${third.seen.exit}, frames ${third.seen.frames}`);
if (!captures || third.seen.exit !== null || third.seen.frames === 0) failures.push("helper started after a crash does not capture");
third.proc.stdin.end();
if (!(await until(() => third.seen.exit !== null, 3000))) third.proc.kill("SIGKILL");

console.log(failures.length ? `FAIL\n  ${failures.join("\n  ")}` : "PASS");
process.exit(failures.length ? 1 : 0);
