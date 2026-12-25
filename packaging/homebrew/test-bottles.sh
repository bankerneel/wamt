#!/usr/bin/env bash
# Runs the steps in bottles.sh on Linux with a stand-in formula, so a change to
# them, or to Homebrew, shows up on a pull request and not during a release.
# It builds and pours a real Linux bottle, then merges it with made-up macOS
# ones. It replaces any installed wamt: run it on a throwaway machine only.
set -euo pipefail

steps="$(cd "$(dirname "$0")" && pwd)/bottles.sh"
work=$(mktemp -d)
cd "$work"
command -v brew > /dev/null || eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv)"
tap_link="$(brew --repository)/Library/Taps/bankerneel/homebrew-tap"

export VERSION=9.9.9 ROOT_URL=file:///tmp/wamt-bottles BOTTLE_TAG=x86_64_linux DRY_RUN=true
export BOTTLES='[{"tag":"arm64_sequoia"},{"tag":"arm64_tahoe"},{"tag":"arm64_golden_gate"},{"tag":"x86_64_linux"}]'

reset_tap() {
  rm -f "$tap_link"
  git -C tap checkout -q -- .
}
must_fail() {
  if "$@" > refused.log 2>&1; then
    cat refused.log
    echo "::error::This should have failed: $*"
    exit 1
  fi
  grep '^::error::' refused.log | sed 's/^::error::/Refused as it should be: /'
}

mkdir -p "source/wamt-$VERSION" tap/Formula built
printf '#!/bin/sh\necho "wamt %s"\n' "$VERSION" > "source/wamt-$VERSION/wamt"
chmod +x "source/wamt-$VERSION/wamt"
tar -C source -czf "wamt-$VERSION.tar.gz" "wamt-$VERSION"
cat > tap/Formula/wamt.rb << FORMULA
class Wamt < Formula
  desc "Stand-in for testing the bottle steps"
  homepage "https://github.com/bankerneel/wamt"
  url "file://$work/wamt-$VERSION.tar.gz"
  sha256 "$(sha256sum "wamt-$VERSION.tar.gz" | cut -d ' ' -f 1)"
  license "MIT"

  def install
    bin.install "wamt"
  end
end
FORMULA
git -C tap init -q
git -C tap add .
git -C tap -c user.name=test -c user.email=test@example.com commit -qm 'Stand-in formula'

echo '== Build and pour a Linux bottle'
bash "$steps" link
bash "$steps" build
bash "$steps" pour
BOTTLE_TAG=arm64_tahoe must_fail bash "$steps" pour

echo '== Merge it with made-up macOS bottles'
linux=$(echo wamt--*.x86_64_linux.bottle.json)
cp "$linux" "$(jq -r '.[].bottle.tags[].local_filename' "$linux")" built/
for tag in arm64_sequoia arm64_tahoe arm64_golden_gate; do
  name=$(jq -r '.[].bottle.tags[].local_filename' "$linux" | sed "s/x86_64_linux/$tag/")
  echo "$tag" | gzip -n > "built/$name"
  jq --arg tag "$tag" --arg sha256 "$(sha256sum "built/$name" | cut -d ' ' -f 1)" '
    .[].bottle.tags |= {($tag): (.x86_64_linux | .sha256 = $sha256
      | .filename |= sub("x86_64_linux"; $tag) | .local_filename |= sub("x86_64_linux"; $tag))}
  ' "$linux" > "built/${linux/x86_64_linux/$tag}"
done
reset_tap
bash "$steps" link
bash "$steps" merge
mv built/*arm64_tahoe* .
must_fail bash "$steps" merge
mv ./*arm64_tahoe* built/

echo '== Download every bottle through the merged formula'
reset_tap
bash "$steps" link
bash "$steps" check
echo damaged >> "$(echo merged/bottles/*arm64_tahoe*)"
must_fail bash "$steps" check
echo 'All bottle steps behave.'
