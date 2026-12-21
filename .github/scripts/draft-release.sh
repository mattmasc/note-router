#!/usr/bin/env bash
set -euo pipefail

: "${RELEASE_TAG:?RELEASE_TAG is required}"

# List releases instead of treating every lookup error as a missing release.
# The authenticated list includes drafts and --slurp keeps pagination explicit.
releases=$(gh api --paginate --slurp 'repos/{owner}/{repo}/releases?per_page=100')
state=$(RELEASES="$releases" node --input-type=module <<'NODE'
const pages = JSON.parse(process.env.RELEASES);
const matches = pages.flat().filter(release => release.tag_name === process.env.RELEASE_TAG);
if (matches.length > 1) throw new Error('Multiple releases match this tag; resolve them manually.');
console.log(matches.length === 0 ? 'missing' : matches[0].draft ? 'draft' : 'published');
NODE
)

# SemVer build metadata alone does not make a release a prerelease.
version_without_build=${RELEASE_TAG%%+*}
prerelease=false
if [[ "$version_without_build" == *-* ]]; then prerelease=true; fi

case "$state" in
  missing)
    gh release create "$RELEASE_TAG" --draft --verify-tag --generate-notes "--prerelease=$prerelease"
    ;;
  draft)
    gh release edit "$RELEASE_TAG" "--prerelease=$prerelease"
    ;;
  *)
    echo "Refusing to modify an existing published release for $RELEASE_TAG." >&2
    exit 1
    ;;
esac

# Replace only the plugin assets; notes and any other draft assets are preserved.
gh release upload "$RELEASE_TAG" main.js manifest.json styles.css --clobber
