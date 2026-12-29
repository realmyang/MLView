/**
 * The viewer's shell, built once: every panel the App owns, in the order the
 * document has to carry them.
 *
 * It is one function because the ORDER is the contract — the canvas has to stay
 * within four Tab presses of the top of the document, the legend is anchored
 * inside the canvas over the phase index's corner, and the overlays go on the app
 * root so they are never inside the world layer that pans and zooms. Reading
 * those decisions together is the point of keeping them in one place.
 *
 * `canvasHost()` lives here too: it is the other half of the same wiring — what
 * the canvas is allowed to ask of the application (`canvas/host.ts`).
 */

import { on } from '../dom.js';
import { CanvasView } from '../canvasview.js';
import { Chrome } from '../ui/chrome.js';
import { Rail } from '../ui/rail.js';
import { Legend } from '../ui/legend.js';
import { buildShell, claimPage } from '../ui/shell.js';
import { ShortcutSheet } from '../ui/shortcuts.js';
import { SearchController } from '../ui/searchcontroller.js';
import { HostNotice } from '../ui/hostnotice.js';
import { ListView } from '../ui/listview.js';
import { WalkBar } from '../ui/walkbar.js';
import { runExport } from './exporting.js';
import { renderChrome, renderListView, renderRail } from './surfaces.js';
import { syncCollapsed } from './documents.js';
import { closeComposer, composerOpen } from '../workflow.js';
import { sameClaim } from '../walk.js';
import type { CanvasHost } from '../canvas/host.js';
import type { App } from '../app.js';
import type { Sel } from '../types.js';

/** Build the shell, every panel, and the canvas; then mount them on the root. */
export function buildAppUi(app: App): void {
  const shell = buildShell(app.root, app.themes.kind, () => focusCanvas(app));
  app.releasePage = claimPage(app.root);
  app.liveEl = shell.live;
  app.view = new CanvasView(shell, canvasHost(app));

  // ONE header row (title, provenance, search, severity, not observed, ..., Refine…)
  // and a status bar.
  app.chrome = new Chrome({
    onQuery: (q) => {
      if (q) closeComposer(app, false);
      app.search.run(q);
    },
    onSearchKey: (ev) => app.search.handleKey(ev),
    onSearchOpen: () => app.focusSearch(),
    onSeverity: (sev) => app.applyFilters(() => app.filters.toggleSeverity(sev)),
    onToggleExceptions: (next) => app.setExceptions(next),
    // The provenance chip, the status bar's coverage item and the ... menu open About. A
    // keyboard activation (a click with no pointer detail) also moves the focus into it.
    onAbout: (byKeyboard) => app.showAbout({ focus: byKeyboard }),
    onZoom: (dir) => {
      if (app.viewMode === 'list') return;
      app.dismissOverviewForDiagramAction();
      app.view.zoomStep(dir);
    },
    onToggleLegend: (next) => app.setLegend(next),
    onToggleFlow: (next) => app.setFlow(next),
    onTogglePhaseIndex: (shown) => app.setPhaseIndexShown(shown),
    // The ... menu's Phase overview, as Shift+0 (it closes an open one).
    onOverview: () => app.toggleOverview(true),
    onToggleRail: () => app.toggleRail(),
    onFitWhole: () => app.onFitWhole(),
    onZoomToSelection: () => app.zoomToSelection(),
    onExport: (action) => runExport(app, action),
    onShortcuts: () => app.toggleShortcuts(true),
    // The menu reads the state as it opens (the selection changes without a chrome repaint).
    onMenuOpen: () => {
      closeComposer(app, false);
      app.search.hideResults();
      renderChrome(app);
    },
    // The header's Review button and the ... menu's item start or end the walk. A walk
    // they start gives the keyboard to the diagram, as "Review affected claims" does, so j and k
    // step at once instead of reaching a header button. The menu has
    // already closed (and handed the focus back to its trigger) when this runs.
    onReview: () => {
      const wasActive = app.walk.active;
      app.walk.toggle();
      if (!wasActive && app.walk.active) focusCanvas(app);
    },
    onToggleViewMode: () => app.setViewMode(app.viewMode === 'list' ? 'canvas' : 'list', { focus: true }),
  }, shell.zoomBar);

  // The header is the first thing after the skip link; the ... menu's panel goes on the app root,
  // so the header's roving toolbar keeps its single tab stop.
  app.root.appendChild(app.chrome.header);
  // The review walk's bar, shown only while the walk runs. It goes at the foot of the
  // diagram column, after the canvas in the document: directly above the bottom sheet's tabs (or,
  // with the side panel, along the bottom of the diagram). So the canvas keeps its place within
  // four Tab presses of the top, and Tab from the canvas reaches the walk's controls, then the
  // claim in the sheet.
  app.walkBar = new WalkBar({
    onFilter: (filter) => app.walk.setFilter(filter),
    // Previous and Next: as k and j. The focus stays on the button, so it can be pressed again.
    onStep: (delta) => {
      app.walk.step(delta);
    },
    onExit: () => {
      app.walk.stop();
      focusCanvas(app);
    },
    onEscape: () => {
      if (app.dismissOverlay()) return;
      app.walk.stop();
      focusCanvas(app);
    },
    onKey: (ev) => {
      const key = ev.key;
      if (key === 'j' || key === 'J') return app.walk.step(1);
      if (key === 'k' || key === 'K') return app.walk.step(-1);
      if (key === ']') return app.walk.stepQuote(1);
      if (key === '[') return app.walk.stepQuote(-1);
      if (key === 'u' || key === 'U') return app.walk.jump('notObserved', ev.shiftKey);
      if (key === 'n' || key === 'N' || key === 'p' || key === 'P') return app.walk.jump('findings', key === 'p' || key === 'P');
      if (key === 'o' || key === 'O') return app.far.otherEnd();
      // From the far line: look at the end that lies that way, or say which end it is
      // (`WalkFar.arrow`). An arrow that would select a card in the diagram is left alone here.
      if (key === 'ArrowLeft' || key === 'ArrowRight') return app.far.arrow(key);
      return false;
    },
    // The line that names a far connection's other card. The focus stays on it, so Enter
    // goes and Enter comes back.
    onFar: (end) => {
      app.far.otherEnd(end);
    },
    onFarCue: (on) => app.view.far.cue(on),
    onFarGone: () => focusCanvas(app),
  });
  // The host's banner after the mount (stale files, the root hint, a refused update).
  // It moves under the header when it is first shown (App.showHostNotice).
  app.notice = new HostNotice({
    onWorkspaceHint: (action) => app.bridge.post({ v: 1, type: 'workspaceHint', action }),
    // The stale notice's "Review affected claims" walks the claims that cite those files.
    onReviewAffected: () => {
      if (app.walk.start('changed')) focusCanvas(app);
    },
  });
  // The list view: a split-pane-first reading mode mounted directly after the canvas and before
  // the review walk bar inside `<main>`.
  app.listView = new ListView({
    onSelect: (sel, ev) => {
      app.select(sel);
      app.doubleClick.arm(ev, () => {
        app.listView.ensureExpanded(sel);
        openListClaim(app, sel, false);
      });
    },
    onJumpToClaim: (sel) => {
      app.expandSelectionAncestors(sel);
      app.select(sel);
      app.listView.revealClaim(sel, { focus: true });
    },
    onOpen: (loc, focusEditor, sel) => {
      if (!app.walk.openQuote(loc, !!focusEditor, sel)) app.openLocation(loc, focusEditor);
    },
    onOpenClaim: (sel, focusEditor) => openListClaim(app, sel, focusEditor),
    onShowOnCanvas: (sel) => app.showClaimOnCanvas(sel),
    onToggleGroup: (nodeId) => {
      if (app.index && app.index.isGroup(nodeId)) app.view.toggleCollapse(nodeId);
    },
    onChallenge: () => openComposer(app, 'challenge'),
    onRefine: () => openComposer(app, null),
    onClearFilters: () => app.clearFilters(),
    onSwitchToCanvas: () => app.setViewMode('canvas', { focus: true }),
    onViewerKey: (ev) => app.onKeyDown(ev),
  });

  app.root.appendChild(app.notice.root);
  app.root.appendChild(shell.body);
  shell.body.appendChild(shell.main);
  shell.main.appendChild(app.listView.root);
  shell.main.appendChild(app.walkBar.root);
  shell.main.appendChild(app.view.toasts.root);

  app.search = new SearchController(app.chrome.searchInput, app.chrome.results, {
    index: () => app.index,
    activate: (hit) => app.activateHit(hit),
    onQueryChanged: (query) => {
      app.filters.patch({ query });
      renderListView(app);
      app.saveSoon();
    },
    blurToCanvas: () => focusCanvas(app),
  }, app.chrome.search);

  // Entering the search field directly or pressing outside the Refine… popover dismisses it so it
  // never occludes search results or keeps modal shortcut suppression active. Registered once per
  // App lifecycle (never inside decorateWorkflow) so document refreshes do not duplicate listeners.
  app.disposers.push(on(app.chrome.searchInput, 'focus', () => { closeComposer(app, false); }));
  const doc = app.root.ownerDocument;
  if (doc) {
    app.disposers.push(
      on(doc, 'pointerdown', (ev: PointerEvent) => {
        if (!composerOpen(app)) return;
        const target = ev.target as HTMLElement | null;
        if (
          target &&
          typeof target.closest === 'function' &&
          target.closest('.mlv-workflow__composer, .mlv-workflow__refine, .mlv-insp__challenge, .mlv-insp__refine, .mlv-listview__challenge, .mlv-listview__refine')
        ) {
          return;
        }
        closeComposer(app, false);
      }),
    );
  }

  app.rail = new Rail({
    onTab: (tab) => app.setRailTab(tab),
    onClearFilters: () => app.clearFilters(),
    // A row click arms the double-click opener. The click rebuilds the
    // rows (and can collapse an expanded finding above), so the second click may land on a
    // detached or different row; the opener opens the row the first click selected.
    onSelectIssue: (id, ev) => {
      app.focusIssue(id, { fromList: 'issues' });
      app.doubleClick.arm(ev, () => app.openIssue(id, false));
    },
    onOpenIssue: (id, focusEditor) => app.openIssue(id, focusEditor),
    // The Outline's rows keep the Outline on screen.
    onSelectNode: (id, ev) => {
      app.select({ kind: 'node', id }, { center: true, reveal: true, fromList: 'outline' });
      app.doubleClick.arm(ev, () => app.select({ kind: 'node', id }, { center: true, reveal: true, open: true, fromList: 'outline' }));
    },
    onOpenNode: (id, focusEditor) => app.select({ kind: 'node', id }, { center: true, reveal: true, open: true, focusEditor, fromList: 'outline' }),
    onSelectEdge: (id) => {
      app.expandEdgeAncestors(id);
      app.select({ kind: 'edge', id }, { reveal: true, fromList: 'outline' });
    },
    // The Selection pane's links to a cited step, a connection's ends, a finding.
    onShowNode: (id) => app.focusNode(id, { center: true, pulse: true }),
    onShowEdge: (id) => {
      app.expandEdgeAncestors(id);
      app.select({ kind: 'edge', id }, { reveal: true });
    },
    onShowIssue: (id) => app.focusIssue(id),
    onChallenge: () => openComposer(app, 'challenge'),
    onRefine: () => openComposer(app, null),
    // An Open link of the claim the walk is on opens it as the walk's quote.
    onOpen: (loc, focusEditor) => {
      if (!app.walk.openQuote(loc, !!focusEditor)) app.openLocation(loc, focusEditor);
    },
    onResize: (w) => app.setRailWidth(w),
    dockedWidth: () => app.railWidth,
    dockedWidthMax: () => app.dockedWidthMax(),
    onSelectLane: (laneId) => app.selectLane(laneId),
    onToggleCollapse: (id) => {
      if (app.index && app.index.isGroup(id)) app.view.toggleCollapse(id);
    },
    onShowLimitations: () => app.showAbout({ at: 'limitations', focus: true }),
    // About's Changes links select the claim, as the Selection pane's links do.
    onShowChange: (kind, id) => {
      if (kind === 'node') app.focusNode(id, { center: true, pulse: true });
      else if (kind === 'edge') {
        app.expandEdgeAncestors(id);
        app.select({ kind: 'edge', id }, { reveal: true });
      } else app.focusIssue(id);
    },
    // Walk the claims added or changed in this revision; the keyboard goes to the diagram.
    onReviewChanges: () => {
      if (app.walk.start('revision')) focusCanvas(app);
    },
    onSheetToggle: () => app.toggleRail(),
    // Escape inside the open sheet dismisses higher overlays first, then ends a running walk,
    // and otherwise collapses the sheet.
    onSheetCollapse: () => {
      if (app.dismissOverlay()) return;
      if (app.walk.stop()) focusCanvas(app);
      else app.collapseSheet(true);
    },
    onSheetResize: (fraction) => app.setSheetFraction(fraction),
    sheetFraction: () => app.sheetFraction,
    sheetFractionMax: () => app.sheetFractionMax(),
    bodyHeight: () => shell.body.getBoundingClientRect().height,
  });
  // After the canvas in the document, so the canvas stays within the header's tab
  // stops and the sheet comes after it.
  shell.body.appendChild(app.rail.root);
  // A reader working IN the rail has chosen it. Following
  // an evidence link opens the source in a split that narrows this panel, and
  // the width rule (`App.autoRail`) must not then close the finding being read.
  on(app.rail.root, 'pointerdown', () => { app.railChosen = true; });
  on(app.rail.root, 'keydown', () => { app.railChosen = true; });

  // Anchored inside the canvas, over the phase index's corner, so the key sits with the
  // picture it explains rather than in a modal over it.
  app.legend = new Legend((open) => app.setLegend(open));
  shell.canvas.appendChild(app.legend.root);

  app.sheet = new ShortcutSheet(() => app.toggleShortcuts(false));
  app.root.appendChild(app.sheet.root);
  app.root.appendChild(app.chrome.more.panel);

  app.root.appendChild(app.chrome.status);
  app.root.appendChild(app.liveEl);
  app.setRailWidth(app.railWidth);
  app.setRailOpen(app.railOpen);
}

/** Give the keyboard back to the active diagram surface (canvas or list view). */
function focusCanvas(app: App): void {
  if (app.viewMode === 'list' && app.listView) {
    app.listView.focusActive();
    return;
  }
  try {
    app.view.canvasEl.focus();
  } catch (_e) {
    /* the canvas may already be torn down */
  }
}

/** Open a claim's cited source from the list view, respecting the active review walk quote. */
function openListClaim(app: App, sel: Sel, focusEditor: boolean): void {
  if (!sameClaim(app.selection, sel)) app.select(sel);
  if (app.walk.active && app.walkOwns(sel)) {
    app.walk.reopen(focusEditor);
    return;
  }
  let loc = app.locOf(sel);
  if (!loc && sel.kind === 'issue' && app.index) {
    const issue = app.index.issueById.get(sel.id);
    if (issue && issue.relatedLocs.length && issue.relatedLocs[0].file) loc = issue.relatedLocs[0];
  }
  if (loc) app.openLocation(loc, focusEditor);
}

/** What the canvas is allowed to ask of the application. */
export function canvasHost(app: App): CanvasHost {
  const openNode = (id: string, focusEditor: boolean) =>
    app.select({ kind: 'node', id }, { showClaim: true, open: true, focusEditor });
  const openEdge = (id: string, focusEditor: boolean) =>
    app.select({ kind: 'edge', id }, { showClaim: true, open: true, focusEditor });
  return {
    keep: app.filters.keep,
    // A click selects the claim and shows it in the Selection tab, whichever tab was on
    // show; Enter and a double-click open the cited
    // source beside the panel with focus kept here; Alt+Enter moves focus to the editor. The
    // click arms the double-click opener, so the second click opens even when the first one
    // moved the card (a rail opening, a refit) or put the bottom sheet under the pointer.
    activateNode: (id, ev) => {
      app.select({ kind: 'node', id }, { showClaim: true });
      app.doubleClick.arm(ev, () => openNode(id, false));
    },
    activateEdge: (id, ev) => {
      app.select({ kind: 'edge', id }, { showClaim: true });
      app.doubleClick.arm(ev, () => openEdge(id, false));
    },
    openNode,
    openEdge,
    clearFilters: () => app.clearFilters(),
    announce: (text) => app.announce(text),
    afterCollapse: () => {
      syncCollapsed(app);
      app.view.applySelection(app.selection);
      renderRail(app);
      renderListView(app);
      app.saveSoon();
      // A group folded or opened under the walk's connection; its ends are drawn anew.
      app.far.sync();
    },
    onViewportChange: (vp) => {
      if (app.destroyed) return;
      app.viewportState = { x: vp.x, y: vp.y, zoom: vp.zoom };
      // The caps of a far connection, and what the walk bar says of it, follow the view.
      app.far.sync();
      app.saveSoon();
    },
    onPhaseIndexChanged: () => {
      // The phase index's fold chevron; the ... menu and the saved state follow it.
      renderChrome(app);
      app.saveSoon();
    },
    onKeyDown: (ev) => app.onKeyDown(ev),
    onBackgroundClick: () => app.clearSelection(),
    keptTarget: () => {
      const sel = app.selection;
      if (!sel) return null;
      if (sel.kind !== 'issue') return { kind: sel.kind, id: sel.id };
      const issue = app.index ? app.index.issueById.get(sel.id) : undefined;
      if (!issue) return null;
      if (issue.nodeIds[0]) return { kind: 'node', id: issue.nodeIds[0] };
      return issue.edgeIds.length ? { kind: 'edge', id: issue.edgeIds[0] } : null;
    },
    // A click on a cap does what the walk bar's line does; the pointer on a cap lights
    // that line.
    onFarCap: (end, ev) => {
      app.far.otherEnd(end);
      // The look moves the picture under the pointer: the second click of a double-click is this
      // click's, not a click on the card, the background or the phase index now there.
      app.doubleClick.arm(ev, () => undefined);
    },
    onFarCue: (on) => {
      if (app.walkBar) app.walkBar.cueFar(on);
    },
    onFarStale: () => app.far.sync(),
  };
}

/**
 * Open the Refine… popover for the current selection: Challenge (the Selection pane's "Challenge
 * this claim") or the intent it last had (its Refine… button). An open popover is closed and
 * opened again, so it captures this selection rather than an older one.
 */
function openComposer(app: App, intent: 'challenge' | null): void {
  const refine = app.root.querySelector<HTMLButtonElement>('.mlv-workflow__refine');
  const composer = app.root.querySelector<HTMLFormElement>('.mlv-workflow__composer');
  const select = app.root.querySelector<HTMLSelectElement>('.mlv-workflow__intent');
  if (!refine || !composer || !select) return;
  if (!composer.hidden) refine.click();
  refine.click();
  if (!intent) return;
  select.value = intent;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}
