/**
 * The List view: a split-pane-first, zero-horizontal-pan reading view of the
 * workflow's claims, grouped by phase in drawn order (`claimOrder`).
 *
 * Every element is built with document.createElement / createElementNS and
 * textContent (never markup strings). The top bar is one ARIA toolbar tab stop
 * (`RovingGroup`), and the claim rows share one roving tabindex so the reader
 * moves through claims with arrows, opens cited code with Enter / Alt+Enter,
 * expands inline quotes and connections with Space or clicks, and jumps to the
 * canvas view on demand.
 */

import { add, button, clear, el, fileLine, iconButton, locSpan, on } from '../dom.js';
import { allElsewhere, STALE_TEXT } from '../freshness.js';
import { kindIcon, nodeGlyphKind, uiIcon } from '../icons.js';
import { countsTotal, highestSeverity, severityGlyph, SEVERITY_WORD } from '../markers.js';
import { authoredCell, locSpoken, locTitle } from '../notebook.js';
import { basisSpoken, edgeKindText } from '../render/edges.js';
import {
  basisTag,
  detailSpoken,
  phaseFindingsSpoken,
  phaseFindingsText,
  stepsText,
} from '../render/nodes.js';
import { stampPhase } from '../render/phase.js';
import {
  changeOf,
  changeSentence,
  changeSpoken,
  changeTagText,
} from '../revisiondiff.js';
import { locationHit, parseLocationQuery, pathMatches } from '../searchloc.js';
import type { ParsedLocation } from '../searchloc.js';
import {
  changedOffered,
  claimBasis,
  claimLocs,
  claimOrder,
  FILTER_LABEL,
  filterCountText,
  filterCounts,
  inFilter,
  offeredFilters,
  sameClaim,
  WALK_FILTERS,
  walkQuoteText,
} from '../walk.js';
import { issueStaleReasons, staleChipText, suggestionBlock, wireOpenControl } from './issuelist.js';
import { RovingGroup } from './roving.js';
import { basisSentence, EVIDENCE_CAPTION } from './selection.js';
import type { WalkMark } from './selection.js';
import type { GraphIndex } from '../layout/model.js';
import type { ItemChange, RevisionDiff } from '../revisiondiff.js';
import type { Claim, WalkFilter } from '../walk.js';
import type {
  Issue,
  Loc,
  MLEdge,
  MLGraph,
  MLNode,
  RelatedLoc,
  Sel,
  Severity,
  StaleReason,
  WorkflowDocument,
} from '../types.js';

export type ListViewMode = 'canvas' | 'list';

export interface ListViewCallbacks {
  onSelect(sel: Sel, ev?: MouseEvent): void;
  onJumpToClaim(sel: Sel): void;
  onOpen(loc: Loc | RelatedLoc, focusEditor: boolean, sel: Sel): void;
  onOpenClaim(sel: Sel, focusEditor: boolean): void;
  onShowOnCanvas(sel: Sel): void;
  onToggleGroup(nodeId: string): void;
  onChallenge(): void;
  onRefine(): void;
  onClearFilters(): void;
  onSwitchToCanvas(): void;
  /** Delegate viewer-wide keyboard shortcuts (v, r, j, k, [, ], u, n, p, 1-3, b, t, /, Mod+F, ?, Escape) to App. */
  onViewerKey(ev: KeyboardEvent): void;
}

export interface ListViewState {
  index: GraphIndex | null;
  document: WorkflowDocument | null;
  selection: Sel | null;
  collapsed: Set<string>;
  keep(issue: Issue): boolean;
  query: string;
  staleReason(file: string): StaleReason | undefined;
  staleReasons: readonly StaleReason[];
  changes: RevisionDiff | null;
  walk: WalkMark | null;
  walkClaim: Sel | null;
  walking: boolean;
  exceptionsOn: boolean;
}

/** Phase section id for workflow-level findings that cite no step. */
const WORKFLOW_FINDINGS_PHASE = '__workflow_findings__';

/** Maximum visual indentation depth for nested groups in the list view. */
const MAX_INDENT_DEPTH = 6;

/** Cached drawn-hierarchy metadata for one GraphIndex. */
interface HierarchyCache {
  index: GraphIndex;
  order: Claim[];
  laneIds: Set<string>;
  depthOf: Map<string, number>;
  rankOf: Map<string, number>;
  issueHome: Map<string, string | null>;
}

interface QueryContext {
  raw: string;
  lower: string;
  parsedLoc: ParsedLocation | null;
  locFallbackNodeId: string | null;
}

type ListFocusRestore =
  | { kind: 'rowmain'; claimKey: string }
  | { kind: 'rowaction'; claimKey: string; action: 'loc' | 'tocanvas' | 'disclosure' }
  | {
      kind: 'detail';
      claimKey: string;
      control: 'qopen' | 'flowlink' | 'challenge' | 'refine';
      evidenceId?: string;
      jumpKey?: string;
      index: number;
    }
  | { kind: 'phasehead'; phaseId: string; isWorkflow: boolean }
  | { kind: 'clearbtn' }
  | { kind: 'list-other' };

/** Stable key matching `data-claim-key` on rows and items. */
function claimKey(sel: Sel): string {
  return sel.kind + ':' + sel.id;
}

function parseClaimRow(row: HTMLElement): Sel | null {
  const kind = row.getAttribute('data-claim-kind');
  const id = row.getAttribute('data-claim-id');
  if (!id || (kind !== 'node' && kind !== 'edge' && kind !== 'issue')) return null;
  return { kind, id };
}

function safeFocus(target: HTMLElement | null | undefined, preventScroll = false): void {
  if (!target) return;
  try {
    if (preventScroll) target.focus({ preventScroll: true });
    else target.focus();
  } catch (_e) {
    try {
      target.focus();
    } catch (_e2) {
      /* detached node cannot take focus */
    }
  }
}

function safeScrollIntoView(
  target: HTMLElement | null | undefined,
  block: ScrollLogicalPosition = 'nearest',
): void {
  if (!target || typeof target.scrollIntoView !== 'function') return;
  try {
    target.scrollIntoView({ block });
  } catch (_e) {
    /* non-standard host or detached element */
  }
}

function filterTitle(filter: WalkFilter, n: number): string {
  const count = n + (n === 1 ? ' claim' : ' claims');
  if (filter === 'notObserved') return 'Show the ' + count + ' marked inferred or unresolved';
  if (filter === 'findings') return 'Show the ' + count + ' that are findings';
  if (filter === 'revision') return 'Show the ' + count + ' added or changed in this revision';
  if (filter === 'changed') return 'Show the ' + count + ' whose quotes cite a changed or missing file';
  return 'Show all ' + count + ': every step, connection, and finding';
}

/** Build drawn-order ranks, depths, and finding homes iteratively (safe for deep chains). */
function buildHierarchy(index: GraphIndex): HierarchyCache {
  const depthOf = new Map<string, number>();
  const rankOf = new Map<string, number>();
  let nextRank = 0;

  const visitRoot = (rootId: string): void => {
    const stack: Array<{ id: string; depth: number }> = [{ id: rootId, depth: 0 }];
    while (stack.length > 0) {
      const frame = stack.pop()!;
      if (rankOf.has(frame.id) || !index.nodeById.has(frame.id)) continue;
      rankOf.set(frame.id, nextRank++);
      depthOf.set(frame.id, frame.depth);
      const kids = index.laneChildren(frame.id);
      for (let i = kids.length - 1; i >= 0; i--) {
        stack.push({ id: kids[i], depth: frame.depth + 1 });
      }
    }
  };

  for (const lane of index.lanes) {
    for (const rootId of index.roots(lane.id)) visitRoot(rootId);
  }
  for (const node of index.graph.nodes || []) visitRoot(node.id);

  const issueHome = new Map<string, string | null>();
  for (const issue of index.graph.issues || []) {
    let home: string | null = null;
    let best = Infinity;
    for (const nid of issue.nodeIds || []) {
      const at = rankOf.get(nid);
      if (at !== undefined && at < best) {
        best = at;
        home = nid;
      }
    }
    issueHome.set(issue.id, home);
  }

  const laneIds = new Set<string>(index.lanes.map((lane) => lane.id));
  return { index, order: claimOrder(index), laneIds, depthOf, rankOf, issueHome };
}

/** Iteratively collect nodes hidden inside a collapsed group. */
function computeHiddenNodes(index: GraphIndex, collapsed: Set<string>): Set<string> {
  const hidden = new Set<string>();
  if (collapsed.size === 0) return hidden;

  const seen = new Set<string>();
  const walkFrom = (rootId: string): void => {
    const stack: Array<{ id: string; hiddenByAncestor: boolean }> = [{ id: rootId, hiddenByAncestor: false }];
    while (stack.length > 0) {
      const frame = stack.pop()!;
      if (seen.has(frame.id) || !index.nodeById.has(frame.id)) continue;
      seen.add(frame.id);
      if (frame.hiddenByAncestor) hidden.add(frame.id);
      const kids = index.laneChildren(frame.id);
      if (!kids.length) continue;
      const childHidden = frame.hiddenByAncestor || collapsed.has(frame.id);
      for (let i = kids.length - 1; i >= 0; i--) {
        stack.push({ id: kids[i], hiddenByAncestor: childHidden });
      }
    }
  };

  for (const lane of index.lanes) {
    for (const rootId of index.roots(lane.id)) walkFrom(rootId);
  }
  for (const node of index.graph.nodes || []) walkFrom(node.id);
  return hidden;
}

function buildQueryContext(index: GraphIndex, rawQuery: string): QueryContext {
  const raw = (rawQuery || '').trim();
  const lower = raw.toLowerCase();
  const parsedLoc = raw ? parseLocationQuery(raw) : null;
  const locFallbackNodeId =
    parsedLoc && parsedLoc.line !== null ? (locationHit(index, parsedLoc)?.node.id ?? null) : null;
  return { raw, lower, parsedLoc, locFallbackNodeId };
}

function locContainsParsed(loc: Loc | RelatedLoc | undefined, parsed: ParsedLocation): boolean {
  if (!loc || !loc.file || parsed.line === null) return false;
  if (!pathMatches(loc.file.toLowerCase(), parsed.path.toLowerCase())) return false;
  const end = Math.max(loc.line, loc.endLine || loc.line);
  return parsed.line >= loc.line && parsed.line <= end;
}

/** Case-insensitive substring and `path:line` query match across a claim's fields and cited quotes. */
function matchesQuery(index: GraphIndex, claim: Claim, qc: QueryContext): boolean {
  const q = qc.lower;
  if (!q) return true;
  const hit = (value: string | undefined): boolean => !!value && value.toLowerCase().indexOf(q) >= 0;
  const parsed = qc.parsedLoc;
  if (claim.kind === 'node') {
    const node = index.nodeById.get(claim.id);
    if (!node) return false;
    if (
      hit(node.id) ||
      hit(node.label) ||
      hit(node.qualname) ||
      hit(node.detail) ||
      hit(node.sublabel) ||
      hit(node.kind) ||
      hit(node.phaseLabel) ||
      hit(node.loc.file)
    ) {
      return true;
    }
    for (const loc of node.evidenceLocs || []) {
      if (hit(loc.file) || hit(loc.snippet)) return true;
    }
    if (parsed && parsed.line !== null) {
      if (qc.locFallbackNodeId === node.id || locContainsParsed(node.loc, parsed)) return true;
      for (const loc of node.evidenceLocs || []) {
        if (locContainsParsed(loc, parsed)) return true;
      }
    }
    return false;
  }
  if (claim.kind === 'edge') {
    const edge = index.edgeById.get(claim.id);
    if (!edge) return false;
    const src = index.nodeById.get(edge.source);
    const dst = index.nodeById.get(edge.target);
    if (
      hit(edge.id) ||
      hit(edge.label) ||
      hit(edge.kind) ||
      hit(edge.authoredKind) ||
      hit(edge.source) ||
      hit(edge.target) ||
      hit(src?.label) ||
      hit(dst?.label) ||
      hit(edge.loc.file)
    ) {
      return true;
    }
    for (const loc of edge.evidenceLocs || []) {
      if (hit(loc.file) || hit(loc.snippet)) return true;
    }
    if (parsed && parsed.line !== null) {
      if (locContainsParsed(edge.loc, parsed)) return true;
      for (const loc of edge.evidenceLocs || []) {
        if (locContainsParsed(loc, parsed)) return true;
      }
    }
    return false;
  }
  const issue = index.issueById.get(claim.id);
  if (!issue) return false;
  if (
    hit(issue.id) ||
    hit(issue.code) ||
    hit(issue.short) ||
    hit(issue.title) ||
    hit(issue.message) ||
    hit(issue.fixHint) ||
    hit(issue.stage) ||
    hit(issue.loc.file)
  ) {
    return true;
  }
  for (const loc of issue.relatedLocs || []) {
    if (hit(loc.file) || hit(loc.snippet) || hit(loc.role) || hit(loc.message)) return true;
  }
  if (parsed && parsed.line !== null) {
    if (locContainsParsed(issue.loc, parsed)) return true;
    for (const loc of issue.relatedLocs || []) {
      if (locContainsParsed(loc, parsed)) return true;
    }
  }
  return false;
}

function severitySignature(keep: (issue: Issue) => boolean): string {
  return (['high', 'medium', 'low'] as const)
    .map((severity) => (keep({ severity } as Issue) ? '1' : '0'))
    .join('');
}

function locsStaleReasons(
  locs: readonly Pick<Loc, 'file'>[] | undefined,
  fallbackLoc: Pick<Loc, 'file'> | undefined,
  staleReason: (file: string) => StaleReason | undefined,
): StaleReason[] {
  const out: StaleReason[] = [];
  const check = (loc: Pick<Loc, 'file'> | undefined): void => {
    if (!loc || !loc.file) return;
    const reason = staleReason(loc.file);
    if (reason && out.indexOf(reason) < 0) out.push(reason);
  };
  if (locs && locs.length) {
    for (const loc of locs) check(loc);
  } else {
    check(fallbackLoc);
  }
  return out;
}

function claimStaleReasons(
  index: GraphIndex,
  sel: Sel,
  staleReason: (file: string) => StaleReason | undefined,
): StaleReason[] {
  if (sel.kind === 'node') {
    const node = index.nodeById.get(sel.id);
    return node ? locsStaleReasons(node.evidenceLocs, node.loc, staleReason) : [];
  }
  if (sel.kind === 'edge') {
    const edge = index.edgeById.get(sel.id);
    return edge ? locsStaleReasons(edge.evidenceLocs, edge.loc, staleReason) : [];
  }
  const issue = index.issueById.get(sel.id);
  return issue ? issueStaleReasons(issue, staleReason) : [];
}

function primaryLocFor(index: GraphIndex, sel: Sel): Loc | RelatedLoc | null {
  if (sel.kind === 'node') {
    const node = index.nodeById.get(sel.id);
    if (!node) return null;
    if (node.evidenceLocs && node.evidenceLocs.length && node.evidenceLocs[0].file) return node.evidenceLocs[0];
    return node.loc.file ? node.loc : null;
  }
  if (sel.kind === 'edge') {
    const edge = index.edgeById.get(sel.id);
    if (!edge) return null;
    if (edge.evidenceLocs && edge.evidenceLocs.length && edge.evidenceLocs[0].file) return edge.evidenceLocs[0];
    return edge.loc.file ? edge.loc : null;
  }
  const issue = index.issueById.get(sel.id);
  if (!issue) return null;
  if (issue.loc.file) return issue.loc;
  if (issue.relatedLocs && issue.relatedLocs.length && issue.relatedLocs[0].file) return issue.relatedLocs[0];
  return null;
}

function quotesFor(index: GraphIndex, sel: Sel): (Loc | RelatedLoc)[] {
  const locs = claimLocs(index, sel);
  if (locs.length) return locs;
  if (sel.kind === 'issue') {
    const issue = index.issueById.get(sel.id);
    if (issue && issue.loc.file) return [issue.loc];
  }
  return [];
}

/** Short label for the inline stale tag: changed / missing / moved. */
function staleTagLabel(reasons: StaleReason[]): string {
  if (allElsewhere(reasons)) return 'moved';
  if (reasons.every((r) => r === 'changed')) return 'changed';
  if (reasons.indexOf('changed') < 0) return 'missing';
  return 'changed';
}

function buildStaleTag(reasons: StaleReason[]): HTMLElement | null {
  if (!reasons.length) return null;
  const tag = el('span', 'mlv-listview__tag mlv-listview__tag--stale');
  tag.setAttribute('data-stale', reasons.join(' '));
  tag.setAttribute('aria-hidden', 'true');
  tag.title = allElsewhere(reasons)
    ? 'Cites a file in another folder; jumps are blocked.'
    : 'This claim ' + staleChipText(reasons) + ' since publishing; jumps are blocked.';
  tag.appendChild(uiIcon('warning', 11));
  add(tag, el('span', '', staleTagLabel(reasons)));
  return tag;
}

function buildRevTag(change: ItemChange, since: string): HTMLElement {
  const tag = el('span', 'mlv-rev-tag mlv-rev-tag--row', changeTagText(change));
  tag.setAttribute('data-change', change.status);
  tag.setAttribute('aria-hidden', 'true');
  tag.title = changeSentence(change, since);
  return tag;
}

function buildFindingBadges(issues: Issue[], index: GraphIndex): HTMLElement | null {
  if (!issues.length) return null;
  const counts = index.countsFor(issues);
  const top = highestSeverity(counts);
  if (!top) return null;
  const labels = issues.map((item) => item.short || item.id);
  const shown = labels.slice(0, 3).join(' ');
  const rest = labels.length - 3;
  const text = rest > 0 ? shown + ' +' + rest : shown;
  const tag = el('span', 'mlv-listview__tag mlv-listview__tag--finding');
  tag.setAttribute('data-sev', top);
  tag.setAttribute('aria-hidden', 'true');
  tag.title = issues.length + (issues.length === 1 ? ' finding' : ' findings') + ' (' + labels.join(', ') + '), highest severity ' + SEVERITY_WORD[top];
  tag.appendChild(severityGlyph(top, 12, ''));
  add(tag, el('span', 'mlv-listview__fids', text));
  return tag;
}

function rangeTail(loc: Loc | RelatedLoc): string {
  const authored = authoredCell(loc);
  const cell = authored ? ' › cell ' + authored.cell : '';
  const end = loc.endLine && loc.endLine > loc.line ? loc.endLine : loc.line;
  return cell + (end > loc.line ? ', lines ' + loc.line + '–' + end : ', line ' + loc.line);
}

function phaseCountLabel(claims: readonly Claim[]): string {
  const n = claims.length;
  if (n === 0) return '0 claims';
  let allNodes = true;
  let allEdges = true;
  let allIssues = true;
  for (const c of claims) {
    if (c.kind !== 'node') allNodes = false;
    if (c.kind !== 'edge') allEdges = false;
    if (c.kind !== 'issue') allIssues = false;
  }
  if (allNodes) return stepsText(n);
  if (allIssues) return n + (n === 1 ? ' finding' : ' findings');
  if (allEdges) return n + (n === 1 ? ' connection' : ' connections');
  return n + (n === 1 ? ' claim' : ' claims');
}

function phaseOfClaim(cache: HierarchyCache, sel: Sel): string | null {
  const { index, issueHome, laneIds } = cache;
  if (sel.kind === 'node') {
    const stage = index.nodeById.get(sel.id)?.stage;
    return stage && laneIds.has(stage) ? stage : null;
  }
  if (sel.kind === 'edge') {
    const edge = index.edgeById.get(sel.id);
    const src = edge ? index.nodeById.get(edge.source) : undefined;
    return src && src.stage && laneIds.has(src.stage) ? src.stage : null;
  }
  const home = issueHome.get(sel.id);
  const homeNode = home ? index.nodeById.get(home) : undefined;
  return homeNode && homeNode.stage && laneIds.has(homeNode.stage) ? homeNode.stage : null;
}

export class ListView {
  readonly root: HTMLElement;
  private cb: ListViewCallbacks;
  private bar: HTMLElement;
  private barRoving: RovingGroup;
  private filtersGroup: HTMLElement;
  private filterButtons = new Map<WalkFilter, HTMLButtonElement>();
  private quotesBtn: HTMLButtonElement;
  private expandBtn: HTMLButtonElement;
  private canvasBtn: HTMLButtonElement;
  private body: HTMLElement;
  private list: HTMLElement;
  private disposers: (() => void)[] = [];

  private state: ListViewState | null = null;
  private lastGraph: MLGraph | null = null;
  private lastRevisionId: string | null = null;
  private hierarchy: HierarchyCache | null = null;

  private activeFilter: WalkFilter = 'all';
  private showQuotes = false;
  private collapsedPhases = new Set<string>();
  private workflowFindingsCollapsed = false;
  private expandedClaims = new Set<string>();
  private collapsedSelectedKey: string | null = null;
  private visiblePhaseIds: string[] = [];
  private hasWorkflowSection = false;
  private activeClaimKey: string | null = null;
  private revealedClaim: Sel | null = null;
  private lastQuery = '';
  private lastSeveritySig = '111';
  private renderSeq = 0;

  constructor(cb: ListViewCallbacks) {
    this.cb = cb;

    this.root = el('div', 'mlv-listview');
    this.root.hidden = true;
    this.root.setAttribute('role', 'region');
    this.root.setAttribute('aria-label', 'Workflow list view');

    this.bar = add(this.root, el('div', 'mlv-listview__bar'));
    this.bar.setAttribute('role', 'toolbar');
    this.bar.setAttribute('aria-label', 'List view controls');

    this.filtersGroup = add(this.bar, el('div', 'mlv-listview__filters'));
    this.filtersGroup.setAttribute('role', 'group');
    this.filtersGroup.setAttribute('aria-label', 'Filter list claims');
    for (const filter of WALK_FILTERS) {
      const btn = button('mlv-btn mlv-listview__filter', '');
      btn.setAttribute('data-list-filter', filter);
      btn.setAttribute('aria-pressed', filter === this.activeFilter ? 'true' : 'false');
      add(btn, el('span', 'mlv-listview__flabel', FILTER_LABEL[filter]));
      add(btn, el('span', 'mlv-listview__fcount', '0'));
      this.disposers.push(
        on(btn, 'click', () => {
          if (this.activeFilter === filter) return;
          this.activeFilter = filter;
          this.revealedClaim = null;
          this.render();
        }),
      );
      this.filterButtons.set(filter, btn);
      this.filtersGroup.appendChild(btn);
    }

    const actionsGroup = add(this.bar, el('div', 'mlv-listview__actions'));
    this.quotesBtn = button(
      'mlv-btn mlv-listview__quotesbtn',
      'Quotes',
      'Show or hide cited code quotes inline under each claim',
    );
    this.quotesBtn.setAttribute('aria-pressed', 'false');
    this.quotesBtn.setAttribute('aria-label', 'Quotes');
    this.disposers.push(
      on(this.quotesBtn, 'click', () => {
        this.showQuotes = !this.showQuotes;
        this.quotesBtn.setAttribute('aria-pressed', this.showQuotes ? 'true' : 'false');
        this.render();
      }),
    );
    actionsGroup.appendChild(this.quotesBtn);

    this.expandBtn = button('mlv-btn mlv-listview__expandbtn', 'Collapse phases', 'Collapse all phases');
    this.disposers.push(
      on(this.expandBtn, 'click', () => {
        this.toggleAllPhases();
      }),
    );
    actionsGroup.appendChild(this.expandBtn);

    this.canvasBtn = button('mlv-btn mlv-listview__canvasbtn', '', 'Switch to the canvas view (V)');
    this.canvasBtn.setAttribute('aria-label', 'Switch to canvas view');
    this.canvasBtn.title = 'Switch to the canvas view (V)';
    this.canvasBtn.appendChild(uiIcon('phases', 14));
    add(this.canvasBtn, el('span', '', 'Canvas'));
    this.disposers.push(
      on(this.canvasBtn, 'click', () => {
        this.cb.onSwitchToCanvas();
      }),
    );
    actionsGroup.appendChild(this.canvasBtn);

    this.barRoving = new RovingGroup(this.bar);
    this.disposers.push(on(this.bar, 'keydown', (ev: KeyboardEvent) => this.onBarKeydown(ev)));

    this.body = add(this.root, el('div', 'mlv-listview__body'));
    this.list = add(this.body, el('div', 'mlv-listview__list'));
    this.disposers.push(on(this.list, 'keydown', (ev: KeyboardEvent) => this.onListKeydown(ev)));
    this.disposers.push(
      on(this.list, 'focusin', (ev: FocusEvent) => {
        const target = ev.target as HTMLElement | null;
        if (!target || typeof target.closest !== 'function') return;
        const row = target.closest('.mlv-listview__row') as HTMLElement | null;
        if (row && this.list.contains(row)) {
          const rowMain = row.querySelector('.mlv-listview__rowmain') as HTMLElement | null;
          const key = rowMain ? rowMain.getAttribute('data-claim-key') : null;
          if (rowMain && key) this.setRovingRow(rowMain, key);
        }
      }),
    );
  }

  update(state: ListViewState): void {
    const prevSelection = this.state ? this.state.selection : null;
    const nextGraph = state.index ? state.index.graph : null;
    const nextRev = state.document && state.document.revision ? state.document.revision.id : null;
    const nextQuery = (state.query || '').trim().toLowerCase();
    const nextSeveritySig = severitySignature(state.keep);
    if (nextGraph !== this.lastGraph || nextRev !== this.lastRevisionId) {
      this.lastGraph = nextGraph;
      this.lastRevisionId = nextRev;
      this.collapsedPhases.clear();
      this.workflowFindingsCollapsed = false;
      this.expandedClaims.clear();
      this.collapsedSelectedKey = null;
      this.activeFilter = 'all';
      this.activeClaimKey = null;
      this.revealedClaim = null;
      this.lastQuery = nextQuery;
      this.lastSeveritySig = nextSeveritySig;
    } else {
      if (!sameClaim(prevSelection, state.selection)) {
        this.collapsedSelectedKey = null;
      }
      if (nextQuery !== this.lastQuery || nextSeveritySig !== this.lastSeveritySig) {
        this.lastQuery = nextQuery;
        this.lastSeveritySig = nextSeveritySig;
        this.revealedClaim = null;
      }
    }
    this.state = state;
    if (!state.index) {
      this.hierarchy = null;
    } else if (!this.hierarchy || this.hierarchy.index !== state.index) {
      this.hierarchy = buildHierarchy(state.index);
    }
    if (this.revealedClaim && !sameClaim(state.selection, this.revealedClaim)) {
      this.revealedClaim = null;
    }
    if (state.exceptionsOn) this.root.setAttribute('data-exceptions', 'on');
    else this.root.removeAttribute('data-exceptions');
    this.render();
  }

  ensureExpanded(sel: Sel): void {
    const key = claimKey(sel);
    if (this.collapsedSelectedKey !== key) return;
    this.collapsedSelectedKey = null;
    if (this.state) this.render();
  }

  private effectiveFilter(s: ListViewState): WalkFilter {
    return s.walking ? 'all' : this.activeFilter;
  }

  revealClaim(sel: Sel, opts?: { focus?: boolean }): void {
    const s = this.state;
    const cache = this.hierarchy;
    if (!s || !s.index || !cache) return;
    const index = s.index;
    const key = claimKey(sel);

    let needsRender = false;
    const phaseId = phaseOfClaim(cache, sel);
    if (phaseId === null) {
      if (this.workflowFindingsCollapsed) {
        this.workflowFindingsCollapsed = false;
        needsRender = true;
      }
    } else if (this.collapsedPhases.has(phaseId)) {
      this.collapsedPhases.delete(phaseId);
      needsRender = true;
    }

    const isStale = (file: string): boolean => !!s.staleReason(file);
    const isRevised = (claim: Claim): boolean => !!changeOf(s.changes, claim.kind, claim.id);
    const effectiveFilter = this.effectiveFilter(s);
    if (effectiveFilter !== 'all' && !inFilter(effectiveFilter, index, sel, isStale, isRevised)) {
      this.activeFilter = 'all';
      needsRender = true;
    }

    const qc = buildQueryContext(index, s.query);
    const excludedBySeverity =
      sel.kind === 'issue' &&
      (() => {
        const issue = index.issueById.get(sel.id);
        return !!issue && !s.keep(issue);
      })();
    const excludedByQuery = !!qc.lower && !matchesQuery(index, sel, qc);
    this.revealedClaim = excludedBySeverity || excludedByQuery ? sel : null;

    if (this.collapsedSelectedKey === key) {
      this.collapsedSelectedKey = null;
      needsRender = true;
    }

    if (!sameClaim(s.selection, sel) && !this.expandedClaims.has(key)) {
      this.expandedClaims.add(key);
      needsRender = true;
    }

    if (needsRender || !this.findRowMainByKey(key)) this.render();

    let targetRow = this.findRowMainByKey(key);
    let targetKey = key;
    if (!targetRow) {
      const repId =
        sel.kind === 'node'
          ? index.visibleRepresentative(sel.id, s.collapsed)
          : sel.kind === 'edge'
            ? (() => {
                const edge = index.edgeById.get(sel.id);
                return edge ? index.visibleRepresentative(edge.source, s.collapsed) : null;
              })()
            : (() => {
                const home = cache.issueHome.get(sel.id);
                return home ? index.visibleRepresentative(home, s.collapsed) : null;
              })();
      if (repId) {
        const repKey = claimKey({ kind: 'node', id: repId });
        const repRow = this.findRowMainByKey(repKey);
        if (repRow) {
          targetRow = repRow;
          targetKey = repKey;
        }
      }
    }
    if (!targetRow) {
      if (opts && opts.focus) this.focusActive();
      else this.barRoving.sync();
      return;
    }
    this.setRovingRow(targetRow, targetKey);
    safeScrollIntoView(targetRow, 'center');
    if (opts && opts.focus) safeFocus(targetRow, false);
    this.barRoving.sync();
  }

  focusActive(): void {
    this.barRoving.sync();
    const rows = this.getVisibleRows();
    if (rows.length > 0) {
      let target = rows.find((r) => r.tabIndex === 0) || null;
      if (!target && this.state && this.state.selection) {
        target = this.findRowMainByKey(claimKey(this.state.selection));
      }
      if (!target) target = rows[0];
      const key = target.getAttribute('data-claim-key');
      if (key) this.setRovingRow(target, key);
      safeFocus(target, false);
      return;
    }
    const firstHead = this.list.querySelector('.mlv-listview__phasehead') as HTMLElement | null;
    if (firstHead) {
      safeFocus(firstHead, false);
      return;
    }
    const barButtons = this.visibleBarButtons();
    const activeBar = barButtons.find((b) => b.tabIndex === 0) || barButtons[0] || null;
    safeFocus(activeBar, false);
  }

  private visibleBarButtons(): HTMLButtonElement[] {
    return Array.from(this.bar.querySelectorAll<HTMLButtonElement>('button')).filter(
      (b) => !b.hidden && !b.disabled && !b.closest('[hidden]'),
    );
  }

  private restoreBarFocusIfLost(focusedBarBtn: HTMLButtonElement | null): void {
    if (!focusedBarBtn) return;
    if (!focusedBarBtn.hidden && !focusedBarBtn.disabled && !focusedBarBtn.closest('[hidden]')) return;
    const barButtons = this.visibleBarButtons();
    const next = barButtons.find((b) => b.tabIndex === 0) || barButtons[0] || null;
    safeFocus(next, true);
  }

  private captureListFocus(activeEl: HTMLElement | null): ListFocusRestore | null {
    if (!activeEl || !this.list.contains(activeEl)) return null;
    if (activeEl.classList.contains('mlv-listview__rowmain')) {
      const key = activeEl.getAttribute('data-claim-key');
      return key ? { kind: 'rowmain', claimKey: key } : { kind: 'list-other' };
    }
    if (activeEl.classList.contains('mlv-listview__phasehead')) {
      const sec = activeEl.closest('.mlv-listview__phase') as HTMLElement | null;
      const phaseId = sec ? sec.getAttribute('data-phase-id') : null;
      const isWorkflow = !!sec && sec.classList.contains('mlv-listview__phase--workflow');
      return phaseId ? { kind: 'phasehead', phaseId, isWorkflow } : { kind: 'list-other' };
    }
    if (activeEl.classList.contains('mlv-listview__clearbtn')) {
      return { kind: 'clearbtn' };
    }
    if (typeof activeEl.closest === 'function') {
      const detail = activeEl.closest('.mlv-listview__detail') as HTMLElement | null;
      if (detail && this.list.contains(detail)) {
        const key = detail.getAttribute('data-detail-key');
        if (key) {
          if (activeEl.classList.contains('mlv-listview__challenge')) {
            return { kind: 'detail', claimKey: key, control: 'challenge', index: 0 };
          }
          if (activeEl.classList.contains('mlv-listview__refine')) {
            return { kind: 'detail', claimKey: key, control: 'refine', index: 0 };
          }
          if (activeEl.classList.contains('mlv-listview__qopen')) {
            const all = Array.from(detail.querySelectorAll('.mlv-listview__qopen'));
            return {
              kind: 'detail',
              claimKey: key,
              control: 'qopen',
              evidenceId: activeEl.getAttribute('data-evidence-id') || undefined,
              index: Math.max(0, all.indexOf(activeEl)),
            };
          }
          if (activeEl.classList.contains('mlv-listview__flowlink')) {
            const all = Array.from(detail.querySelectorAll('.mlv-listview__flowlink'));
            return {
              kind: 'detail',
              claimKey: key,
              control: 'flowlink',
              jumpKey: activeEl.getAttribute('data-jump-key') || undefined,
              index: Math.max(0, all.indexOf(activeEl)),
            };
          }
          return { kind: 'rowmain', claimKey: key };
        }
      }
      const parentRow = activeEl.closest('.mlv-listview__row') as HTMLElement | null;
      if (parentRow && this.list.contains(parentRow)) {
        const key = parentRow.getAttribute('data-claim-key');
        if (key) {
          if (activeEl.classList.contains('mlv-listview__disclosure')) {
            return { kind: 'rowaction', claimKey: key, action: 'disclosure' };
          }
          if (activeEl.classList.contains('mlv-listview__tocanvas')) {
            return { kind: 'rowaction', claimKey: key, action: 'tocanvas' };
          }
          if (activeEl.classList.contains('mlv-listview__loc')) {
            return { kind: 'rowaction', claimKey: key, action: 'loc' };
          }
          return { kind: 'rowmain', claimKey: key };
        }
      }
    }
    return { kind: 'list-other' };
  }

  private findDetailControl(
    detail: HTMLElement,
    restore: Extract<ListFocusRestore, { kind: 'detail' }>,
  ): HTMLElement | null {
    const usable = (btn: HTMLElement | null): HTMLElement | null =>
      btn && !(btn as HTMLButtonElement).disabled && !btn.hidden ? btn : null;
    if (restore.control === 'challenge') {
      return usable(detail.querySelector('.mlv-listview__challenge') as HTMLElement | null);
    }
    if (restore.control === 'refine') {
      return usable(detail.querySelector('.mlv-listview__refine') as HTMLElement | null);
    }
    if (restore.control === 'qopen') {
      const all = Array.from(detail.querySelectorAll<HTMLElement>('.mlv-listview__qopen'));
      if (restore.evidenceId) {
        const byId = all.find((el) => el.getAttribute('data-evidence-id') === restore.evidenceId) || null;
        if (byId) return usable(byId);
      }
      return usable(all[restore.index] || null);
    }
    const all = Array.from(detail.querySelectorAll<HTMLElement>('.mlv-listview__flowlink'));
    if (restore.jumpKey) {
      const byKey = all.find((el) => el.getAttribute('data-jump-key') === restore.jumpKey) || null;
      if (byKey) return usable(byKey);
    }
    return usable(all[restore.index] || null);
  }

  destroy(): void {
    this.barRoving.destroy();
    for (const dispose of this.disposers) {
      try {
        dispose();
      } catch (_e) {
        /* listener already detached */
      }
    }
    this.disposers = [];
    this.filterButtons.clear();
    this.collapsedPhases.clear();
    this.expandedClaims.clear();
    this.state = null;
    this.hierarchy = null;
    clear(this.root);
  }

  /* ── rendering ──────────────────────────────────────────────────────── */

  private render(): void {
    this.renderSeq++;
    const s = this.state;
    const cache = this.hierarchy;

    const scrollTop = this.body.scrollTop;
    const doc = this.root.ownerDocument;
    const activeEl = doc ? (doc.activeElement as HTMLElement | null) : null;
    const focusedBarBtn =
      activeEl && this.bar.contains(activeEl) && activeEl.tagName === 'BUTTON'
        ? (activeEl as HTMLButtonElement)
        : null;
    const restore = this.captureListFocus(activeEl);

    clear(this.list);
    this.visiblePhaseIds = [];
    this.hasWorkflowSection = false;

    if (!s || !s.index || !cache) {
      this.updateToolbarEmpty();
      add(this.list, el('div', 'mlv-empty-note mlv-listview__empty', 'No workflow loaded yet.'));
      this.barRoving.sync();
      this.restoreBarFocusIfLost(focusedBarBtn);
      return;
    }

    const index = s.index;
    const isStale = (file: string): boolean => !!s.staleReason(file);
    const isRevised = (claim: Claim): boolean => !!changeOf(s.changes, claim.kind, claim.id);
    const counts = filterCounts(cache.order, index, isStale, isRevised);
    const offered = offeredFilters(counts, changedOffered(s.staleReasons));
    if (offered.indexOf(this.activeFilter) < 0) this.activeFilter = 'all';

    for (const [filter, btn] of this.filterButtons) {
      const isOffered = offered.indexOf(filter) >= 0;
      btn.hidden = !isOffered;
      btn.setAttribute('aria-pressed', filter === this.activeFilter ? 'true' : 'false');
      const countEl = btn.querySelector('.mlv-listview__fcount');
      if (countEl) countEl.textContent = String(counts[filter]);
      btn.setAttribute('aria-label', filterCountText(filter, counts[filter]));
      btn.title = filterTitle(filter, counts[filter]);
    }
    this.filtersGroup.hidden = !!s.walking;
    this.quotesBtn.setAttribute('aria-pressed', this.showQuotes ? 'true' : 'false');

    const effectiveFilter: WalkFilter = this.effectiveFilter(s);
    const qc = buildQueryContext(index, s.query);
    const query = qc.lower;
    // Respect group collapse in the default unfiltered view so collapsed subtrees stay compact.
    const hiddenNodes =
      effectiveFilter === 'all' && !query
        ? computeHiddenNodes(index, s.collapsed)
        : new Set<string>();
    const isPinned = (claim: Claim): boolean =>
      (s.walking && sameClaim(s.walkClaim, claim)) || sameClaim(this.revealedClaim, claim);

    const byPhase = new Map<string, Claim[]>();
    const trailing: Claim[] = [];
    for (const claim of cache.order) {
      const pinned = isPinned(claim);
      if (claim.kind === 'issue') {
        const issue = index.issueById.get(claim.id);
        if (!issue) continue;
        if (!pinned && !s.keep(issue)) continue;
      }
      if (!pinned && !inFilter(effectiveFilter, index, claim, isStale, isRevised)) continue;
      if (!pinned && query && !matchesQuery(index, claim, qc)) continue;
      if (hiddenNodes.size > 0) {
        if (claim.kind === 'node' && hiddenNodes.has(claim.id)) continue;
        if (claim.kind === 'edge') {
          const edge = index.edgeById.get(claim.id);
          // Hide an edge only when both endpoints collapse into the same visible group (leaving cross-boundary edges and group self-loops visible).
          if (
            edge &&
            (hiddenNodes.has(edge.source) || hiddenNodes.has(edge.target)) &&
            index.visibleRepresentative(edge.source, s.collapsed) ===
              index.visibleRepresentative(edge.target, s.collapsed)
          ) {
            continue;
          }
        }
        if (claim.kind === 'issue') {
          const home = cache.issueHome.get(claim.id);
          if (home && hiddenNodes.has(home)) continue;
        }
      }
      const phaseId = phaseOfClaim(cache, claim);
      if (phaseId === null) {
        trailing.push(claim);
      } else {
        const bucket = byPhase.get(phaseId);
        if (bucket) bucket.push(claim);
        else byPhase.set(phaseId, [claim]);
      }
    }

    const renderedSections: Array<{ id: string; label: string; phaseIndex: number | null; claims: Claim[] }> = [];
    for (const lane of index.lanes) {
      const claims = byPhase.get(lane.id);
      if (!claims || !claims.length) continue;
      renderedSections.push({
        id: lane.id,
        label: lane.label || lane.id,
        phaseIndex: index.phaseIndexOf(lane.id),
        claims,
      });
    }
    if (trailing.length) {
      this.hasWorkflowSection = true;
      renderedSections.push({
        id: WORKFLOW_FINDINGS_PHASE,
        label: 'Workflow findings',
        phaseIndex: null,
        claims: trailing,
      });
    }

    this.visiblePhaseIds = renderedSections.filter((sec) => sec.phaseIndex !== null).map((sec) => sec.id);
    this.updateExpandAllButton();

    if (!renderedSections.length) {
      this.renderEmptyState(cache.order.length > 0 || !!query || effectiveFilter !== 'all');
      this.body.scrollTop = 0;
      this.barRoving.sync();
      if (restore) {
        const clearBtn = this.list.querySelector('.mlv-listview__clearbtn') as HTMLElement | null;
        if (clearBtn) safeFocus(clearBtn, true);
        else this.focusActive();
      } else {
        this.restoreBarFocusIfLost(focusedBarBtn);
      }
      return;
    }

    const filtered = effectiveFilter !== 'all' || !!query;
    for (const sec of renderedSections) {
      this.list.appendChild(this.renderPhaseSection(sec, s, cache, hiddenNodes, filtered));
    }

    const preferredKey =
      restore && (restore.kind === 'rowmain' || restore.kind === 'rowaction' || restore.kind === 'detail')
        ? restore.claimKey
        : null;
    this.syncRowTabIndex(preferredKey);
    this.body.scrollTop = scrollTop;
    this.barRoving.sync();

    if (restore) {
      let target: HTMLElement | null = null;
      if (restore.kind === 'detail') {
        const detail = this.findDetailByKey(restore.claimKey);
        if (detail) target = this.findDetailControl(detail, restore);
        if (!target) target = this.findRowMainByKey(restore.claimKey);
      } else if (restore.kind === 'rowaction') {
        const rowMain = this.findRowMainByKey(restore.claimKey);
        const rowEl = rowMain ? (rowMain.closest('.mlv-listview__row') as HTMLElement | null) : null;
        if (rowEl) {
          const cls =
            restore.action === 'disclosure'
              ? '.mlv-listview__disclosure'
              : restore.action === 'tocanvas'
                ? '.mlv-listview__tocanvas'
                : '.mlv-listview__loc';
          const btn = rowEl.querySelector(cls) as HTMLButtonElement | null;
          if (btn && !btn.disabled && !btn.hidden) target = btn;
        }
        if (!target) target = rowMain;
      } else if (restore.kind === 'rowmain') {
        target = this.findRowMainByKey(restore.claimKey);
      } else if (restore.kind === 'phasehead') {
        target =
          this.findPhaseHeadById(restore.phaseId, restore.isWorkflow) ||
          (this.list.querySelector('.mlv-listview__phasehead') as HTMLElement | null);
      } else if (restore.kind === 'clearbtn') {
        target = this.getVisibleRows().find((r) => r.tabIndex === 0) || null;
      }

      if (target) {
        const owningRow = target.classList.contains('mlv-listview__rowmain')
          ? target
          : ((target.closest('.mlv-listview__item')?.querySelector('.mlv-listview__rowmain') as HTMLElement | null) ?? null);
        if (owningRow) {
          const key = owningRow.getAttribute('data-claim-key');
          if (key) this.setRovingRow(owningRow, key);
        }
        safeFocus(target, true);
        if (restore.kind === 'clearbtn') safeScrollIntoView(target, 'nearest');
      } else {
        const fallbackRow = this.getVisibleRows().find((r) => r.tabIndex === 0) || null;
        const fallbackHead = this.list.querySelector('.mlv-listview__phasehead') as HTMLElement | null;
        if (fallbackRow) safeFocus(fallbackRow, true);
        else if (fallbackHead) safeFocus(fallbackHead, true);
        else this.focusActive();
      }
    } else {
      this.restoreBarFocusIfLost(focusedBarBtn);
    }
  }

  private updateToolbarEmpty(): void {
    this.filtersGroup.hidden = false;
    for (const [filter, btn] of this.filterButtons) {
      btn.hidden = filter !== 'all';
      btn.setAttribute('aria-pressed', filter === 'all' ? 'true' : 'false');
      const countEl = btn.querySelector('.mlv-listview__fcount');
      if (countEl) countEl.textContent = '0';
    }
    this.quotesBtn.setAttribute('aria-pressed', this.showQuotes ? 'true' : 'false');
    this.expandBtn.disabled = true;
    this.expandBtn.textContent = 'Collapse phases';
  }

  private updateExpandAllButton(): void {
    const total = this.visiblePhaseIds.length + (this.hasWorkflowSection ? 1 : 0);
    this.expandBtn.disabled = total === 0;
    const allCollapsed =
      total > 0 &&
      this.visiblePhaseIds.every((id) => this.collapsedPhases.has(id)) &&
      (!this.hasWorkflowSection || this.workflowFindingsCollapsed);
    const label = allCollapsed ? 'Expand phases' : 'Collapse phases';
    const title = allCollapsed ? 'Expand all phases' : 'Collapse all phases';
    this.expandBtn.textContent = label;
    this.expandBtn.title = title;
    this.expandBtn.setAttribute('aria-label', title);
  }

  private toggleAllPhases(): void {
    const total = this.visiblePhaseIds.length + (this.hasWorkflowSection ? 1 : 0);
    if (!total) return;
    const allCollapsed =
      this.visiblePhaseIds.every((id) => this.collapsedPhases.has(id)) &&
      (!this.hasWorkflowSection || this.workflowFindingsCollapsed);
    if (allCollapsed) {
      for (const id of this.visiblePhaseIds) this.collapsedPhases.delete(id);
      this.workflowFindingsCollapsed = false;
    } else {
      for (const id of this.visiblePhaseIds) this.collapsedPhases.add(id);
      if (this.hasWorkflowSection) this.workflowFindingsCollapsed = true;
      this.expandedClaims.clear();
      if (this.state && this.state.selection) {
        this.collapsedSelectedKey = claimKey(this.state.selection);
      }
    }
    this.render();
  }

  private renderEmptyState(filtered: boolean): void {
    const box = add(this.list, el('div', 'mlv-empty-note mlv-listview__empty'));
    box.setAttribute('role', 'status');
    add(
      box,
      el(
        'p',
        'mlv-listview__emptytext',
        filtered ? 'No claims match the current filters.' : 'This workflow has no steps or findings.',
      ),
    );
    if (filtered) {
      const clearBtn = button('mlv-btn mlv-listview__clearbtn', 'Clear filters', 'Reset search and claim filters');
      on(clearBtn, 'click', () => {
        this.activeFilter = 'all';
        this.revealedClaim = null;
        const seq = this.renderSeq;
        this.cb.onClearFilters();
        if (this.renderSeq === seq) this.render();
      });
      box.appendChild(clearBtn);
    }
  }

  private renderPhaseSection(
    sec: { id: string; label: string; phaseIndex: number | null; claims: Claim[] },
    s: ListViewState,
    cache: HierarchyCache,
    hiddenNodes: Set<string>,
    filtered: boolean,
  ): HTMLElement {
    const index = s.index!;
    const isWorkflow = sec.phaseIndex === null;
    const collapsed = isWorkflow ? this.workflowFindingsCollapsed : this.collapsedPhases.has(sec.id);
    const section = el('section', 'mlv-listview__phase');
    section.setAttribute('data-phase-id', sec.id);
    if (!isWorkflow) {
      section.setAttribute('data-stage', sec.id);
      stampPhase(section, sec.phaseIndex!);
    } else {
      section.classList.add('mlv-listview__phase--workflow');
    }

    const head = add(section, el('button', 'mlv-listview__phasehead')) as HTMLButtonElement;
    head.type = 'button';
    head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    const chev = uiIcon('chevron', 12);
    chev.setAttribute('class', 'mlv-uicon mlv-listview__chevron');
    head.appendChild(chev);

    const titleText = !isWorkflow ? (sec.phaseIndex! + 1) + ' · ' + sec.label : sec.label;
    add(head, el('span', 'mlv-listview__phaselabel', titleText));
    add(head, el('span', 'mlv-listview__phasecount', phaseCountLabel(sec.claims)));

    if (!isWorkflow) {
      const laneCounts = filtered
        ? index.countsFor(
            sec.claims
              .filter((c) => c.kind === 'issue')
              .map((c) => index.issueById.get(c.id))
              .filter((item): item is Issue => !!item),
          )
        : index.laneCounts(sec.id, s.keep);
      const total = countsTotal(laneCounts);
      if (total > 0) {
        const top = highestSeverity(laneCounts) as Severity;
        const badge = add(head, el('span', 'mlv-listview__phasefindings'));
        badge.title = phaseFindingsSpoken(laneCounts);
        badge.appendChild(severityGlyph(top, 12, ''));
        add(badge, el('span', 'mlv-listview__phasefindtext', phaseFindingsText(total)));
      }
    } else {
      const issues = sec.claims
        .filter((c) => c.kind === 'issue')
        .map((c) => index.issueById.get(c.id))
        .filter((item): item is Issue => !!item);
      const counts = index.countsFor(issues);
      const top = highestSeverity(counts);
      if (top) {
        const badge = add(head, el('span', 'mlv-listview__phasefindings'));
        badge.appendChild(severityGlyph(top, 12, ''));
      }
    }

    on(head, 'click', () => {
      if (isWorkflow) {
        this.workflowFindingsCollapsed = !this.workflowFindingsCollapsed;
      } else if (this.collapsedPhases.has(sec.id)) {
        this.collapsedPhases.delete(sec.id);
      } else {
        this.collapsedPhases.add(sec.id);
      }
      this.render();
    });

    if (!collapsed) {
      const items = add(section, el('div', 'mlv-listview__items'));
      for (const claim of sec.claims) {
        const item = this.renderClaimItem(claim, s, cache, hiddenNodes);
        if (item) items.appendChild(item);
      }
    }

    return section;
  }

  private renderClaimItem(
    claim: Claim,
    s: ListViewState,
    cache: HierarchyCache,
    hiddenNodes: Set<string>,
  ): HTMLElement | null {
    const index = s.index!;
    if (claim.kind === 'node') {
      const node = index.nodeById.get(claim.id);
      return node ? this.renderNodeItem(node, s, cache) : null;
    }
    if (claim.kind === 'edge') {
      const edge = index.edgeById.get(claim.id);
      return edge ? this.renderEdgeItem(edge, s, cache, hiddenNodes) : null;
    }
    const issue = index.issueById.get(claim.id);
    return issue ? this.renderIssueItem(issue, s, cache) : null;
  }

  private isDrawerFullOpen(key: string, isSelected: boolean): boolean {
    return (isSelected && this.collapsedSelectedKey !== key) || this.expandedClaims.has(key);
  }

  /* ── step / group item ──────────────────────────────────────────────── */

  private renderNodeItem(node: MLNode, s: ListViewState, cache: HierarchyCache): HTMLElement {
    const index = s.index!;
    const sel: Sel = { kind: 'node', id: node.id };
    const key = claimKey(sel);
    const isGroup = index.isGroup(node.id);
    const isCollapsedGroup = isGroup && s.collapsed.has(node.id);
    const depth = Math.min(cache.depthOf.get(node.id) ?? 0, MAX_INDENT_DEPTH);
    const isSelected = sameClaim(s.selection, sel);
    const fullOpen = this.isDrawerFullOpen(key, isSelected);
    const isWalk = sameClaim(s.walkClaim, sel);
    const staleReasons = claimStaleReasons(index, sel, s.staleReason);
    const change = changeOf(s.changes, 'node', node.id);
    const visibleIssues = isGroup ? index.subtreeIssues(node.id, s.keep) : index.issuesOf(node.id, s.keep);
    const quotes = quotesFor(index, sel);
    const showDrawer = fullOpen || (this.showQuotes && quotes.length > 0);

    const item = el('div', 'mlv-listview__item');
    item.setAttribute('data-claim-key', key);
    item.style.setProperty('--mlv-list-depth', String(depth));
    if (node.basis) item.setAttribute('data-basis', node.basis);

    const row = this.createRowWrapper(item, sel, node.basis, isSelected, staleReasons.length > 0, isWalk);
    if (isGroup) row.setAttribute('data-group', '1');
    if (isCollapsedGroup) row.setAttribute('data-group-collapsed', 'true');

    const lead = add(row, el('div', 'mlv-listview__rowlead'));

    if (isGroup) {
      const fold = iconButton(
        'mlv-btn mlv-btn--icon mlv-listview__fold',
        (isCollapsedGroup ? 'Expand ' : 'Collapse ') + (node.label || node.id),
      );
      fold.tabIndex = -1;
      fold.setAttribute('aria-expanded', isCollapsedGroup ? 'false' : 'true');
      const chev = uiIcon('chevron', 12);
      chev.setAttribute('class', 'mlv-uicon mlv-listview__foldicon');
      fold.appendChild(chev);
      on(fold, 'click', (ev: MouseEvent) => {
        ev.stopPropagation();
        if (!isCollapsedGroup) {
          this.expandedClaims.delete(key);
          if (this.state && sameClaim(this.state.selection, sel)) {
            this.collapsedSelectedKey = key;
          }
        } else if (this.state && sameClaim(this.state.selection, sel) && !this.expandedClaims.has(key)) {
          this.collapsedSelectedKey = key;
        }
        if (this.revealedClaim && !sameClaim(this.revealedClaim, sel)) {
          this.revealedClaim = null;
        }
        this.activeClaimKey = key;
        this.cb.onToggleGroup(node.id);
      });
      lead.appendChild(fold);
    }

    const rowMain = this.createRowMain(lead, sel, isGroup ? !isCollapsedGroup : fullOpen);
    if (isGroup) rowMain.setAttribute('data-group', '1');
    if (isCollapsedGroup) rowMain.setAttribute('data-group-collapsed', 'true');
    rowMain.setAttribute('aria-label', this.nodeAriaLabel(node, isGroup, visibleIssues, staleReasons, change, index));

    const iconWrap = add(rowMain, el('span', 'mlv-listview__icon'));
    iconWrap.appendChild(kindIcon(nodeGlyphKind(node, isGroup), 14));

    const main = add(rowMain, el('div', 'mlv-listview__main'));
    const headline = add(main, el('div', 'mlv-listview__headline'));
    add(headline, el('span', 'mlv-listview__title', node.label || node.id));

    if (isCollapsedGroup) {
      add(headline, el('span', 'mlv-listview__tag', stepsText(index.descendantCount(node.id))));
    }
    const bTag = basisTag(node.basis, isGroup ? 'group' : 'step');
    if (bTag) headline.appendChild(bTag);
    if (change && s.changes) headline.appendChild(buildRevTag(change, s.changes.since));
    const sTag = buildStaleTag(staleReasons);
    if (sTag) headline.appendChild(sTag);
    const fTag = buildFindingBadges(visibleIssues, index);
    if (fTag) headline.appendChild(fTag);

    if (node.detail && !fullOpen) {
      add(main, el('p', 'mlv-listview__snippet', node.detail));
    }

    this.appendRowActions(row, rowMain, sel, fullOpen, isGroup, s);

    if (showDrawer) {
      item.appendChild(this.renderDetailDrawer(sel, quotes, fullOpen, s));
    }

    return item;
  }

  private nodeAriaLabel(
    node: MLNode,
    isGroup: boolean,
    issues: Issue[],
    staleReasons: StaleReason[],
    change: ItemChange | undefined,
    index: GraphIndex,
  ): string {
    const bits: string[] = [];
    bits.push((isGroup ? 'Group ' : 'Step ') + (node.label || node.id));
    if (isGroup) {
      bits.push(stepsText(index.descendantCount(node.id)));
    }
    if (node.loc.file) bits.push(locSpoken(node.loc));
    const basis = basisSpoken(node.basis);
    if (basis) bits.push(basis.slice(2));
    if (issues.length) {
      const top = highestSeverity(index.countsFor(issues));
      bits.push(issues.length + (issues.length === 1 ? ' finding' : ' findings') + ', highest severity ' + top);
    }
    if (staleReasons.length) bits.push(staleChipText(staleReasons));
    if (change) bits.push(changeSpoken(change));
    const summary = node.detail ? detailSpoken(node.detail) : '';
    return bits.join(', ') + '.' + (summary ? ' ' + summary : '');
  }

  /* ── connection item ────────────────────────────────────────────────── */

  private renderEdgeItem(
    edge: MLEdge,
    s: ListViewState,
    cache: HierarchyCache,
    hiddenNodes: Set<string>,
  ): HTMLElement {
    const index = s.index!;
    const sel: Sel = { kind: 'edge', id: edge.id };
    const key = claimKey(sel);
    const src = index.nodeById.get(edge.source);
    const dst = index.nodeById.get(edge.target);
    const srcLabel = src ? src.label || src.id : edge.source;
    const dstLabel = dst ? dst.label || dst.id : edge.target;
    const repSource = hiddenNodes.has(edge.source)
      ? index.visibleRepresentative(edge.source, s.collapsed)
      : edge.source;
    const baseDepth = cache.depthOf.get(repSource) ?? 0;
    const depth = this.effectiveFilter(s) === 'all' ? Math.min(baseDepth + 1, MAX_INDENT_DEPTH) : 0;
    const isSelected = sameClaim(s.selection, sel);
    const fullOpen = this.isDrawerFullOpen(key, isSelected);
    const isWalk = sameClaim(s.walkClaim, sel);
    const staleReasons = claimStaleReasons(index, sel, s.staleReason);
    const change = changeOf(s.changes, 'edge', edge.id);
    const visibleIssues = index.issuesOfEdge(edge.id, s.keep);
    const quotes = quotesFor(index, sel);
    const showDrawer = fullOpen || (this.showQuotes && quotes.length > 0);

    const item = el('div', 'mlv-listview__item mlv-listview__item--edge');
    item.setAttribute('data-claim-key', key);
    item.style.setProperty('--mlv-list-depth', String(depth));
    if (edge.basis) item.setAttribute('data-basis', edge.basis);

    const row = this.createRowWrapper(item, sel, edge.basis, isSelected, staleReasons.length > 0, isWalk);
    row.classList.add('mlv-listview__row--edge');

    const lead = add(row, el('div', 'mlv-listview__rowlead'));
    const rowMain = this.createRowMain(lead, sel, fullOpen);
    const edgeFindingsSpoken = visibleIssues.length
      ? ', ' +
        visibleIssues.length +
        (visibleIssues.length === 1 ? ' finding' : ' findings') +
        ', highest severity ' +
        highestSeverity(index.countsFor(visibleIssues))
      : '';
    rowMain.setAttribute(
      'aria-label',
      'Connection ' +
        (edge.label ? edge.label + ', ' : '') +
        'from ' +
        srcLabel +
        ' to ' +
        dstLabel +
        basisSpoken(edge.basis) +
        edgeFindingsSpoken +
        (staleReasons.length ? ', ' + staleChipText(staleReasons) : '') +
        (change ? ', ' + changeSpoken(change) : '') +
        '.',
    );

    const badge = add(rowMain, el('span', 'mlv-listview__edgebadge', '→'));
    badge.setAttribute('aria-hidden', 'true');

    const main = add(rowMain, el('div', 'mlv-listview__main'));
    const headline = add(main, el('div', 'mlv-listview__headline'));
    add(headline, el('span', 'mlv-listview__ends', srcLabel + ' → ' + dstLabel));
    if (edge.label) add(headline, el('span', 'mlv-listview__title', edge.label));
    const bTag = basisTag(edge.basis, 'connection');
    if (bTag) headline.appendChild(bTag);
    if (change && s.changes) headline.appendChild(buildRevTag(change, s.changes.since));
    const sTag = buildStaleTag(staleReasons);
    if (sTag) headline.appendChild(sTag);
    const fTag = buildFindingBadges(visibleIssues, index);
    if (fTag) headline.appendChild(fTag);

    this.appendRowActions(row, rowMain, sel, fullOpen, false, s);

    if (showDrawer) {
      item.appendChild(this.renderDetailDrawer(sel, quotes, fullOpen, s));
    }

    return item;
  }

  /* ── finding item ───────────────────────────────────────────────────── */

  private renderIssueItem(issue: Issue, s: ListViewState, cache: HierarchyCache): HTMLElement {
    const index = s.index!;
    const sel: Sel = { kind: 'issue', id: issue.id };
    const key = claimKey(sel);
    const home = cache.issueHome.get(issue.id);
    const homeDepth = home ? cache.depthOf.get(home) ?? 0 : 0;
    const depth =
      this.effectiveFilter(s) === 'findings' || !home ? 0 : Math.min(homeDepth + 1, MAX_INDENT_DEPTH);
    const isSelected = sameClaim(s.selection, sel);
    const fullOpen = this.isDrawerFullOpen(key, isSelected);
    const isWalk = sameClaim(s.walkClaim, sel);
    const staleReasons = claimStaleReasons(index, sel, s.staleReason);
    const change = changeOf(s.changes, 'issue', issue.id);
    const quotes = quotesFor(index, sel);
    const showDrawer = fullOpen || (this.showQuotes && quotes.length > 0);

    const item = el('div', 'mlv-listview__item mlv-listview__item--issue');
    item.setAttribute('data-claim-key', key);
    item.style.setProperty('--mlv-list-depth', String(depth));
    if (issue.basis) item.setAttribute('data-basis', issue.basis);

    const row = this.createRowWrapper(item, sel, issue.basis, isSelected, staleReasons.length > 0, isWalk);
    row.classList.add('mlv-listview__row--issue');

    const lead = add(row, el('div', 'mlv-listview__rowlead'));
    const rowMain = this.createRowMain(lead, sel, fullOpen);
    rowMain.setAttribute(
      'aria-label',
      (issue.short ? issue.short + ', ' : '') +
        issue.severity +
        ' severity finding, ' +
        issue.title +
        (issue.loc.file ? ', ' + locSpoken(issue.loc) : '') +
        basisSpoken(issue.basis) +
        (staleReasons.length ? ', ' + staleChipText(staleReasons) : '') +
        (change ? ', ' + changeSpoken(change) : '') +
        '.',
    );

    const iconWrap = add(rowMain, el('span', 'mlv-listview__icon'));
    iconWrap.appendChild(severityGlyph(issue.severity, 14, ''));

    const main = add(rowMain, el('div', 'mlv-listview__main'));
    const headline = add(main, el('div', 'mlv-listview__headline'));
    if (issue.short) {
      const short = add(headline, el('span', 'mlv-listview__short', issue.short));
      short.title = issue.short + " is this finding's number in this revision; its id is " + issue.code + '.';
    }
    add(headline, el('span', 'mlv-listview__title', issue.title));
    const bTag = basisTag(issue.basis, 'finding');
    if (bTag) headline.appendChild(bTag);
    if (change && s.changes) headline.appendChild(buildRevTag(change, s.changes.since));
    const sTag = buildStaleTag(staleReasons);
    if (sTag) headline.appendChild(sTag);

    if (issue.message && !fullOpen) {
      add(main, el('p', 'mlv-listview__snippet', issue.message));
    }

    this.appendRowActions(row, rowMain, sel, fullOpen, false, s);

    if (showDrawer) {
      item.appendChild(this.renderDetailDrawer(sel, quotes, fullOpen, s));
    }

    return item;
  }

  /* ── shared row parts ───────────────────────────────────────────────── */

  private createRowWrapper(
    item: HTMLElement,
    sel: Sel,
    basis: string | undefined,
    isSelected: boolean,
    isStale: boolean,
    isWalk: boolean,
  ): HTMLElement {
    const key = claimKey(sel);
    const row = add(item, el('div', 'mlv-listview__row'));
    row.setAttribute('data-claim-key', key);
    row.setAttribute('data-claim-kind', sel.kind);
    row.setAttribute('data-claim-id', sel.id);
    if (basis) row.setAttribute('data-basis', basis);
    if (isSelected) row.classList.add('is-selected');
    if (isStale) row.classList.add('is-stale');
    if (isWalk) row.classList.add('is-walk');
    return row;
  }

  private createRowMain(row: HTMLElement, sel: Sel, expanded: boolean): HTMLElement {
    const key = claimKey(sel);
    const rowMain = add(row, el('div', 'mlv-listview__rowmain'));
    rowMain.setAttribute('role', 'button');
    rowMain.tabIndex = -1;
    rowMain.setAttribute('data-claim-key', key);
    rowMain.setAttribute('data-claim-kind', sel.kind);
    rowMain.setAttribute('data-claim-id', sel.id);
    rowMain.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    on(rowMain, 'click', (ev: MouseEvent) => {
      const wasSelected = !!(this.state && sameClaim(this.state.selection, sel));
      const wasOpen = this.isDrawerFullOpen(key, wasSelected);
      if (ev.detail >= 2) {
        this.collapsedSelectedKey = null;
        this.setRovingRow(rowMain, key);
        this.cb.onSelect(sel, ev);
        return;
      }
      if (wasSelected) {
        if (wasOpen) {
          this.expandedClaims.delete(key);
          this.collapsedSelectedKey = key;
        } else {
          this.collapsedSelectedKey = null;
        }
      } else {
        this.expandedClaims.delete(key);
        this.collapsedSelectedKey = null;
      }
      this.setRovingRow(rowMain, key);
      this.cb.onSelect(sel, ev);
    });
    return rowMain;
  }

  private appendRowActions(
    row: HTMLElement,
    rowMain: HTMLElement,
    sel: Sel,
    fullOpen: boolean,
    isGroup: boolean,
    s: ListViewState,
  ): void {
    const index = s.index!;
    const strip = add(row, el('div', 'mlv-listview__rowactions'));
    const loc = primaryLocFor(index, sel);
    if (loc && loc.file) {
      const reason = s.staleReason(loc.file);
      const locBtn = el('button', 'mlv-btn mlv-listview__loc') as HTMLButtonElement;
      locBtn.type = 'button';
      locBtn.tabIndex = -1;
      locBtn.setAttribute('aria-label', 'Open ' + fileLine(loc));
      locBtn.title =
        locTitle(loc) ||
        'Open ' + fileLine(loc) + ' beside the diagram (Alt+click moves focus to the editor)';
      locBtn.appendChild(locSpan('', loc));
      wireOpenControl(
        locBtn,
        loc,
        (target, focusEditor) => this.cb.onOpen(target, !!focusEditor, sel),
        reason,
      );
      strip.appendChild(locBtn);
    }

    const toCanvas = iconButton('mlv-btn mlv-btn--icon mlv-listview__tocanvas', 'Show this claim on the canvas');
    toCanvas.tabIndex = -1;
    toCanvas.setAttribute('aria-label', 'Show on canvas');
    toCanvas.title = 'Show this claim on the canvas';
    toCanvas.appendChild(uiIcon('target', 13));
    on(toCanvas, 'click', (ev: MouseEvent) => {
      ev.stopPropagation();
      this.cb.onShowOnCanvas(sel);
    });
    strip.appendChild(toCanvas);

    const label = fullOpen ? 'Collapse details' : 'Expand details';
    const disclosure = iconButton('mlv-btn mlv-btn--icon mlv-listview__disclosure', label);
    disclosure.tabIndex = -1;
    disclosure.setAttribute('aria-expanded', fullOpen ? 'true' : 'false');
    disclosure.setAttribute('aria-label', label);
    disclosure.title = isGroup ? label : label + ' (Space)';
    const chev = uiIcon('chevron', 12);
    chev.setAttribute('class', 'mlv-uicon mlv-listview__discloseicon');
    disclosure.appendChild(chev);
    on(disclosure, 'click', (ev: MouseEvent) => {
      ev.stopPropagation();
      const key = claimKey(sel);
      this.setRovingRow(rowMain, key);
      if (fullOpen) {
        this.expandedClaims.delete(key);
        if (this.state && sameClaim(this.state.selection, sel)) {
          this.collapsedSelectedKey = key;
        }
        this.render();
      } else {
        if (this.collapsedSelectedKey === key) this.collapsedSelectedKey = null;
        if (!(this.state && sameClaim(this.state.selection, sel))) {
          this.expandedClaims.add(key);
        }
        this.render();
      }
    });
    strip.appendChild(disclosure);
  }

  /* ── inline detail drawer ───────────────────────────────────────────── */

  private renderDetailDrawer(
    sel: Sel,
    quotes: (Loc | RelatedLoc)[],
    fullOpen: boolean,
    s: ListViewState,
  ): HTMLElement {
    const index = s.index!;
    const drawer = el('div', 'mlv-listview__detail');
    drawer.setAttribute('data-detail-key', claimKey(sel));

    if (fullOpen) {
      const basis = claimBasis(index, sel);
      const noun: 'step' | 'group' | 'connection' | 'finding' =
        sel.kind === 'node'
          ? index.isGroup(sel.id)
            ? 'group'
            : 'step'
          : sel.kind === 'edge'
            ? 'connection'
            : 'finding';
      const bSentence = basisSentence(basis, noun);
      if (bSentence) add(drawer, el('p', 'mlv-listview__basis', bSentence));

      const change = changeOf(s.changes, sel.kind, sel.id);
      if (change && s.changes) {
        add(drawer, el('p', 'mlv-listview__change', changeSentence(change, s.changes.since)));
      }

      if (sel.kind === 'node') {
        const node = index.nodeById.get(sel.id);
        if (node && node.detail) {
          add(drawer, el('p', 'mlv-listview__fulltext', node.detail));
        }
      } else if (sel.kind === 'edge') {
        const edge = index.edgeById.get(sel.id);
        if (edge) {
          const meta = add(drawer, el('p', 'mlv-listview__edgemeta'));
          meta.appendChild(this.claimJumpLink({ kind: 'node', id: edge.source }, index.nodeById.get(edge.source)?.label || edge.source));
          add(meta, el('span', '', ' → '));
          meta.appendChild(this.claimJumpLink({ kind: 'node', id: edge.target }, index.nodeById.get(edge.target)?.label || edge.target));
          add(
            meta,
            el(
              'span',
              'mlv-listview__edgekind',
              ' · ' + edgeKindText(edge.kind) + (edge.authoredKind ? ' · authored as ' + edge.authoredKind : ''),
            ),
          );
        }
      } else {
        const issue = index.issueById.get(sel.id);
        if (issue) {
          add(drawer, el('p', 'mlv-listview__issueid mlv-mono', issue.code));
          if (issue.message) add(drawer, el('p', 'mlv-listview__fulltext', issue.message));
          const suggestion = suggestionBlock(issue, 'div');
          if (suggestion) drawer.appendChild(suggestion);
          this.appendCitedLinks(drawer, issue, index);
        }
      }
    }

    if (quotes.length > 0) {
      if (fullOpen) add(drawer, el('p', 'mlv-listview__caption', EVIDENCE_CAPTION));
      drawer.appendChild(this.renderQuotesList(sel, quotes, s));
    } else if (fullOpen) {
      const noun =
        sel.kind === 'node'
          ? index.isGroup(sel.id)
            ? 'group'
            : 'step'
          : sel.kind === 'edge'
            ? 'connection'
            : 'finding';
      add(drawer, el('p', 'mlv-listview__noquotes', 'No source evidence was authored for this ' + noun + '.'));
    }

    if (fullOpen) {
      if (sel.kind === 'node') {
        const node = index.nodeById.get(sel.id);
        if (node) this.appendFlowLinks(drawer, node, index);
      }

      const actions = add(drawer, el('div', 'mlv-listview__detailactions'));
      const key = claimKey(sel);
      const challenge = button(
        'mlv-btn mlv-listview__challenge',
        'Challenge',
        'Copy a prompt that asks your assistant to check this claim against the code. MLView calls no model.',
      );
      on(challenge, 'click', () => {
        if (!sameClaim(this.state?.selection, sel)) this.cb.onSelect(sel);
        const detail = this.findDetailByKey(key);
        const rebuilt =
          (detail ? (detail.querySelector('.mlv-listview__challenge') as HTMLElement | null) : null) ||
          this.findRowMainByKey(key);
        if (rebuilt) safeFocus(rebuilt, true);
        this.cb.onChallenge();
      });
      const refine = button(
        'mlv-btn mlv-listview__refine',
        'Refine…',
        'Copy a refinement prompt about this selection. MLView calls no model.',
      );
      on(refine, 'click', () => {
        if (!sameClaim(this.state?.selection, sel)) this.cb.onSelect(sel);
        const detail = this.findDetailByKey(key);
        const rebuilt =
          (detail ? (detail.querySelector('.mlv-listview__refine') as HTMLElement | null) : null) ||
          this.findRowMainByKey(key);
        if (rebuilt) safeFocus(rebuilt, true);
        this.cb.onRefine();
      });
      actions.append(challenge, refine);
    }

    return drawer;
  }

  private renderQuotesList(sel: Sel, quotes: (Loc | RelatedLoc)[], s: ListViewState): HTMLElement {
    const ol = el('ol', 'mlv-listview__quotes');
    const walkMatchesClaim = sameClaim(s.walkClaim, sel) && !!s.walk;

    quotes.forEach((loc, i) => {
      const li = add(ol, el('li', 'mlv-listview__quote'));
      const reason = loc.file ? s.staleReason(loc.file) : undefined;
      if (reason) {
        li.classList.add('is-stale');
        li.setAttribute('data-stale', reason);
      }
      const isWalkQuote = walkMatchesClaim && s.walk!.quote === i;
      if (isWalkQuote) {
        li.classList.add('is-walk');
        li.setAttribute('data-walk-status', s.walk!.status.state);
      }

      const head = add(li, el('div', 'mlv-listview__qhead'));
      const num = add(head, el('span', 'mlv-listview__qnum', String(i + 1)));
      num.setAttribute('aria-hidden', 'true');

      const where = add(head, el('span', 'mlv-listview__qloc'));
      const fileSpan = add(where, el('span', 'mlv-listview__qfile'));
      const slash = loc.file.lastIndexOf('/');
      if (slash > 0) {
        add(fileSpan, el('span', 'mlv-listview__qdir', loc.file.slice(0, slash + 1)));
        add(fileSpan, el('span', 'mlv-listview__qbase', loc.file.slice(slash + 1)));
      } else {
        add(fileSpan, el('span', 'mlv-listview__qbase', loc.file));
      }
      add(where, el('span', 'mlv-listview__qat', rangeTail(loc)));
      if (locTitle(loc)) where.title = locTitle(loc);

      if (sel.kind === 'issue' && (loc as RelatedLoc).role) {
        add(head, el('span', 'mlv-listview__qrole', (loc as RelatedLoc).role));
      }

      head.appendChild(this.buildFreshnessSpan(loc, reason, s));

      const openBtn = button('mlv-link mlv-listview__qopen', 'Open', 'Open ' + fileLine(loc));
      openBtn.setAttribute('data-evidence-id', loc.evidenceId || '');
      if (!reason) {
        openBtn.title =
          locTitle(loc) ||
          'Open ' + fileLine(loc) + ' beside the diagram; focus stays here (Alt+click moves it).';
      }
      wireOpenControl(
        openBtn,
        loc,
        (target, focusEditor) => this.cb.onOpen(target, !!focusEditor, sel),
        reason,
      );
      head.appendChild(openBtn);

      if (isWalkQuote) {
        const wText = walkQuoteText(s.walk!.status);
        if (wText) {
          const walkLine = add(li, el('p', 'mlv-listview__qwalk'));
          if (s.walk!.status.state === 'blocked' || s.walk!.status.state === 'failed') {
            walkLine.appendChild(uiIcon('warning', 12));
          }
          add(walkLine, el('span', '', wText));
        }
      }

      if (loc.snippet) {
        li.appendChild(this.buildQuotePre(loc));
      }
    });

    return ol;
  }

  private buildFreshnessSpan(
    loc: Loc | RelatedLoc,
    reason: StaleReason | undefined,
    s: ListViewState,
  ): HTMLElement {
    if (reason) {
      const span = el('span', 'mlv-listview__qfresh mlv-listview__qfresh--stale');
      span.setAttribute('data-fresh', 'stale');
      span.setAttribute('data-stale', reason);
      span.appendChild(uiIcon('warning', 12));
      add(span, el('span', '', STALE_TEXT[reason]));
      return span;
    }
    const hashed = !!(
      s.document &&
      s.document.verification &&
      loc.file &&
      Object.prototype.hasOwnProperty.call(s.document.verification.files || {}, loc.file)
    );
    const span = el('span', 'mlv-listview__qfresh', hashed ? 'unchanged' : 'not checked');
    span.setAttribute('data-fresh', hashed ? 'unchanged' : 'unchecked');
    span.title = hashed
      ? 'Unchanged means these exact lines still exist as quoted. It does not mean they support the claim.'
      : 'This revision has no published hash for this file, so MLView cannot tell whether it changed.';
    return span;
  }

  private buildQuotePre(loc: Loc | RelatedLoc): HTMLElement {
    const pre = el('pre', 'mlv-listview__qpre');
    const lines = String(loc.snippet || '').split('\n');
    for (let k = 0; k < lines.length; k++) {
      const row = add(pre, el('span', 'mlv-listview__qline'));
      const ln = add(row, el('span', 'mlv-listview__qln', String(loc.line + k)));
      ln.setAttribute('aria-hidden', 'true');
      add(row, el('span', 'mlv-listview__qcode', lines[k]));
      if (k < lines.length - 1) pre.appendChild(document.createTextNode('\n'));
    }
    return pre;
  }

  private appendFlowLinks(drawer: HTMLElement, node: MLNode, index: GraphIndex): void {
    const incoming = index.inEdges.get(node.id) || [];
    const outgoing = (index.outEdges.get(node.id) || []).filter((e) => e.source !== e.target);
    if (!incoming.length && !outgoing.length) return;

    const wrap = add(drawer, el('div', 'mlv-listview__flow'));
    const ul = add(wrap, el('ul', 'mlv-listview__flowlist'));

    const addLine = (edge: MLEdge, direction: 'in' | 'out'): void => {
      const li = add(ul, el('li', 'mlv-listview__flowitem'));
      li.setAttribute('data-direction', direction);
      const otherId = direction === 'in' ? edge.source : edge.target;
      if (otherId === node.id) {
        add(li, el('span', '', 'Loops back to this step'));
      } else {
        add(li, el('span', '', direction === 'in' ? 'Comes from ' : 'Feeds '));
        const other = index.nodeById.get(otherId);
        li.appendChild(this.claimJumpLink({ kind: 'node', id: otherId }, other ? other.label || other.id : otherId));
      }
      add(li, el('span', '', ': '));
      li.appendChild(this.claimJumpLink({ kind: 'edge', id: edge.id }, edge.label || 'an unlabelled connection'));
      const basis =
        edge.basis === 'inferred'
          ? ' (inferred, not observed)'
          : edge.basis === 'unresolved'
            ? ' (unresolved)'
            : '';
      add(li, el('span', basis ? 'mlv-listview__flowbasis' : '', basis + '.'));
    };

    for (const edge of incoming) addLine(edge, 'in');
    for (const edge of outgoing) addLine(edge, 'out');
  }

  private appendCitedLinks(drawer: HTMLElement, issue: Issue, index: GraphIndex): void {
    const steps = issue.nodeIds.filter((id) => index.nodeById.has(id));
    const edges = issue.edgeIds.filter((id) => index.edgeById.has(id));
    if (!steps.length && !edges.length) return;

    const wrap = add(drawer, el('div', 'mlv-listview__flow'));
    const ul = add(wrap, el('ul', 'mlv-listview__flowlist'));
    for (const id of steps) {
      const node = index.nodeById.get(id)!;
      const li = add(ul, el('li', 'mlv-listview__flowitem'));
      add(li, el('span', '', 'Cites step '));
      li.appendChild(this.claimJumpLink({ kind: 'node', id }, node.label || node.id));
    }
    for (const id of edges) {
      const edge = index.edgeById.get(id)!;
      const src = index.nodeById.get(edge.source);
      const dst = index.nodeById.get(edge.target);
      const li = add(ul, el('li', 'mlv-listview__flowitem'));
      add(li, el('span', '', 'Cites connection '));
      li.appendChild(
        this.claimJumpLink(
          { kind: 'edge', id },
          (edge.label ? edge.label + ' · ' : '') +
            (src ? src.label || src.id : edge.source) +
            ' → ' +
            (dst ? dst.label || dst.id : edge.target),
        ),
      );
    }
  }

  private claimJumpLink(target: Sel, label: string): HTMLButtonElement {
    const kindWord = target.kind === 'node' ? 'step' : target.kind === 'edge' ? 'connection' : 'finding';
    const link = button('mlv-link mlv-listview__flowlink', label, 'Select ' + kindWord + ' ' + label);
    link.setAttribute('data-jump-key', claimKey(target));
    on(link, 'click', (ev: MouseEvent) => {
      ev.stopPropagation();
      this.cb.onJumpToClaim(target);
    });
    return link;
  }

  /* ── roving focus & keyboard handling ───────────────────────────────── */

  private getVisibleRows(): HTMLElement[] {
    const found = this.list.querySelectorAll('.mlv-listview__rowmain');
    const out: HTMLElement[] = [];
    for (let i = 0; i < found.length; i++) {
      const rowMain = found[i] as HTMLElement;
      if (!rowMain.hidden) out.push(rowMain);
    }
    return out;
  }

  private findRowMainByKey(key: string): HTMLElement | null {
    const rows = this.getVisibleRows();
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].getAttribute('data-claim-key') === key) return rows[i];
    }
    return null;
  }

  private findDetailByKey(key: string): HTMLElement | null {
    const details = this.list.querySelectorAll('.mlv-listview__detail');
    for (let i = 0; i < details.length; i++) {
      const detail = details[i] as HTMLElement;
      if (detail.getAttribute('data-detail-key') === key) return detail;
    }
    return null;
  }

  private findPhaseHeadById(phaseId: string, isWorkflow: boolean): HTMLElement | null {
    const sections = this.list.querySelectorAll('.mlv-listview__phase');
    for (let i = 0; i < sections.length; i++) {
      const sec = sections[i] as HTMLElement;
      if (sec.classList.contains('mlv-listview__phase--workflow') !== isWorkflow) continue;
      if (sec.getAttribute('data-phase-id') === phaseId) {
        return sec.querySelector('.mlv-listview__phasehead') as HTMLElement | null;
      }
    }
    return null;
  }

  private setRovingRow(target: HTMLElement, key: string): void {
    const rows = this.getVisibleRows();
    for (let i = 0; i < rows.length; i++) {
      const rowMain = rows[i];
      const isActive = rowMain === target;
      rowMain.tabIndex = isActive ? 0 : -1;
      const rowEl = rowMain.closest('.mlv-listview__row') as HTMLElement | null;
      if (!rowEl) continue;
      const actionButtons = rowEl.querySelectorAll<HTMLButtonElement>('.mlv-listview__rowactions button');
      for (let j = 0; j < actionButtons.length; j++) {
        actionButtons[j].tabIndex = isActive && !actionButtons[j].disabled ? 0 : -1;
      }
    }
    this.activeClaimKey = key;
  }

  private syncRowTabIndex(preferredKey: string | null): void {
    const rows = this.getVisibleRows();
    if (!rows.length) {
      this.activeClaimKey = null;
      return;
    }
    let active: HTMLElement | null = null;
    if (preferredKey) active = this.findRowMainByKey(preferredKey);
    if (!active && this.state && this.state.selection) {
      active = this.findRowMainByKey(claimKey(this.state.selection));
    }
    if (!active && this.activeClaimKey) {
      active = this.findRowMainByKey(this.activeClaimKey);
    }
    if (!active) active = rows[0];
    this.setRovingRow(active, active.getAttribute('data-claim-key') || '');
  }

  private navigateRows(currentRowMain: HTMLElement, ev: KeyboardEvent): void {
    ev.preventDefault();
    const rows = this.getVisibleRows();
    if (!rows.length) return;
    let next: HTMLElement | undefined;
    if (ev.key === 'Home') {
      next = rows[0];
    } else if (ev.key === 'End') {
      next = rows[rows.length - 1];
    } else {
      const at = rows.indexOf(currentRowMain);
      if (at < 0) return;
      const nextIdx = ev.key === 'ArrowDown' ? Math.min(rows.length - 1, at + 1) : Math.max(0, at - 1);
      next = rows[nextIdx];
    }
    if (!next) return;
    const nextSel = parseClaimRow(next);
    if (!nextSel) return;
    this.setRovingRow(next, claimKey(nextSel));
    safeFocus(next, false);
    safeScrollIntoView(next);
    this.cb.onSelect(nextSel);
  }

  private onBarKeydown(ev: KeyboardEvent): void {
    if (ev.defaultPrevented || ev.key === 'Tab') return;
    if (
      ev.key === 'Enter' ||
      ev.key === ' ' ||
      ev.key === 'ArrowLeft' ||
      ev.key === 'ArrowRight' ||
      ev.key === 'ArrowUp' ||
      ev.key === 'ArrowDown' ||
      ev.key === 'Home' ||
      ev.key === 'End'
    ) {
      return;
    }
    this.cb.onViewerKey(ev);
  }

  private onListKeydown(ev: KeyboardEvent): void {
    if (ev.defaultPrevented || ev.key === 'Tab') return;
    const target = ev.target as HTMLElement | null;
    if (!target || typeof target.closest !== 'function') return;

    const rowEl = target.closest('.mlv-listview__row') as HTMLElement | null;
    const rowMain = rowEl ? (rowEl.querySelector('.mlv-listview__rowmain') as HTMLElement | null) : null;
    const onRowMain = !!rowMain && target === rowMain && this.list.contains(rowMain);

    if (rowEl && rowMain && this.list.contains(rowEl) && !onRowMain) {
      // Focus is on a sibling control inside the row (.mlv-listview__fold, .mlv-listview__loc,
      // .mlv-listview__tocanvas, .mlv-listview__disclosure): let native buttons handle Enter/Space,
      // while ArrowDown/ArrowUp/Home/End navigate claim rows cleanly.
      if ((ev.key === 'Enter' || ev.key === ' ') && target.tagName === 'BUTTON') return;
      if (
        !ev.ctrlKey &&
        !ev.metaKey &&
        !ev.altKey &&
        (ev.key === 'ArrowDown' || ev.key === 'ArrowUp' || ev.key === 'Home' || ev.key === 'End')
      ) {
        if ((ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && this.state && this.state.walking) {
          this.cb.onViewerKey(ev);
          return;
        }
        this.navigateRows(rowMain, ev);
        return;
      }
      this.cb.onViewerKey(ev);
      return;
    }

    if (!onRowMain || !rowMain) {
      // Leave Enter/Space to native buttons inside the detail drawer or phase headers,
      // while still allowing viewer-wide shortcuts (v, r, Escape, /, Mod+F, etc.).
      if ((ev.key === 'Enter' || ev.key === ' ') && target.tagName === 'BUTTON') return;
      this.cb.onViewerKey(ev);
      return;
    }

    const sel = parseClaimRow(rowMain);
    if (!sel) {
      this.cb.onViewerKey(ev);
      return;
    }

    if (ev.ctrlKey || ev.metaKey) {
      this.cb.onViewerKey(ev);
      return;
    }

    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      this.cb.onOpenClaim(sel, ev.altKey);
      return;
    }

    if (ev.altKey) {
      this.cb.onViewerKey(ev);
      return;
    }

    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      if (this.state && this.state.walking) {
        this.cb.onViewerKey(ev);
        return;
      }
      this.navigateRows(rowMain, ev);
      return;
    }

    if (ev.key === 'Home' || ev.key === 'End') {
      this.navigateRows(rowMain, ev);
      return;
    }

    if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft' || ev.key === ' ') {
      ev.preventDefault();
      if (sel.kind === 'node' && this.state && this.state.index && this.state.index.isGroup(sel.id)) {
        const isCollapsed = this.state.collapsed.has(sel.id);
        if (ev.key === ' ' || (ev.key === 'ArrowRight' && isCollapsed) || (ev.key === 'ArrowLeft' && !isCollapsed)) {
          const key = claimKey(sel);
          if (!isCollapsed) {
            this.expandedClaims.delete(key);
            if (sameClaim(this.state.selection, sel)) {
              this.collapsedSelectedKey = key;
            }
          } else if (sameClaim(this.state.selection, sel) && !this.expandedClaims.has(key)) {
            this.collapsedSelectedKey = key;
          }
          if (this.revealedClaim && !sameClaim(this.revealedClaim, sel)) {
            this.revealedClaim = null;
          }
          this.cb.onToggleGroup(sel.id);
        }
      } else {
        const key = claimKey(sel);
        const isSelected = !!(this.state && sameClaim(this.state.selection, sel));
        const open = this.isDrawerFullOpen(key, isSelected);
        if (ev.key === 'ArrowRight') {
          if (!open) {
            if (this.collapsedSelectedKey === key) this.collapsedSelectedKey = null;
            this.expandedClaims.add(key);
            this.render();
          }
        } else if (ev.key === 'ArrowLeft') {
          if (open) {
            this.expandedClaims.delete(key);
            if (isSelected) this.collapsedSelectedKey = key;
            this.render();
          }
        } else {
          if (open) {
            this.expandedClaims.delete(key);
            if (isSelected) this.collapsedSelectedKey = key;
          } else {
            if (this.collapsedSelectedKey === key) this.collapsedSelectedKey = null;
            this.expandedClaims.add(key);
          }
          this.render();
        }
      }
      return;
    }

    this.cb.onViewerKey(ev);
  }
}
