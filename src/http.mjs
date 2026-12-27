// Local inference only: deliberately no AgentSession, extension discovery, tools or history store.
import http from "node:http";
import { retryReason } from "./fallback.mjs";
import { randomUUID } from "node:crypto";
// Snapshot selected per request; an in-flight stream keeps its original runtime.
const bad = (msg) => {
  throw Object.assign(Error(msg), { status: 400 });
};
const text = (x) =>
  typeof x === "string"
    ? x
    : Array.isArray(x)
      ? x
          .map((p) =>
            p.type === "text" ? p.text : bad("only text input supported"),
          )
          .join("")
      : bad("invalid content");
function parts(value, m) {
  const items =
    typeof value === "string" ? [{ type: "text", text: value }] : value;
  if (!Array.isArray(items)) bad("invalid message content");
  return items.map((p) => {
    if (p?.type === "text" && typeof p.text === "string")
      return { type: "text", text: p.text };
    if (p?.type !== "image_url") bad("expected text or inline image_url");
    if (!m.input.includes("image"))
      bad("selected model does not accept images");
    const url = p.image_url?.url;
    if (typeof url !== "string") bad("missing image URL");
    const comma = url.indexOf(",");
    const header =
      comma > 0 &&
      comma < 40 &&
      /^data:(image\/(?:png|jpeg|webp|gif));base64$/.exec(url.slice(0, comma));
    if (!header)
      bad("only inline PNG, JPEG, WebP or GIF data URLs are accepted");
    const data = url.slice(comma + 1);
    if (
      !data ||
      data.length > 4 * Math.ceil((5 * 1024 * 1024) / 3) ||
      data.length % 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
    )
      bad("invalid or oversized base64 image (5 MiB max)");
    return { type: "image", mimeType: header[1], data };
  });
}
function context(b, m) {
  if (!Array.isArray(b.messages) || !b.messages.length)
    bad("messages required");
  const calls = new Map();
  const messages = b.messages.map((a) => {
    const timestamp = Date.now();
    switch (a.role) {
      case "developer":
      case "system":
        return { role: "system", content: text(a.content), timestamp };
      case "user":
        return { role: "user", content: parts(a.content, m), timestamp };
      case "assistant": {
        const content = a.content
          ? [{ type: "text", text: text(a.content) }]
          : [];
        for (const t of a.tool_calls ?? []) {
          calls.set(t.id, t.function.name);
          content.push({
            type: "toolCall",
            id: t.id,
            name: t.function.name,
            arguments: JSON.parse(t.function.arguments),
          });
        }
        return {
          role: "assistant",
          model: m.id,
          provider: m.provider,
          api: m.api,
          content,
          timestamp,
          stopReason: a.tool_calls?.length ? "toolUse" : "stop",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
          },
        };
      }
      case "tool":
        if (!calls.has(a.tool_call_id)) bad("unmatched tool call");
        return {
          role: "toolResult",
          toolCallId: a.tool_call_id,
          toolName: calls.get(a.tool_call_id),
          content: parts(a.content, m),
          isError: false,
          timestamp,
        };
      default:
        bad("unsupported role");
    }
  });
  return {
    messages,
    tools: (b.tools ?? []).map((t) =>
      t.type === "function"
        ? {
            name: t.function.name,
            description: t.function.description ?? "",
            parameters: t.function.parameters ?? {
              type: "object",
              properties: {},
            },
          }
        : bad("only function tools supported"),
    ),
  };
}
const fn = (t) => ({
  id: t.id,
  type: "function",
  function: { name: t.name, arguments: JSON.stringify(t.arguments) },
});
const json = (r, s, x) => {
  r.writeHead(s, { "Content-Type": "application/json" });
  r.end(JSON.stringify(x));
};
export function makeServer(key, current, backups = () => []) {
  return http.createServer(async (q, r) => {
    const abort = new AbortController();
    r.on("close", () => abort.abort());
    let reading = false;
    try {
      if (q.headers.authorization !== `Bearer ${key}`)
        return json(r, 401, { error: { message: "invalid router key" } });
      const state = current();
      if (!state)
        return json(r, 503, {
          error: { message: "base configuration unavailable" },
        });
      const { models, runtime } = state;
      if (q.method === "GET" && q.url === "/v1/models")
        return json(r, 200, {
          object: "list",
          data: [...models].map(([id, m]) => ({
            id,
            object: "model",
            owned_by: m.provider,
            input_modalities: m.input,
          })),
        });
      if (q.method !== "POST" || q.url !== "/v1/chat/completions")
        return json(r, 404, { error: { message: "unknown endpoint" } });
      reading = true;
      let size = 0,
        buf = [];
      for await (const chunk of q) {
        if ((size += chunk.length) > 16 * 1024 * 1024) bad("request too large");
        buf.push(chunk);
      }
      const b = JSON.parse(Buffer.concat(buf));
      const primary = models.get(b.model);
      if (!primary) bad("unknown model");
      for (const k of Object.keys(b))
        if (
          !"model messages tools tool_choice stream stream_options reasoning_effort verbosity temperature max_tokens max_completion_tokens store"
            .split(" ")
            .includes(k)
        )
          bad(`unsupported option: ${k}`);
      if (b.store) bad("storage not supported");
      if (
        b.reasoning_effort !== undefined &&
        !["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
          b.reasoning_effort,
        )
      )
        bad("invalid reasoning_effort");
      if (
        b.verbosity !== undefined &&
        !["low", "medium", "high"].includes(b.verbosity)
      )
        bad("invalid verbosity");
      if (
        b.tool_choice !== undefined &&
        !["auto", "required", "none"].includes(b.tool_choice)
      )
        bad("unsupported tool_choice");
      const max = b.max_completion_tokens ?? b.max_tokens;
      if (max !== undefined && (!Number.isInteger(max) || max < 1))
        bad("invalid token limit");
      const candidates = [...new Set([b.model, ...backups(b.model)])];
      let firstReason;
      for (const id of candidates) {
        if (abort.signal.aborted) return;
        const m = models.get(id);
        if (!m) continue;
        const backup = id !== b.model;
        if (
          backup &&
          ((max &&
            (max > m.maxTokens ||
              m.compat?.supportsMaxOutputTokens === false)) ||
            (b.reasoning_effort &&
              b.reasoning_effort !== "none" &&
              (!m.reasoning ||
                m.thinkingLevelMap?.[b.reasoning_effort] === null)) ||
            (b.tools?.length && m.compat?.supportsTools === false) ||
            m.contextWindow < primary.contextWindow)
        )
          continue;
        if (max !== undefined && m.compat?.supportsMaxOutputTokens === false)
          bad("selected model does not support an output token limit");
        const native = m.api === "openai-codex-responses";
        if (!native && (b.verbosity || b.tool_choice === "required")) {
          if (backup) continue;
          bad(
            "verbosity and required tool choice are only implemented for Codex",
          );
        }
        if (
          b.temperature !== undefined &&
          (typeof b.temperature !== "number" ||
            b.temperature < 0 ||
            b.temperature > 2)
        )
          bad("invalid temperature");
        let ctx;
        try {
          ctx = context(b, m);
        } catch (e) {
          if (backup && e.status === 400) continue;
          throw e;
        }
        let upstreamStatus;
        const opts = {
          onResponse: ({ status }) => {
            upstreamStatus = status;
          },
          signal: abort.signal,
          ...(candidates.length > 1 && { maxRetries: 0 }),
          temperature: b.temperature,
          maxTokens: max,
          toolChoice: b.tool_choice,
          ...(native
            ? {
                reasoningEffort: b.reasoning_effort,
                textVerbosity: b.verbosity,
              }
            : {
                reasoning:
                  b.reasoning_effort === "none"
                    ? undefined
                    : b.reasoning_effort,
              }),
        };
        reading = false;
        const base = {
          id: "chatcmpl-" + randomUUID(),
          created: Math.floor(Date.now() / 1000),
          model: id,
        };
        const data = (o) => r.write(`data: ${JSON.stringify(o)}\n\n`);
        const chunk = (delta, finish_reason = null) =>
          data({
            ...base,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason }],
          });
        let index = 0;
        try {
          for await (const e of native
            ? runtime.stream(m, ctx, opts)
            : runtime.streamSimple(m, ctx, opts)) {
            if (e.type === "error") {
              throw e.error;
            }
            if (!["text_delta", "toolcall_end", "done"].includes(e.type))
              continue;
            if (backup && !r.headersSent && (b.stream || e.type === "done")) {
              r.setHeader("X-Pi-Router-Requested", encodeURIComponent(b.model));
              r.setHeader("X-Pi-Router-Served", encodeURIComponent(id));
              r.setHeader("X-Pi-Router-Reason", firstReason);
            }
            if (b.stream && !r.headersSent) {
              r.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
              });
              chunk({ role: "assistant" });
            }
            if (b.stream && e.type === "text_delta")
              chunk({ content: e.delta });
            if (b.stream && e.type === "toolcall_end")
              chunk({ tool_calls: [{ index: index++, ...fn(e.toolCall) }] });
            if (e.type === "done") {
              const msg = e.message,
                u = msg.usage;
              const usage = {
                prompt_tokens: u.input + u.cacheRead + u.cacheWrite,
                completion_tokens: u.output,
                total_tokens: u.totalTokens,
              };
              const finish = e.reason === "toolUse" ? "tool_calls" : e.reason;
              if (b.stream) {
                chunk({}, finish);
                if (b.stream_options?.include_usage)
                  data({
                    ...base,
                    object: "chat.completion.chunk",
                    choices: [],
                    usage,
                  });
                return r.end("data: [DONE]\n\n");
              }
              const tools = msg.content
                .filter((c) => c.type === "toolCall")
                .map(fn);
              return json(r, 200, {
                ...base,
                object: "chat.completion",
                choices: [
                  {
                    index: 0,
                    message: {
                      role: "assistant",
                      content:
                        msg.content
                          .filter((c) => c.type === "text")
                          .map((c) => c.text)
                          .join("") || null,
                      ...(tools.length ? { tool_calls: tools } : {}),
                    },
                    finish_reason: finish,
                  },
                ],
                usage,
              });
            }
          }
          throw Error("incomplete upstream response");
        } catch (error) {
          if (abort.signal.aborted) return;
          const reason = retryReason(error, upstreamStatus);
          if (!reason || r.headersSent)
            throw Error("upstream inference failed");
          firstReason ??= reason;
        }
      }
      throw Object.assign(
        Error("upstream unavailable; no eligible fallback succeeded"),
        { status: 502 },
      );
    } catch (e) {
      if (r.destroyed) return;
      const status = e.status ?? (reading ? 400 : 502);
      const error = {
        message: e.status
          ? e.message
          : reading
            ? "malformed request"
            : "upstream inference failed",
      };
      if (!r.headersSent) json(r, status, { error });
      else r.end(`data: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`);
    }
  });
}
