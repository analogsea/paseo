const { read } = require("node:fs");
const { isMainThread, Worker, workerData } = require("node:worker_threads");

if (isMainThread) {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  new Worker(__filename, { workerData: signal.buffer }).unref();
  process.on("message", (message) => {
    if (!message || !message.requestId) return;
    if (message.type === "session.create") {
      process.send({
        type: "response",
        requestId: message.requestId,
        ok: true,
        result: { requiredSampleRate: 16000 },
      });
      Atomics.wait(signal, 0, 0);
      return;
    }
    process.send({ type: "response", requestId: message.requestId, ok: true });
    if (message.type === "session.commit") process.send("drained");
  });
} else {
  read(0, Buffer.alloc(1), 0, 1, null, (error) => {
    if (error) throw error;
    const signal = new Int32Array(workerData);
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0);
  });
}
