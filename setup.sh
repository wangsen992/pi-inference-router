#!/bin/sh
# Install this checkout for the current user; never overwrite another command.
set -eu
repo=$(CDPATH='' cd -P "$(dirname "$0")" && pwd)
bin=${PI_ROUTER_BIN_DIR:-"$HOME/.local/bin"}
mkdir -p "$bin"
bin=$(CDPATH='' cd -P "$bin" && pwd)
cmd=$bin/pi-router
src=$repo/src/cli.mjs
if [ -e "$cmd" ] || [ -L "$cmd" ]; then
  if [ ! -L "$cmd" ] || [ "$(readlink "$cmd")" != "$src" ]; then
    printf 'Refusing to replace %s. Choose another PI_ROUTER_BIN_DIR.\n' "$cmd" >&2
    exit 1
  fi
fi
if ! command -v npm >/dev/null || ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22 || a===22 && b>=19 ? 0 : 1)' ; then
  echo 'Node.js 22.19+ and npm are required.' >&2
  exit 1
fi
(cd "$repo" && npm ci --no-fund --no-audit)
[ -L "$cmd" ] || ln -s "$src" "$cmd"
"$cmd" --help >/dev/null
printf 'Installed %s. Run pi-router --help to get started.\n' "$cmd"
case ":$PATH:" in *":$bin:"*) ;; *) printf 'Add %s to your PATH to use pi-router by name.\n' "$bin" ;; esac
