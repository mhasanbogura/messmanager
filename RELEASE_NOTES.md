## New Features

- **Every release gets its own notes**: the GitHub release page now uses four sections — *New Features*, *Improvements*, *Changes* and *Bug Fixes* — written for that version instead of one frozen New / Changes / Fixes list repeated on every release.
- **Notes archive**: each published version keeps its notes in `release-notes/v<version>.md`, so older release pages stay accurate while the next release starts from a clean draft.

## Improvements

- The build refuses to publish when `RELEASE_NOTES.md` is missing a section or has no items, so a release can no longer repeat the previous release's text (bypass once with `-PskipNotesCheck`, or build without publishing with `-PskipRelease`).
- The splash-screen offline warning uses a dark gray background instead of the old light blue tint, so the red “No internet connection” text stands out.

## Changes

- `RELEASE_NOTES.md` now holds the draft for the next release only: it is archived to `release-notes/v<version>.md` and reset to the empty four-section template after every publish.
- Release notes headings are now New Features, Improvements, Changes and Bug Fixes; the old New / Changes / Fixes headings are retired.

## Bug Fixes

- Release pages no longer show the same text release after release: the notes file was embedded verbatim and never reset, so every version page carried the identical New and Fixes items.
