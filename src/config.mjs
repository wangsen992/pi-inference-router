import fs from "node:fs";
import path from "node:path";
import { readFallback } from "./fallback.mjs";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { homedir } from "node:os";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

export const defaultHome = () =>
  path.resolve(
    process.env.PI_ROUTER_HOME ||
      path.join(
        process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"),
        "pi-inference-router",
      ),
  );
export const generated = (h) =>
  path.join(h, "router-state", "client-models.json");
function create(file, body) {
  try {
    fs.writeFileSync(file, body, { mode: 0o600, flag: "wx" });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
}
export function init(h) {
  fs.mkdirSync(h, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(generated(h)), { recursive: true, mode: 0o700 });
  create(
    path.join(h, "router.json"),
    JSON.stringify({ port: 47432 }, null, 2) + "\n",
  );
  create(
    path.join(h, "router-state", "key"),
    randomBytes(32).toString("hex") + "\n",
  );
}
export function settings(h) {
  const { port, fallback } = JSON.parse(
    fs.readFileSync(path.join(h, "router.json")),
  );
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("router.json: invalid port");
  const key = fs
    .readFileSync(path.join(h, "router-state", "key"), "utf8")
    .trim();
  if (!/^[a-f0-9]{64}$/.test(key)) throw Error("invalid router key");
  return { port, key, backups: readFallback(fallback) };
}
export function fingerprint(h) {
  const hash = createHash("sha256");
  for (const file of ["models.json", "auth.json", "models-store.json"]) {
    hash.update(file);
    try {
      hash.update(fs.readFileSync(path.join(h, file)));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  return hash.digest("hex");
}
export async function snapshot(h) {
  const runtime = await ModelRuntime.create({
    authPath: path.join(h, "auth.json"),
    modelsPath: path.join(h, "models.json"),
    modelsStorePath: path.join(h, "models-store.json"),
    allowModelNetwork: false,
  });
  if (runtime.getError()) throw Error("Pi rejected base configuration");
  const models = new Map(
    (await runtime.getAvailable()).map((m) => [`${m.provider}/${m.id}`, m]),
  );
  return { runtime, models };
}
export function publish(h, { models }, { port, key }) {
  const entries = [...models]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, m]) => ({
      id,
      name: `${m.name} (${m.provider})`,
      input: m.input,
      inputLimits: m.inputLimits,
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
      reasoning: m.reasoning,
      cost: m.cost,
      thinkingLevelMap:
        m.thinkingLevelMap &&
        Object.fromEntries(
          Object.entries(m.thinkingLevelMap).map(([k, v]) => [
            k,
            v === null ? null : k === "off" ? "none" : k,
          ]),
        ),
    }));
  const body =
    JSON.stringify(
      {
        providers: {
          "pi-router": {
            api: "openai-completions",
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: key,
            compat: { supportsReasoningEffort: true, supportsStore: false },
            models: entries,
          },
        },
      },
      null,
      2,
    ) + "\n";
  const dest = generated(h),
    tmp = dest + "." + randomUUID();
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, dest);
}
export function provision(h, target, model) {
  fs.mkdirSync(target, { mode: 0o700 });
  fs.mkdirSync(path.join(target, "extensions"), { mode: 0o700 });
  fs.copyFileSync(
    new URL("./fallback-notice.ts", import.meta.url),
    path.join(target, "extensions", "fallback-notice.ts"),
  );
  fs.symlinkSync(generated(h), path.join(target, "models.json"));
  fs.writeFileSync(
    path.join(target, "settings.json"),
    JSON.stringify(
      { defaultProvider: "pi-router", ...(model && { defaultModel: model }) },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
}
