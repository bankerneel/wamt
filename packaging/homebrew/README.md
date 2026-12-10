# Homebrew packaging

The formula lives in [bankerneel/homebrew-tap](https://github.com/bankerneel/homebrew-tap)
(the same tap as cleancodeshit), so users install with:

```sh
brew install bankerneel/tap/wamt
```

`wamt.rb.in` is the release template. The `homebrew` job in
`.github/workflows/release.yml` renders `@VERSION@` and `@TARBALL_SHA256@`
from the tag archive and pushes `Formula/wamt.rb` to the tap. The
`homebrew-bottle` job then builds a prebuilt bottle on a macOS runner with
Homebrew's own tooling, uploads it to the GitHub release, merges the bottle
block into the tap formula, and verifies the tap install pours the bottle
before pushing. A bottle pour needs no compiler and no Command Line Tools;
without an Intel bottle (v1 is arm64 only), Intel Macs fall back to the
source build in the formula, which needs Rust.

Both jobs need the `HOMEBREW_TAP_TOKEN` secret (a fine-grained token with
Contents read/write on `bankerneel/homebrew-tap`, the same one cleancodeshit
uses). Without it they skip with a note and the GitHub release assets are
unaffected.

Dry run: run the Release workflow manually with `dry_run` checked. It
builds the three platform assets and a bottle from the formula currently in
the tap, pours it from a scratch folder, and publishes nothing.
