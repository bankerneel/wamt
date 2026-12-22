#!/usr/bin/env bash
# Puts a rustup in front of the real one that points the first $1 calls of
# "rustup toolchain install" at a host that does not exist, then steps aside.
set -euo pipefail
real=$(command -v rustup)
shim="$HOME/rustup-shim"
mkdir -p "$shim"
echo 0 > "$HOME/rustup-calls"
cat > "$shim/rustup" <<SHIM
#!/usr/bin/env bash
if [[ "\${1:-} \${2:-}" == "toolchain install" ]]; then
  n=\$((\$(cat "$HOME/rustup-calls") + 1))
  echo "\$n" > "$HOME/rustup-calls"
  if ((n <= $1)); then export RUSTUP_DIST_SERVER=https://static.rust-lang.invalid; fi
fi
exec "$real" "\$@"
SHIM
chmod +x "$shim/rustup"
if command -v cygpath > /dev/null; then shim=$(cygpath -w "$shim"); fi
echo "$shim" >> "$GITHUB_PATH"
