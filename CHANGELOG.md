# Changelog

Changes that users will notice are listed here, newest first.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- In the viewer, **the List view** provides a vertical, phase-grouped reading
  mode built for narrow split-pane review beside code (toggled with `v`, the
  header **List** button, or **List view** in the `...` menu). It preserves
  drawn claim order and nested group collapse synchronized with the canvas,
  supports claim filters (**All claims**, **Not observed**, **Findings**,
  **Changed in this revision**, and **Changed files**), an inline **Quotes**
  toggle, header search and severity filtering, roving keyboard navigation
  (`ArrowUp`/`ArrowDown`/`Home`/`End`, `Space`, `Enter`/`Alt+Enter`), inline
  **Challenge** and **Refine…** actions, Review Walk and **Reveal in Diagram**
  parity, and **Show on canvas** to jump to a selected claim on the canvas.
- In the skill helper (`skills/mlview/scripts/artifact.py`), `excerpt --batch`
  extracts multiple verified evidence records from a JSON spec array in one
  read-only command while reading each cited file or notebook once, and
  `upsert --patch` applies multi-collection draft updates atomically in
  dependency order with a single validation pass.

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
- The skill helper and workspace skill tooling now treat Windows NTFS directory
  junctions like symbolic links during validation, publishing, packaging,
  synchronization, installation, and doctor checks, preserve inner drive-letter
  path segments consistently across platforms, reject NUL bytes and
  non-absolute rooted draft paths, and require exact bundle parity in
  `--doctor`.
- The VS Code extension now updates artifact path spelling and panel lookup
  when a case-variant inner workspace folder is added, preserves fingerprints
  for files named `__proto__`, clears the unsaved-changes banner when a dirty
  cited file or notebook closes without saving, watches realpath targets under
  symlinked workspace folders, and recognizes single-link targets of symlinked
  artifacts as MLView-owned.
- In the viewer, layout, outline, selection, review walk, and phase overview
  traversals now run iteratively so deeply nested parent chains up to the
  2,000-node limit mount without overflowing the call stack.
- In the viewer, the Keyboard shortcuts and Refine modals keep Tab trapped and
  block background canvas shortcuts even when focus leaves an interactive
  control, search results dismiss on outside click, focus loss, canvas Escape,
  or opening another header overlay, the `Show more` button sits outside the
  ARIA listbox and toolbar roving group, and non-collapsible outline phase rows
  omit `aria-expanded`.
- In the viewer, the review walk exits `opening` on a host-cancelled open and
  invalidates a completed highlight notice if the walked file turns stale,
  selecting a finding while focus mode is latched stops the background lineage
  stream and restores card hover, viewport animations cancel cleanly on
  teardown without post-destroy state saves, moving over an open Legend no
  longer hovers underlying cables, narrow phase overviews keep jump brackets
  unclipped, and rail focus restoration matches special-character IDs safely
  within the active tab.
- In the viewer, contrast for search jump chips, warning notice icons,
  medium-severity markers, and focus rings on raised surfaces now meets WCAG
  2.1 AA across shipped VS Code themes, and SVG and PNG exports omit ephemeral
  stale card borders so severity and default borders stay readable.
- The skill helper and VS Code extension now compare cited quotes line-by-line
  and bound mismatch diagnostic hints so large files and wide line ranges
  validate cleanly; publishing also rechecks output path safety after lock
  acquisition and before replacing the target file, and workspace skill tools
  avoid descending into linked directories while `--doctor` reports dangling
  linked install paths and missing files after case mismatches.
- The VS Code extension now includes current stale file state on the initial
  workflow frame so an active Changed files review walk survives webview
  remounts, resets unverified freshness baselines when the workspace folder
  changes, and applies cached moved-folder hints only to missing files.
- In the viewer, layout, icon, and connection-kind lookups now handle
  `Object.prototype` names (such as `constructor` and `toString`) safely
  without crashes or corrupted labels, bundled edge classes sanitize whitespace
  in custom connection kinds, and short perpendicular strokes no longer distort
  connection separation counts.
- The skill helper now deduplicates raw-byte hashing for aliased entries in
  `coverage.inspectedFiles` while preserving every listed key, and verifies
  descriptor identity and path containment before unlinking temporary or lock
  files during `upsert` and `publish`.
- The VS Code extension now verifies canonical workspace containment before
  reading symlinked artifacts or checking parent folders for moved-folder
  hints, reads artifact and source files through a single bounded file handle
  without retaining raw buffers across `inspectedFiles`, distinguishes
  unreadable path-resolution failures from missing files, and invalidates
  cached source-jump freshness verdicts on diagram reopen and revision or
  verification refreshes.
- In the viewer, forward `Tab` from Search `Show more` now moves to a visible
  notice button or the canvas at default desktop widths, the Legend keeps
  `Enter`, `Space`, wheel scrolling, and pinch gestures from leaking to the
  canvas, primary button hover and inset status bar focus rings clear WCAG
  contrast thresholds across shipped themes, the canvas draws an inset
  `:focus-visible` ring, About change links land focus on the Selection panel,
  focusing search or revealing a claim closes an open actions menu, inbound
  workflow frames validate required string and array fields, narrow lane and
  expanded group SVG export headers keep counts, basis tags, and severity
  clusters separated, suspending focus mode clears stale card hover, and
  hovering a keyboard-focused connection preserves DOM focus.
- The skill helper now reports a regular-file path error instead of an I/O
  error when a directory is passed on Windows, and scans relative draft
  ancestors via workspace-rooted joins so inner drive-letter segments stay
  inside the workspace.
- The VS Code extension now opens artifact and source files non-blockingly on
  POSIX so named pipes fail immediately as non-regular files instead of
  blocking validation or refinement, and keeps watching deleted intra-workspace
  symlink targets so recreating a target triggers revalidation.
- In the viewer, same-revision workflow refreshes carrying updated stale files
  reconcile active review walks cleanly, starting a review walk, activating a
  search result, following rail links, or fitting/zooming from chrome closes an
  open Phase overview, the bottom sheet resize grip focus ring and handle bar
  clear WCAG contrast thresholds over the walk bar across shipped themes,
  cross-tab switches from a focused Findings or Outline row move focus to the
  active panel, closing the Refine popover clears stale failure status,
  clearing filters collapses an unfocused folded search box, leaving pointer
  hover on a focused connection preserves its highlight and pulse flow, and SVG
  exports expand the viewBox to include weighted detour pills and near-boundary
  severity discs without clipping.
- In the viewer, search `Show more` is reachable with `Tab`/`Shift+Tab` and
  closes on `Escape` without stopping an active review walk, `Escape` from the
  header, rail, walk bar, or open bottom sheet dismisses open overlays before
  ending a walk or collapsing the sheet, opening Keyboard shortcuts or focusing
  search closes an open Refine popover, and review walks preserve quote indices
  up to 200 and fall back cleanly when a same-revision refresh drops comparison
  state.
- In the viewer, keyboard arrow navigation onto an expanded group focuses its
  header and reports its label so `Enter` and `Space` act on that group,
  collapsing a group with a selected child transfers selection and
  `aria-activedescendant` to the collapsed card while edge selection clears
  `aria-activedescendant`, toggling focus mode off preserves latched edge flow,
  the docked panel resize handle publishes ARIA width values, and long About
  questions keep label-in-name wording on the expand toggle.
- In the viewer, focus rings on expanded finding details, More menu items, and
  in-view phase index rows, live medium-severity edges and bundle trunks, and
  exported SVG and PNG medium-severity markers meet WCAG 2.1 AA contrast across
  themes, with complete high-contrast and root theme selectors.
- The skill helper now caches cited source reads, decode failures, notebook
  parses, and hashes by canonical file identity without retaining raw bytes,
  and `upsert` rejects symlinked ancestor directories inside the workspace and
  rechecks draft target safety before replacing the file.
- The skill installer's `--doctor` check now detects linked subdirectories
  along each expected skill path and reports link remediation for linked
  subtrees instead of suggesting `--force`.
- The VS Code extension now prunes recovered split-tab entries against
  remaining unowned tabs so closing a dead split tab releases tab listeners,
  and clears old-folder citations and path maps immediately when a diagram
  switches owning workspace folders.
- In the viewer, stale refinement prompt results no longer reopen a closed
  Refine popover, overwrite a newer draft, or steal focus from Keyboard
  shortcuts; Refine dismisses on outside clicks, opening the More menu, or
  entering the search box; forward `Tab` from search `Show more` moves to the
  next header control; and clicking `Open` on a shared evidence record outside
  the active review walk claim no longer mutates the walk's quote position.
- In the viewer, opening Phase overview, Legend, or Keyboard shortcuts cancels
  pending node and connection hover timers, pressing `Enter` or `Space` on the
  Phase overview `Back` button returns to the diagram, pressing `?` inside
  Keyboard shortcuts toggles it closed, and malformed `workflow` frames or
  unknown severities are handled safely.
- In the viewer, focus rings on hovered phase index rows and outline rows,
  status bar buttons, bundled connection trunks and spurs, hovered card
  borders, Dark 2026 card borders, standalone high-contrast severities, and
  exported SVG severity strokes meet WCAG 2.1 AA contrast, and static SVG
  export titles omit ephemeral workspace staleness wording.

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
