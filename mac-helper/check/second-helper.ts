// A second helper must leave at once without disturbing the first, and a crashed helper must not block the next.
// Usage: bun check/second-helper.ts   (from mac-helper, after `swift build -c release`). Captures for about 6 s.
import { HELPER_EXIT_BUSY } from "../../shared/protocol.ts";
import { failures, finish, sleep, startHelper, until } from "./harness.ts";

function start() {
  const seen = { frames: 0, logs: [] as string[], exit: null as number | null };
  const helper = startHelper((record) => {
    if (record.type === "video") seen.frames++;
    if (record.type === "log") seen.logs.push(record.text);
  });
  helper.proc.exited.then((code) => (seen.exit = code));
  return { ...helper, seen };
}

const first = start();
await until(() => first.seen.frames > 0, 4000, "a frame from the first helper");

const second = start();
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
const third = start();
const captures = await until(() => third.seen.frames > 0 || third.seen.exit !== null, 4000);
console.log(`helper after a SIGKILL of the first: exit ${third.seen.exit}, frames ${third.seen.frames}`);
if (!captures || third.seen.exit !== null || third.seen.frames === 0) failures.push("helper started after a crash does not capture");
await third.stop();
finish();
