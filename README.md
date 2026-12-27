# Pi Inference Router

One Pi provider configuration and login, many independent coding agents. The router runs Pi's **ModelRuntime**, not a Pi agent. Each request supplies its own conversation and tool definitions. The router streams text or function calls back to the caller; it never runs the requested tools or stores conversations. Client agents keep their own working directories, extensions, tools, and sessions.

## Install a release

On macOS or Linux (including inside a Podman container), install v0.1.1 with Bash, curl, tar, Node.js 22.19+ and npm:

```sh
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/wangsen992/pi-inference-router/v0.1.1/install.sh)"
export PATH="$HOME/.local/bin:$PATH"
pi-router --version
```

The pinned URL always installs that version. For the latest published release, use `https://github.com/wangsen992/pi-inference-router/releases/latest/download/install.sh` instead. To review before executing, download the script to a file, inspect it and run `bash install.sh`. No sudo, shell profile edits, login or service startup. The installer keeps releases in `${XDG_DATA_HOME:-$HOME/.local/share}/pi-router` and links `~/.local/bin/pi-router`. Override with `PI_ROUTER_INSTALL_DIR` and `PI_ROUTER_BIN_DIR`. Rerunning the installer preserves router configuration, credentials and clients. If you previously ran `setup.sh`, inspect `ls -l ~/.local/bin/pi-router` and remove **only that old symlink** before switching installation methods.

## Quick start

Requires Node 22.19+ and a POSIX filesystem with symlinks (tested on macOS). The SDK and admin CLI come from the same pinned Pi package. Install Pi separately to run your client agents.

```sh
# Only for installation from a Git checkout instead of the release installer:
# ./setup.sh                     # links ~/.local/bin/pi-router; keep the checkout
export PATH="$HOME/.local/bin:$PATH"  # if not already on PATH
pi-router init
pi-router tui                    # /login, choose provider, then exit Pi
# Alternatively: pi-router auth login openai-codex
pi-router models                 # available chat models, named provider/model
pi-router serve start            # background, localhost:47432
pi-router serve status           # running (PID and URL) or stopped
# pi-router serve stop           # stop this router home only
```

These lifecycle commands are on `main` (the v0.1.1 release still uses foreground `pi-router serve`). Plain `serve` is no longer accepted on `main`. When upgrading, stop an older foreground router with Ctrl-C before running `serve start`. Start returns after the listener and catalog are ready. Repeated starts/stops are safe. This is a detached process, not a login service: it does not start at boot or restart after crashes. Use the same router home for all three commands. Startup diagnostics go to `router-state/serve.log` in that home. To restart, run `pi-router serve stop` then `pi-router serve start`.

Then provision a client:

```sh
mkdir -p ~/agents
pi-router client ~/agents/work-agent openai-codex/gpt-6.2-astra  # use an ID from pi-router models
cd /path/to/your/project
PI_CODING_AGENT_DIR="$HOME/agents/work-agent" pi
```

Omit the last argument to use the first published model. `pi-router client` requires a **new directory**; it never replaces an existing agent configuration. In the client TUI, select another model with `/model` (look for provider `pi-router`), or run `pi --model pi-router/<provider>/<model> --thinking low` with that same client directory selected.

## Base configuration and auth

The router home **is** a Pi agent directory. Its default is `$XDG_CONFIG_HOME/pi-inference-router` or `~/.config/pi-inference-router`. Set `PI_ROUTER_HOME` for all router commands, or override it with `pi-router --home DIR COMMAND`. For example, `export PI_ROUTER_HOME="$HOME/agents/codex_1"` uses an existing Pi login in place. Don't set the client agent directory to the router home.

Configure built-in providers, environment variables, and custom providers/overrides in `models.json` exactly as in Pi. No separate upstream router syntax. `pi-router auth ...` delegates arguments, interactive terminal, and exit status to Pi's `auth` command; use `pi-router auth --help`. Credential-print commands **print secrets**. `pi-router tui` opens normal Pi with the router home. `pi-router update-models` invokes `pi update --models` there. JavaScript extensions that register providers inside an agent session are **not loaded by the inference server**. The exposed catalog is available **chat** models, not classifier, image-generation or embedding models.

Router-only settings: edit `router.json` (`{"port":47432}`) and restart `serve` to change ports. A private `router-state/` holds the local bearer key and generated client `models.json`. Generated metadata includes available modalities, context limits, costs and reasoning levels. Upstream API keys, provider URLs, custom headers, key commands and OAuth tokens are not copied to clients.

## Ordered fallback

The requested model always goes first. To allow backups, add `fallback` to `router.json` and restart `serve`. Use IDs from `pi-router models`; these names are examples:

```json
{
  "port": 47432,
  "fallback": {
    "policies": {
      "ordered": { "strategy": "ordered", "backups": ["cloud/b", "local/c"] },
      "local-only": { "strategy": "ordered", "backups": ["local/c"] }
    },
    "routes": { "local/a": "local-only", "private/a": null }
  }
}
```

Unlisted routes inherit `ordered` (or set `fallback.defaultPolicy` to another policy name). Without a configured list there are no backups. `null` disables fallback. A backup receives the full request and may have a different cost or provider; list only destinations you trust with that route’s data.

On a recognized rate limit, timeout, or transient upstream status (408, 429, 500, 502, 503, 504), the router tries each listed model at most once in order, ignoring unavailable IDs and incompatible backups. It conservatively skips smaller context windows rather than risking truncation. Unclassified errors and auth failures do not trigger a switch. Once a stream has sent output it cannot switch. Each new request starts at the primary again.

JSON responses and SSE chunks identify the serving model in `model`. On fallback, response headers `X-Pi-Router-Requested` and `X-Pi-Router-Served` carry percent-encoded IDs and `X-Pi-Router-Reason` explains the primary failure. Newly provisioned Pi clients show one notice per fallback via `extensions/fallback-notice.ts`; the selected model does not change. For an existing client, copy `src/fallback-notice.ts` from this version into its agent directory under `extensions/`, then `/reload`. No extension is needed for routing itself.

## How model updates reach clients

While serving, `pi-router` checks the contents of `models.json`, `models-store.json` and `auth.json` every two seconds. On a change it rebuilds Pi's runtime and atomically publishes a new client catalog. All provisioned clients symlink the same generated file, including clients created before the change. Open `/model` to reload an already-running Pi picker. Deleted models stop routing; a client's saved default is **not** silently switched if its model disappears. In-flight requests retain the snapshot they started with. If config loading fails, new requests are paused until repaired. Restart after changing process environment or router-only settings. Provider catalogs requiring network refresh can be refreshed with `pi-router update-models`.

## HTTP and trust boundary

`GET /v1/models` and `POST /v1/chat/completions` both require `Authorization: Bearer <router-state/key>`. Model IDs use `provider/model` to avoid collisions. Supports JSON or SSE, function calls/results, inline PNG/JPEG/GIF/WebP images (5 MiB per image, 16 MiB per request), and client-side tool images. Remote image URLs are rejected. `reasoning_effort`, `temperature` and output-token limits are routed subject to model capabilities. `verbosity` and `tool_choice: required` are Codex-specific in this adapter. This is a Chat Completions subset, not the Responses API; audio, video and image generation are unsupported.

Loopback and **trusted same-user clients only**. A router key allows spending the upstream account's quota. A separate Pi directory is not a filesystem sandbox. Pi configuration can execute credential commands; trust the base configuration. Environment credentials visible to the server can make more models available; run with the intended environment. If clients inherit provider keys themselves, Pi may also display direct providers alongside `pi-router`. No login daemon, request-body logging, or external listener is installed.

## Verification

`npm test` uses a temporary home and a mock OpenAI-compatible upstream: no paid inference. It checks upstream auth isolation, collision-safe provisioning, inference, missing-key rejection, external-image rejection, and model additions/removals propagating through a real client symlink.

Optional live image check (uses model quota): `python3 test/vision-live.py /path/to/provisioned/client provider/model`. Requires `pi` on PATH and a running router. Tests two independently generated images: direct attachment with tools disabled, then a `read` tool call. Checks both the exact color sequence and whether a read event occurred.
