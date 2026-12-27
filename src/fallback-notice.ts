import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function fallbackNotice(pi: ExtensionAPI) {
  pi.on("after_provider_response", (event, ctx) => {
    if (ctx.model?.provider !== "pi-router" || event.status !== 200) return;
    const h = event.headers;
    const reasons = {
      "rate-limited": "was rate-limited",
      timeout: "timed out",
      unavailable: "was unavailable",
    };
    const reason = h["x-pi-router-reason"];
    if (!Object.hasOwn(reasons, reason)) return;
    const requested = encodeURIComponent(ctx.model.id);
    if (requested !== h["x-pi-router-requested"]) return;
    const served = h["x-pi-router-served"];
    if (!served) return;
    ctx.ui.notify(
      `Using ${decodeURIComponent(served)} because ${ctx.model.id} ${reasons[reason as keyof typeof reasons]}.`,
      "info",
    );
  });
}
