import net from "node:net";
import fs from "node:fs";
import { fork } from "node:child_process";

// Both ends run with the router home as cwd. Relative paths avoid sockaddr_un length limits.
export const socketPath = "router-state/control.sock";
const log = "router-state/serve.log";
function request(command) {
  return new Promise((resolve, reject) => {
    const s = net.connect(socketPath);
    let reply = "";
    s.setEncoding("utf8");
    s.setTimeout(20000, () => s.destroy(Error("service control timed out")));
    s.on("connect", () => s.write(command + "\n"));
    s.on("data", (chunk) => {
      reply += chunk;
    });
    s.on("end", () =>
      reply.trim()
        ? resolve(reply.trim())
        : reject(Error("service disconnected")),
    );
    s.on("error", (e) =>
      ["ENOENT", "ECONNREFUSED"].includes(e.code) ? resolve(null) : reject(e),
    );
  });
}
export async function manage(action) {
  const answer = await request(action === "stop" ? "stop" : "status");
  if (answer || action !== "start") {
    console.log(answer ?? "stopped");
    return;
  }
  const fd = fs.openSync(log, "a", 0o600);
  let child;
  try {
    child = fork(new URL("./worker.mjs", import.meta.url), [], {
      detached: true,
      stdio: ["ignore", fd, fd, "ipc"],
      execArgv: [],
    });
  } finally {
    fs.closeSync(fd);
  }
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(Error("service startup timed out; see " + log));
    }, 30000);
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(Error(`service exited (${code}); see ${log}`));
    });
    child.once("message", (m) => {
      clearTimeout(timer);
      m.error ? reject(Error(m.error)) : resolve(m.ready);
    });
  });
  if (child.connected) child.disconnect();
  child.unref();
  console.log(ready);
}
