#!/bin/sh
set -eu

assets=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
ui="$assets/../../ui/assets"

# The fonts come from the page's own assets at render time, so the repository
# keeps one copy of each.
for f in marcellus.woff2 figtree.woff2; do
  cp "$ui/fonts/$f" "$assets/src/"
done
trap 'rm -f "$assets/src/marcellus.woff2" "$assets/src/figtree.woff2"' EXIT

render() {
  docker run --rm -v "$assets:/a" sb-shot \
    --force-device-scale-factor=1 --virtual-time-budget=2000 \
    --window-size="$1" --screenshot="/a/$2.png" "file:///a/src/$3.html"
}

render 1600,480 banner banner
render 1280,640 social-preview social
