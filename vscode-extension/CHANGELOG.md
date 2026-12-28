# Changelog

Changes that users will notice are listed here, newest first.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Fixed

- The skill helper now rejects symbolic links anywhere along the `--output`
  path before creating directories or locks, catches duplicate IDs in existing
  draft collections during `upsert`, handles lock cleanup errors cleanly, and
  hashes each cited file once across its evidence records.
- The skill installer now removes obsolete files before writing updated ones
  so case-only renames and file-to-directory replacements succeed cleanly,
  refuses symlinked ancestor directories, and rejects non-portable destination
  paths such as drive letters, rooted paths, and NUL bytes.
- The VS Code extension now handles diagram export notifications, validation,
  and panel updates more reliably.
- In the viewer, expanded rows in the Findings list no longer duplicate the
  primary supporting evidence button, and long file paths truncate directory
  prefixes before the filename and cell or line suffix.
- In the viewer, the Refine popover now includes an explicit close button,
  opening the Legend or Keyboard shortcuts overlays temporarily hides the
  floating phase index to avoid overlap, and closing the Legend restores
  keyboard focus.
- In the viewer, `path:line` search now checks all cited evidence locations
  on each step, counts pinned location jumps in the match summary, clears
  combobox ARIA state when results close, and ignores Enter while the list is
  hidden.
- In the viewer, swapping documents now prunes stale collapsed group IDs,
  clears pending double-click state, closes an open actions menu, and
  refreshes or clears stale search results; focusing a finding or connection
  link from the rail expands collapsed ancestor groups around cited
  connections.
- In the viewer, self-loop connections are counted once in the Selection pane,
  decorative severity glyphs are marked `aria-hidden`, canvas panning responds
  only to the primary mouse button and preserves selection after multi-touch
  pinches, rail resize listeners clean up on `pointercancel` and teardown, and
  outline and phase overview focus rings use `:focus-visible`.
- In the viewer, weight badges align perpendicular to connection paths, merged
  connections highlight, focus, pulse, and report combined evidence basis across
  all member edges, moved-folder stale connections show moved-folder wording,
  SVG and PNG exports omit empty `:1` locations on evidence-less cards, include
  outer cable detours, match dashed linecaps and collapsed finding pills,
  release offscreen PNG canvases after encoding, and print cleanly without
  floating overlays.

## [0.4.0] - 2026-10-30

### Added

- The `mlview` skill for GitHub Copilot, Codex and Claude Code. Your assistant
  reads an ML project and writes a diagram of its workflow: steps, connections
  and findings, with quotes from the files it read.
- The skill's helper checks a draft's structure, cited paths and exact quotes,
  records file hashes, and publishes a `*.mlview.json` file.
- The viewer, a VS Code extension that opens a `*.mlview.json` file as a
  diagram.
- In the viewer, Enter opens the cited lines beside the diagram.
- A review walk that goes through a diagram claim by claim, a phase overview,
  and a search over steps, findings, IDs and cited text.
- In the review walk, a mark on the line of a connection that has an end out
  of view, and the key `o`, which brings that end into view.
- **Reveal in Diagram**, a command for a file that an open diagram cites.
- A banner on the diagram when a cited file changed after the revision was
  published.
- A prompt for your assistant that the viewer copies when you ask for a
  refinement, and a list of the changes since the previous revision.
- Export of the diagram as an SVG or a PNG image.
- A Claude Code plugin that holds the skill.
- An installer that copies the skill into a project. Its `--doctor` option
  inspects the skill locations of a project without writing.

0.4.0 is the first release. Earlier version numbers were development builds;
none was published as a GitHub release, on the VS Code Marketplace or on Open
VSX. The Claude Code plugin could be installed from this repository during
development.
