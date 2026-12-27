import fs from "node:fs";
import net from "node:net";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { settings, snapshot, fingerprint, publish } from "./config.mjs";
import { makeServer } from "./http.mjs";
import { socketPath } from "./service.mjs";

async function run() {
  if (!process.send) throw Error("use pi-router serve start");
  process.umask(0o077);
  const home = process.cwd();
  // An exclusive SQLite transaction is an OS-backed per-home lock. Process death releases it;
  // only the lock holder may remove a stale socket. No PID is ever read from disk or signalled.
  const lock = new DatabaseSync("router-state/serve.lock.sqlite");
  try {
    lock.exec("BEGIN EXCLUSIVE");
  } catch (e) {
    if (e.errcode === 5) throw Error("service already running or starting");
    throw e;
  }
  fs.rmSync(socketPath, { force: true });
  const conf = settings(home);
  let sig = fingerprint(home),
    state = await snapshot(home);
  const server = makeServer(conf.key, () => state, conf.backups);
  server.listen(conf.port, "127.0.0.1");
  await once(server, "listening");
  publish(home, state, conf);
  const label = `running (pid ${process.pid}, http://127.0.0.1:${conf.port}/v1)`;
  let stopping = false,
    busy;
  const reload = async () => {
    try {
      const next = fingerprint(home);
      if (next !== sig || !state) {
        const fresh = await snapshot(home);
        publish(home, fresh, conf);
        state = fresh;
        sig = next;
      }
    } catch {
      if (state)
        console.error(
          "Invalid base configuration; inference paused until repaired.",
        );
      state = null;
    }
  };
  const timer = setInterval(() => {
    busy ??= reload().finally(() => {
      busy = undefined;
    });
  }, 2000);
  const control = net.createServer((s) => {
    s.on("error", () => {});
    s.setTimeout(20000, () => s.destroy());
    s.setEncoding("utf8");
    let input = "";
    s.on("data", function command(chunk) {
      input += chunk;
      if (input.length > 32) {
        s.destroy();
        return;
      }
      if (!input.includes("\n")) return;
      s.off("data", command);
      if (input === "status\n") s.end((stopping ? "stopping" : label) + "\n");
      else if (input === "stop\n")
        stop().then(
          () => s.end("stopped\n"),
          () => s.destroy(),
        );
      else s.end("unknown command\n");
    });
  });
  let shutdown;
  function stop() {
    return (shutdown ??= (async () => {
      stopping = true;
      clearInterval(timer);
      const force = setTimeout(() => server.closeAllConnections(), 5000);
      try {
        await new Promise((resolve) => server.close(resolve));
        await busy;
        await state?.runtime.settleCredentialWrites();
      } finally {
        clearTimeout(force);
        control.close();
        lock.close();
      }
    })());
  }
  control.listen(socketPath);
  await once(control, "listening");
  for (const signal of ["SIGTERM", "SIGINT"])
    process.once(signal, () => void stop());
  process.send({ ready: label });
}
run().catch((e) => {
  console.error(e.message);
  if (process.connected)
    process.send({ error: e.message }, () => process.exit(1));
  else process.exit(1);
});
