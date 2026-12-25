# Homebrew packaging

The formula lives in [bankerneel/homebrew-tap](https://github.com/bankerneel/homebrew-tap)
(the same tap as cleancodeshit), so users install with:

```sh
brew install bankerneel/tap/wamt
```

`wamt.rb.in` is the release template. The `homebrew` job in
`.github/workflows/release.yml` renders `@VERSION@` and `@TARBALL_SHA256@`
from the tag archive and pushes `Formula/wamt.rb` to the tap. The bottle jobs
then add prebuilt bottles, so most Macs install without a compiler:

| Job | What it does |
| --- | --- |
| `bottle-plan` | Settles the version, the tap commit and the list of macOS versions |
| `bottle-build` | On each macOS version, builds its bottle, installs it and runs `wamt --version` |
| `bottle-merge` | Checks the bottles belong together and merges them into one `bottle do` block with `brew bottle --merge` |
| `bottle-upload` | Uploads them to the GitHub release (tags only) |
| `bottle-check` | Downloads every bottle through the merged formula and compares its checksum |
| `bottle-publish` | Pushes the bottle block to the tap (tags only) |

| Bottle | Built on runner |
| --- | --- |
| `arm64_sequoia` (macOS 15) | `macos-15` |
| `arm64_tahoe` (macOS 26) | `macos-26` |
| `arm64_golden_gate` (macOS 27) | `xcode-27`, GitHub's macOS 27 image |

Their steps live in `bottles.sh`. A pull request that changes them, or the
Release workflow, runs `test-bottles.sh` on Linux: the same steps on a stand-in
formula, publishing nothing.

To add or drop a macOS version, edit the list in `bottle-plan`. A newer macOS
without its own bottle pours the newest older one. macOS 14 and older, and
Intel Macs, use the source build in the formula, which needs Rust: GitHub
retired its macOS 14 runners in November 2026, and Homebrew no longer makes
routine bottles for Intel.

A release gets every bottle or none. If one job fails, the tap keeps the source
formula, which still installs. GitHub cancels a macOS job when it has no free
Mac for it, which is common. Use "Re-run failed jobs" on that run as often as
needed: finished bottles are kept, and only the missing ones are built.

The tap jobs need the `HOMEBREW_TAP_TOKEN` secret (a fine-grained token with
Contents read/write on `bankerneel/homebrew-tap`, the same one cleancodeshit
uses). Without it they skip with a note and the GitHub release assets are
unaffected.

Dry run: run the Release workflow manually with `dry_run` checked. It
builds the three platform assets, builds and pours every bottle from the formula
currently in the tap, merges them, checks the downloads from a scratch folder,
and publishes nothing. The two jobs that write, `bottle-upload` and `bottle-publish`, are
skipped.
