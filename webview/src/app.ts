/**
 * The MLView application: view state, chrome, side rail, search, the keyboard
 * model and the host protocol.
 *
 * Everything inside the diagram surface — layout, the scene DOM, the viewport,
 * hover and focus — lives in CanvasView; this class drives it. Layout depends
 * only on (graph, collapsed), so filters, selection and hover never relayout.
 *
 * WHAT IS WHERE. The App is the state and the lifecycle; the work it drives is
 * in `app/`, as free functions over this object:
 *
 *   `app/build.ts`      the shell, every panel, and what the canvas may ask
 *   `app/documents.ts`  the document and its collapse set
 *   `app/surfaces.ts`   repaint the chrome and the rail
 *   `app/actions.ts`    the one-shot requests posted to the host
 *   `app/exporting.ts`  the exported picture, gathered at the moment it is asked for
 *   `app/keys.ts`       the keyboard binding
 *   `app/messages.ts`   the host protocol, inbound
 *   `app/state.ts`      `ViewState`, both directions
 *   `app/walk.ts`       the review walk
 *   `app/far.ts`        the walk's far connection: the walk bar's line and the caps
 *
 * Those modules are this class's own halves, not an API: its fields and methods
 * are public so that they can reach them. Outside `app/`, `main.ts` mounts the App
 * as a `WorkflowViewApp` (types.ts), and the Refine… popover in `workflow.ts`
 * reaches its fields and methods too.
 */

import { clear, debounce, on } from './dom.js';
import { GraphIndex } from './layout/model.js';
import { CanvasView } from './canvasview.js';
import { FilterModel } from './filters.js';
import { Chrome } from './ui/chrome.js';
import { Rail } from './ui/rail.js';
import { Legend } from './ui/legend.js';
import { ShortcutSheet } from './ui/shortcuts.js';
import { ThemeController } from './ui/theme.js';
import { SearchController } from './ui/searchcontroller.js';
import { activeComposer, closeComposer, composerOpen, decorateWorkflow, normalizeWorkflow, sanitizeComposer } from './workflow.js';
import { FreshnessState, sanitizeStaleFiles } from './freshness.js';
import { HostNotice } from './ui/hostnotice.js';
import { ListView } from './ui/listview.js';
import { DoubleClickOpener } from './ui/doubleclick.js';
import { buildAppUi } from './app/build.js';
import { setGraph, syncCollapsed } from './app/documents.js';
import { renderChrome, renderListView, renderRail } from './app/surfaces.js';
import { openLocation } from './app/actions.js';
import { onCanvasKey } from './app/keys.js';
import { onHostMessage } from './app/messages.js';
import { applyState, safeLoad, snapshotState } from './app/state.js';
import { sanitizeRailTab, sanitizeSelection } from './ui/commands.js';
import { screenReaderActive } from './motion.js';
import { selectionAnnouncement } from './ui/selection.js';
import { ReviewWalk } from './app/walk.js';
import { WalkFar } from './app/far.js';
import { WALK_STACKED_W, WalkBar } from './ui/walkbar.js';
import { offeredFilters, sameClaim } from './walk.js';
import { revisionDiff, sanitizeComparison } from './revisiondiff.js';
import type { RevisionDiff } from './revisiondiff.js';
import type { SearchHit } from './search.js';
import type {
  ActionResult,
  Capabilities,
  ComposerState,
  Filters,
  HostBridge,
  HostToUi,
  Loc,
  MLGraph,
  MLViewApp,
  RailTab,
  RelatedLoc,
  Sel,
  StaleFile,
  ThemeKind,
  UiToHost,
  ViewMode,
  ViewState,
  Viewport,
  WorkflowDocument,
} from './types.js';

/** At most this many requests wait for an `actionResult`; the oldest is dropped. */
const MAX_PENDING_REQUESTS = 32;

/**
 * The rail docks beside the canvas only when the canvas keeps at least this width (with the
 * default 360 px rail: panels 1260 px wide and up). Narrower, the rail is a bottom sheet under the
 * canvas: a 32 px tab strip when collapsed (rail.css) and, when open, SHEET_FRACTION of the body's
 * height until the reader drags it.
 */
export const RAIL_MIN_CANVAS_W = 900;

/** Where the rail is. `docked` beside the canvas, `sheet` under it. */
export type RailMode = 'docked' | 'sheet';

/** Below this panel width the Selection pane in the sheet is one column, above it two. */
export const SHEET_TWO_COLUMNS_W = 620;

/** The open sheet's share of the body height: the default, and the drag handle's bounds. */
export const SHEET_FRACTION = 0.47;
export const SHEET_FRACTION_MIN = 0.25;
export const SHEET_FRACTION_MAX = 0.75;

/** Where `showAbout` lands the reader. */
export interface ShowAboutOptions {
  /** Open at the coverage limitations (the Selection pane's "limitations apply" link). */
  at?: 'limitations';
  /** Move the keyboard focus into About (a keyboard activation, or the limitations link). */
  focus?: boolean;
}

type RequestFrame = UiToHost & { requestId?: string };

/** How long after a reveal a window focus puts the keyboard back on the claim. */
export const REVEAL_FOCUS_HOLD_MS = 1500;

export interface SelectOptions {
  /** Open the selection's cited source beside the panel (Enter, double-click). Focus stays here. */
  open?: boolean;
  /** With `open`: move focus to the editor (Alt+Enter). */
  focusEditor?: boolean;
  /**
   * A gesture on the canvas: the claim is shown. A docked rail the width rule closed opens, unless
   * the reader closed it; a collapsed bottom sheet opens. The target stays in view above the sheet.
   */
  showClaim?: boolean;
  center?: boolean;
  tab?: RailTab;
  /**
   * The selection was made from the Findings list or the Outline (a row, Space, Enter, or `n` / `p`
   * walking the findings). That list keeps its place while it is on screen, with the selection
   * marked in it. Every other selection (the canvas, search, a link in the Selection pane, the
   * host) shows the claim in the Selection tab.
   */
  fromList?: 'issues' | 'outline';
  pulse?: boolean;
  /**
   * A selection made from the rail: below the detail threshold the canvas zooms to the target
   * instead of only centring a shape nobody can read.
   */
  reveal?: boolean;
  /** In List view, scroll the selected claim into view even without `fromList`/`reveal`/`center`. */
  revealList?: boolean;
  /** In List view, move DOM focus to the selected claim row as well as updating selection. */
  focusList?: boolean;
}

export class App implements MLViewApp {
  root: HTMLElement;
  bridge: HostBridge;
  graph: MLGraph | null = null;
  index: GraphIndex | null = null;
  /** The node `e` / Shift+E are cycling the connections of. */
  edgeAnchor: string | null = null;
  flowOn = true;
  /** Whether the observed claims are faded (the toolbar's "not observed" toggle). */
  exceptionsOn = false;
  caps: Capabilities;
  /* `this.themes.kind` is the one answer to "which theme"; the app keeps no copy. */

  filters = new FilterModel();
  viewportState: Viewport = { x: 0, y: 0, zoom: 1 };
  selection: Sel | null = null;
  collapsedState: string[] = [];
  /** A new revision opens on About; afterwards the reader's tab is kept (and saved). */
  railTab: RailTab = 'about';
  legendOpen = false;
  /** Which primary surface is shown: the 2D canvas or the vertical list view. */
  viewMode: ViewMode = 'canvas';

  /** The displayed revision's stale files, from the host's `stale` frame. */
  freshness = new FreshnessState();
  /** Whether this viewer has said once where an opened source goes. */
  openHintShown = false;
  /** Docked: whether the rail is shown. Sheet: whether the sheet is open, not just its tab strip. */
  railOpen = true;
  /**
   * The reader has shown or hidden the rail themselves, selected a finding
   * (which opens it) or worked inside it, so the width rule in `autoRail` no
   * longer decides.
   */
  railChosen = false;
  /**
   * The reader hid the DOCKED rail (`b` or the ... menu). Collapsing the bottom sheet is not hiding
   * the rail: a panel widened back to docking width shows it again unless this is set.
   */
  dockedHidden = false;
  railWidth = 360;
  /** Docked beside the canvas, or a bottom sheet under it (`autoRail`). */
  railMode: RailMode = 'docked';
  /** The open sheet's share of the body height (the drag handle changes it). */
  sheetFraction = SHEET_FRACTION;
  /** The columns the Selection pane was last built with (`renderRail`). */
  paneColumns: 1 | 2 = 1;
  /** The authored document last applied, as the very object that arrived. */
  workflowDocument: WorkflowDocument | null = null;
  /**
   * The steps, connections and findings added, removed or changed since the revision this panel
   * showed before, when the host sent that revision with the frame (only when the displayed one
   * names it as its parent); null otherwise. Recomputed from every `workflow` frame, never saved: a
   * new panel has no comparison.
   */
  revisionChanges: RevisionDiff | null = null;
  /** The revision this panel showed before, when the displayed one does not follow it. */
  revisionReplaced: string | null = null;
  /** Its revision id, which decides whether a new frame may keep the viewport. */
  workflowRevision: string | null = null;
  /**
   * A restored viewport and the revision it was saved for. Used by
   * the first `setWorkflow` only, and only when the revisions match.
   * `framedZoom` is its zoom when the viewer had chosen it, else null.
   */
  private restoredView: { revision: string; viewport: Viewport; framedZoom: number | null } | null = null;
  /** The composer a remount restores, under the same rule as `restoredView`. */
  private restoredComposer: { revision: string; composer: ComposerState } | null = null;
  /** The rail tab a remount restores, only for the revision it was saved with. */
  private restoredTab: { revision: string; tab: RailTab } | null = null;
  /**
   * The selection and whether the bottom sheet was open, restored by a remount under the same
   * rule as the tab (the panel does not retain a hidden page; VS Code loads it again when shown).
   */
  private restoredSelection: { revision: string; selection: Sel } | null = null;
  private restoredSheet: string | null = null;
  /**
   * Requests waiting for the host's `actionResult`, oldest first. No
   * timeout: a save dialog may stay open for as long as the user likes.
   */
  private pending = new Map<string, (result: ActionResult) => void>();
  private requestSerial = 0;
  disposers: (() => void)[] = [];
  destroyed = false;
  /** Stops putting the keyboard back on a revealed claim (`holdRevealFocus`). */
  private releaseRevealFocus: (() => void) | null = null;

  view!: CanvasView;
  listView!: ListView;
  chrome!: Chrome;
  rail!: Rail;
  sheet!: ShortcutSheet;
  legend!: Legend;
  releasePage: () => void = () => undefined;
  themes!: ThemeController;
  search!: SearchController;
  liveEl!: HTMLElement;
  notice!: HostNotice;
  /** The second click of a double-click opens what the first one selected. */
  doubleClick: DoubleClickOpener;
  /** The review walk, and its bar at the foot of the diagram (above the bottom sheet). */
  walk: ReviewWalk;
  walkBar!: WalkBar;
  /** The walk's connection whose two end cards cannot both be shown (`app/far.ts`). */
  far: WalkFar;

  saveSoon = debounce(() => this.bridge.saveState(this.getState()), 250);

  constructor(root: HTMLElement, bridge: HostBridge) {
    this.root = root;
    this.bridge = bridge;
    this.caps = bridge.capabilities;
    this.themes = new ThemeController(root, bridge.theme || 'light');
    this.doubleClick = new DoubleClickOpener(root);
    this.disposers.push(() => this.doubleClick.dispose());
    this.walk = new ReviewWalk(this);
    this.far = new WalkFar(this);
    buildAppUi(this);
    const restored = safeLoad(bridge);
    if (restored) applyState(this, restored, false);
    if (restored && typeof restored.workflowRevision === 'string' && restored.viewport) {
      const framedZoom = typeof restored.framedZoom === 'number' && isFinite(restored.framedZoom) ? restored.framedZoom : null;
      this.restoredView = { revision: restored.workflowRevision, viewport: { ...restored.viewport }, framedZoom };
    }
    const composer = restored && typeof restored.workflowRevision === 'string' ? sanitizeComposer(restored.composer) : null;
    if (restored && composer) this.restoredComposer = { revision: restored.workflowRevision as string, composer };
    const tab = restored && typeof restored.workflowRevision === 'string' ? sanitizeRailTab(restored.railTab) : null;
    if (restored && tab) this.restoredTab = { revision: restored.workflowRevision as string, tab };
    const selection = restored && typeof restored.workflowRevision === 'string' ? sanitizeSelection(restored.selection) : null;
    if (restored && selection) this.restoredSelection = { revision: restored.workflowRevision as string, selection };
    if (restored && typeof restored.workflowRevision === 'string' && restored.sheetOpen === true) this.restoredSheet = restored.workflowRevision;
    // The review walk's place, for the revision it was saved with.
    if (restored && typeof restored.workflowRevision === 'string') this.walk.restore(restored.workflowRevision, restored.walk);
    this.disposers.push(bridge.onMessage((msg) => this.onMessage(msg)));
    if (typeof window !== 'undefined') this.disposers.push(on(window, 'resize', () => this.onResize()));
    // The find key (Ctrl+F or Cmd+F, on any platform) focuses the search from anywhere in the
    // viewer, not only from the canvas (whose keymap answers it first and marks the event
    // handled). Not from inside a modal surface (the shortcut sheet, the Refine… popover): its
    // focus trap would lose the focus to a field behind it while it stays open. Only the find key:
    // Ctrl/Cmd+K must not focus the search, since the workbench may read it as the first key of a
    // chord, and the key typed next would then go to the chord as well as to the search.
    this.disposers.push(on(root, 'keydown', (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || !(ev.ctrlKey || ev.metaKey) || ev.altKey) return;
      if (ev.key !== 'f' && ev.key !== 'F') return;
      if (this.modalOpen(ev.target)) return;
      ev.preventDefault();
      this.focusSearch();
    }));
    // Escape dismisses open overlays in cascade order before ending the review walk, wherever the
    // focus is in the viewer (header, docked rail, or status bar). A control that handled Escape
    // itself marks the event prevented first. Marked handled here so VS Code does not also act on it.
    this.disposers.push(on(root, 'keydown', (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.defaultPrevented) return;
      if (this.dismissOverlay()) {
        ev.preventDefault();
        return;
      }
      if (!this.walk.active) return;
      if (!this.walk.stop()) return;
      ev.preventDefault();
    }));
    this.chrome.setWidth(this.rootWidth());
    this.view.setPanelWidth(this.rootWidth());
    // No `ready` here: the host bootstrap posts the one `ready` of a page load and
    // mounts this App on the first `workflow`. A second `ready` would make the host
    // replay the whole handshake and render it again.
  }

  /* ── chrome + rail ─────────────────────────────────────────────────── */

  /** The panel's width, or 0 when it cannot be measured (jsdom, a detached mount). */
  rootWidth(): number {
    const width = this.root.getBoundingClientRect().width;
    return width > 0 ? width : 0;
  }

  /** The panel was resized: the header's shape and the rail's width rule follow it. */
  private onResize(): void {
    const before = this.chrome.headerLayout;
    if (this.chrome.setWidth(this.rootWidth()) !== before) {
      renderChrome(this);
      // The walk bar's narrow form follows the header's.
      this.renderWalkBar();
    } else if (this.walkBar && this.walkBar.shown && this.walkBar.stacked !== this.walkStacked()) this.renderWalkBar();
    this.view.setPanelWidth(this.rootWidth());
    this.autoRail();
    if (this.railMode === 'docked') this.rail.setDockedWidth(this.railWidth, this.dockedWidthMax());
    // The sheet's Selection pane changes between one and two columns at 620 px.
    if (this.paneColumns !== this.selectionColumns()) renderRail(this);
  }

  /** The Selection pane's columns: two in a sheet at least 620 px wide, else one. */
  selectionColumns(): 1 | 2 {
    return this.railMode === 'sheet' && this.rootWidth() >= SHEET_TWO_COLUMNS_W ? 2 : 1;
  }

  /** The rail's content is on screen (docked and shown, or the sheet open). */
  railShown(): boolean {
    return this.railOpen;
  }

  /** Repaint the header and the status bar (for modules that change what they show). */
  refreshChrome(): void {
    renderChrome(this);
  }

  /** Switch between the 2D canvas and the vertical list view. */
  setViewMode(mode: ViewMode, opts: { focus?: boolean; quiet?: boolean; showSelectionOnCanvas?: boolean } = {}): void {
    const doc = this.root.ownerDocument;
    const activeBefore = doc ? (doc.activeElement as HTMLElement | null) : null;
    if (mode === this.viewMode) {
      if (mode === 'list') {
        if (opts.focus) {
          if (this.selection) this.listView.revealClaim(this.selection, { focus: true });
          else this.listView.focusActive();
          const activeAfter = doc ? (doc.activeElement as HTMLElement | null) : null;
          if (!activeAfter || !this.listView.root.contains(activeAfter)) this.listView.focusActive();
        }
      } else {
        if (opts.showSelectionOnCanvas && this.graph && this.selection) {
          if (this.expandSelectionAncestors(this.selection)) {
            syncCollapsed(this);
            renderRail(this);
          }
          this.view.applySelection(this.selection);
          if (this.selection.kind === 'node') this.view.revealNode(this.selection.id, true);
          else if (this.selection.kind === 'edge') this.view.frameEdge(this.selection.id);
          else this.view.frameIssue(this.selection.id);
        }
        if (opts.focus) {
          if (this.selection && this.selection.kind !== 'issue') {
            this.view.focusTarget({ kind: this.selection.kind, id: this.selection.id });
          } else {
            try {
              this.view.canvasEl.focus();
            } catch (_e) {
              /* the canvas may already be torn down */
            }
          }
        }
      }
      return;
    }

    this.viewMode = mode;
    if (mode === 'list') {
      const hadCanvasFocus =
        !!activeBefore &&
        (this.view.canvasEl.contains(activeBefore) ||
          this.view.overviewElement.contains(activeBefore) ||
          (!!this.walkBar &&
            typeof activeBefore.closest === 'function' &&
            !!activeBefore.closest('.mlv-walkbar__far')));
      this.view.closeOverview(false);
      this.view.closePhasePopover();
      if (this.legendOpen) {
        this.legendOpen = false;
        this.legend.setOpen(false, null);
        this.syncOverlayPhaseIndex();
      }
      this.root.setAttribute('data-view', 'list');
      this.view.canvasEl.hidden = true;
      this.listView.root.hidden = false;
      renderListView(this);
      this.far.sync();
      const shouldFocusList = !!opts.focus || hadCanvasFocus;
      if (this.selection) this.listView.revealClaim(this.selection, { focus: shouldFocusList });
      else if (shouldFocusList) this.listView.focusActive();
      if (shouldFocusList) {
        const activeAfter = doc ? (doc.activeElement as HTMLElement | null) : null;
        if (!activeAfter || !this.listView.root.contains(activeAfter)) this.listView.focusActive();
      }
      if (!opts.quiet) this.announce('List view shown.');
    } else {
      this.root.removeAttribute('data-view');
      this.listView.root.hidden = true;
      this.view.canvasEl.hidden = false;
      if (this.graph) {
        if (this.selection && this.expandSelectionAncestors(this.selection)) {
          syncCollapsed(this);
          renderRail(this);
        }
        this.view.handleResize();
        this.view.applySelection(this.selection);
        if (this.selection) {
          if (opts.showSelectionOnCanvas) {
            if (this.selection.kind === 'node') this.view.revealNode(this.selection.id, true);
            else if (this.selection.kind === 'edge') this.view.frameEdge(this.selection.id);
            else this.view.frameIssue(this.selection.id);
          } else if (this.selection.kind !== 'issue') {
            this.view.keepInView({ kind: this.selection.kind, id: this.selection.id });
          } else if (this.index) {
            const issue = this.index.issueById.get(this.selection.id);
            const firstTarget: { kind: 'node' | 'edge'; id: string } | null = issue
              ? issue.nodeIds[0]
                ? { kind: 'node', id: issue.nodeIds[0] }
                : issue.edgeIds[0]
                  ? { kind: 'edge', id: issue.edgeIds[0] }
                  : null
              : null;
            if (firstTarget) this.view.keepInView(firstTarget);
          }
        }
        this.far.sync();
      }
      if (opts.focus) {
        if (this.selection && this.selection.kind !== 'issue') {
          this.view.focusTarget({ kind: this.selection.kind, id: this.selection.id });
        } else {
          try {
            this.view.canvasEl.focus();
          } catch (_e) {
            /* the canvas may already be torn down */
          }
        }
      }
      if (!opts.quiet) this.announce('Canvas view shown.');
    }
    renderChrome(this);
    if (!opts.quiet) this.saveSoon();
  }

  /** Select a claim and reveal it on the canvas (switching out of the list view if needed). */
  showClaimOnCanvas(sel: Sel): void {
    if (this.expandSelectionAncestors(sel)) syncCollapsed(this);
    if (this.viewMode === 'list') {
      this.setViewMode('canvas', { focus: false });
    }
    this.select(sel, { tab: 'inspector', showClaim: true });
    if (this.graph) {
      if (sel.kind === 'node') this.view.revealNode(sel.id, true);
      else if (sel.kind === 'edge') this.view.frameEdge(sel.id);
      else this.view.frameIssue(sel.id);
      this.far.sync();
    }
    if (sel.kind !== 'issue') {
      this.view.focusTarget({ kind: sel.kind, id: sel.id });
    } else {
      try {
        this.view.canvasEl.focus();
      } catch (_e) {
        /* the canvas may already be torn down */
      }
    }
  }

  /** Fit the whole diagram on the canvas (switching out of the list view first if needed). */
  onFitWhole(): void {
    if (this.viewMode === 'list') this.setViewMode('canvas', { focus: true });
    this.dismissOverviewForDiagramAction();
    this.view.fitWhole();
  }

  /** Expand any collapsed ancestor groups containing `sel`. Returns true when any group expanded. */
  expandSelectionAncestors(sel: Sel): boolean {
    const index = this.index;
    if (!index) return false;
    if (sel.kind === 'node') {
      return this.view.expandAncestors(sel.id);
    }
    if (sel.kind === 'edge') {
      return this.expandEdgeAncestors(sel.id);
    }
    const issue = index.issueById.get(sel.id);
    if (!issue) return false;
    let changed = false;
    for (const id of issue.nodeIds) if (this.view.expandAncestors(id)) changed = true;
    for (const id of issue.edgeIds) if (this.expandEdgeAncestors(id)) changed = true;
    return changed;
  }

  /**
   * Focus the search field from a key, the header's search icon or the ... menu. Below 1000 px
   * (`HEADER_BREAKPOINTS.wide`) the field is folded behind the icon, so it is opened first.
   */
  focusSearch(): void {
    if (this.chrome && this.chrome.more.open) this.chrome.more.setOpen(false);
    closeComposer(this, false);
    this.chrome.setSearchOpen(true);
    this.search.focus();
  }

  /**
   * The About tab: the request, the model's own summary, coverage with the limitations, scope, run
   * configuration, the cited files and provenance. The provenance chip, the status bar's coverage
   * item, the ... menu and the Selection pane's limitations link open it. A docked rail the reader
   * closed opens, and so does a collapsed sheet. `focus` moves the keyboard focus into it.
   */
  showAbout(opts: ShowAboutOptions = {}): void {
    this.railTab = 'about';
    if (!this.railOpen) {
      this.railChosen = true;
      this.setRailOpen(true);
    }
    renderRail(this);
    this.saveSoon();
    const target = opts.at === 'limitations' ? this.rail.revealLimitations() : opts.focus ? this.rail.activePanel() : null;
    if (opts.focus && target) {
      try {
        target.focus();
      } catch (_e) {
        /* a host may have detached the rail already */
      }
    }
    this.announce(opts.at === 'limitations' ? 'About: the coverage limitations.' : 'About this revision shown.');
  }

  /** The active modal container (`ShortcutSheet` or `Refine…`), or null when none is open. */
  activeModal(): HTMLElement | null {
    if (this.sheet && this.sheet.open) return this.sheet.panel;
    return activeComposer(this);
  }

  /**
   * A modal surface is open, or `target` is inside one: the `?` shortcut sheet or the Refine…
   * popover (both keep Tab inside themselves). Viewer-wide keys leave the focus where it is then.
   */
  modalOpen(target?: EventTarget | null): boolean {
    if (this.sheet && this.sheet.open) return true;
    if (composerOpen(this)) return true;
    const element = target as HTMLElement | null;
    return !!element && typeof element.closest === 'function' && !!element.closest('.mlv-sheet, .mlv-workflow__composer');
  }

  /** Escape's rung for the Refine… popover, the one panel that opens from the header. */
  closeHeaderPanels(): boolean {
    return closeComposer(this, true);
  }

  headerPanelOpen(): boolean {
    return composerOpen(this);
  }

  /**
   * Dismiss the topmost open overlay in cascade order before ending the review walk or collapsing
   * the bottom sheet. Returns true when an overlay closed.
   */
  dismissOverlay(): boolean {
    if (this.sheet && this.sheet.open) {
      this.toggleShortcuts(false);
      return true;
    }
    if (this.closeHeaderPanels()) return true;
    if (this.search.closeResults()) return true;
    if (this.view.closePhasePopover()) return true;
    if (this.legendOpen) {
      this.setLegend(false);
      return true;
    }
    if (this.view.closeOverview(true)) {
      renderChrome(this);
      return true;
    }
    return false;
  }

  /**
   * Replace the current model-authored revision without remounting the UI.
   *
   * The same revision id keeps the reader's viewport (a refresh or a re-post
   * is not a new picture); a new revision id fits, unless the caller passes a
   * viewport. On the first document of a remounted viewer, a viewport saved
   * for this same revision is restored instead of fitting.
   */
  setWorkflow(document: WorkflowDocument, preserve?: Partial<ViewState>, comparison?: { previous?: WorkflowDocument; replaced?: string; stale?: StaleFile[] }): void {
    const revisionChanged = this.workflowRevision !== document.revision.id;
    // The comparison goes with the document it came with. Before the graph is
    // set, so the cards, the rail and the walk all read it.
    const checked = sanitizeComparison(document, comparison || {});
    this.revisionChanges = checked.previous ? revisionDiff(checked.previous, document) : null;
    this.revisionReplaced = !checked.previous && checked.replaced ? checked.replaced : null;
    this.view.setRevisionChanges(this.revisionChanges);
    // Seed initial stale state carried on the workflow frame before mounting and resuming a
    // Changed-files review walk, so remounts do not downgrade the walk filter to All claims.
    const previousStale = this.freshness.list();
    let staleChanged = false;
    if (comparison && Array.isArray(comparison.stale)) {
      staleChanged = this.freshness.set(sanitizeStaleFiles(comparison.stale));
      this.view.setStale(this.freshness.list());
    }
    let next = preserve;
    let framedZoom: number | null = null;
    if (!preserve || !preserve.viewport) {
      let viewport: Viewport | null = null;
      if (this.graph && this.workflowRevision === document.revision.id) viewport = { ...this.viewportState };
      else if (!this.graph && this.restoredView && this.restoredView.revision === document.revision.id) {
        viewport = { ...this.restoredView.viewport };
        framedZoom = this.restoredView.framedZoom;
      }
      if (viewport) next = { ...(preserve || {}), viewport };
    }
    this.restoredView = null;
    const composer = this.restoredComposer && this.restoredComposer.revision === document.revision.id ? this.restoredComposer.composer : null;
    this.restoredComposer = null;
    // A new revision opens on About. The same revision keeps the reader's tab, and so
    // does a remount of the revision the tab was saved with.
    if (this.workflowRevision !== document.revision.id) {
      const restoredTab = !this.graph && this.restoredTab && this.restoredTab.revision === document.revision.id ? this.restoredTab.tab : null;
      this.railTab = restoredTab || 'about';
    }
    this.restoredTab = null;
    // A remount of the same revision also brings back the selection and an open bottom sheet
    // (`setGraph` drops a selection the revision does not have). The sheet opens as one the
    // reader chose, so the width rule keeps it open when it applies below.
    if (!this.graph) {
      const same = (saved: string | null | undefined): boolean => saved === document.revision.id;
      if (this.restoredSelection && same(this.restoredSelection.revision)) this.selection = this.restoredSelection.selection;
      if (same(this.restoredSheet)) {
        this.railChosen = true;
        this.railOpen = true;
      }
    }
    this.restoredSelection = null;
    this.restoredSheet = null;
    this.workflowDocument = document;
    this.workflowRevision = document.revision.id;
    // Another revision closes the phase overview drawn for the one before.
    if (revisionChanged) this.view.closeOverview(false);
    // Before the first fit, so the fit sees the canvas the rail leaves.
    this.autoRail();
    setGraph(this, normalizeWorkflow(document), next, true);
    // The restored zoom was the viewer's own, so a walk that resumes below may still
    // return from it to reading size.
    if (framedZoom !== null) this.view.restoreFramedZoom(framedZoom);
    decorateWorkflow(this, document, composer);
    this.legendOtherKinds();
    // The header is built after the fit ran; refit a viewport nobody moved to the
    // canvas that is actually left.
    if (this.viewMode === 'canvas') this.view.afterChromeChange();
    // Another revision ends the walk and starts it fresh; a remount brings it back.
    this.walk.onDocument(revisionChanged, staleChanged ? previousStale : undefined);
    this.syncNoticeReview();
  }

  /**
   * Post a request that the host answers with one `actionResult`. The id is a counter plus four
   * random base36 characters; at most `MAX_PENDING_REQUESTS` wait, and the oldest is forgotten
   * first.
   */
  postRequest(message: RequestFrame, onResult: (result: ActionResult) => void): string {
    if (this.destroyed) return '';
    this.requestSerial += 1;
    let tail = '';
    for (let i = 0; i < 4; i++) tail += Math.floor(Math.random() * 36).toString(36);
    const requestId = 'r' + this.requestSerial.toString(36) + '-' + tail;
    this.pending.set(requestId, onResult);
    while (this.pending.size > MAX_PENDING_REQUESTS) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    this.bridge.post({ ...message, requestId } as UiToHost);
    return requestId;
  }

  /** The host's answer to a request. An unknown or forgotten id is ignored. */
  onActionResult(result: ActionResult): void {
    if (this.destroyed || !result || typeof result.requestId !== 'string') return;
    const handler = this.pending.get(result.requestId);
    if (!handler) return;
    this.pending.delete(result.requestId);
    handler(result);
  }

  /** Ask the host to open `loc` beside the panel; `focusEditor` (Alt+Enter) moves focus there. */
  openLocation(loc: Loc | RelatedLoc, focusEditor = false): void {
    openLocation(this, loc, focusEditor);
  }

  /**
   * The host's stale files. Cards, connections, findings and quotes that cite them are
   * marked, their Open links are disabled with the reason, and the status bar counts them.
   */
  setStale(files: StaleFile[]): void {
    const previous = this.freshness.list();
    if (!this.freshness.set(files)) return;
    this.view.setStale(this.freshness.list());
    if (this.index) this.view.refresh(this.selection);
    renderChrome(this);
    renderRail(this);
    renderListView(this);
    // The walk's Changed files filter and the notice's "Review affected claims" follow.
    this.walk.onStale(previous);
    this.syncNoticeReview();
  }

  /**
   * The host's banner, drawn under the header once the viewer is mounted. A banner that
   * only says a change is being checked goes to the status bar instead and leaves the notice as
   * it was, so the layout does not jump on every save of a cited file.
   */
  showHostNotice(message: string, codes: string[] | undefined): void {
    const checking = !!codes && codes.length === 1 && codes[0] === 'checking';
    if (this.freshness.checking !== checking) {
      this.freshness.checking = checking;
      renderChrome(this);
    }
    if (checking) return;
    const before = this.notice.root.hidden;
    this.notice.update(message, codes);
    this.syncNoticeReview();
    const body = this.root.querySelector('.mlv-body');
    if (body && this.notice.root.nextSibling !== body) this.root.insertBefore(this.notice.root, body);
    if (this.graph && this.viewMode === 'canvas' && before !== this.notice.root.hidden) this.view.afterChromeChange();
  }

  /* ── the review walk ───────────────────────────────────────────────── */

  /** The stale notice offers "Review affected claims" while claims cite a changed file. */
  syncNoticeReview(): void {
    const count = this.graph && this.walk.changedOffered() ? this.walk.counts().changed : 0;
    this.notice.setReview(count, this.walk.active);
  }

  /** The walk bar for the walk's state, or hidden. */
  renderWalkBar(): void {
    if (!this.walkBar) return;
    const walk = this.walk;
    if (!walk.active) {
      this.walkBar.update(null);
      renderListView(this);
      return;
    }
    const counts = walk.counts();
    this.walkBar.update({
      position: walk.position,
      total: walk.list.length,
      filter: walk.filter,
      counts,
      offered: offeredFilters(counts, walk.changedOffered()),
      status: walk.status,
      narrow: this.chrome.headerLayout === 'narrow',
      stacked: this.walkStacked(),
    });
    renderListView(this);
  }

  /** The panel is too narrow for the walk bar's two rows (`WALK_STACKED_W`); an unmeasurable panel is not. */
  private walkStacked(): boolean {
    const width = this.rootWidth();
    return width > 0 && width < WALK_STACKED_W;
  }

  /**
   * The walk started or ended: the bar above the bottom sheet shows or goes, Review is pressed or not,
   * the notice's action follows, and the canvas, which changed height, keeps its picture (no refit)
   * with the selection in view, as for the bottom sheet.
   */
  onWalkShown(shown: boolean): void {
    this.renderWalkBar();
    renderChrome(this);
    this.syncNoticeReview();
    if (!shown) renderRail(this);
    if (!shown) this.far.sync();
    if (this.graph && this.viewMode === 'canvas') this.view.afterSheetToggle();
  }

  /** Starting the walk shows a docked rail the reader hid (the walk reads claims in its Selection tab). */
  openRailForWalk(): void {
    if (this.railMode !== 'docked' || this.railOpen) return;
    this.railChosen = true;
    this.setRailOpen(true);
  }

  /** The walk's current claim is `sel`. */
  walkOwns(sel: Sel | null): boolean {
    return sameClaim(this.walk.current(), sel);
  }

  /**
   * One step of the walk on the canvas: the claim's boxes are drawn (a collapsed group around it
   * opens), it is selected and shown in the Selection tab (a collapsed bottom sheet opens), and it
   * is brought into view above the sheet: a finding frames every step it cites; a step or a
   * connection is zoomed to reading size when the diagram is below it, else panned the least
   * distance that shows it whole (from a zoom below READABLE_MIN_ZOOM that a finding's frame or
   * the walk chose, back to reading size first: `CanvasView.walkTarget`). The keyboard stays on
   * the diagram: a card or connection that held the focus hands it to the canvas, so the walk's
   * keys keep answering there. The hover card goes and stays away until the pointer moves
   * (`CanvasView.holdHover`).
   *
   * A connection whose two cards cannot both be shown keeps its source card in view; its lit line
   * ends in a cap where it runs out of sight, and the walk bar names the far card (`app/far.ts`).
   */
  /** Close an open phase overview before framing, zooming, selecting, or walking the diagram. */
  dismissOverviewForDiagramAction(): void {
    if (this.view.closeOverview(false)) renderChrome(this);
  }

  showWalkClaim(claim: Sel): void {
    const index = this.index;
    if (!index) return;
    this.dismissOverviewForDiagramAction();
    // No hover card for what the step pans under a resting pointer.
    this.view.holdHover();
    this.far.beforeStep();
    const doc = this.root.ownerDocument;
    const activeBefore = doc ? (doc.activeElement as HTMLElement | null) : null;
    const modalOrMenuOpen = this.modalOpen(activeBefore) || !!(this.chrome && this.chrome.more.open);
    const inListOrFallback =
      !activeBefore ||
      activeBefore === doc?.body ||
      activeBefore === doc?.documentElement ||
      activeBefore === this.root ||
      (!!this.listView && this.listView.root.contains(activeBefore));
    const shouldFocusList = !modalOrMenuOpen && inListOrFallback;
    if (this.expandSelectionAncestors(claim)) syncCollapsed(this);
    this.select(claim, { tab: 'inspector', showClaim: true });
    if (this.viewMode === 'list') {
      this.far.sync();
      this.listView.revealClaim(claim, { focus: shouldFocusList });
      return;
    }
    if (claim.kind === 'issue') this.view.frameIssue(claim.id);
    else this.view.walkTarget({ kind: claim.kind, id: claim.id });
    this.far.sync();
    const canvas = this.view.canvasEl;
    const active = canvas.ownerDocument ? (canvas.ownerDocument.activeElement as HTMLElement | null) : null;
    if (active && active !== canvas && canvas.contains(active)) {
      try {
        canvas.focus();
      } catch (_e) {
        /* the canvas may already be torn down */
      }
    }
  }

  /**
   * MLView: Reveal in Diagram. The reader chose this claim from the code in the editor and asked
   * for the diagram, so the host also moves the keyboard focus to this panel (`holdRevealFocus`).
   * The shortcut sheet, the Refine… popover (its text is kept) and the phase overview close; the
   * claim's boxes are drawn (a collapsed group around it opens); it is selected and shown in the
   * Selection tab (a side panel the reader hid opens, as for the walk, and so does a collapsed bottom
   * sheet); and it is brought into view above the sheet and clear of the phase index: a step is
   * centred, zoomed to reading size when the diagram is smaller (`center` false: panned the least
   * distance instead), a connection frames both its ends (or its source, when they are too far
   * apart), and a finding frames every step it cites.
   * The keyboard lands on the step's card or the connection (the canvas for a finding), so the
   * diagram's keys answer at once. A claim the displayed revision lacks changes nothing and says so.
   * Returns whether the claim was shown.
   */
  revealClaim(sel: Sel, opts: { center?: boolean } = {}): boolean {
    const index = this.index;
    if (!index) return false;
    const known = sel.kind === 'node' ? index.nodeById.has(sel.id) : sel.kind === 'edge' ? index.edgeById.has(sel.id) : index.issueById.has(sel.id);
    if (!known) {
      const text = 'That claim is not in the revision shown here.';
      this.view.toast(text);
      this.announce(text);
      return false;
    }
    if (this.chrome && this.chrome.more.open) this.chrome.more.setOpen(false);
    if (this.sheet.open) {
      this.sheet.hide(null);
      this.syncOverlayPhaseIndex();
    }
    closeComposer(this, false);
    if (this.view.closeOverview(false)) renderChrome(this);
    this.expandSelectionAncestors(sel);
    this.openRailForWalk();
    if (this.viewMode === 'list') {
      this.select(sel, { tab: 'inspector', showClaim: true });
      this.listView.revealClaim(sel, { focus: true });
      this.holdRevealFocus(() => {
        if (this.viewMode === 'list') this.listView.revealClaim(sel, { focus: true });
        else this.view.focusTarget(sel.kind === 'issue' ? null : { kind: sel.kind, id: sel.id });
      });
      return true;
    }
    const center = opts.center !== false;
    if (sel.kind === 'node') this.select(sel, { tab: 'inspector', showClaim: true, center, reveal: center, pulse: center });
    else this.select(sel, { tab: 'inspector', showClaim: true });
    if (sel.kind === 'issue') this.view.frameIssue(sel.id);
    else if (sel.kind === 'edge') this.view.frameEdge(sel.id);
    else if (sel.kind === 'node' && !center) this.view.revealTarget({ kind: 'node', id: sel.id });
    const target = sel.kind === 'issue' ? null : { kind: sel.kind, id: sel.id };
    this.view.focusTarget(target);
    this.holdRevealFocus(() => {
      if (this.viewMode === 'list') this.listView.revealClaim(sel, { focus: true });
      else this.view.focusTarget(target);
    });
    return true;
  }

  /**
   * The host moves the focus into the panel just after it posts the reveal, and the focus can
   * arrive in two steps (the panel's outer frame, then this page's window), which leaves this
   * page's focus on <body> after the revealed card took it. So for REVEAL_FOCUS_HOLD_MS after a
   * reveal, a window focus that finds nothing focused puts the keyboard back on the revealed
   * claim. A focus the reader moved anywhere else is left alone.
   */
  private holdRevealFocus(refocus: () => void): void {
    if (this.releaseRevealFocus) this.releaseRevealFocus();
    const doc = this.root.ownerDocument;
    const win = doc ? doc.defaultView : null;
    if (!doc || !win) return;
    const onFocus = () => {
      const active = doc.activeElement;
      if (!active || active === doc.body || active === doc.documentElement) refocus();
    };
    win.addEventListener('focus', onFocus);
    const timer = win.setTimeout(() => release(), REVEAL_FOCUS_HOLD_MS);
    const release = () => {
      win.removeEventListener('focus', onFocus);
      win.clearTimeout(timer);
      if (this.releaseRevealFocus === release) this.releaseRevealFocus = null;
    };
    this.releaseRevealFocus = release;
  }

  /** The ... menu shows or hides the phase index. */
  setPhaseIndexShown(shown: boolean): void {
    this.view.setPhaseIndex({ hidden: !shown });
    renderChrome(this);
    this.saveSoon();
    this.announce('Phase index ' + (shown ? 'shown' : 'hidden') + '.');
  }

  /** Temporarily hide the floating phase index while Legend or Shortcuts is open. */
  private syncOverlayPhaseIndex(): void {
    if (this.view) this.view.setOverlaySuppressed(this.legendOpen || (!!this.sheet && this.sheet.open));
  }

  /**
   * The phase overview (Shift+0, the ... menu). Open it over the canvas, or close it and
   * go back to where the reader was. `fromMenu`: the menu gave the focus back to its button, so the
   * focus is moved into the overview (opening) or onto the canvas (closing).
   */
  toggleOverview(fromMenu = false): void {
    if (this.viewMode === 'list') this.setViewMode('canvas', { focus: true });
    if (this.view.overviewOpen) {
      this.view.closeOverview(true);
      if (fromMenu) {
        try {
          this.view.canvasEl.focus();
        } catch (_e) {
          /* the canvas may already be torn down */
        }
      }
    } else this.view.openOverview();
    renderChrome(this);
  }

  setLegend(next: boolean): void {
    if (next && this.viewMode === 'list') this.setViewMode('canvas');
    this.legendOpen = next;
    this.legend.setOpen(next, this.view ? this.view.canvasEl : null);
    this.syncOverlayPhaseIndex();
    renderChrome(this);
    this.saveSoon();
  }

  /**
   * A tab chosen in the strip. A collapsed bottom sheet opens on it (the tab strip is all of it
   * that shows); the docked rail is always on screen when its strip is.
   */
  setRailTab(tab: RailTab): void {
    this.railTab = tab;
    if (this.railMode === 'sheet' && !this.railOpen) {
      this.railChosen = true;
      this.setRailOpen(true);
    }
    renderRail(this);
    this.saveSoon();
  }

  /**
   * Show a tab. A rail that is not on screen (a collapsed sheet, a hidden docked rail) opens on the
   * tab asked for. In the bottom sheet the focus moves to the tab, so the reader lands in the panel
   * they asked for; the docked rail leaves the focus where it was. No Ctrl or Cmd chord calls it:
   * among those chords the canvas answers only the find key and leaves the rest to the workbench
   * (`handleCanvasKey` in ui/keymap.ts).
   */
  showRailTab(tab: RailTab): void {
    this.railTab = tab;
    if (!this.railOpen) {
      this.railChosen = true;
      this.setRailOpen(true);
    }
    renderRail(this);
    this.saveSoon();
    if (this.railMode === 'sheet') this.rail.focusTab(tab);
  }

  /**
   * `t` moves the focus to the panel's current tab, opening a collapsed sheet
   * or a hidden docked rail first; the tab strip's arrow keys then pick a tab, and Escape in the
   * open sheet gives the focus back to the diagram.
   */
  focusRailTabs(): void {
    if (!this.railOpen) {
      this.railChosen = true;
      this.setRailOpen(true);
    }
    renderRail(this);
    this.rail.focusTab(this.railTab);
  }

  toggleRail(): void {
    this.railChosen = true;
    if (this.railMode === 'docked') this.dockedHidden = this.railOpen;
    this.setRailOpen(!this.railOpen);
  }

  /**
   * Escape's rung for the open sheet, and the sheet's own Escape. The sheet collapses to
   * its tab strip; with `restoreFocus` (the sheet's own Escape, pressed inside it) the canvas takes
   * the focus back. False when there was no open sheet.
   */
  collapseSheet(restoreFocus = false): boolean {
    if (this.railMode !== 'sheet' || !this.railOpen) return false;
    this.railChosen = true;
    this.setRailOpen(false);
    this.announce('Bottom panel collapsed.');
    if (restoreFocus) {
      if (this.viewMode === 'list') {
        this.listView.focusActive();
      } else {
        try {
          this.view.canvasEl.focus();
        } catch (_e) {
          /* the canvas may already be torn down */
        }
      }
    }
    return true;
  }

  /**
   * The largest share of the body the open sheet can take. The stylesheet keeps the canvas at
   * least `min(240px, 45%)` tall (rail.css), so on a short panel the cap is under
   * SHEET_FRACTION_MAX; an unmeasurable body keeps SHEET_FRACTION_MAX.
   */
  sheetFractionMax(): number {
    const body = this.root.querySelector('.mlv-body');
    const height = body ? body.getBoundingClientRect().height : 0;
    if (!(height > 0)) return SHEET_FRACTION_MAX;
    const floor = Math.min(240, 0.45 * height);
    return Math.max(SHEET_FRACTION_MIN, Math.min(SHEET_FRACTION_MAX, (height - floor) / height));
  }

  /** The drag handle (or its arrow keys) sets the open sheet's height. */
  setSheetFraction(fraction: number): void {
    const next = Math.max(SHEET_FRACTION_MIN, Math.min(this.sheetFractionMax(), fraction));
    if (Math.abs(next - this.sheetFraction) < 0.001) return;
    this.sheetFraction = next;
    this.rail.setSheetFraction(next);
    if (this.railMode === 'sheet' && this.railOpen && this.graph && this.viewMode === 'canvas') this.view.afterSheetToggle();
  }

  /**
   * The rail docks only when the canvas beside it keeps RAIL_MIN_CANVAS_W; narrower, it is a bottom
   * sheet under the canvas. Docked, it is shown until the reader hides it. The sheet starts as its
   * tab strip and opens on a selection; a rail the reader was using stays open when the panel
   * narrows into a sheet. An unmeasurable root (jsdom, a detached mount) leaves it docked and shown.
   */
  autoRail(): void {
    const width = this.root.getBoundingClientRect().width;
    if (!(width > 0)) return;
    const mode: RailMode = width - this.railWidth >= RAIL_MIN_CANVAS_W ? 'docked' : 'sheet';
    let open = this.railOpen;
    if (mode !== this.railMode) open = mode === 'sheet' ? this.railOpen && this.railChosen : !this.dockedHidden;
    else if (mode === 'docked' && !this.railChosen) open = true;
    if (mode === this.railMode && open === this.railOpen) return;
    const modeChanged = mode !== this.railMode;
    this.railMode = mode;
    this.rail.setMode(mode, this.sheetFraction);
    this.setRailOpen(open, true);
    if (modeChanged) {
      this.saveSoon();
      // Back beside the canvas the rail takes its docked width again; the menu names the mode.
      if (mode === 'docked') this.setRailWidth(this.railWidth);
      renderRail(this);
      renderChrome(this);
    }
    // The canvas changed size; a viewport nobody moved refits now rather than waiting for the
    // host's ResizeObserver (none in jsdom), and a selected target in view stays in view.
    if (this.graph && this.viewMode === 'canvas') this.view.handleResize();
  }

  /**
   * Tell the legend which connection kinds this diagram uses, as the author wrote them: the line
   * style shows the basis, not the kind. Most used first.
   */
  private legendOtherKinds(): void {
    const kinds = new Map<string, number>();
    let unspecified = 0;
    for (const edge of this.graph?.edges || []) {
      if (edge.kind === 'unknown') unspecified++;
      else {
        const word = edge.authoredKind || edge.kind;
        kinds.set(word, (kinds.get(word) || 0) + 1);
      }
    }
    const list = Array.from(kinds, ([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
    this.legend.setKinds(list, unspecified);
  }

  /**
   * A finding was selected: its detail lives in the rail, so the rail opens and
   * stays open — the reader is now reading it, and a later resize (the split a
   * followed evidence link opens) must not take it away.
   */
  private showRailForFinding(): boolean {
    if (this.viewMode === 'list' && this.railMode === 'sheet') return false;
    this.railChosen = true;
    if (this.railOpen) return false;
    this.setRailOpen(true);
    return true;
  }

  /**
   * Show or hide the docked rail, or open or collapse the sheet. A sheet toggle changes the canvas
   * height, which is no reason to fit the whole diagram again (the reader is reading a card); the
   * canvas keeps a selected target in view above the sheet instead, zooming out for a connection
   * whose two cards no longer fit there until the sheet collapses again
   * (`CanvasView.afterSheetToggle`). `quiet` is the width rule's own call, which re-lays the canvas
   * itself.
   */
  setRailOpen(open: boolean, quiet = false): void {
    const changed = this.railOpen !== open;
    this.railOpen = open;
    // A docked rail shown again, by any route, clears `dockedHidden`.
    if (open && this.railMode === 'docked') this.dockedHidden = false;
    this.rail.setOpen(open);
    if (!changed) return;
    // The open sheet is part of the saved view (`ViewState.sheetOpen`).
    this.saveSoon();
    // The ... menu's rail item says whether it is shown.
    if (this.chrome) renderChrome(this);
    // Only the visible tab is built: one that opens now is built for the first time.
    if (open && this.rail) renderRail(this);
    if (!quiet && this.railMode === 'sheet' && this.graph && this.viewMode === 'canvas') this.view.afterSheetToggle();
  }

  /**
   * The `?` shortcut sheet, a modal dialog (it keeps Tab inside itself). Closing gives
   * the focus back to whatever had it when the sheet opened, or to the active diagram surface.
   */
  toggleShortcuts(next?: boolean): void {
    const show = typeof next === 'boolean' ? next : !this.sheet.open;
    if (show) {
      closeComposer(this, false);
      this.search.hideResults();
      this.sheet.show();
      this.syncOverlayPhaseIndex();
      return;
    }
    if (this.viewMode === 'list') {
      this.sheet.hide(null);
      const doc = this.root.ownerDocument;
      const active = doc ? (doc.activeElement as HTMLElement | null) : null;
      if (!active || active === doc!.body || active === doc!.documentElement || this.sheet.root.contains(active)) {
        this.listView.focusActive();
      }
    } else {
      this.sheet.hide(this.view.canvasEl);
    }
    this.syncOverlayPhaseIndex();
  }

  /** Largest docked rail width allowed for the current panel width (280..560). */
  dockedWidthMax(): number {
    const panel = this.rootWidth();
    const room = this.railMode === 'docked' && panel - RAIL_MIN_CANVAS_W >= 280 ? panel - RAIL_MIN_CANVAS_W : 560;
    return Math.max(280, Math.min(560, Math.round(room)));
  }

  setRailWidth(width: number): void {
    // Docked, the rail never leaves the canvas under RAIL_MIN_CANVAS_W; it would turn into the
    // sheet under the pointer that is dragging it. A panel too narrow to dock the rail at all (the
    // sheet, or before the first width rule) does not clamp the width it will dock at.
    const max = this.dockedWidthMax();
    this.railWidth = Math.max(280, Math.min(max, Math.round(width)));
    // The sheet spans the panel; the width waits for the rail to dock again.
    if (this.railMode === 'docked') {
      this.rail.root.style.width = this.railWidth + 'px';
      this.rail.setDockedWidth(this.railWidth, max);
    }
  }

  /**
   * Fade the observed claims, or stop fading them. Fill and stroke only (node.css,
   * edge.css), so the faded text keeps its contrast. Per view; not saved.
   */
  setExceptions(next: boolean): void {
    this.exceptionsOn = next;
    if (next) this.view.canvasEl.setAttribute('data-exceptions', 'on');
    else this.view.canvasEl.removeAttribute('data-exceptions');
    renderChrome(this);
    renderListView(this);
    this.announce(next ? 'Observed claims faded; inferred and unresolved claims stand out.' : 'Observed claims shown normally.');
  }

  setFlow(next: boolean): void {
    this.flowOn = next;
    this.view.flow.setEnabled(next);
    this.view.flow.syncCanvas();
    renderChrome(this);
    this.saveSoon();
  }

  /* ── selection ─────────────────────────────────────────────────────── */

  select(sel: Sel, opts?: SelectOptions): void {
    this.dismissOverviewForDiagramAction();
    if (sel.kind !== 'edge') this.edgeAnchor = null;
    // A selection replaces the phase a move to a phase left the arrow keys on.
    this.view.clearArrowLane();
    this.selection = sel;
    // A selection shows its claim in the Selection tab, unless it was made from the
    // Findings list or the Outline on screen (a list the reader is walking keeps its place).
    this.railTab = opts && opts.tab ? opts.tab : this.selectionTab(opts && opts.fromList);
    let openedRail = false;
    if (sel.kind === 'issue') openedRail = this.showRailForFinding();
    if (opts && opts.showClaim) openedRail = this.showRailForClaim() || openedRail;
    this.view.applySelection(sel);
    renderRail(this);
    renderListView(this);
    if (this.viewMode === 'list') {
      if (opts && (opts.fromList || opts.reveal || opts.center || opts.revealList)) {
        this.listView.revealClaim(sel, { focus: !!(opts && opts.focusList) });
      }
    } else if (opts && opts.reveal && sel.kind === 'edge') this.view.revealEdge(sel.id);
    else if (opts && opts.center && opts.reveal) this.view.revealNode(sel.id, !!opts.pulse);
    else if (opts && opts.center) this.view.centerOnNode(sel.id, !!opts.pulse);
    else if (openedRail && sel.kind !== 'issue') this.view.keepInView({ kind: sel.kind, id: sel.id });
    this.announceSelection();
    // A selection the reader made while walking moves the walk there when it holds it.
    this.walk.followSelection(sel);
    // The far line and the caps belong to the walk's connection while it is selected.
    this.far.sync();
    if (opts && opts.open) {
      // Opening the walk's own claim (Enter, a double-click) opens its current quote.
      if (this.walk.active && this.walkOwns(sel)) this.walk.reopen(!!opts.focusEditor);
      else {
        const loc = this.locOf(sel);
        if (loc) this.openLocation(loc, !!opts.focusEditor);
      }
    }
    this.saveSoon();
  }

  /**
   * A click shows the claim, which lives in the rail. A docked rail the width rule closed opens
   * (true); one the reader closed stays closed (they have the hover card and `b`). A collapsed
   * bottom sheet opens on every such selection; Escape collapses it again.
   */
  private showRailForClaim(): boolean {
    if (this.viewMode === 'list' && this.railMode === 'sheet') return false;
    // A claim shown in the open rail means the reader is using it, so the width rule keeps it
    // open when the panel narrows into the bottom sheet (Enter opening the source beside it is
    // what narrows the panel).
    if (this.railOpen) {
      this.railChosen = true;
      return false;
    }
    if (this.railMode === 'docked' && this.railChosen) return false;
    this.railChosen = true;
    this.setRailOpen(true);
    return true;
  }

  /**
   * The tab a new selection shows. The Selection tab, unless the selection was made from
   * the Findings list or the Outline while that list is the tab on screen: then the list keeps its
   * place and marks the selection (a finding expands in the Findings list).
   */
  private selectionTab(fromList?: 'issues' | 'outline'): RailTab {
    return fromList && this.railTab === fromList && this.railShown() ? fromList : 'inspector';
  }

  clearSelection(): void {
    if (!this.selection) return;
    this.selection = null;
    this.view.applySelection(null);
    renderRail(this);
    renderListView(this);
    this.far.sync();
    this.saveSoon();
  }

  locOf(sel: Sel): Loc | null {
    if (!this.index) return null;
    if (sel.kind === 'node') {
      const node = this.index.nodeById.get(sel.id);
      return node && node.loc.file ? node.loc : null;
    }
    if (sel.kind === 'edge') {
      const edge = this.index.edgeById.get(sel.id);
      return edge && edge.loc.file ? edge.loc : null;
    }
    const issue = this.index.issueById.get(sel.id);
    return issue && issue.loc.file ? issue.loc : null;
  }

  /** The selected step, or the selected finding's first cited step; else null. */
  selectedNodeId(): string | null {
    const sel = this.selection;
    if (!sel || !this.index) return null;
    if (sel.kind === 'node') return sel.id;
    if (sel.kind !== 'issue') return null;
    const issue = this.index.issueById.get(sel.id);
    return issue && issue.nodeIds.length ? issue.nodeIds[0] : null;
  }

  private announceSelection(): void {
    const sel = this.selection;
    if (!sel || !this.index) return;
    // With VS Code's screen-reader optimisation on (the `vscode-using-screen-reader`
    // body class) the announcement leads with the claim: its title, its basis when it is not
    // observed, and the first sentence of what the author wrote.
    if (screenReaderActive()) {
      const text = selectionAnnouncement(this.index, sel);
      if (text) this.announce(text);
      return;
    }
    if (sel.kind === 'node') {
      const label = this.view.labelOf(sel.id);
      if (label) this.announce('Selected ' + label);
    } else if (sel.kind === 'issue') {
      const issue = this.index.issueById.get(sel.id);
      // The F label the badge and the list print first, the real id after.
      if (issue) this.announce('Finding ' + (issue.short ? issue.short + ' (' + issue.code + ')' : issue.code) + ', ' + issue.severity + ' severity: ' + issue.title);
    }
  }

  /* ── commands ──────────────────────────────────────────────────────── */

  /** Mutate the filter model, then repaint everything that depends on it. */
  applyFilters(mutate: () => void): void {
    mutate();
    renderChrome(this);
    if (this.index) {
      this.view.render();
      this.view.applySelection(this.selection);
    }
    renderRail(this);
    renderListView(this);
    this.saveSoon();
  }

  clearFilters(): void {
    this.search.clear();
    const doc = this.root.ownerDocument;
    if (!doc || doc.activeElement !== this.chrome.searchInput) this.chrome.setSearchOpen(false);
    this.applyFilters(() => this.filters.reset());
  }

  /** The Outline's lane rows are a jump target: land on the phase's first step. */
  selectLane(laneId: string): void {
    if (!this.index) return;
    const roots = this.index.roots(laneId);
    if (!roots.length) {
      this.announce('That phase has no steps.');
      return;
    }
    this.select({ kind: 'node', id: roots[0] }, { center: true, pulse: true, fromList: 'outline' });
  }

  /** True when the current selection maps to at least one step or connection on the canvas. */
  canZoomSelection(): boolean {
    const sel = this.selection;
    const index = this.index;
    if (!sel || !index) return false;
    if (sel.kind === 'node') return index.nodeById.has(sel.id);
    if (sel.kind === 'edge') return index.edgeById.has(sel.id);
    const issue = index.issueById.get(sel.id);
    if (!issue) return false;
    return issue.nodeIds.some((id) => index.nodeById.has(id)) || issue.edgeIds.some((id) => index.edgeById.has(id));
  }

  zoomToSelection(): void {
    const sel = this.selection;
    if (!sel || !this.canZoomSelection()) return;
    if (this.viewMode === 'list') this.setViewMode('canvas', { focus: true });
    if (this.expandSelectionAncestors(sel)) {
      syncCollapsed(this);
      renderRail(this);
      this.saveSoon();
    }
    this.dismissOverviewForDiagramAction();
    if (sel.kind === 'node') {
      this.view.zoomToNode(sel.id);
    } else if (sel.kind === 'edge') {
      this.view.frameEdge(sel.id);
    } else {
      const issue = this.index ? this.index.issueById.get(sel.id) : undefined;
      if (issue && issue.nodeIds.length === 1 && issue.edgeIds.length === 0) {
        this.view.zoomToNode(issue.nodeIds[0]);
      } else {
        this.view.frameIssue(sel.id);
      }
    }
  }

  announce(text: string): void {
    this.liveEl.textContent = text;
  }

  /**
   * A search result was chosen. It shows the claim, as a canvas click does: the Selection tab, and
   * a collapsed bottom sheet opens (a finding opens the rail anyway).
   */
  activateHit(hit: SearchHit): void {
    if (hit.kind === 'node') this.focusNode(hit.id, { center: true, pulse: true, showClaim: true });
    else this.focusIssue(hit.id);
  }

  onKeyDown(ev: KeyboardEvent): void {
    onCanvasKey(this, ev);
  }

  private onMessage(msg: HostToUi): void {
    onHostMessage(this, msg);
  }

  /* ── public API ────────────────────────────────────────────────────── */

  focusNode(id: string, opts?: { center?: boolean; pulse?: boolean; showClaim?: boolean }): void {
    if (!this.index) return;
    if (!this.index.nodeById.has(id)) {
      this.view.toast('Node not found in this graph');
      return;
    }
    this.view.expandAncestors(id);
    this.select(
      { kind: 'node', id },
      { center: opts ? opts.center !== false : true, pulse: opts ? !!opts.pulse : false, showClaim: !!(opts && opts.showClaim) },
    );
  }

  /** Clear transient gesture and menu state when the displayed document changes. */
  resetTransientUi(): void {
    this.doubleClick.dispose();
    this.doubleClick = new DoubleClickOpener(this.root);
    if (this.chrome && this.chrome.more.open) this.chrome.more.setOpen(false);
  }

  /** Expand any collapsed ancestor groups containing an edge's endpoints. Returns true when any group expanded. */
  expandEdgeAncestors(edgeId: string): boolean {
    const edge = this.index ? this.index.edgeById.get(edgeId) : undefined;
    if (!edge) return false;
    const srcChanged = this.view.expandAncestors(edge.source);
    const dstChanged = this.view.expandAncestors(edge.target);
    return srcChanged || dstChanged;
  }

  /** Select a finding and frame what it cites. `fromList`: chosen in the Findings list, or walked with `n` / `p`. */
  focusIssue(id: string, opts?: { fromList?: 'issues' }): void {
    if (!this.index) return;
    const issue = this.index.issueById.get(id);
    if (!issue) return;
    const doc = this.root.ownerDocument;
    const active = doc ? (doc.activeElement as HTMLElement | null) : null;
    const inListView = this.viewMode === 'list' && !!active && !!this.listView && this.listView.root.contains(active);
    for (const nodeId of issue.nodeIds) this.view.expandAncestors(nodeId);
    for (const edgeId of issue.edgeIds) this.expandEdgeAncestors(edgeId);
    this.select({ kind: 'issue', id }, { fromList: opts && opts.fromList, revealList: true, focusList: inListView });
    if (this.viewMode === 'list') return;
    // The canvas frames EVERY step the finding cites (and the ends of the connections it
    // cites), below the detail threshold at a zoom up to READABLE_ZOOM.
    this.view.frameIssue(id);
  }

  /** Enter (or a double-click) on a finding row selects it and opens its first cited range. */
  openIssue(id: string, focusEditor = false): void {
    this.focusIssue(id, { fromList: 'issues' });
    if (!this.selection || this.selection.kind !== 'issue' || this.selection.id !== id) return;
    // The walk's own claim opens as the walk's current quote.
    if (this.walk.active && this.walkOwns(this.selection)) {
      this.walk.reopen(focusEditor);
      return;
    }
    const loc = this.locOf({ kind: 'issue', id });
    if (loc) this.openLocation(loc, focusEditor);
  }

  setFilters(f: Partial<Filters>): void {
    this.applyFilters(() => {
      this.filters.patch(f);
      if ('query' in f && f.query !== undefined && this.chrome) {
        this.chrome.setQueryText(this.filters.value.query);
      }
    });
  }

  setTheme(kind: ThemeKind): void {
    this.themes.apply(kind);
  }

  getState(): ViewState {
    return snapshotState(this);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.saveSoon.cancel();
    if (this.releaseRevealFocus) this.releaseRevealFocus();
    this.walk.destroy();
    this.pending.clear();
    for (const dispose of this.disposers) {
      try {
        dispose();
      } catch (_e) {
        /* a host may already have torn the listener down */
      }
    }
    this.disposers = [];
    this.themes.destroy();
    this.search.destroy();
    this.chrome.destroy();
    this.rail.destroy();
    this.walkBar.destroy();
    this.listView.destroy();
    this.view.destroy();
    this.releasePage();
    clear(this.root);
    this.root.classList.remove('mlv-root');
  }
}
