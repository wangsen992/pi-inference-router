#!/bin/bash
# Standalone release installer: works from a file or /bin/bash -c "$(curl ...)".
set -euo pipefail
version=0.1.2
repo=https://github.com/wangsen992/pi-inference-router
for tool in curl tar npm node; do
  command -v "$tool" >/dev/null || { echo "Missing prerequisite: $tool" >&2; exit 1; }
done
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22 || a===22 && b>=19 ? 0 : 1)' || { echo 'Node.js 22.19+ required' >&2; exit 1; }
root=${PI_ROUTER_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/pi-router}
bin=${PI_ROUTER_BIN_DIR:-$HOME/.local/bin}
mkdir -p "$root/releases" "$bin"
root=$(cd "$root" && pwd -P); bin=$(cd "$bin" && pwd -P)
cmd=$bin/pi-router; target=$root/current/src/cli.mjs; release=$root/releases/v$version
if [[ -e $cmd || -L $cmd ]]; then
  [[ -L $cmd && $(readlink "$cmd") == "$target" ]] || { echo "Refusing to replace $cmd. If this is an old setup.sh symlink, inspect it with ls -l and unlink it first, or set PI_ROUTER_BIN_DIR." >&2; exit 1; }
fi
if [[ -e $root/current && ! -L $root/current ]]; then echo "Refusing to replace $root/current" >&2; exit 1; fi
mkdir "$root/.install-lock" || { echo "Another install may be running in $root" >&2; exit 1; }
stage=''; cleanup() { [[ -z $stage ]] || rm -rf -- "$stage"; rmdir "$root/.install-lock"; }; trap cleanup EXIT
stage=$(mktemp -d "$root/.stage.XXXXXXXX")
if [[ ! -e $release ]]; then
  curl -fsSL --retry 2 --proto '=https' --proto-redir '=https' "$repo/archive/refs/tags/v$version.tar.gz" -o "$stage/source.tar.gz"
  tar -xzf "$stage/source.tar.gz" -C "$stage"
  src=$stage/pi-inference-router-$version
  (cd "$src" && npm ci --omit=dev --no-audit --no-fund)
  [[ $("$src/src/cli.mjs" --version) == "pi-router $version" ]] || { echo 'Downloaded package version mismatch' >&2; exit 1; }
  mv "$src" "$release"
fi
[[ $("$release/src/cli.mjs" --version) == "pi-router $version" ]] || { echo 'Installed release failed version check' >&2; exit 1; }
ln -s "$release" "$stage/current"
node -e 'require("node:fs").renameSync(process.argv[1],process.argv[2])' "$stage/current" "$root/current"
[[ -L $cmd ]] || ln -s "$target" "$cmd"
printf 'Installed pi-router %s at %s\n' "$version" "$cmd"
case ":$PATH:" in *":$bin:"*) ;; *) printf 'Add %s to PATH to run pi-router by name.\n' "$bin" ;; esac
