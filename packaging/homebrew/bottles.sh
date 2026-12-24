#!/usr/bin/env bash
# The Homebrew bottle steps of .github/workflows/release.yml, one per argument:
#
#   link    put the tap checkout in ./tap where Homebrew looks for it
#   build   build a bottle here               (ROOT_URL, BOTTLE_TAG)
#   pour    install that bottle and run it    (BOTTLE_TAG, VERSION)
#   merge   turn ./built into ./merged        (BOTTLES, ROOT_URL, VERSION)
#   check   download every merged bottle      (BOTTLES, DRY_RUN)
#
# test-bottles.sh runs the same steps on a stand-in formula. Keep this working
# with the bash 3.2 that macOS ships.
set -euo pipefail

formula=bankerneel/tap/wamt
scratch=/tmp/wamt-bottles

# GitHub's Linux image has Homebrew, but not on the PATH.
command -v brew > /dev/null || eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv)"

fail() {
  echo "::error::$1"
  exit 1
}

link() {
  local taps
  taps="$(brew --repository)/Library/Taps/bankerneel"
  mkdir -p "$taps"
  ln -s "$PWD/tap" "$taps/homebrew-tap"
  # Homebrew picks the rebuild number from the formula at origin/HEAD. Point
  # that at this checkout, so every bottle of a run gets the same number.
  git -C tap update-ref refs/remotes/origin/bottle-base HEAD
  git -C tap symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/bottle-base
  brew trust --formula "$formula"
}

build() {
  local built
  brew install --build-bottle "$formula"
  brew bottle --skip-relocation --json --root-url="$ROOT_URL" "$formula"
  ls -l wamt--*.bottle*.tar.gz wamt--*.bottle.json
  built=$(jq -r '.[].bottle.tags | keys[]' wamt--*.bottle.json)
  [[ "$built" == "$BOTTLE_TAG" ]] ||
    fail "This runner builds $built bottles, not $BOTTLE_TAG. Fix the list in bottle-plan."
}

pour() {
  local local_name remote_name
  # Nothing is on the release yet, so pour through a copy of the block that
  # points at a folder. The bottle keeps its download name there.
  mkdir -p "$scratch" pour
  IFS=$'\t' read -r local_name remote_name < <(jq -r '.[].bottle.tags[] | [.local_filename, .filename] | @tsv' wamt--*.bottle.json)
  cp "$local_name" "$scratch/$remote_name"
  jq --arg root_url "file://$scratch" '.[].bottle.root_url = $root_url' wamt--*.bottle.json > pour/wamt.bottle.json
  brew uninstall --ignore-dependencies wamt || true
  # Removing a formula also takes back the trust that Homebrew asks for.
  brew trust --formula "$formula"
  brew bottle --merge --write --no-commit --no-all-checks pour/wamt.bottle.json
  brew install "$formula" 2>&1 | tee pour/log
  # Homebrew falls back to an older macOS bottle or to a source build without
  # failing, so check that this exact bottle was poured.
  grep -Fq "Pouring wamt-$VERSION.$BOTTLE_TAG.bottle" pour/log ||
    fail "Homebrew did not pour the $BOTTLE_TAG bottle."
  [[ "$("$(brew --prefix)/bin/wamt" --version)" == "wamt $VERSION" ]] ||
    fail "The poured wamt does not report version $VERSION."
}

merge() {
  local local_name remote_name sha256 tag
  jq -s '[.[][] | {version: .formula.pkg_version, root_url: .bottle.root_url, rebuild: .bottle.rebuild, tags: (.bottle.tags | keys)}]' built/*.bottle.json
  jq -s -e --argjson want "$BOTTLES" --arg version "$VERSION" --arg root_url "$ROOT_URL" '
    [.[][]] as $built
    | ([$built[].bottle.tags | keys[]] | sort) == ([$want[].tag] | sort)
      and all($built[]; .formula.pkg_version == $version and .bottle.root_url == $root_url)
      and ([$built[].bottle.rebuild] | unique | length) == 1
  ' built/*.bottle.json > /dev/null ||
    fail 'The bottles do not share one version, URL and rebuild number, or a macOS version is missing.'

  # brew writes the bottle as name--version... but downloads it as
  # name-version... (its JSON "filename"), so stage it under that name.
  mkdir -p merged/bottles
  while IFS=$'\t' read -r local_name remote_name sha256; do
    echo "$sha256  built/$local_name" | sha256sum -c -
    cp "built/$local_name" "merged/bottles/$remote_name"
  done < <(jq -r '.[].bottle.tags[] | [.local_filename, .filename, .sha256] | @tsv' built/*.bottle.json)
  ls -l merged/bottles

  brew bottle --merge --write --no-commit --no-all-checks built/*.bottle.json
  git -C tap diff
  # Each bottle's checksum must sit beside its own tag in the formula.
  while IFS=$'\t' read -r tag sha256; do
    grep -Eq "[ ,]$tag: +\"$sha256\"" tap/Formula/wamt.rb ||
      fail "The merged formula has no $tag line for its bottle."
  done < <(jq -r '.[].bottle.tags | to_entries[] | [.key, .value.sha256] | @tsv' built/*.bottle.json)
  [[ "$(grep -c 'sha256 cellar:' tap/Formula/wamt.rb)" == "$(jq length <<< "$BOTTLES")" ]] ||
    fail 'The merged formula has a bottle line that this run did not build.'
  cp tap/Formula/wamt.rb merged/wamt.rb
}

check() {
  local tag sha256
  if [[ "$DRY_RUN" == true ]]; then
    mkdir -p "$scratch"
    cp merged/bottles/* "$scratch/"
  fi
  cp merged/wamt.rb tap/Formula/wamt.rb
  for tag in $(jq -r '.[].tag' <<< "$BOTTLES"); do
    brew fetch --force --retry --bottle-tag="$tag" "$formula"
    # brew fetch only warns when a checksum is wrong, so compare it here.
    sha256=$(sha256sum < "$(brew --cache --bottle-tag="$tag" "$formula")" | cut -d ' ' -f 1)
    grep -Eq "[ ,]$tag: +\"$sha256\"" merged/wamt.rb ||
      fail "The $tag download does not match its checksum in the formula."
  done
}

case "${1:-}" in
  link | build | pour | merge | check) "$1" ;;
  *) fail 'Usage: bottles.sh link|build|pour|merge|check' ;;
esac
