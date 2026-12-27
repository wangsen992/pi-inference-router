#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  defaultHome,
  init,
  settings,
  snapshot,
  fingerprint,
  publish,
  provision,
  generated,
} from "./config.mjs";
import { makeServer } from "./http.mjs";
const help = `pi-router [--home DIR] COMMAND
  --version, -V          print installed version
  init                   initialize the base Pi configuration
  tui                    open the base Pi TUI (use /login, /logout, /model)
  auth ...               run Pi's auth CLI verbatim (auth --help for options)
  update-models          run Pi's catalog update
  serve                  serve inference on loopback; watch base config
  client DIR [MODEL]     create a NEW Pi directory linked to this router
  models                 list routable provider/model identifiers
Home: --home > PI_ROUTER_HOME > XDG_CONFIG_HOME/pi-inference-router > ~/.config/pi-inference-router`;
async function main() {
  const args = process.argv.slice(2);
  let h = defaultHome();
  if (args[0] === "--home") {
    if (!args[1]) throw Error("--home needs DIR");
    h = path.resolve(args[1]);
    args.splice(0, 2);
  }
  const cmd = args.shift();
  if (["--version", "-V", "version"].includes(cmd)) {
    const { version } = JSON.parse(
      fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    console.log(`pi-router ${version}`);
    return;
  }
  if (!cmd || ["-h", "--help", "help"].includes(cmd)) {
    console.log(help);
    return;
  }
  if (
    ![
      "init",
      "tui",
      "auth",
      "update-models",
      "client",
      "models",
      "serve",
    ].includes(cmd)
  )
    throw Error("unknown command; run pi-router --help");
  if (!["auth", "client"].includes(cmd) && args.length)
    throw Error("unexpected arguments");
  const target = cmd === "client" && args[0] ? path.resolve(args[0]) : null;
  if (cmd === "client" && (!target || args.length > 2 || fs.existsSync(target)))
    throw Error(
      "client requires a new, non-existing directory [and optional provider/model]",
    );
  init(h);
  process.env.PI_CODING_AGENT_DIR = h;
  process.chdir(h);
  if (cmd === "init") {
    console.log(h);
    return;
  }
  if (["tui", "auth", "update-models"].includes(cmd)) {
    const root = path.dirname(
      path.dirname(
        fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")),
      ),
    );
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json")));
    const child = spawn(
      process.execPath,
      [
        path.join(root, pkg.bin.pi),
        ...(cmd === "auth"
          ? ["auth", ...args]
          : cmd === "update-models"
            ? ["update", "--models"]
            : []),
      ],
      { stdio: "inherit" },
    );
    process.exitCode = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code) => resolve(code ?? 1));
    });
    return;
  }
  const conf = settings(h);
  if (cmd === "client") {
    if (!fs.existsSync(generated(h))) publish(h, await snapshot(h), conf);
    const entries = JSON.parse(fs.readFileSync(generated(h))).providers[
      "pi-router"
    ].models;
    const model = args[1] ?? entries[0]?.id;
    if (model && !entries.some((m) => m.id === model))
      throw Error(
        "model not in published catalog; start pi-router serve to refresh it",
      );
    provision(h, target, model);
    console.log(
      `Created ${target}. Launch with PI_CODING_AGENT_DIR set to that directory.`,
    );
    return;
  }
  let sig = fingerprint(h),
    state = await snapshot(h);
  if (cmd === "models") {
    console.log([...state.models.keys()].join("\n"));
    return;
  }
  const server = makeServer(conf.key, () => state, conf.backups);
  await new Promise((res, rej) => {
    server.once("error", rej);
    server.listen(conf.port, "127.0.0.1", res);
  });
  publish(h, state, conf);
  console.log(
    `Listening on http://127.0.0.1:${conf.port}/v1 (${state.models.size} chat models)`,
  );
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const next = fingerprint(h);
      if (next !== sig || !state) {
        const fresh = await snapshot(h);
        publish(h, fresh, conf);
        state = fresh;
        sig = next;
        console.log(`Reloaded ${state.models.size} chat models`);
      }
    } catch {
      if (state)
        console.error(
          "Invalid base configuration; inference paused until repaired.",
        );
      state = null;
    } finally {
      busy = false;
    }
  }, 2000);
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => {
      clearInterval(timer);
      server.close(async () => {
        await state?.runtime.settleCredentialWrites();
      });
    });
}
main().catch((e) => {
  console.error("pi-router:", e.message);
  process.exitCode = 1;
});
