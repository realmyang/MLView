/**
 * The App's end of the keyboard triple (`ui/keymap.ts` -> `ui/commands.ts` ->
 * `ui/appkeys.ts`): what each operation the keyboard may reach actually is.
 *
 * Nothing here decides what a key MEANS — that is `keymap.ts` — and nothing here
 * composes the Escape cascade or the connection walk, which are keyboard
 * behaviours and live in `appkeys.ts`. This is the binding, and only the
 * binding.
 */

import { handleCanvasKey } from '../ui/keymap.js';
import { canvasCommands } from '../ui/commands.js';
import { commandPortFor } from '../ui/appkeys.js';
import { trapTab } from '../ui/focustrap.js';
import { renderChrome } from './surfaces.js';
import type { CommandPort } from '../ui/commands.js';
import type { App } from '../app.js';
import type { Issue } from '../types.js';

export function onCanvasKey(app: App, ev: KeyboardEvent): void {
  const modal = app.activeModal();
  if (modal || app.modalOpen(ev.target)) {
    if (ev.key === 'Tab' && modal) {
      if (trapTab(modal, ev)) ev.stopPropagation();
      return;
    }
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      if (app.sheet.open) app.toggleShortcuts(false);
      else app.closeHeaderPanels();
      return;
    }
    if (ev.key === '?' && !ev.ctrlKey && !ev.metaKey && !ev.altKey && app.sheet.open) {
      ev.preventDefault();
      ev.stopPropagation();
      app.toggleShortcuts(false);
      return;
    }
    return;
  }
  const base = commandPort(app);
  const port = app.viewMode === 'list' ? listModePort(app, base) : app.view.overviewOpen ? closingOverview(app, base) : base;
  handleCanvasKey(ev, canvasCommands(app.viewMode === 'list' ? port : holdingHover(app, port)));
}

/**
 * In the list view, canvas-only zoom/fit/overlay shortcuts no-op cleanly so they never leave
 * invisible overlays open on the hidden canvas.
 */
function listModePort(app: App, port: CommandPort): CommandPort {
  return {
    ...port,
    zoom: () => undefined,
    fit: () => undefined,
    toggleFocusMode: () => undefined,
    toggleLegend: () => undefined,
    toggleFlow: () => undefined,
    replayFlow: () => false,
    cycleConnections: () => false,
    walkOtherEnd: () => false,
    move: () => {
      if (app.listView) app.listView.focusActive();
    },
  };
}

/**
 * The keys that move the selection or the view (the arrows, `e` /
 * Shift+E, `n` / `p`, zoom, fit and `z`). Each first holds the hover back until the pointer moves
 * (`CanvasView.holdHover`), so a card the diagram pans under a resting pointer shows no hover card.
 * The review walk's steps do the same in `App.showWalkClaim`.
 */
const HOLDS_HOVER: ReadonlySet<string> = new Set(['move', 'cycleConnections', 'focusIssue', 'zoom', 'fit', 'zoomToSelection']);

function holdingHover(app: App, port: CommandPort): CommandPort {
  const out = { ...port } as Record<string, unknown>;
  for (const name of HOLDS_HOVER) {
    const fn = (port as unknown as Record<string, (...a: unknown[]) => unknown>)[name];
    out[name] = (...args: unknown[]) => {
      app.view.holdHover();
      return fn(...args);
    };
  }
  return out as unknown as CommandPort;
}

/**
 * What leaves the phase overview open: the port's questions (asking must not close it), Escape and
 * Shift+0 (they close it themselves), and the panels that open over it or beside it (the shortcut
 * sheet, the search, the legend, the side panel and its tabs).
 */
const KEEP_OPEN: ReadonlySet<string> = new Set(['walking', 'visibleIssues', 'selectedIssueId', 'dismissTopmost', 'overview',
  'toggleShortcuts', 'focusSearch', 'toggleLegend', 'toggleRail', 'focusRailTabs']);

/**
 * While the phase overview is open, a key the canvas acts on (r, 0, f, n, a severity
 * toggle…) first closes the overview without moving the diagram, then acts on it, as if the reader
 * had pressed Escape first. `KEEP_OPEN` lists what does not, and a key the canvas does not answer
 * leaves the overview open too.
 */
function closingOverview(app: App, port: CommandPort): CommandPort {
  const out = {} as Record<string, unknown>;
  for (const [name, fn] of Object.entries(port)) {
    out[name] = KEEP_OPEN.has(name)
      ? fn
      : (...args: unknown[]) => {
          if (app.view.overviewOpen) {
            app.view.closeOverview(false);
            renderChrome(app);
          }
          return (fn as (...a: unknown[]) => unknown)(...args);
        };
  }
  return out as unknown as CommandPort;
}

/** Everything the keyboard model is allowed to reach (see ui/commands.ts). */
function commandPort(app: App): CommandPort {
  return commandPortFor({
    view: () => app.view,
    index: () => app.index,
    selection: () => app.selection,
    edgeAnchor: () => app.edgeAnchor,
    setEdgeAnchor: (id) => {
      app.edgeAnchor = id;
    },
    select: (sel) => app.select(sel),
    clearSelection: () => app.clearSelection(),
    focusSearch: () => app.focusSearch(),
    visibleIssues: () => filteredIssues(app),
    // `n` / `p` walk the findings in the Findings list's order: that list keeps its place while it
    // is the tab on screen, and expands each finding in turn.
    focusIssue: (id) => app.focusIssue(id, { fromList: 'issues' }),
    // Enter opens beside the panel and keeps focus here, so the keys keep working;
    // Alt+Enter moves focus to the editor.
    openSelection: (focusEditor) => {
      const sel = app.selection;
      if (!sel) return false;
      // In the review walk, Enter opens the walk's current quote of this claim again.
      if (app.walk.active && app.walkOwns(sel)) return app.walk.reopen(focusEditor);
      const loc = app.locOf(sel);
      if (loc) app.openLocation(loc, focusEditor);
      return true;
    },
    zoomToSelection: () => app.zoomToSelection(),
    move: (key) => moveSelection(app, key),
    toggleSeverity: (sev) => app.applyFilters(() => app.filters.toggleSeverity(sev)),
    toggleRail: () => app.toggleRail(),
    focusRailTabs: () => app.focusRailTabs(),
    toggleShortcuts: (next) => app.toggleShortcuts(next),
    sheetOpen: () => app.sheet.open,
    closeHeaderPanels: () => app.closeHeaderPanels(),
    closeSearchResults: () => app.search.closeResults(),
    collapseSheet: () => app.collapseSheet(false),
    announce: (text) => app.announce(text),
    toggleLegend: () => app.setLegend(!app.legendOpen),
    legendOpen: () => app.legendOpen,
    closeLegend: () => app.setLegend(false),
    toggleFlow: () => app.setFlow(!app.flowOn),
    closePhasePopover: () => app.view.closePhasePopover(),
    closeOverview: () => {
      if (!app.view.closeOverview(true)) return false;
      renderChrome(app);
      return true;
    },
    toggleOverview: () => app.toggleOverview(),
    toggleViewMode: () => app.setViewMode(app.viewMode === 'list' ? 'canvas' : 'list', { focus: true }),
    isListView: () => app.viewMode === 'list',
    blurActiveSurface: () => {
      const surface = app.viewMode === 'list' && app.listView ? app.listView.root : app.view.canvasEl;
      const active = surface.ownerDocument ? (surface.ownerDocument.activeElement as HTMLElement | null) : null;
      if (!active || !surface.contains(active)) return false;
      active.blur();
      return true;
    },
    walking: () => app.walk.active,
    endWalk: () => app.walk.stop(),
    review: () => app.walk.toggle(),
    walkStep: (delta) => app.walk.step(delta),
    walkQuote: (delta) => app.walk.stepQuote(delta),
    walkJump: (kind, backwards) => app.walk.jump(kind, backwards),
    walkOtherEnd: () => app.far.otherEnd(),
  });
}

function filteredIssues(app: App): Issue[] {
  if (!app.graph) return [];
  return app.graph.issues.filter(app.filters.keep);
}

/**
 * Arrows move the selection among visible siblings, in spatial order. After a move to a phase (the
 * overview, the phase index) and before any selection, the next arrow that reaches here selects
 * that phase's first step, when it has one; in the review walk only ← and → reach here (↓ and ↑
 * step the walk). From a connection an arrow selects the end that lies that way, unless the walk
 * is on it and `WalkFar.arrow` answers (below), and from a finding it moves as from the step
 * marked for it (`CanvasView.nextSelection`).
 */
function moveSelection(app: App, key: string): void {
  const lane = app.view.takeArrowLane();
  const first = lane && app.index ? app.index.roots(lane)[0] : undefined;
  if (first) {
    const box = app.view.frame ? app.view.frame.boxes.get(first) : undefined;
    app.select({ kind: 'node', id: first }, { center: !!box && !app.view.viewport.isVisible(box) });
    app.view.focusTarget({ kind: 'node', id: first });
    return;
  }
  // On the walk's connection an arrow towards an end out of view looks at it, and one towards an
  // end in view says which end it is in the cases `WalkFar.arrow` names; the walk then stays on
  // the connection. Otherwise the code below selects the card `nextSelection` gives: the one that
  // lies that way, if there is one, or the diagram's first card when there is nothing to start
  // from, as with nothing selected. The walk follows the selection when its list holds that card.
  if (app.far.arrow(key)) return;
  // From a connection or a finding too, not only from a step.
  const next = app.view.nextSelection(app.selection, key);
  if (!next) return;
  app.select({ kind: 'node', id: next.id }, { center: !next.visible });
  app.view.focusTarget({ kind: 'node', id: next.id });
}
