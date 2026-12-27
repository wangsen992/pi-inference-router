import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { makeServer } from "../src/http.mjs";
import { readFallback, retryReason } from "../src/fallback.mjs";

test("named policies inherit, override and disable; bad references fail at startup", () => {
  const backups = readFallback({
    policies: {
      ordered: { strategy: "ordered", backups: ["x/b"] },
      cheap: { strategy: "ordered", backups: ["x/c"] },
    },
    routes: { "x/special": "cheap", "x/pinned": null },
  });
  assert.deepEqual(backups("x/a"), ["x/b"]);
  assert.deepEqual(backups("x/special"), ["x/c"]);
  assert.deepEqual(backups("x/pinned"), []);
  assert.deepEqual(readFallback()("x/a"), []);
  assert.throws(() => readFallback({ defaultPolicy: "typo" }));
  assert.throws(() =>
    readFallback({ policies: { wat: { strategy: "bogus", backups: [] } } }),
  );
  assert.equal(retryReason({ message: "quota" }, 429), "rate-limited");
  assert.equal(retryReason({ message: "429 quota" }, 401), undefined);
});

test("no retry after SSE commitment or cancellation; pre-output errors exhaust compatible models in order", async (t) => {
  let mode = "partial";
  const attempts = [];
  const runtime = {
    async *streamSimple(m, ctx, opts) {
      attempts.push(m.id);
      yield { type: "start" };
      if (mode === "partial") yield { type: "text_delta", delta: "hello" };
      if (mode === "cancel")
        await new Promise((resolve) =>
          opts.signal.addEventListener("abort", resolve, { once: true }),
        );
      yield { type: "error", error: { errorMessage: "503: busy" } };
    },
  };
  const models = new Map(
    ["a", "b", "c", "text"].map((id) => [
      "x/" + id,
      { id, input: id === "text" ? ["text"] : ["text", "image"] },
    ]),
  );
  const server = makeServer(
    "key",
    () => ({ models, runtime }),
    () => ["x/text", "x/b", "x/missing", "x/a", "x/c", "x/b"],
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const ask = (signal) =>
    fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      signal,
      method: "POST",
      headers: { authorization: "Bearer key" },
      body: JSON.stringify({
        model: "x/a",
        stream: true,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: { url: "data:image/png;base64,YQ==" },
              },
            ],
          },
        ],
      }),
    });
  const partial = await ask();
  assert.equal(partial.status, 200);
  assert.match(await partial.text(), /upstream inference failed/);
  assert.deepEqual(attempts, ["a"]);
  attempts.length = 0;
  mode = "exhaust";
  const failed = await ask();
  assert.equal(failed.status, 502);
  assert.match(await failed.text(), /no eligible fallback/);
  assert.deepEqual(attempts, ["a", "b", "c"]);
  attempts.length = 0;
  mode = "cancel";
  const ac = new AbortController();
  const pending = ask(ac.signal);
  await new Promise((resolve, reject) => {
    let n = 0;
    const timer = setInterval(() => {
      if (attempts.length || ++n > 100) {
        clearInterval(timer);
        attempts.length ? resolve() : reject(Error("request never started"));
      }
    }, 5);
  });
  ac.abort();
  await assert.rejects(pending);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(attempts, ["a"]);
});
