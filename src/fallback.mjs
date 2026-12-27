const record = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const invalid = () => {
  throw Error("router.json: invalid fallback configuration");
};
export function readFallback(config = {}) {
  if (!record(config)) invalid();
  const { policies = {}, routes = {}, defaultPolicy = "ordered" } = config;
  if (!record(policies) || !record(routes)) invalid();
  const lists = new Map([["ordered", []]]);
  for (const [name, p] of Object.entries(policies)) {
    if (
      !name ||
      !record(p) ||
      p.strategy !== "ordered" ||
      !Array.isArray(p.backups) ||
      !p.backups.every((x) => typeof x === "string" && /^[^\s/]+\/.+$/u.test(x))
    )
      invalid();
    lists.set(name, p.backups);
  }
  for (const name of [defaultPolicy, ...Object.values(routes)])
    if (name !== null && !lists.has(name)) invalid();
  return (id) =>
    lists.get(Object.hasOwn(routes, id) ? routes[id] : defaultPolicy) ?? [];
}
export function retryReason(error, responseStatus) {
  // Pi providers frequently return an AssistantMessage with only the SDK's formatted error string.
  const message = error?.errorMessage ?? error?.message ?? "";
  const status =
    (responseStatus >= 400 ? responseStatus : undefined) ??
    error?.status ??
    Number(
      /^(?:HTTP\s+|[^\n]{1,50} \()?([45]\d\d)(?=[\s:)]|$)/i.exec(message)?.[1],
    );
  if (status === 429) return "rate-limited";
  if ([408, 504].includes(status)) return "timeout";
  if ([500, 502, 503].includes(status)) return "unavailable";
  if (
    !status &&
    (error?.name === "TimeoutError" ||
      /^(?:Request timed out|Connection timed out|ETIMEDOUT|Codex SSE response headers timed out after \d+ms)[.!]?$/i.test(
        message,
      ))
  )
    return "timeout";
}
