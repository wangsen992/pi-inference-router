import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const listen = async (s) => {
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  return s.address().port;
};
async function until(fn) {
  for (let i = 0; i < 100; i++) {
    if (await fn()) return;
    await wait(100);
  }
  assert.fail("condition timed out");
}
test("native config -> synchronized clients -> stateless inference", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pir-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const base = path.join(dir, "base"),
    client = path.join(dir, "client");
  const env = {
    HOME: dir,
    PATH: process.env.PATH,
    PI_ROUTER_HOME: base,
    PI_OFFLINE: "1",
  };
  const run = async (args) => {
    const p = spawn(process.execPath, [cli, ...args], { env, stdio: "ignore" });
    return (await once(p, "exit"))[0];
  };
  let received;
  const mock = http.createServer(async (q, r) => {
    let buf = "";
    for await (const s of q) buf += s;
    received = JSON.parse(buf);
    assert.equal(q.headers.authorization, "Bearer upstream-test-only");
    r.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [delta, finish_reason] of [
      [{ role: "assistant", content: "pong" }, null],
      [{}, "stop"],
    ])
      r.write(
        "data: " +
          JSON.stringify({
            id: "c",
            object: "chat.completion.chunk",
            created: 1,
            model: "one",
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          "\n\n",
      );
    r.end("data: [DONE]\n\n");
  });
  const up = await listen(mock);
  t.after(() => mock.close());
  assert.equal(await run(["init"]), 0);
  const scratch = http.createServer();
  const port = await listen(scratch);
  await new Promise((r) => scratch.close(r));
  await fs.writeFile(path.join(base, "router.json"), JSON.stringify({ port }));
  const writeModels = (ids) =>
    fs.writeFile(
      path.join(base, "models.json"),
      JSON.stringify({
        providers: {
          fixture: {
            baseUrl: `http://127.0.0.1:${up}/v1`,
            api: "openai-completions",
            apiKey: "upstream-test-only",
            models: ids.map((id) => ({ id, input: ["text", "image"] })),
          },
        },
      }),
    );
  await writeModels(["one"]);
  assert.equal(await run(["client", client, "fixture/one"]), 0);
  assert.notEqual(await run(["client", client]), 0);
  const clientModels = async () =>
    JSON.parse(await fs.readFile(path.join(client, "models.json"))).providers[
      "pi-router"
    ];
  const cfg = await clientModels();
  assert.ok(!JSON.stringify(cfg).includes("upstream-test-only"));
  assert.ok(
    (await fs.lstat(path.join(client, "models.json"))).isSymbolicLink(),
  );
  const child = spawn(process.execPath, [cli, "serve"], {
    env,
    stdio: "ignore",
  });
  const closed = once(child, "exit");
  t.after(async () => {
    child.kill();
    await closed;
  });
  const url = `http://127.0.0.1:${port}/v1`;
  await until(async () => {
    try {
      return (await fetch(url + "/models")).status === 401;
    } catch {
      return false;
    }
  });
  const headers = {
    Authorization: "Bearer " + cfg.apiKey,
    "Content-Type": "application/json",
  };
  const ask = (body) =>
    fetch(url + "/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "fixture/one", ...body }),
    });
  const r = await ask({ messages: [{ role: "user", content: "ping" }] });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).choices[0].message.content, "pong");
  assert.equal(received.model, "one");
  const img = await ask({
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: "https://example.invalid/image" },
          },
        ],
      },
    ],
  });
  assert.equal(img.status, 400);
  await writeModels(["two"]);
  await until(async () =>
    (await clientModels()).models.some((m) => m.id === "fixture/two"),
  );
  const api = await (await fetch(url + "/models", { headers })).json();
  assert.ok(api.data.some((m) => m.id === "fixture/two"));
  assert.ok(!api.data.some((m) => m.id === "fixture/one"));
  assert.equal((await ask({ messages: [] })).status, 400);
});
