// Stands in for the voice player in tests: writes everything from stdin to the file named in argv, at end of input.
const [, , heard] = process.argv;
if (!heard) throw new Error("usage: fake-player.ts <file>");
const chunks: Uint8Array[] = [];
for await (const chunk of Bun.stdin.stream()) chunks.push(chunk);
await Bun.write(heard, Buffer.concat(chunks));

export {};
