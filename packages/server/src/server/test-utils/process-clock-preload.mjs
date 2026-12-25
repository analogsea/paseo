// Loaded with `--import` into the processes a test starts, so the test can expire one of their
// deadlines instead of waiting it out. Everything else keeps running in real time. process-clock.ts
// sends the requests. Covers the global setTimeout and Date.now, for one-shot timers: a timer that
// refreshes itself after the test expired it does not start again.
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PASEO_ENTRIES =
  /^(supervisor-entrypoint|daemon-worker|terminal-worker-process|finish-subscription-daemon)\.[jt]s$/;

// Programs started by these processes inherit NODE_OPTIONS too. They keep the real clock.
const params = new URL(import.meta.url).searchParams;
const holdSetBy = params.get("holdSetBy");
const entrypoint = path.basename(process.argv[1] ?? "");
if (PASEO_ENTRIES.test(entrypoint) || (holdSetBy && /^plugin-process\.[jt]s$/.test(entrypoint))) {
  await installClock();
}

async function installClock() {
  const real = { setTimeout, clearTimeout, now: Date.now };
  const pending = new Map();
  const waiters = new Set();
  let offset = 0;
  let holding = holdSetBy !== null;
  Date.now = () => real.now() + offset;

  const patched = (callback, ms, ...args) => {
    const fire = () => {
      pending.delete(timer);
      callback(...args);
    };
    const setBy = new Error().stack ?? "";
    const held = holding && setBy.includes(holdSetBy);
    const timer = held ? {} : real.setTimeout(fire, ms);
    pending.set(timer, { ms, setBy, fire, held });
    for (const waiter of waiters) waiter();
    return timer;
  };
  globalThis.setTimeout = Object.defineProperties(
    patched,
    Object.getOwnPropertyDescriptors(real.setTimeout),
  );
  globalThis.clearTimeout = (timer) => {
    for (const [known, entry] of pending) {
      if (known === timer || (typeof timer !== "object" && Number(known) === Number(timer))) {
        pending.delete(known);
        if (entry.held) return;
      }
    }
    real.clearTimeout(timer);
  };

  if (holding) {
    const releaseOnMessage = params.get("releaseOnMessage");
    const release = (message) => {
      if (message?.type !== releaseOnMessage) return;
      process.off("message", release);
      // Let the worker's IPC handler enter shutdown before the pending callbacks resume.
      setImmediate(() => {
        holding = false;
        for (const entry of pending.values()) {
          if (entry.held) entry.fire();
        }
      });
    };
    process.on("message", release);
  }

  const find = ({ ms, setBy, observe }) =>
    [...pending].find(
      ([, entry]) =>
        (!observe || entry.held) &&
        (ms === undefined || entry.ms === ms) &&
        entry.setBy.includes(setBy),
    );

  // Runs off the arming call's stack: its caller has not stored the timer yet. The timer may be
  // cleared by then, so look again and keep waiting if it is gone.
  const fireFound = (attempt, request, done) => {
    const found = waiters.has(attempt) && find(request);
    if (!found) return;
    waiters.delete(attempt);
    const [timer, entry] = found;
    if (!request.observe) {
      if (!entry.held) real.clearTimeout(timer);
      offset += entry.ms;
      entry.fire();
    }
    done();
  };

  const expire = (socket, request, done) => {
    const attempt = () => {
      if (find(request)) setImmediate(fireFound, attempt, request, done);
    };
    waiters.add(attempt);
    // A test that gave up must not expire a later timer.
    socket.once("close", () => waiters.delete(attempt));
    attempt();
  };

  const serve = (socket, request) => {
    const done = () => socket.end("done");
    if (request.setBy) {
      expire(socket, request, done);
      return;
    }
    offset += request.ms;
    done();
  };

  const directory = fileURLToPath(new URL(import.meta.url).searchParams.get("sockets"));
  const server = createServer((socket) => {
    socket.unref();
    socket.on("error", () => {});
    socket.once("data", (data) => serve(socket, JSON.parse(String(data))));
  });
  // The process starts only once the test can reach it.
  const address =
    process.platform === "win32"
      ? String.raw`\\.\pipe\paseo-${path.basename(directory)}-${process.pid}`
      : path.join(directory, `${process.pid}.sock`);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, resolve);
  });
  server.unref();
}
