// Child process for the slow client test. Prints "seq kind" for every video frame it receives.
const ws = new WebSocket(process.argv[2]!);
ws.binaryType = "arraybuffer";
ws.onopen = () => ws.send(JSON.stringify({ t: "hello", h264: true }));
ws.onmessage = (event) => {
  if (typeof event.data === "string") return;
  const view = new DataView(event.data);
  console.log(`${view.getUint32(9, true)} ${view.getUint8(0)}`);
};
