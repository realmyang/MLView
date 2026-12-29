// The List view: a split-pane-first vertical reading view of a workflow's claims,
// grouped by phase in drawn order. Covers default open mode, view switching &
// persistence, phase/group hierarchy & collapse sync, filters & inline quotes,
// roving keyboard & pointer interactions, Review Walk & Reveal in Diagram parity,
// stale blocked-open behavior, print CSS, and bundle safety.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { cascadeWinner, DIST_JS, loadBundle, recordingBridge, WEBVIEW_ROOT } from './helpers.mjs';

const CSS = await readFile(join(WEBVIEW_ROOT, 'dist', 'mlview.css'), 'utf8');
const BUNDLE_JS = await readFile(DIST_JS, 'utf8');
const LISTVIEW_SRC = await readFile(join(WEBVIEW_ROOT, 'src', 'ui', 'listview.ts'), 'utf8');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function doc(overrides = {}) {
  return {
    workflowVersion: '1.0',
    title: 'Fine-tune a classifier on CIFAR-10',
    producer: { kind: 'host-llm', host: 'claude-code', model: 'fixture-model' },
    revision: { id: 'r1' },
    request: { question: 'How is the classifier trained?', scope: 'train.py and data.py' },
    phases: [
      { id: 'data', label: 'Data' },
      { id: 'fit', label: 'Fit' },
    ],
    nodes: [
      { id: 'load', label: 'Load batches', phase: 'data', kind: 'dataset', basis: 'observed', evidence: ['e1'], detail: 'Reads CIFAR-10 with batch size 64.' },
      { id: 'aug', label: 'Augment', phase: 'data', kind: 'transform', basis: 'inferred', evidence: ['e1', 'e2'], detail: 'Applies random crop and flip.' },
      { id: 'loop', label: 'Epoch loop', phase: 'fit', kind: 'group', basis: 'observed', evidence: [] },
      { id: 'step', label: 'Optimizer step', phase: 'fit', parent: 'loop', kind: 'optimizer', basis: 'observed', evidence: ['e2', 'e3'], detail: 'Steps AdamW parameters.' },
      { id: 'inner', label: 'LR block', phase: 'fit', parent: 'loop', kind: 'group', basis: 'observed', evidence: [] },
      { id: 'sched', label: 'LR schedule', phase: 'fit', parent: 'inner', kind: 'scheduler', basis: 'unresolved', evidence: [] },
    ],
    edges: [
      { id: 'c1', source: 'load', target: 'aug', label: 'images', kind: 'data', basis: 'observed', evidence: ['e1'] },
      { id: 'c2', source: 'aug', target: 'step', label: 'batches', kind: 'data', basis: 'inferred', evidence: ['e1', 'e2'] },
      { id: 'c3', source: 'step', target: 'sched', label: 'optimizer handle', kind: 'state', basis: 'observed', evidence: ['e2'] },
    ],
    findings: [
      {
        id: 'f-amp',
        title: 'Loss scaling skipped',
        message: 'The GradScaler is constructed but never applied.',
        severity: 'high',
        nodeIds: ['step'],
        basis: 'inferred',
        evidence: ['e2'],
        suggestion: 'Call scaler.scale(loss).backward().',
      },
      {
        id: 'f-shuffle',
        title: 'Validation shuffled',
        message: 'Validation loader uses shuffle=True.',
        severity: 'medium',
        nodeIds: ['load'],
        basis: 'observed',
        evidence: ['e1'],
      },
      {
        id: 'f-seed',
        title: 'No global seed set',
        message: 'Training starts without seeding RNGs.',
        severity: 'low',
        nodeIds: [],
        basis: 'observed',
        evidence: ['e3'],
      },
    ],
    evidence: [
      { id: 'e1', file: 'data.py', line: 3, endLine: 4, quote: 'loader = DataLoader(ds,\n    batch_size=64)' },
      { id: 'e2', file: 'train.py', line: 9, endLine: 9, quote: 'opt.step()' },
      { id: 'e3', file: 'train.py', line: 15, endLine: 15, quote: 'scheduler.step()' },
    ],
    coverage: {
      status: 'scoped',
      summary: 'Traced data loading and optimization.',
      inspectedFiles: ['data.py', 'train.py'],
      limitations: ['Config launcher not inspected.'],
    },
    verification: {
      publishedAt: '2026-10-01T00:00:00Z',
      files: { 'data.py': sha256('a'), 'train.py': sha256('b') },
    },
    ...overrides,
  };
}

async function mount(document = doc(), opts = {}) {
  const ctx = await loadBundle();
  const style = ctx.document.createElement('style');
  style.textContent = CSS;
  ctx.document.head.appendChild(style);
  const root = ctx.document.getElementById('mlview-root');
  let width = opts.width || 1440;
  root.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, width, height: 798, right: width, bottom: 798 });
  const bridge = recordingBridge(ctx.window, 'vscode', opts.state ? { state: opts.state } : {});
  const app = ctx.MLView.mountWorkflow(root, document, bridge);
  const resize = (next) => {
    width = next;
    ctx.window.dispatchEvent(new ctx.window.Event('resize'));
  };
  return { ...ctx, root, bridge, app, resize };
}

const $ = (ctx, selector) => ctx.document.querySelector(selector);
const $$ = (ctx, selector) => Array.from(ctx.document.querySelectorAll(selector));
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const keydown = (ctx, target, key, init = {}) => {
  const ev = new ctx.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(ev);
  return ev;
};
const opens = (ctx) => ctx.bridge.posted.filter((m) => m.type === 'openLocation');

function visible(ctx, element) {
  if (!element) return false;
  for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
    if (node.hidden) return false;
    const style = ctx.window.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}

function tabStops(ctx) {
  const focusable = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]';
  return $$(ctx, focusable).filter((el) => el.tabIndex >= 0 && visible(ctx, el));
}

function openMore(ctx) {
  $(ctx, '.mlv-btn--more').click();
  return $(ctx, '.mlv-moremenu');
}

/* ── default open & Tab-stop budget ──────────────────────────────────── */

test('default open is canvas with hidden list view and canvas within 4 Tab stops at 1440, 900, and 541 px', async () => {
  for (const width of [1440, 900, 541]) {
    const ctx = await mount(doc(), { width });
    try {
      const state = plain(ctx.app.getState());
      assert.equal(state.viewMode, undefined, `${width}px: viewMode omitted at default`);
      assert.equal('viewMode' in state, false, `${width}px: viewMode key absent`);
      assert.equal(ctx.root.getAttribute('data-view'), null);
      assert.equal($(ctx, '.mlv-listview').hidden, true, `${width}px: list view hidden by default`);
      assert.equal($(ctx, '.mlv-canvas').hidden, false, `${width}px: canvas visible by default`);
      assert.equal($(ctx, '.mlv-header__view').getAttribute('aria-pressed'), 'false');

      const stops = tabStops(ctx);
      const canvasAt = stops.indexOf($(ctx, '.mlv-canvas'));
      assert.ok(
        canvasAt >= 0 && canvasAt <= 3,
        `${width}px: canvas is Tab stop ${canvasAt + 1} (${stops.slice(0, canvasAt + 1).map((e) => e.className || e.tagName).join(' | ')})`,
      );
    } finally {
      ctx.app.destroy();
    }
  }
});

/* ── switching & state persistence ───────────────────────────────────── */

test('switching to list view works via v key, header button at 1440 px and 541 px, More menu, and persists across remount', async () => {
  // 1. Key v toggles canvas <-> list view.
  const ctx = await mount(doc(), { width: 1440 });
  let savedListState;
  try {
    const canvas = $(ctx, '.mlv-canvas');
    canvas.focus();
    const ev = keydown(ctx, canvas, 'v');
    assert.equal(ev.defaultPrevented, true);
    assert.equal(ctx.app.getState().viewMode, 'list');
    assert.equal(ctx.root.getAttribute('data-view'), 'list');
    assert.equal($(ctx, '.mlv-listview').hidden, false);
    assert.equal(canvas.hidden, true);
    assert.equal($(ctx, '.mlv-header__view').getAttribute('aria-pressed'), 'true');
    assert.ok($(ctx, '.mlv-listview').contains(ctx.document.activeElement), 'focus moved into list view');
    savedListState = plain(ctx.app.getState());

    // Pressing v from a focused list row returns to canvas and omits viewMode from state.
    const row = $(ctx, '.mlv-listview__rowmain[tabindex="0"]');
    assert.ok(row);
    row.focus();
    const backEv = keydown(ctx, row, 'v');
    assert.equal(backEv.defaultPrevented, true);
    assert.equal('viewMode' in plain(ctx.app.getState()), false, 'switching back to canvas omits viewMode');
    assert.equal(ctx.root.getAttribute('data-view'), null);
    assert.equal($(ctx, '.mlv-listview').hidden, true);
    assert.equal(canvas.hidden, false);

    // 2. Clicking header .mlv-header__view toggles at 1440 px (with visible label).
    const viewBtn = $(ctx, '.mlv-header__view');
    assert.ok(visible(ctx, viewBtn));
    assert.ok(visible(ctx, viewBtn.querySelector('.mlv-header__viewlabel')));
    viewBtn.click();
    assert.equal(ctx.app.getState().viewMode, 'list');
    assert.equal(viewBtn.getAttribute('aria-pressed'), 'true');
    // Toolbar Canvas button returns to canvas.
    $(ctx, '.mlv-listview__canvasbtn').click();
    assert.equal(ctx.app.getState().viewMode, undefined);
    assert.equal($(ctx, '.mlv-canvas').hidden, false);

    // 3. Clicking [data-more-item="listview"] in ... menu toggles both ways.
    openMore(ctx);
    const moreItem = $(ctx, '[data-more-item="listview"]');
    assert.equal(moreItem.getAttribute('role'), 'menuitemcheckbox');
    assert.equal(moreItem.getAttribute('aria-checked'), 'false');
    moreItem.click();
    assert.equal(ctx.app.getState().viewMode, 'list');
    assert.equal($(ctx, '.mlv-listview').hidden, false);
    openMore(ctx);
    assert.equal($(ctx, '[data-more-item="listview"]').getAttribute('aria-checked'), 'true');
    $(ctx, '[data-more-item="listview"]').click();
    assert.equal(ctx.app.getState().viewMode, undefined);
    assert.equal($(ctx, '.mlv-listview').hidden, true);
  } finally {
    ctx.app.destroy();
  }

  // 4. Narrow split pane (541 px): header toggle is a compact icon button and still switches to list view.
  const narrow = await mount(doc(), { width: 541 });
  try {
    const viewBtn = $(narrow, '.mlv-header__view');
    assert.ok(visible(narrow, viewBtn), 'compact icon button is visible at 541 px');
    assert.equal(visible(narrow, viewBtn.querySelector('.mlv-header__viewlabel')), false, 'label hidden at 541 px');
    viewBtn.click();
    assert.equal(narrow.app.getState().viewMode, 'list');
    assert.equal($(narrow, '.mlv-listview').hidden, false);
    assert.equal($(narrow, '.mlv-canvas').hidden, true);
    viewBtn.click();
    assert.equal(narrow.app.getState().viewMode, undefined);
    assert.equal($(narrow, '.mlv-canvas').hidden, false);
  } finally {
    narrow.app.destroy();
  }

  // 5. Remounting with saved viewMode: 'list' restores List view; switching back omits viewMode.
  const remounted = await mount(doc(), { width: 541, state: savedListState });
  try {
    assert.equal(remounted.app.getState().viewMode, 'list');
    assert.equal($(remounted, '.mlv-listview').hidden, false);
    assert.equal($(remounted, '.mlv-canvas').hidden, true);
    assert.equal(remounted.root.getAttribute('data-view'), 'list');
    $(remounted, '.mlv-listview__canvasbtn').click();
    assert.equal('viewMode' in plain(remounted.app.getState()), false);
    assert.equal($(remounted, '.mlv-listview').hidden, true);
    assert.equal($(remounted, '.mlv-canvas').hidden, false);
  } finally {
    remounted.app.destroy();
  }
});

test('entering list view closes open canvas overlays, and canvas-only keys no-op cleanly in list view', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    ctx.app.setLegend(true);
    ctx.app.toggleOverview(false);
    assert.equal(ctx.app.legendOpen, true);
    assert.equal(ctx.app.view.overviewOpen, true);

    ctx.app.setViewMode('list', { focus: true });
    assert.equal(ctx.app.legendOpen, false, 'legend closed on list view');
    assert.equal(ctx.app.view.overviewOpen, false, 'phase overview closed on list view');

    const row = $(ctx, '.mlv-listview__rowmain[tabindex="0"]');
    row.focus();
    for (const k of ['+', '-', '0', 'l', 'f', 'a']) {
      keydown(ctx, row, k);
    }
    assert.equal(ctx.app.viewMode, 'list', 'canvas-only keys stay in list view');
    assert.equal(ctx.app.legendOpen, false, 'l does not open hidden canvas legend');
  } finally {
    ctx.app.destroy();
  }
});

/* ── phase grouping, parent indentation & collapse synchronization ───── */

test('renders phases in drawn order, indents nested parent groups, and synchronizes collapse with canvas', async () => {
  const ctx = await mount(doc(), { width: 900 });
  try {
    ctx.app.setViewMode('list', { focus: true });

    // Phase sections in document order plus trailing workflow findings.
    assert.deepEqual(
      $$(ctx, '.mlv-listview__phase').map((s) => s.getAttribute('data-phase-id')),
      ['data', 'fit', '__workflow_findings__'],
    );
    assert.deepEqual(
      $$(ctx, '.mlv-listview__phaselabel').map((el) => el.textContent),
      ['1 · Data', '2 · Fit', 'Workflow findings'],
    );

    // Collapse one phase and toggle all phases via toolbar button.
    const dataHead = $(ctx, '.mlv-listview__phase[data-phase-id="data"] .mlv-listview__phasehead');
    assert.equal(dataHead.getAttribute('aria-expanded'), 'true');
    dataHead.click();
    assert.equal($(ctx, '.mlv-listview__phase[data-phase-id="data"] .mlv-listview__phasehead').getAttribute('aria-expanded'), 'false');
    assert.equal($(ctx, '.mlv-listview__phase[data-phase-id="data"] .mlv-listview__items'), null);
    $(ctx, '.mlv-listview__expandbtn').click();
    assert.equal($(ctx, '.mlv-listview__expandbtn').textContent, 'Expand phases');
    assert.equal($$(ctx, '.mlv-listview__row').length, 0);
    $(ctx, '.mlv-listview__expandbtn').click();
    assert.equal($(ctx, '.mlv-listview__expandbtn').textContent, 'Collapse phases');
    assert.ok($$(ctx, '.mlv-listview__row').length > 0);

    // Drawn parent group indentation depths: loop (0) -> step (1), inner (1) -> sched (2).
    const depthOf = (key) => $(ctx, `.mlv-listview__item[data-claim-key="${key}"]`).style.getPropertyValue('--mlv-list-depth');
    assert.equal(depthOf('node:loop'), '0');
    assert.equal(depthOf('node:step'), '1');
    assert.equal(depthOf('node:inner'), '1');
    assert.equal(depthOf('node:sched'), '2');
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="node:loop"]').getAttribute('data-group'), '1');

    // Collapse group from List view fold button -> syncs to app.view.collapsed and hides descendants.
    $(ctx, '.mlv-listview__row[data-claim-key="node:loop"] .mlv-listview__fold').click();
    assert.equal(ctx.app.view.collapsed.has('loop'), true, 'canvas collapse set updated');
    assert.equal(plain(ctx.app.getState().collapsed).includes('loop'), true, 'saved collapsed state updated');
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="node:loop"]').getAttribute('data-group-collapsed'), 'true');
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="node:step"]'), null, 'child hidden in list view');
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="node:sched"]'), null, 'grandchild hidden in list view');

    // Switching to canvas reflects the collapsed group; expanding on canvas syncs back to list view.
    ctx.app.setViewMode('canvas');
    assert.ok($(ctx, '.mlv-node[data-node-id="loop"]'), 'loop is rendered as a collapsed card on canvas');
    assert.equal($(ctx, '.mlv-node[data-node-id="step"]'), null, 'child hidden on canvas');
    ctx.app.view.toggleCollapse('loop');
    assert.equal(ctx.app.view.collapsed.has('loop'), false);
    ctx.app.setViewMode('list');
    assert.ok($(ctx, '.mlv-listview__row[data-claim-key="node:step"]'), 'child reappears in list view');
    assert.ok($(ctx, '.mlv-listview__row[data-claim-key="node:sched"]'), 'grandchild reappears in list view');

    // Pressing Space on a focused group row toggles collapse too.
    const loopRow = $(ctx, '.mlv-listview__rowmain[data-claim-key="node:loop"]');
    loopRow.focus();
    keydown(ctx, loopRow, ' ');
    assert.equal(ctx.app.view.collapsed.has('loop'), true);
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="node:step"]'), null);
  } finally {
    ctx.app.destroy();
  }
});

test('deeply nested parent chains mount without stack overflow and clamp indentation depth', async () => {
  const nodes = [];
  for (let i = 0; i < 12; i++) {
    nodes.push({
      id: 'g-' + i,
      label: 'Level ' + i,
      phase: 'fit',
      ...(i > 0 ? { parent: 'g-' + (i - 1) } : {}),
      kind: i < 11 ? 'group' : 'operation',
      basis: 'observed',
      evidence: i === 11 ? ['e1'] : [],
    });
  }
  const deep = doc({
    phases: [{ id: 'fit', label: 'Fit' }],
    nodes,
    edges: [],
    findings: [],
    evidence: [{ id: 'e1', file: 'train.py', line: 1, endLine: 1, quote: 'pass' }],
  });
  const ctx = await mount(deep, { width: 541, state: { workflowRevision: 'r1', viewMode: 'list' } });
  try {
    assert.equal($$(ctx, '.mlv-listview__row').length, 12);
    const deepest = $(ctx, '.mlv-listview__item[data-claim-key="node:g-11"]');
    assert.equal(deepest.style.getPropertyValue('--mlv-list-depth'), '6', 'indentation depth capped at 6');
  } finally {
    ctx.app.destroy();
  }
});

/* ── filters, inline quotes, header controls & empty-state reset ─────── */

test('list filter pills, inline Quotes toggle, header severity/exceptions/search filters, and Clear filters reset work together', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    ctx.app.setViewMode('list', { focus: true });
    const allCount = $$(ctx, '.mlv-listview__row').length;
    assert.equal(allCount, 12, '6 steps + 3 connections + 3 findings');

    // Not observed filter in drawn order: aug (inferred), c2 (inferred), f-amp (on step, before inner/sched), sched (unresolved).
    $(ctx, '.mlv-listview__filter[data-list-filter="notObserved"]').click();
    assert.equal($(ctx, '.mlv-listview__filter[data-list-filter="notObserved"]').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(
      $$(ctx, '.mlv-listview__row').map((r) => r.getAttribute('data-claim-key')),
      ['node:aug', 'edge:c2', 'issue:f-amp', 'node:sched'],
    );

    // Findings filter: only issues.
    $(ctx, '.mlv-listview__filter[data-list-filter="findings"]').click();
    assert.deepEqual(
      $$(ctx, '.mlv-listview__row').map((r) => r.getAttribute('data-claim-key')),
      ['issue:f-shuffle', 'issue:f-amp', 'issue:f-seed'],
    );

    // Header severity toggle hides high findings in List view too.
    $(ctx, '.mlv-chip--sev[data-severity="high"]').click();
    assert.deepEqual(
      $$(ctx, '.mlv-listview__row').map((r) => r.getAttribute('data-claim-key')),
      ['issue:f-shuffle', 'issue:f-seed'],
    );
    $(ctx, '.mlv-chip--sev[data-severity="high"]').click();

    // Back to All claims and test inline Quotes toggle.
    $(ctx, '.mlv-listview__filter[data-list-filter="all"]').click();
    assert.equal($$(ctx, '.mlv-listview__quotes').length, 0, 'quotes hidden by default when nothing selected');
    const quotesBtn = $(ctx, '.mlv-listview__quotesbtn');
    quotesBtn.click();
    assert.equal(quotesBtn.getAttribute('aria-pressed'), 'true');
    assert.ok($$(ctx, '.mlv-listview__quotes').length >= 6, 'inline quotes expanded for cited claims');
    assert.ok($$(ctx, '.mlv-listview__qcode').some((el) => el.textContent.includes('DataLoader(ds,')));
    quotesBtn.click();
    assert.equal(quotesBtn.getAttribute('aria-pressed'), 'false');
    assert.equal($$(ctx, '.mlv-listview__quotes').length, 0);

    // Header "not observed" toggle marks the list view for exceptions styling.
    $(ctx, '.mlv-chip--exceptions').click();
    assert.equal($(ctx, '.mlv-listview').getAttribute('data-exceptions'), 'on');
    $(ctx, '.mlv-chip--exceptions').click();
    assert.equal($(ctx, '.mlv-listview').getAttribute('data-exceptions'), null);

    // Revision diff filter ("Changed in this revision") via previous comparison.
    const baseDoc = doc();
    const childDoc = doc({
      revision: { id: 'r2', parent: 'r1' },
      nodes: [
        ...baseDoc.nodes.slice(0, 5),
        { ...baseDoc.nodes[5], label: 'Cosine LR schedule' },
      ],
    });
    ctx.app.setWorkflow(childDoc, undefined, { previous: baseDoc });
    const revBtn = $(ctx, '.mlv-listview__filter[data-list-filter="revision"]');
    assert.equal(revBtn.hidden, false, 'Changed in this revision filter is offered');
    revBtn.click();
    assert.deepEqual(
      $$(ctx, '.mlv-listview__row').map((r) => r.getAttribute('data-claim-key')),
      ['node:sched'],
    );
    assert.ok($(ctx, '.mlv-listview__item[data-claim-key="node:sched"] .mlv-rev-tag'), 'revision tag rendered');

    // Changed files filter via stale frame.
    ctx.bridge.send({ v: 1, type: 'stale', files: [{ path: 'data.py', reason: 'changed' }] });
    const changedBtn = $(ctx, '.mlv-listview__filter[data-list-filter="changed"]');
    assert.equal(changedBtn.hidden, false, 'Changed files filter is offered');
    changedBtn.click();
    const staleKeys = $$(ctx, '.mlv-listview__row').map((r) => r.getAttribute('data-claim-key'));
    assert.ok(staleKeys.includes('node:load') && staleKeys.includes('issue:f-shuffle'));
    assert.equal(staleKeys.includes('node:step'), false, 'train.py-only step excluded');

    // Header search filters list rows; zero matches renders empty state with Clear filters reset.
    const input = $(ctx, '.mlv-search .mlv-input');
    input.value = 'DataLoader';
    input.dispatchEvent(new ctx.window.Event('input', { bubbles: true }));
    assert.ok($$(ctx, '.mlv-listview__row').length > 0, 'search matches cited quote text');

    input.value = 'no-such-claim-anywhere';
    input.dispatchEvent(new ctx.window.Event('input', { bubbles: true }));
    assert.equal($$(ctx, '.mlv-listview__row').length, 0);
    assert.equal($(ctx, '.mlv-listview__emptytext').textContent, 'No claims match the current filters.');
    $(ctx, '.mlv-listview__clearbtn').click();
    assert.equal(input.value, '');
    assert.equal($(ctx, '.mlv-listview__filter[data-list-filter="all"]').getAttribute('aria-pressed'), 'true');
    assert.equal($$(ctx, '.mlv-listview__row').length, allCount, 'Clear filters restores all claims');
  } finally {
    ctx.app.destroy();
  }
});

/* ── keyboard, mouse, Show on canvas, Challenge/Refine & stale blocks ── */

test('keyboard roving focus, Enter/Alt+Enter open, Show on canvas, Challenge/Refine composer, and stale blocked-open handling', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    ctx.app.setViewMode('list', { focus: true });

    const assertSingleTabStop = () => {
      const rows = $$(ctx, '.mlv-listview__rowmain');
      const stops = rows.filter((r) => r.tabIndex === 0);
      assert.equal(stops.length, 1, 'exactly one claim row has tabIndex === 0');
      assert.ok(rows.every((r) => r.tabIndex === 0 || r.tabIndex === -1));
      return stops[0];
    };

    const first = assertSingleTabStop();
    assert.equal(first.getAttribute('data-claim-key'), 'node:load');
    first.focus();

    // ArrowDown, ArrowUp, End, Home move focus and selection cleanly.
    keydown(ctx, first, 'ArrowDown');
    let active = assertSingleTabStop();
    assert.equal(ctx.document.activeElement, active);
    assert.equal(active.getAttribute('data-claim-key'), 'edge:c1');
    assert.deepEqual(plain(ctx.app.selection), { kind: 'edge', id: 'c1' });

    keydown(ctx, active, 'End');
    active = assertSingleTabStop();
    assert.equal(ctx.document.activeElement, active);
    assert.equal(active.getAttribute('data-claim-key'), 'issue:f-seed');

    keydown(ctx, active, 'Home');
    active = assertSingleTabStop();
    assert.equal(ctx.document.activeElement, active);
    assert.equal(active.getAttribute('data-claim-key'), 'node:load');

    keydown(ctx, active, 'ArrowDown');
    active = assertSingleTabStop();
    keydown(ctx, active, 'ArrowUp');
    active = assertSingleTabStop();
    assert.equal(active.getAttribute('data-claim-key'), 'node:load');

    // Space toggles detail drawer on a non-group claim.
    assert.equal(active.getAttribute('aria-expanded'), 'true', 'selected claim drawer starts open');
    keydown(ctx, active, ' ');
    assert.equal($(ctx, '.mlv-listview__rowmain[data-claim-key="node:load"]').getAttribute('aria-expanded'), 'false');
    keydown(ctx, $(ctx, '.mlv-listview__rowmain[data-claim-key="node:load"]'), ' ');
    assert.equal($(ctx, '.mlv-listview__rowmain[data-claim-key="node:load"]').getAttribute('aria-expanded'), 'true');

    // Enter opens cited source with focus kept here; Alt+Enter opens with focus: true.
    const loadRow = $(ctx, '.mlv-listview__rowmain[data-claim-key="node:load"]');
    loadRow.focus();
    const beforeOpens = opens(ctx).length;
    keydown(ctx, loadRow, 'Enter');
    assert.equal(opens(ctx).length, beforeOpens + 1);
    assert.equal(opens(ctx).at(-1).evidenceId, 'e1');
    assert.equal(opens(ctx).at(-1).focus, undefined, 'Enter keeps focus in the diagram');

    keydown(ctx, loadRow, 'Enter', { altKey: true });
    assert.equal(opens(ctx).length, beforeOpens + 2);
    assert.equal(opens(ctx).at(-1).evidenceId, 'e1');
    assert.equal(opens(ctx).at(-1).focus, true, 'Alt+Enter moves focus to the editor');

    // Challenge and Refine… buttons in detail drawer open composer for the selected claim.
    const challengeBtn = $(ctx, '.mlv-listview__detail[data-detail-key="node:load"] .mlv-listview__challenge');
    assert.ok(challengeBtn);
    challengeBtn.click();
    assert.equal($(ctx, '.mlv-workflow__composer').hidden, false, 'Challenge opens Refine popover');
    assert.equal($(ctx, '.mlv-workflow__intent').value, 'challenge');
    assert.equal($(ctx, '.mlv-workflow__selection').textContent, 'Step: Load batches');
    $(ctx, '.mlv-workflow__close').click();
    assert.equal($(ctx, '.mlv-workflow__composer').hidden, true);

    const refineBtn = $(ctx, '.mlv-listview__detail[data-detail-key="node:load"] .mlv-listview__refine');
    refineBtn.click();
    assert.equal($(ctx, '.mlv-workflow__composer').hidden, false, 'Refine… opens popover from List view');
    $(ctx, '.mlv-workflow__close').click();

    // Stale file blocks inline open buttons and marks row + quote stale.
    ctx.bridge.send({ v: 1, type: 'stale', files: [{ path: 'data.py', reason: 'changed' }] });
    const staleRow = $(ctx, '.mlv-listview__row[data-claim-key="node:load"]');
    assert.ok(staleRow.classList.contains('is-stale'));
    assert.ok(staleRow.querySelector('.mlv-listview__tag--stale'));
    const locBtn = staleRow.querySelector('.mlv-listview__loc');
    const qOpenBtn = $(ctx, '.mlv-listview__detail[data-detail-key="node:load"] .mlv-listview__qopen');
    assert.equal(locBtn.disabled, true, 'stale row file:line button disabled');
    assert.equal(qOpenBtn.disabled, true, 'stale inline quote Open button disabled');
    const countBeforeBlocked = opens(ctx).length;
    locBtn.click();
    qOpenBtn.click();
    assert.equal(opens(ctx).length, countBeforeBlocked, 'clicking blocked stale controls posts no openLocation');

    // Show on canvas from a filtered finding whose cited step is inside a collapsed group:
    // expands the collapsed group, switches to canvas, selects the finding, and frames it.
    ctx.app.view.toggleCollapse('loop');
    assert.equal(ctx.app.view.collapsed.has('loop'), true);
    $(ctx, '.mlv-listview__filter[data-list-filter="findings"]').click();
    ctx.app.view.viewport.set({ x: -3000, y: -3000, zoom: 0.25 });
    const toCanvas = $(ctx, '.mlv-listview__row[data-claim-key="issue:f-amp"] .mlv-listview__tocanvas');
    toCanvas.click();
    assert.equal(ctx.app.viewMode, 'canvas', 'Show on canvas switches to canvas');
    assert.equal($(ctx, '.mlv-canvas').hidden, false);
    assert.equal($(ctx, '.mlv-listview').hidden, true);
    assert.equal(ctx.app.view.collapsed.has('loop'), false, 'Show on canvas expands collapsed ancestor group');
    assert.deepEqual(plain(ctx.app.selection), { kind: 'issue', id: 'f-amp' });
    assert.notEqual(ctx.app.getState().viewport.x, -3000, 'canvas centered/revealed the selected claim');
  } finally {
    ctx.app.destroy();
  }
});

/* ── Review Walk & Reveal in Diagram parity in List view ─────────────── */

test('ReviewWalk steps claims and quotes in List view without focusing the hidden canvas, and Tab keeps list before walkbar', async () => {
  for (const width of [1440, 900, 541]) {
    const ctx = await mount(doc(), { width });
    try {
      ctx.app.setViewMode('list', { focus: true });
      const startRow = $(ctx, '.mlv-listview__rowmain[tabindex="0"]');
      startRow.focus();
      const canvas = $(ctx, '.mlv-canvas');

      // Start review walk with r.
      keydown(ctx, startRow, 'r');
      assert.equal(ctx.app.walk.active, true);
      assert.equal(ctx.app.viewMode, 'list', 'walk stays in list view');
      assert.notEqual(ctx.document.activeElement, canvas, `${width}px: focus never moves to hidden canvas`);
      assert.ok($(ctx, '.mlv-listview').contains(ctx.document.activeElement), `${width}px: focus stays in list view`);
      assert.deepEqual(plain(ctx.app.walk.current()), { kind: 'node', id: 'aug' });
      assert.ok($(ctx, '.mlv-listview__row[data-claim-key="node:aug"]').classList.contains('is-walk'));

      // Tab order in List view: list view toolbar & row precede walkbar and rail.
      const stops = tabStops(ctx);
      const listRowAt = stops.indexOf($(ctx, '.mlv-listview__rowmain[tabindex="0"]'));
      const walkAt = stops.findIndex((el) => $(ctx, '.mlv-walkbar').contains(el));
      const railAt = stops.indexOf($(ctx, '.mlv-rail__tab[aria-selected="true"]'));
      assert.ok(listRowAt >= 0 && walkAt > listRowAt && railAt > walkAt, `${width}px: Tab order list (${listRowAt}) -> walkbar (${walkAt}) -> rail (${railAt})`);

      // [ and ] step quotes on aug (which cites e1 and e2).
      assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="node:aug"] .mlv-listview__quote.is-walk'));
      keydown(ctx, ctx.document.activeElement, ']');
      assert.notEqual(ctx.document.activeElement, canvas);
      const quotes = $$(ctx, '.mlv-listview__detail[data-detail-key="node:aug"] .mlv-listview__quote');
      assert.equal(quotes.length, 2);
      assert.equal(quotes[1].classList.contains('is-walk'), true, 'second quote marked active');
      keydown(ctx, ctx.document.activeElement, '[');
      const quotesBack = $$(ctx, '.mlv-listview__detail[data-detail-key="node:aug"] .mlv-listview__quote');
      assert.equal(quotesBack[0].classList.contains('is-walk'), true, 'first quote marked active again');

      // Enter in walk reopens current quote immediately with walk: true.
      const before = opens(ctx).length;
      keydown(ctx, ctx.document.activeElement, 'Enter');
      assert.equal(opens(ctx).length, before + 1);
      assert.equal(opens(ctx).at(-1).walk, true);
      assert.equal(opens(ctx).at(-1).evidenceId, 'e1');

      // j and k step claims in List view without focusing hidden canvas.
      keydown(ctx, ctx.document.activeElement, 'j');
      assert.deepEqual(plain(ctx.app.walk.current()), { kind: 'edge', id: 'c2' });
      assert.notEqual(ctx.document.activeElement, canvas);
      assert.equal(ctx.document.activeElement.getAttribute('data-claim-key'), 'edge:c2');

      keydown(ctx, ctx.document.activeElement, 'k');
      assert.deepEqual(plain(ctx.app.walk.current()), { kind: 'node', id: 'aug' });
      assert.notEqual(ctx.document.activeElement, canvas);
      assert.equal(ctx.document.activeElement.getAttribute('data-claim-key'), 'node:aug');

      // Escape ends the walk while staying in List view.
      keydown(ctx, ctx.document.activeElement, 'Escape');
      assert.equal(ctx.app.walk.active, false);
      assert.equal(ctx.app.viewMode, 'list');
      assert.notEqual(ctx.document.activeElement, canvas);
    } finally {
      ctx.app.destroy();
    }
  }
});

test('revealClaim in List view auto-expands collapsed phases and parent groups, resets incompatible filter, and focuses the row', async () => {
  const ctx = await mount(doc(), { width: 541 });
  try {
    ctx.app.setViewMode('list', { focus: true });
    // Collapse parent groups loop and inner, collapse Fit phase, and filter to Findings only.
    ctx.app.view.toggleCollapse('inner');
    ctx.app.view.toggleCollapse('loop');
    $(ctx, '.mlv-listview__phase[data-phase-id="fit"] .mlv-listview__phasehead').click();
    $(ctx, '.mlv-listview__filter[data-list-filter="findings"]').click();
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="node:sched"]'), null, 'precondition: target row hidden');

    const ok = ctx.app.revealClaim({ kind: 'node', id: 'sched' });
    assert.equal(ok, true);
    assert.equal(ctx.app.viewMode, 'list', 'stays in list view');
    assert.equal(ctx.app.view.collapsed.has('loop'), false, 'outer group auto-expanded');
    assert.equal(ctx.app.view.collapsed.has('inner'), false, 'inner group auto-expanded');
    assert.equal($(ctx, '.mlv-listview__phase[data-phase-id="fit"] .mlv-listview__phasehead').getAttribute('aria-expanded'), 'true', 'phase auto-expanded');
    assert.equal($(ctx, '.mlv-listview__filter[data-list-filter="all"]').getAttribute('aria-pressed'), 'true', 'incompatible filter reset to All');
    const targetRow = $(ctx, '.mlv-listview__rowmain[data-claim-key="node:sched"]');
    assert.ok(targetRow, 'revealed claim row rendered');
    assert.equal(targetRow.tabIndex, 0);
    assert.equal(ctx.document.activeElement, targetRow, 'revealed claim row receives DOM focus');
    assert.equal(targetRow.getAttribute('aria-expanded'), 'true', 'detail drawer expanded');
  } finally {
    ctx.app.destroy();
  }
});

test('special-character IDs render, select, and reveal cleanly in List view', async () => {
  const special = doc({
    phases: [{ id: 'ph:1.a-b', label: 'Phase 1' }],
    nodes: [
      { id: 'step:a.1-x', label: 'Special step', phase: 'ph:1.a-b', basis: 'observed', evidence: ['ev:1.a'] },
      { id: 'step:b.2-y', label: 'Next step', phase: 'ph:1.a-b', basis: 'inferred', evidence: ['ev:1.a'] },
    ],
    edges: [
      { id: 'edge:a.1-b.2', source: 'step:a.1-x', target: 'step:b.2-y', label: 'tensor', basis: 'observed', evidence: ['ev:1.a'] },
    ],
    findings: [
      { id: 'find:1.a_b-c', title: 'Special finding', message: 'Check id escaping.', severity: 'medium', nodeIds: ['step:a.1-x'], basis: 'observed', evidence: ['ev:1.a'] },
    ],
    evidence: [
      { id: 'ev:1.a', file: 'train.py', line: 1, endLine: 1, quote: 'x = 1' },
    ],
  });
  const ctx = await mount(special, { width: 900, state: { workflowRevision: 'r1', viewMode: 'list' } });
  try {
    assert.equal($$(ctx, '.mlv-listview__row').length, 4);
    assert.equal(ctx.app.revealClaim({ kind: 'issue', id: 'find:1.a_b-c' }), true);
    assert.equal(ctx.document.activeElement.getAttribute('data-claim-id'), 'find:1.a_b-c');
  } finally {
    ctx.app.destroy();
  }
});

/* ── collapse, filter pinning, walk quotes, toasts & directional arrows ── */

test('collapsing a group hides selected descendants and child-step findings, keeps focus off body, and jump links auto-expand ancestors', async () => {
  const ctx = await mount(doc(), { width: 900 });
  try {
    ctx.app.setViewMode('list', { focus: true });

    // Select a child step inside `loop` before collapsing `loop`.
    $(ctx, '.mlv-listview__rowmain[data-claim-key="node:step"]').click();
    assert.deepEqual(plain(ctx.app.selection), { kind: 'node', id: 'step' });
    assert.ok($(ctx, '.mlv-listview__row[data-claim-key="edge:c3"]'), 'precondition: child edge visible');
    assert.ok($(ctx, '.mlv-listview__row[data-claim-key="issue:f-amp"]'), 'precondition: child-step finding visible');

    // Focus the fold button inside `loop` and click it: children, child edges, and child-step findings hide,
    // while `loop` keeps its finding badge and receives DOM focus instead of dropping to body.
    const foldBtn = $(ctx, '.mlv-listview__row[data-claim-key="node:loop"] .mlv-listview__fold');
    foldBtn.focus();
    foldBtn.click();
    assert.equal(ctx.app.view.collapsed.has('loop'), true);
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="node:step"]'), null, 'selected child step hidden on collapse');
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="edge:c3"]'), null, 'child edge hidden on collapse');
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="node:inner"]'), null, 'nested group hidden on collapse');
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="node:sched"]'), null, 'grandchild hidden on collapse');
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="issue:f-amp"]'), null, 'child-step finding hidden under collapsed group');
    const loopRow = $(ctx, '.mlv-listview__row[data-claim-key="node:loop"]');
    const loopMain = $(ctx, '.mlv-listview__rowmain[data-claim-key="node:loop"]');
    assert.ok(loopRow.querySelector('.mlv-listview__tag--finding'), 'collapsed group row shows rolled-up finding badge');
    assert.equal(ctx.document.activeElement, loopMain, 'focus restored to collapsed group row, never dropped to body');

    // Switching to Findings filter still lists the finding even while its home group is collapsed.
    $(ctx, '.mlv-listview__filter[data-list-filter="findings"]').click();
    assert.ok($(ctx, '.mlv-listview__row[data-claim-key="issue:f-amp"]'), 'Findings filter shows findings in collapsed groups');
    $(ctx, '.mlv-listview__filter[data-list-filter="all"]').click();

    // Following a flow jump link to `node:step` while `loop` is collapsed auto-expands `loop` and focuses `node:step`.
    $(ctx, '.mlv-listview__rowmain[data-claim-key="node:aug"]').click();
    const jumpToStep = $(ctx, '.mlv-listview__detail[data-detail-key="node:aug"] .mlv-listview__flowlink[data-jump-key="node:step"]');
    assert.ok(jumpToStep, 'aug drawer has flow link to Optimizer step');
    jumpToStep.click();
    assert.equal(ctx.app.view.collapsed.has('loop'), false, 'jump link auto-expanded collapsed ancestor group');
    const stepRow = $(ctx, '.mlv-listview__rowmain[data-claim-key="node:step"]');
    assert.ok(stepRow);
    assert.equal(ctx.document.activeElement, stepRow, 'jump link moved focus to target row');
  } finally {
    ctx.app.destroy();
  }
});

test('revealClaim, ReviewWalk, and jump links render and focus targets even when excluded by header search query or severity toggles', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    ctx.app.setViewMode('list', { focus: true });

    // Apply a narrow search query and turn OFF high severity findings.
    const input = $(ctx, '.mlv-search .mlv-input');
    input.value = 'DataLoader';
    input.dispatchEvent(new ctx.window.Event('input', { bubbles: true }));
    $(ctx, '.mlv-chip--sev[data-severity="high"]').click();
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="node:step"]'), null, 'precondition: step excluded by search');
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="issue:f-amp"]'), null, 'precondition: high finding excluded by severity + search');

    // Reveal in Diagram on step excluded by query -> rendered and focused.
    assert.equal(ctx.app.revealClaim({ kind: 'node', id: 'step' }), true);
    assert.equal(ctx.document.activeElement.getAttribute('data-claim-key'), 'node:step');

    // Reveal in Diagram on high finding excluded by severity toggle + query -> rendered and focused.
    assert.equal(ctx.app.revealClaim({ kind: 'issue', id: 'f-amp' }), true);
    assert.equal(ctx.document.activeElement.getAttribute('data-claim-key'), 'issue:f-amp');

    // Flow jump link from `f-amp` to `node:step` (also excluded by query) -> rendered and focused.
    const jump = $(ctx, '.mlv-listview__detail[data-detail-key="issue:f-amp"] .mlv-listview__flowlink[data-jump-key="node:step"]');
    assert.ok(jump);
    jump.click();
    assert.equal(ctx.document.activeElement.getAttribute('data-claim-key'), 'node:step');

    // ReviewWalk steps through Not observed (including high finding f-amp and sched) despite query + severity toggle,
    // and stepping forward closes previous drawers instead of leaving every visited drawer open.
    keydown(ctx, ctx.document.activeElement, 'r');
    assert.equal(ctx.app.walk.active, true);
    assert.equal(ctx.document.activeElement.getAttribute('data-claim-key'), 'node:aug');
    assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="node:aug"]'));

    keydown(ctx, ctx.document.activeElement, 'j'); // edge:c2
    assert.equal(ctx.document.activeElement.getAttribute('data-claim-key'), 'edge:c2');
    assert.equal($(ctx, '.mlv-listview__detail[data-detail-key="node:aug"]'), null, 'previous walk drawer closed behind step');

    keydown(ctx, ctx.document.activeElement, 'j'); // issue:f-amp (high severity, excluded by query + sev toggle)
    assert.deepEqual(plain(ctx.app.walk.current()), { kind: 'issue', id: 'f-amp' });
    assert.equal(ctx.document.activeElement.getAttribute('data-claim-key'), 'issue:f-amp');
    assert.ok($(ctx, '.mlv-listview__row[data-claim-key="issue:f-amp"]'), 'walked high finding rendered in list view');
  } finally {
    ctx.app.destroy();
  }
});

test('inline quote Open in List view routes through ReviewWalk regardless of rail tab without letting other claims hijack walk.quote', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    ctx.app.setViewMode('list', { focus: true });
    const first = $(ctx, '.mlv-listview__rowmain[tabindex="0"]');
    first.focus();
    keydown(ctx, first, 'r');
    assert.deepEqual(plain(ctx.app.walk.current()), { kind: 'node', id: 'aug' });
    assert.equal(ctx.app.walk.quote, 0);

    // Switch rail away from Selection tab (to About), then click quote 2 (e2) Open on walked claim `aug`.
    ctx.app.setRailTab('about');
    assert.equal(ctx.app.getState().railTab, 'about');
    const augQuote2Open = $(ctx, '.mlv-listview__detail[data-detail-key="node:aug"] .mlv-listview__qopen[data-evidence-id="e2"]');
    assert.ok(augQuote2Open);
    augQuote2Open.click();
    assert.equal(ctx.app.walk.quote, 1, 'walk.quote advanced to clicked quote on walked claim');
    assert.equal(opens(ctx).at(-1).walk, true, 'routed through ReviewWalk.openQuote');
    assert.equal(opens(ctx).at(-1).evidenceId, 'e2');

    // Toggle inline Quotes ON and click Open for shared evidence `e1` on a DIFFERENT claim (`node:load`).
    $(ctx, '.mlv-listview__quotesbtn').click();
    const loadQuote1Open = $(ctx, '.mlv-listview__detail[data-detail-key="node:load"] .mlv-listview__qopen[data-evidence-id="e1"]');
    assert.ok(loadQuote1Open);
    loadQuote1Open.click();
    assert.equal(ctx.app.walk.quote, 1, 'clicking shared evidence on another claim does not hijack walk.quote');
    assert.equal(opens(ctx).at(-1).walk, undefined, 'plain non-walk open posted for unrelated claim');
    assert.equal(opens(ctx).at(-1).evidenceId, 'e1');
  } finally {
    ctx.app.destroy();
  }
});

test('toasts stay visible in List view and switching to List view clears stale walk far-connection hint', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    // Set a far-idle message on walkbar in canvas mode, then switch to List view.
    ctx.app.walk.start('all');
    ctx.app.walkBar.setFarIdle('Far end out of view. Press o to look at it.');
    assert.match($(ctx, '.mlv-walkbar').textContent, /Press o to look at it/);
    ctx.app.setViewMode('list', { focus: true });
    assert.doesNotMatch($(ctx, '.mlv-walkbar').textContent, /Press o to look at it/, 'canvas far hint cleared on entering list view');

    // Trigger a toast in List view (unknown claim reveal) and verify it is mounted on .mlv-main and visible.
    assert.equal(ctx.app.revealClaim({ kind: 'node', id: 'nonexistent-step' }), false);
    const toasts = $(ctx, '.mlv-toasts');
    const toast = $(ctx, '.mlv-toast');
    assert.equal(toasts.parentElement, $(ctx, '.mlv-main'), 'toasts mounted on .mlv-main outside hidden .mlv-canvas');
    assert.ok(toast && visible(ctx, toast), 'toast is visible while in List view');
  } finally {
    ctx.app.destroy();
  }
});

test('ArrowRight expands and ArrowLeft collapses directionally on groups and claim drawers while Space toggles', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    ctx.app.setViewMode('list', { focus: true });

    // Group row (`loop`): starts expanded.
    const loopRow = () => $(ctx, '.mlv-listview__rowmain[data-claim-key="node:loop"]');
    loopRow().focus();
    assert.equal(ctx.app.view.collapsed.has('loop'), false);
    keydown(ctx, loopRow(), 'ArrowRight');
    assert.equal(ctx.app.view.collapsed.has('loop'), false, 'ArrowRight on expanded group does not collapse');
    keydown(ctx, loopRow(), 'ArrowLeft');
    assert.equal(ctx.app.view.collapsed.has('loop'), true, 'ArrowLeft collapses expanded group');
    keydown(ctx, loopRow(), 'ArrowLeft');
    assert.equal(ctx.app.view.collapsed.has('loop'), true, 'ArrowLeft on collapsed group does not expand');
    keydown(ctx, loopRow(), 'ArrowRight');
    assert.equal(ctx.app.view.collapsed.has('loop'), false, 'ArrowRight expands collapsed group');
    keydown(ctx, loopRow(), ' ');
    assert.equal(ctx.app.view.collapsed.has('loop'), true, 'Space toggles group closed');
    keydown(ctx, loopRow(), ' ');
    assert.equal(ctx.app.view.collapsed.has('loop'), false, 'Space toggles group open');

    // Non-group claim row (`load`): select it so its drawer starts open.
    const loadRow = () => $(ctx, '.mlv-listview__rowmain[data-claim-key="node:load"]');
    loadRow().click();
    loadRow().focus();
    assert.equal(loadRow().getAttribute('aria-expanded'), 'true');
    keydown(ctx, loadRow(), 'ArrowRight');
    assert.equal(loadRow().getAttribute('aria-expanded'), 'true', 'ArrowRight on open drawer does not collapse');
    keydown(ctx, loadRow(), 'ArrowLeft');
    assert.equal(loadRow().getAttribute('aria-expanded'), 'false', 'ArrowLeft collapses open drawer');
    keydown(ctx, loadRow(), 'ArrowLeft');
    assert.equal(loadRow().getAttribute('aria-expanded'), 'false', 'ArrowLeft on collapsed drawer does not expand');
    keydown(ctx, loadRow(), 'ArrowRight');
    assert.equal(loadRow().getAttribute('aria-expanded'), 'true', 'ArrowRight expands collapsed drawer');
    keydown(ctx, loadRow(), ' ');
    assert.equal(loadRow().getAttribute('aria-expanded'), 'false', 'Space toggles drawer closed');
  } finally {
    ctx.app.destroy();
  }
});

/* ── collapse-after-expand controls & visual polish regressions ─────── */

test('row click toggles inline detail drawer while double-click opens source without collapsing', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    ctx.app.setViewMode('list', { focus: true });
    const clickRow = (key, detail = 1) => {
      const row = $(ctx, `.mlv-listview__rowmain[data-claim-key="${key}"]`);
      assert.ok(row, `row ${key} present`);
      row.dispatchEvent(new ctx.window.MouseEvent('click', { detail, bubbles: true, cancelable: true }));
    };

    // Single-click selects and expands; second single-click collapses; third re-expands.
    clickRow('node:load', 1);
    assert.deepEqual(plain(ctx.app.selection), { kind: 'node', id: 'load' });
    assert.equal($(ctx, '.mlv-listview__rowmain[data-claim-key="node:load"]').getAttribute('aria-expanded'), 'true');
    assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="node:load"]'), 'first click expands drawer');

    clickRow('node:load', 1);
    assert.deepEqual(plain(ctx.app.selection), { kind: 'node', id: 'load' }, 'stays selected on collapse');
    assert.equal($(ctx, '.mlv-listview__rowmain[data-claim-key="node:load"]').getAttribute('aria-expanded'), 'false');
    assert.equal($(ctx, '.mlv-listview__detail[data-detail-key="node:load"]'), null, 'second click collapses drawer');

    clickRow('node:load', 1);
    assert.equal($(ctx, '.mlv-listview__rowmain[data-claim-key="node:load"]').getAttribute('aria-expanded'), 'true');
    assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="node:load"]'), 'third click re-expands drawer');

    // Direct detail: 2 click on an open selected row keeps the drawer open instead of collapsing.
    clickRow('node:load', 2);
    assert.equal($(ctx, '.mlv-listview__rowmain[data-claim-key="node:load"]').getAttribute('aria-expanded'), 'true');
    assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="node:load"]'), 'detail: 2 does not collapse open drawer');

    // Real double-click sequence (detail: 1 then detail: 2) on an unselected row opens cited source and keeps drawer open.
    const beforeOpens = opens(ctx).length;
    clickRow('node:aug', 1);
    assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="node:aug"]'));
    clickRow('node:aug', 2);
    assert.equal(opens(ctx).length, beforeOpens + 1, 'double-click opens cited source');
    assert.equal(opens(ctx).at(-1).evidenceId, 'e1');
    assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="node:aug"]'), 'double-click keeps drawer open');

    // Real double-click sequence (detail: 1 then detail: 2) on an already-selected open row
    // opens cited source and restores the inline drawer instead of leaving it collapsed.
    assert.deepEqual(plain(ctx.app.selection), { kind: 'node', id: 'aug' });
    assert.equal($(ctx, '.mlv-listview__rowmain[data-claim-key="node:aug"]').getAttribute('aria-expanded'), 'true');
    const beforeSelectedDbl = opens(ctx).length;
    clickRow('node:aug', 1);
    clickRow('node:aug', 2);
    assert.equal(opens(ctx).length, beforeSelectedDbl + 1, 'double-click on already-selected open row opens cited source');
    assert.equal(opens(ctx).at(-1).evidenceId, 'e1');
    assert.equal(
      $(ctx, '.mlv-listview__rowmain[data-claim-key="node:aug"]').getAttribute('aria-expanded'),
      'true',
      'double-click on already-selected open row leaves aria-expanded true',
    );
    assert.ok(
      $(ctx, '.mlv-listview__detail[data-detail-key="node:aug"]'),
      'double-click on already-selected open row keeps detail drawer open',
    );
    // A subsequent single-click on that open row still toggles it closed.
    clickRow('node:aug', 1);
    assert.equal($(ctx, '.mlv-listview__rowmain[data-claim-key="node:aug"]').getAttribute('aria-expanded'), 'false');
    assert.equal($(ctx, '.mlv-listview__detail[data-detail-key="node:aug"]'), null);

    // Clicking a non-selected row previously expanded via disclosure selects it open, and next click collapses it.
    $(ctx, '.mlv-listview__row[data-claim-key="node:step"] .mlv-listview__disclosure').click();
    assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="node:step"]'));
    clickRow('node:step', 1);
    assert.deepEqual(plain(ctx.app.selection), { kind: 'node', id: 'step' });
    assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="node:step"]'), 'selecting pre-expanded row keeps drawer open');
    clickRow('node:step', 1);
    assert.equal($(ctx, '.mlv-listview__detail[data-detail-key="node:step"]'), null, 'second click on newly selected row collapses it');
  } finally {
    ctx.app.destroy();
  }
});

test('per-row disclosure button, group fold harmonization, and Collapse phases reset open drawers cleanly', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    ctx.app.setViewMode('list', { focus: true });

    // Per-row disclosure button toggles an unselected row without changing selection, and stays out of Tab order.
    $(ctx, '.mlv-listview__rowmain[data-claim-key="node:load"]').click();
    assert.deepEqual(plain(ctx.app.selection), { kind: 'node', id: 'load' });
    const augBtn = () => $(ctx, '.mlv-listview__row[data-claim-key="node:aug"] .mlv-listview__disclosure');
    assert.equal(augBtn().tabIndex, -1);
    assert.equal(augBtn().getAttribute('aria-expanded'), 'false');
    assert.equal(augBtn().getAttribute('aria-label'), 'Expand details');
    assert.equal(augBtn().title, 'Expand details (Space)');
    assert.ok(augBtn().querySelector('.mlv-listview__discloseicon'));

    augBtn().click();
    assert.deepEqual(plain(ctx.app.selection), { kind: 'node', id: 'load' }, 'disclosure on unselected row leaves selection unchanged');
    assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="node:aug"]'));
    assert.equal(augBtn().getAttribute('aria-expanded'), 'true');
    assert.equal(augBtn().getAttribute('aria-label'), 'Collapse details');
    assert.equal(augBtn().title, 'Collapse details (Space)');

    augBtn().click();
    assert.equal($(ctx, '.mlv-listview__detail[data-detail-key="node:aug"]'), null);
    assert.equal(augBtn().getAttribute('aria-expanded'), 'false');

    // Disclosure button on the selected row collapses and re-expands its drawer.
    const loadBtn = () => $(ctx, '.mlv-listview__row[data-claim-key="node:load"] .mlv-listview__disclosure');
    assert.equal(loadBtn().getAttribute('aria-expanded'), 'true');
    loadBtn().click();
    assert.equal($(ctx, '.mlv-listview__detail[data-detail-key="node:load"]'), null);
    assert.equal(loadBtn().getAttribute('aria-expanded'), 'false');
    loadBtn().click();
    assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="node:load"]'));
    assert.equal(loadBtn().getAttribute('aria-expanded'), 'true');

    // Group fold harmonizes with open group detail drawers on both collapse and expand.
    $(ctx, '.mlv-listview__rowmain[data-claim-key="node:loop"]').click();
    assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="node:loop"]'), 'group selected with drawer open');
    $(ctx, '.mlv-listview__row[data-claim-key="node:loop"] .mlv-listview__fold').click();
    assert.equal(ctx.app.view.collapsed.has('loop'), true, 'group children collapsed');
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="node:step"]'), null, 'child step hidden');
    assert.equal($(ctx, '.mlv-listview__detail[data-detail-key="node:loop"]'), null, 'group drawer collapsed alongside children');

    // Re-open the collapsed group's drawer, then expand the group via fold: drawer collapses so child steps appear directly below.
    $(ctx, '.mlv-listview__rowmain[data-claim-key="node:loop"]').click();
    assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="node:loop"]'));
    $(ctx, '.mlv-listview__row[data-claim-key="node:loop"] .mlv-listview__fold').click();
    assert.equal(ctx.app.view.collapsed.has('loop'), false, 'group expanded');
    assert.ok($(ctx, '.mlv-listview__row[data-claim-key="node:step"]'), 'child step shown immediately');
    assert.equal($(ctx, '.mlv-listview__detail[data-detail-key="node:loop"]'), null, 'selected group drawer collapsed on group expand');

    // Toolbar Collapse phases resets all open drawers (selected and manually expanded).
    $(ctx, '.mlv-listview__rowmain[data-claim-key="node:load"]').click();
    $(ctx, '.mlv-listview__row[data-claim-key="node:aug"] .mlv-listview__disclosure').click();
    assert.equal($$(ctx, '.mlv-listview__detail').length, 2);
    $(ctx, '.mlv-listview__expandbtn').click();
    assert.equal($$(ctx, '.mlv-listview__row').length, 0);
    $(ctx, '.mlv-listview__expandbtn').click();
    assert.equal($$(ctx, '.mlv-listview__detail').length, 0, 'Collapse phases clears open drawers before re-expanding');
  } finally {
    ctx.app.destroy();
  }
});

test('ReviewWalk hides top list filter pills, moves focus from toolbar Quotes button to walked row on r, and keeps focus in walkbar when stepping there', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    ctx.app.setViewMode('list', { focus: true });
    const filters = $(ctx, '.mlv-listview__filters');
    assert.equal(filters.hidden, false);
    assert.equal(visible(ctx, filters), true);

    // Focus toolbar Quotes button and press r -> top filter pills hide and focus lands on walked row.
    const quotesBtn = $(ctx, '.mlv-listview__quotesbtn');
    quotesBtn.focus();
    assert.equal(ctx.document.activeElement, quotesBtn);
    keydown(ctx, quotesBtn, 'r');
    assert.equal(ctx.app.walk.active, true);
    assert.equal(filters.hidden, true, 'list filter pills hidden during ReviewWalk');
    assert.equal(visible(ctx, filters), false, 'list filter pills have display: none when hidden');
    assert.equal(ctx.document.activeElement.getAttribute('data-claim-key'), 'node:aug', 'focus moved from Quotes button onto active walked row');
    assert.ok($$(ctx, '.mlv-listview__filter').every((b) => b.tabIndex === -1), 'hidden filter pills removed from roving toolbar');
    assert.equal(quotesBtn.tabIndex, 0, 'toolbar tab stop shifted to first visible action');

    // Stepping via walkbar Next button keeps focus inside the walkbar instead of stealing it to the row.
    const nextBtn = $(ctx, '.mlv-walkbar__step--next');
    assert.ok(nextBtn);
    nextBtn.focus();
    nextBtn.click();
    assert.deepEqual(plain(ctx.app.walk.current()), { kind: 'edge', id: 'c2' });
    assert.ok($(ctx, '.mlv-walkbar').contains(ctx.document.activeElement), 'focus stayed in walkbar when stepping from walkbar');

    // Ending walk restores the top filter pills.
    keydown(ctx, ctx.document.activeElement, 'Escape');
    assert.equal(ctx.app.walk.active, false);
    assert.equal(filters.hidden, false, 'list filter pills restored after walk');
    assert.equal(visible(ctx, filters), true);
  } finally {
    ctx.app.destroy();
  }
});

test('ReviewWalk overrides hidden List view filter pill so WalkBar All claims shows all claims and restores the prior filter on exit', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    ctx.app.setViewMode('list', { focus: true });
    assert.equal($$(ctx, '.mlv-listview__row').length, 12, 'precondition: all 12 claims shown');

    // Narrow List view to Not observed (4 claims).
    $(ctx, '.mlv-listview__filter[data-list-filter="notObserved"]').click();
    assert.equal($(ctx, '.mlv-listview__filter[data-list-filter="notObserved"]').getAttribute('aria-pressed'), 'true');
    assert.equal($$(ctx, '.mlv-listview__row').length, 4, 'Not observed narrows List view to 4 rows');

    // Start ReviewWalk with r -> top list filter pills hide and List view does not stay silently narrowed.
    const startRow = $(ctx, '.mlv-listview__rowmain[tabindex="0"]');
    startRow.focus();
    keydown(ctx, startRow, 'r');
    assert.equal(ctx.app.walk.active, true);
    assert.equal($(ctx, '.mlv-listview__filters').hidden, true, 'list filter pills hidden during walk');
    assert.equal($$(ctx, '.mlv-listview__row').length, 12, 'all 12 claims visible while WalkBar owns filtering');

    // Switch WalkBar to All claims while still on a not-observed claim -> all 12 claims remain rendered cleanly.
    const walkAllBtn = $(ctx, '.mlv-walkbar__filter[data-walk-filter="all"]');
    assert.ok(walkAllBtn);
    walkAllBtn.click();
    assert.equal(walkAllBtn.getAttribute('aria-pressed'), 'true');
    assert.equal($$(ctx, '.mlv-listview__row').length, 12, 'switching WalkBar to All claims renders all 12 claims');
    assert.equal(
      $(ctx, '.mlv-listview__item[data-claim-key="edge:c1"]').style.getPropertyValue('--mlv-list-depth'),
      '1',
      'edge indentation matches full view during walk',
    );

    // Exiting ReviewWalk restores the prior List view filter pill and narrowed rows.
    keydown(ctx, ctx.document.activeElement, 'Escape');
    assert.equal(ctx.app.walk.active, false);
    assert.equal($(ctx, '.mlv-listview__filters').hidden, false, 'list filter pills visible again after walk');
    assert.equal($(ctx, '.mlv-listview__filter[data-list-filter="notObserved"]').getAttribute('aria-pressed'), 'true');
    assert.equal($$(ctx, '.mlv-listview__row').length, 4, 'prior Not observed filter restored on walk exit');
  } finally {
    ctx.app.destroy();
  }
});

test('narrow 541 px bottom sheet stays collapsed in List view on finding click, ReviewWalk, and revealClaim, while b and tab click still open it', async () => {
  const ctx = await mount(doc(), { width: 541 });
  try {
    ctx.app.setViewMode('list', { focus: true });
    const rail = $(ctx, '.mlv-rail');
    assert.equal(rail.getAttribute('data-mode'), 'sheet');
    assert.equal(rail.getAttribute('data-expanded'), 'false', 'sheet starts collapsed at 541 px');

    // Clicking a finding row opens its inline List view drawer without popping up the bottom sheet.
    $(ctx, '.mlv-listview__rowmain[data-claim-key="issue:f-amp"]').click();
    assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="issue:f-amp"]'), 'inline finding drawer opened');
    assert.equal(rail.getAttribute('data-expanded'), 'false', 'finding click keeps narrow sheet collapsed in List view');

    // Starting ReviewWalk keeps the narrow sheet collapsed in List view.
    const row = $(ctx, '.mlv-listview__rowmain[tabindex="0"]');
    row.focus();
    keydown(ctx, row, 'r');
    assert.equal(ctx.app.walk.active, true);
    assert.equal(rail.getAttribute('data-expanded'), 'false', 'ReviewWalk keeps narrow sheet collapsed in List view');
    keydown(ctx, ctx.document.activeElement, 'Escape');

    // Reveal in Diagram keeps the narrow sheet collapsed in List view.
    assert.equal(ctx.app.revealClaim({ kind: 'node', id: 'sched' }), true);
    assert.equal(rail.getAttribute('data-expanded'), 'false', 'revealClaim keeps narrow sheet collapsed in List view');

    // Explicit b key toggles the sheet open and closed.
    keydown(ctx, ctx.document.activeElement, 'b');
    assert.equal(rail.getAttribute('data-expanded'), 'true', 'b explicitly opens narrow sheet in List view');
    keydown(ctx, ctx.document.activeElement, 'b');
    assert.equal(rail.getAttribute('data-expanded'), 'false', 'b collapses narrow sheet again');

    // Clicking a rail tab explicitly opens the sheet.
    $(ctx, '.mlv-rail__tab[data-tab="about"]').click();
    assert.equal(rail.getAttribute('data-expanded'), 'true', 'clicking a rail tab explicitly opens narrow sheet');
  } finally {
    ctx.app.destroy();
  }
});

test('status bar hides canvas zoom readout in List view and shows it again in Canvas view', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    const zoom = $(ctx, '.mlv-status .mlv-zoom');
    assert.ok(zoom);
    assert.equal(cascadeWinner(CSS, zoom, 'display').value, 'inline-flex', 'zoom readout visible in Canvas view');

    ctx.app.setViewMode('list');
    assert.equal(cascadeWinner(CSS, zoom, 'display').value, 'none', 'zoom readout hidden in List view');

    ctx.app.setViewMode('canvas');
    assert.equal(cascadeWinner(CSS, zoom, 'display').value, 'inline-flex', 'zoom readout visible again in Canvas view');
  } finally {
    ctx.app.destroy();
  }
});

test('inline quote headers split dir/base, code lines soft-wrap with hanging indent, and revealClaim centers while arrows use nearest', async () => {
  const nestedDoc = doc({
    evidence: [
      {
        id: 'e1',
        file: 'samples/image_classification/data_loader.py',
        line: 29,
        endLine: 30,
        quote: 'loader = DataLoader(dataset, batch_size=64, num_workers=4, pin_memory=True)\nreturn loader',
      },
      { id: 'e2', file: 'train.py', line: 9, endLine: 9, quote: 'opt.step()' },
      { id: 'e3', file: 'train.py', line: 15, endLine: 15, quote: 'scheduler.step()' },
    ],
    verification: {
      publishedAt: '2026-10-01T00:00:00Z',
      files: { 'samples/image_classification/data_loader.py': sha256('a'), 'train.py': sha256('b') },
    },
  });
  const ctx = await mount(nestedDoc, { width: 541 });
  const scrollCalls = [];
  const origScroll = ctx.window.HTMLElement.prototype.scrollIntoView;
  ctx.window.HTMLElement.prototype.scrollIntoView = function (arg) {
    scrollCalls.push({ key: this.getAttribute('data-claim-key'), arg });
  };
  try {
    ctx.app.setViewMode('list', { focus: true });
    $(ctx, '.mlv-listview__rowmain[data-claim-key="node:aug"]').click();
    const quotes = $$(ctx, '.mlv-listview__detail[data-detail-key="node:aug"] .mlv-listview__quote');
    assert.equal(quotes.length, 2);

    // Quote 1 has directory prefix -> split into .mlv-listview__qdir + .mlv-listview__qbase.
    assert.equal(quotes[0].querySelector('.mlv-listview__qdir').textContent, 'samples/image_classification/');
    assert.equal(quotes[0].querySelector('.mlv-listview__qbase').textContent, 'data_loader.py');
    assert.equal(quotes[0].querySelector('.mlv-listview__qat').textContent, ', lines 29–30');

    // Quote 2 has no slash -> only .mlv-listview__qbase (no .mlv-listview__qdir).
    assert.equal(quotes[1].querySelector('.mlv-listview__qdir'), null);
    assert.equal(quotes[1].querySelector('.mlv-listview__qbase').textContent, 'train.py');

    // Code lines preserve exact newline in textContent and carry soft-wrap flex rules.
    const pre = quotes[0].querySelector('.mlv-listview__qpre');
    assert.equal(pre.textContent, '29loader = DataLoader(dataset, batch_size=64, num_workers=4, pin_memory=True)\n30return loader');
    assert.equal(cascadeWinner(CSS, pre, 'overflow-x').value, 'hidden');
    assert.equal(cascadeWinner(CSS, pre, 'white-space').value, 'normal');
    assert.equal(cascadeWinner(CSS, pre.querySelector('.mlv-listview__qline'), 'display').value, 'flex');
    assert.equal(cascadeWinner(CSS, pre.querySelector('.mlv-listview__qcode'), 'white-space').value, 'pre-wrap');
    assert.equal(cascadeWinner(CSS, pre.querySelector('.mlv-listview__qcode'), 'overflow-wrap').value, 'anywhere');
    assert.equal(cascadeWinner(CSS, quotes[0].querySelector('.mlv-listview__qbase'), 'overflow-wrap').value, 'break-word');
    assert.equal(cascadeWinner(CSS, quotes[0].querySelector('.mlv-listview__qat'), 'white-space').value, 'nowrap');
    assert.equal(cascadeWinner(CSS, quotes[0].querySelector('.mlv-listview__qdir'), 'overflow-wrap').value, 'anywhere');

    // Compact loc pill & non-wrapping rowlead/rowmain CSS rules.
    const augRow = $(ctx, '.mlv-listview__row[data-claim-key="node:aug"]');
    assert.equal(cascadeWinner(CSS, augRow.querySelector('.mlv-listview__rowlead'), 'flex').value, '1 1 280px');
    assert.equal(cascadeWinner(CSS, augRow.querySelector('.mlv-listview__rowmain'), 'flex').value, '1 1 0');
    assert.equal(cascadeWinner(CSS, augRow.querySelector('.mlv-listview__loc'), 'max-width').value, '190px');
    assert.equal(
      cascadeWinner(CSS, augRow.querySelector('.mlv-listview__disclosure .mlv-listview__discloseicon'), 'transform').value,
      'rotate(-90deg)',
    );

    // Scroll positioning: revealClaim centers, while ArrowDown/ArrowUp/Home/End keep nearest.
    scrollCalls.length = 0;
    ctx.app.revealClaim({ kind: 'node', id: 'sched' });
    assert.ok(scrollCalls.length >= 1);
    assert.deepEqual(plain(scrollCalls.at(-1)), { key: 'node:sched', arg: { block: 'center' } });

    scrollCalls.length = 0;
    const schedRow = $(ctx, '.mlv-listview__rowmain[data-claim-key="node:sched"]');
    schedRow.focus();
    keydown(ctx, schedRow, 'ArrowUp');
    assert.deepEqual(plain(scrollCalls.at(-1).arg), { block: 'nearest' });
    keydown(ctx, ctx.document.activeElement, 'Home');
    assert.deepEqual(plain(scrollCalls.at(-1).arg), { block: 'nearest' });
  } finally {
    ctx.window.HTMLElement.prototype.scrollIntoView = origScroll;
    ctx.app.destroy();
  }
});

/* ── print CSS & bundle safety ───────────────────────────────────────── */

test('built print stylesheet formats List view cleanly and hides interactive controls', () => {
  const printIdx = CSS.lastIndexOf('@media print');
  assert.ok(printIdx >= 0, 'dist/mlview.css has @media print block');
  const printBlock = CSS.slice(printIdx);
  assert.match(printBlock, /\.mlv-listview__bar\b/, 'hides list view toolbar in print');
  assert.match(printBlock, /\.mlv-root\[data-view=list\] \.mlv-listview\b|\.mlv-root\[data-view="list"\] \.mlv-listview\b/, 'releases list view container in print');
  assert.match(printBlock, /\.mlv-root\[data-view=list\] \.mlv-listview__body\b|\.mlv-root\[data-view="list"\] \.mlv-listview__body\b/, 'releases list view scroll body in print');
  assert.match(printBlock, /\.mlv-root\[data-view=list\] \.mlv-listview__phase\b|\.mlv-root\[data-view="list"\] \.mlv-listview__phase\b/, 'releases list view phase overflow in print');
  assert.match(printBlock, /\.mlv-root\[data-view=list\] \.mlv-canvas\b|\.mlv-root\[data-view="list"\] \.mlv-canvas\b/, 'keeps canvas hidden when printing list view');
  assert.match(printBlock, /\.mlv-listview__item[^{]*\{[^}]*break-inside:\s*avoid/, 'avoids splitting list items across printed pages');
});

test('listview source and built bundle contain zero forbidden DOM or code-eval sinks', () => {
  const forbidden = [
    ['innerHTML', /innerHTML/],
    ['outerHTML', /outerHTML/],
    ['insertAdjacentHTML', /insertAdjacentHTML/],
    ['document.write', /document\.write/],
    ['eval(', /(?<![\w$.])eval\s*\(/],
    ['new Function', /new\s+Function\b/],
  ];
  for (const [label, source] of [['webview/src/ui/listview.ts', LISTVIEW_SRC], ['webview/dist/mlview.js', BUNDLE_JS]]) {
    for (const [name, pattern] of forbidden) {
      assert.doesNotMatch(source, pattern, `${label} must not contain ${name}`);
    }
  }
});

/* ── ARIA structure, focus preservation, filters & cross-surface integration ── */

test('List view rows have zero nested interactive controls, consistent aria-expanded, keyboard-reachable actions, and arrow navigation from row buttons', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    ctx.app.setViewMode('list', { focus: true });
    const listRoot = $(ctx, '.mlv-listview');

    // No [role="button"] or <button> may nest another interactive element.
    const nested = listRoot.querySelectorAll(
      '[role="button"] button, [role="button"] a[href], [role="button"] input, [role="button"] select, [role="button"] textarea, [role="button"] [role="button"], [role="button"] [tabindex], button [role="button"], button button',
    );
    assert.equal(nested.length, 0, 'zero nested interactive descendants inside List view buttons');

    // Quotes toggle ON keeps rowmain[aria-expanded] synchronized with disclosure[aria-expanded] on unselected cited rows.
    $(ctx, '.mlv-listview__quotesbtn').click();
    const augMain = () => $(ctx, '.mlv-listview__rowmain[data-claim-key="node:aug"]');
    const augDisclose = () => $(ctx, '.mlv-listview__row[data-claim-key="node:aug"] .mlv-listview__disclosure');
    assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="node:aug"]'), 'Quotes preview drawer shown');
    assert.equal(augMain().getAttribute('aria-expanded'), 'false', 'rowmain reports false when only quote preview is shown');
    assert.equal(augDisclose().getAttribute('aria-expanded'), 'false', 'disclosure matches rowmain');
    augMain().focus();
    keydown(ctx, augMain(), ' ');
    assert.equal(augMain().getAttribute('aria-expanded'), 'true', 'Space expands full details');
    assert.equal(augDisclose().getAttribute('aria-expanded'), 'true');
    keydown(ctx, augMain(), 'ArrowLeft');
    assert.equal(augMain().getAttribute('aria-expanded'), 'false', 'ArrowLeft collapses full details back to quote preview');
    $(ctx, '.mlv-listview__quotesbtn').click();

    // Group row aria-expanded matches fold button state (not drawer state) and has keyboard-reachable detail disclosure & Show on canvas.
    const loopMain = () => $(ctx, '.mlv-listview__rowmain[data-claim-key="node:loop"]');
    const loopFold = () => $(ctx, '.mlv-listview__row[data-claim-key="node:loop"] .mlv-listview__fold');
    const loopDisclose = () => $(ctx, '.mlv-listview__row[data-claim-key="node:loop"] .mlv-listview__disclosure');
    const loopToCanvas = () => $(ctx, '.mlv-listview__row[data-claim-key="node:loop"] .mlv-listview__tocanvas');
    loopMain().click();
    loopMain().focus();
    assert.equal(loopMain().getAttribute('aria-expanded'), 'true');
    assert.equal(loopFold().getAttribute('aria-expanded'), 'true');
    assert.equal(loopDisclose().title, 'Collapse details', 'group disclosure title does not claim (Space)');
    assert.equal(loopToCanvas().tabIndex, 0, 'Show on canvas is keyboard-reachable on the active row');
    assert.equal(loopDisclose().tabIndex, 0, 'group detail disclosure is keyboard-reachable on the active row');
    assert.equal(
      $(ctx, '.mlv-listview__row[data-claim-key="node:load"] .mlv-listview__tocanvas').tabIndex,
      -1,
      'inactive row actions stay out of Tab order',
    );

    // Collapsing and re-expanding a selected group via keyboard does not deadlock its detail drawer: disclosure opens it.
    keydown(ctx, loopMain(), 'ArrowLeft');
    assert.equal(loopMain().getAttribute('aria-expanded'), 'false');
    assert.equal(loopFold().getAttribute('aria-expanded'), 'false');
    assert.equal($(ctx, '.mlv-listview__detail[data-detail-key="node:loop"]'), null);
    keydown(ctx, loopMain(), 'ArrowRight');
    assert.equal(loopMain().getAttribute('aria-expanded'), 'true');
    assert.equal(loopFold().getAttribute('aria-expanded'), 'true');
    loopDisclose().focus();
    loopDisclose().click();
    assert.ok($(ctx, '.mlv-listview__detail[data-detail-key="node:loop"]'), 'group detail drawer re-opened via disclosure');
    assert.equal(loopDisclose().getAttribute('aria-expanded'), 'true');

    // Focusing .mlv-listview__loc and pressing ArrowDown advances cleanly to the next claim row.
    const loadLoc = $(ctx, '.mlv-listview__row[data-claim-key="node:load"] .mlv-listview__loc');
    loadLoc.focus();
    keydown(ctx, loadLoc, 'ArrowDown');
    assert.equal(ctx.document.activeElement.getAttribute('data-claim-key'), 'edge:c1');
    assert.deepEqual(plain(ctx.app.selection), { kind: 'edge', id: 'c1' });
  } finally {
    ctx.app.destroy();
  }
});

test('ListView.render preserves focus across detail controls, ReviewWalk quotes, Clear filters, empty state, disappearing phase headers, toolbar controls, and Challenge/Refine', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    ctx.app.setViewMode('list', { focus: true });

    // 1a. ReviewWalk inline quote Open preserves focus on that Open button (never body).
    const first = $(ctx, '.mlv-listview__rowmain[tabindex="0"]');
    first.focus();
    keydown(ctx, first, 'r');
    const qOpen = $(ctx, '.mlv-listview__detail[data-detail-key="node:aug"] .mlv-listview__qopen[data-evidence-id="e2"]');
    qOpen.focus();
    qOpen.click();
    assert.equal(ctx.document.activeElement.getAttribute('data-evidence-id'), 'e2', 'focus stays on rebuilt quote Open button during walk');
    assert.notEqual(ctx.document.activeElement, ctx.document.body);
    keydown(ctx, ctx.document.activeElement, 'Escape');

    // 1b. Host stale frame while focused on drawer Challenge button keeps focus on Challenge.
    $(ctx, '.mlv-listview__rowmain[data-claim-key="node:step"]').click();
    const challengeStep = $(ctx, '.mlv-listview__detail[data-detail-key="node:step"] .mlv-listview__challenge');
    challengeStep.focus();
    ctx.bridge.send({ v: 1, type: 'stale', files: [{ path: 'data.py', reason: 'changed' }] });
    assert.ok(ctx.document.activeElement.classList.contains('mlv-listview__challenge'), 'focus stays on Challenge after stale re-render');
    ctx.bridge.send({ v: 1, type: 'stale', files: [] });

    // 1c. Pressing Escape while focused on a drawer flow link moves focus to the owning row (never body).
    const flowLink = $(ctx, '.mlv-listview__detail[data-detail-key="node:step"] .mlv-listview__flowlink');
    flowLink.focus();
    keydown(ctx, flowLink, 'Escape');
    assert.equal(ctx.document.activeElement.getAttribute('data-claim-key'), 'node:step', 'Escape from drawer flow link lands on owning row');

    // 1d. Expanding an unselected row and clicking Challenge returns focus inside List view on Escape (even after stale rebuild).
    $(ctx, '.mlv-listview__rowmain[data-claim-key="node:load"]').click();
    $(ctx, '.mlv-listview__row[data-claim-key="node:aug"] .mlv-listview__disclosure').click();
    const augChallenge = $(ctx, '.mlv-listview__detail[data-detail-key="node:aug"] .mlv-listview__challenge');
    augChallenge.focus();
    augChallenge.click();
    assert.equal($(ctx, '.mlv-workflow__composer').hidden, false);
    // Trigger a List view rebuild while composer is open so the original opener element is detached.
    ctx.bridge.send({ v: 1, type: 'stale', files: [{ path: 'data.py', reason: 'changed' }] });
    keydown(ctx, ctx.document.activeElement, 'Escape');
    assert.equal($(ctx, '.mlv-workflow__composer').hidden, true);
    assert.ok($(ctx, '.mlv-listview').contains(ctx.document.activeElement), 'composer Escape returns focus into List view after rebuild');
    assert.ok(ctx.document.activeElement.classList.contains('mlv-listview__challenge'));
    ctx.bridge.send({ v: 1, type: 'stale', files: [] });

    // 2 & 3. Filtering last visible row into empty state focuses Clear filters; activating Clear filters focuses a visible row.
    $(ctx, '.mlv-listview__filter[data-list-filter="findings"]').click();
    $(ctx, '.mlv-chip--sev[data-severity="medium"]').click();
    $(ctx, '.mlv-chip--sev[data-severity="low"]').click();
    const soleRow = $(ctx, '.mlv-listview__rowmain[data-claim-key="issue:f-amp"]');
    soleRow.focus();
    keydown(ctx, soleRow, '1'); // toggles high off -> empty state
    assert.equal($$(ctx, '.mlv-listview__row').length, 0);
    const clearBtn = $(ctx, '.mlv-listview__clearbtn');
    assert.equal(ctx.document.activeElement, clearBtn, 'empty state moves focus to Clear filters button');
    clearBtn.click();
    assert.ok($$(ctx, '.mlv-listview__row').length > 0);
    assert.ok(ctx.document.activeElement.classList.contains('mlv-listview__rowmain'), 'Clear filters moves focus to active visible row');

    // 4. Focusing Workflow findings phase header and toggling low severity off moves focus to a remaining phase header.
    const wfHead = $(ctx, '.mlv-listview__phase--workflow .mlv-listview__phasehead');
    wfHead.focus();
    keydown(ctx, wfHead, '3');
    assert.equal($(ctx, '.mlv-listview__phase--workflow'), null);
    assert.ok(ctx.document.activeElement.classList.contains('mlv-listview__phasehead'), 'disappearing phase header moves focus to remaining phase header');
    keydown(ctx, ctx.document.activeElement, '3');

    // 5. Hiding Changed files toolbar button while focused moves focus to an active visible toolbar button.
    ctx.bridge.send({ v: 1, type: 'stale', files: [{ path: 'data.py', reason: 'changed' }] });
    const changedBtn = $(ctx, '.mlv-listview__filter[data-list-filter="changed"]');
    assert.equal(changedBtn.hidden, false);
    changedBtn.focus();
    ctx.bridge.send({ v: 1, type: 'stale', files: [] });
    assert.equal(changedBtn.hidden, true);
    assert.notEqual(ctx.document.activeElement, changedBtn);
    assert.ok($(ctx, '.mlv-listview__bar').contains(ctx.document.activeElement), 'hidden toolbar button moves focus to active toolbar control');
    assert.equal(ctx.document.activeElement.hidden, false);
  } finally {
    ctx.app.destroy();
  }
});

test('revealedClaim does not leak past List view filter pills, header search queries, or severity toggles', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    // Select observed step on Canvas, switch to List view, then filter.
    ctx.app.select({ kind: 'node', id: 'load' });
    ctx.app.setViewMode('list', { focus: true });

    $(ctx, '.mlv-listview__filter[data-list-filter="findings"]').click();
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="node:load"]'), null, 'observed step excluded under Findings');
    assert.deepEqual(
      $$(ctx, '.mlv-listview__row').map((r) => r.getAttribute('data-claim-key')),
      ['issue:f-shuffle', 'issue:f-amp', 'issue:f-seed'],
    );

    $(ctx, '.mlv-listview__filter[data-list-filter="notObserved"]').click();
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="node:load"]'), null, 'observed step excluded under Not observed');

    $(ctx, '.mlv-listview__filter[data-list-filter="all"]').click();
    const input = $(ctx, '.mlv-search .mlv-input');
    input.value = 'completely-nonexistent-query-xyz';
    input.dispatchEvent(new ctx.window.Event('input', { bubbles: true }));
    assert.equal($$(ctx, '.mlv-listview__row').length, 0, 'non-matching query produces empty state');
    assert.ok($(ctx, '.mlv-listview__clearbtn'), 'Clear filters button rendered');
    $(ctx, '.mlv-listview__clearbtn').click();

    // Revealing a high finding then toggling high severity OFF hides it cleanly.
    ctx.app.revealClaim({ kind: 'issue', id: 'f-amp' });
    assert.ok($(ctx, '.mlv-listview__row[data-claim-key="issue:f-amp"]'));
    $(ctx, '.mlv-chip--sev[data-severity="high"]').click();
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="issue:f-amp"]'), null, 'toggling high off hides previously revealed high finding');
  } finally {
    ctx.app.destroy();
  }
});

test('n and p finding navigation in List view moves DOM focus so Enter opens the navigated finding, while rail clicks keep rail focus', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    ctx.app.setViewMode('list', { focus: true });
    const loadMain = $(ctx, '.mlv-listview__rowmain[data-claim-key="node:load"]');
    loadMain.focus();
    keydown(ctx, loadMain, 'n');
    assert.deepEqual(plain(ctx.app.selection), { kind: 'issue', id: 'f-amp' });
    assert.equal(ctx.document.activeElement.getAttribute('data-claim-key'), 'issue:f-amp', 'n moves DOM focus to navigated finding');
    assert.equal(ctx.document.activeElement.tabIndex, 0);

    const beforeOpens = opens(ctx).length;
    keydown(ctx, ctx.document.activeElement, 'Enter');
    assert.equal(opens(ctx).length, beforeOpens + 1);
    assert.equal(opens(ctx).at(-1).evidenceId, 'e2', 'Enter opens the navigated finding evidence (train.py), not previous row');

    // Clicking a finding inside the Findings rail tab keeps focus in the rail.
    ctx.app.setRailTab('issues');
    const railShuffle = $(ctx, '.mlv-issue[data-issue-id="f-shuffle"]');
    railShuffle.focus();
    railShuffle.click();
    assert.ok($(ctx, '.mlv-rail').contains(ctx.document.activeElement), 'clicking in Findings rail preserves rail focus');
  } finally {
    ctx.app.destroy();
  }
});

test('WalkFar stays cleared and silent in List view, and MoreMenu zoomsel/z frames edges and cited findings while disabling workflow-only findings', async () => {
  const ctx = await mount(doc(), { width: 1440 });
  try {
    // Set up canvas walk on a connection and force a far state before switching to List view.
    ctx.app.walk.start('all');
    ctx.app.select({ kind: 'edge', id: 'c2' });
    ctx.app.view.viewport.set({ x: -2000, y: -2000, zoom: 2 });
    ctx.app.far.sync();
    ctx.app.setViewMode('list', { focus: true });

    const farBtn = $(ctx, '.mlv-walkbar__far');
    const farIdle = $(ctx, '.mlv-walkbar__faridle');
    assert.equal(farBtn.hidden, true, 'far button hidden in List view');
    assert.equal(farIdle.textContent, '', 'far idle text cleared in List view');
    assert.equal(ctx.app.far.announcement(), '', 'no far announcement in List view');

    const beforeVp = plain(ctx.app.viewportState);
    assert.equal(ctx.app.far.otherEnd(), false, 'WalkFar.otherEnd no-ops in List view');
    assert.equal(ctx.app.far.arrow('ArrowRight'), false, 'WalkFar.arrow no-ops in List view');
    assert.deepEqual(plain(ctx.app.viewportState), beforeVp, 'hidden canvas viewport unchanged by WalkFar in List view');
    ctx.app.walk.stop();

    // MoreMenu phaseindex is unavailable in List view and available again on Canvas.
    openMore(ctx);
    const phaseItem = $(ctx, '[data-more-item="phaseindex"]');
    assert.equal(phaseItem.disabled, true, 'Phase index disabled in List view');
    assert.equal(phaseItem.getAttribute('aria-checked'), 'false');
    assert.equal(phaseItem.querySelector('.mlv-moremenu__note').textContent, 'Canvas view only');
    $(ctx, '.mlv-btn--more').click(); // close

    // Workflow-level finding (no nodeIds or edgeIds): zoomsel disabled and z stays in List view.
    $(ctx, '.mlv-listview__rowmain[data-claim-key="issue:f-seed"]').click();
    openMore(ctx);
    assert.equal($(ctx, '[data-more-item="zoomsel"]').disabled, true, 'workflow-only finding disables Zoom to selection');
    $(ctx, '.mlv-btn--more').click();
    keydown(ctx, $(ctx, '.mlv-listview__rowmain[data-claim-key="issue:f-seed"]'), 'z');
    assert.equal(ctx.app.viewMode, 'list', 'z on workflow-only finding does not switch views');

    // Connection selected in List view: zoomsel enabled and z switches to Canvas and frames the edge.
    $(ctx, '.mlv-listview__rowmain[data-claim-key="edge:c1"]').click();
    openMore(ctx);
    assert.equal($(ctx, '[data-more-item="zoomsel"]').disabled, false, 'connection enables Zoom to selection');
    ctx.app.view.viewport.set({ x: -3000, y: -3000, zoom: 0.25 });
    $(ctx, '[data-more-item="zoomsel"]').click();
    assert.equal(ctx.app.viewMode, 'canvas', 'Zoom to selection on edge switches to Canvas');
    assert.notEqual(ctx.app.viewportState.x, -3000, 'edge framed on Canvas');

    // Edge-only finding also frames cleanly from List view via z.
    const edgeFindingDoc = doc({
      findings: [
        ...doc().findings,
        {
          id: 'f-edge-only',
          title: 'Edge contract mismatch',
          message: 'Tensor shape changes on c2.',
          severity: 'medium',
          nodeIds: [],
          edgeIds: ['c2'],
          basis: 'observed',
          evidence: ['e2'],
        },
      ],
    });
    ctx.app.setWorkflow(edgeFindingDoc);
    ctx.app.setViewMode('list', { focus: true });
    $(ctx, '.mlv-listview__rowmain[data-claim-key="issue:f-edge-only"]').click();
    openMore(ctx);
    assert.equal($(ctx, '[data-more-item="zoomsel"]').disabled, false, 'edge-only finding enables Zoom to selection');
    $(ctx, '.mlv-btn--more').click();
    ctx.app.view.viewport.set({ x: -3000, y: -3000, zoom: 0.25 });
    keydown(ctx, $(ctx, '.mlv-listview__rowmain[data-claim-key="issue:f-edge-only"]'), 'z');
    assert.equal(ctx.app.viewMode, 'canvas');
    assert.notEqual(ctx.app.viewportState.x, -3000, 'edge-only finding framed on Canvas');
  } finally {
    ctx.app.destroy();
  }
});

test('remount restores searchInput value and open state, ShortcutSheet/Overview restore focus cleanly, and hidden canvas ignores resize and collapse viewport mutation', async () => {
  const ctx = await mount(doc(), { width: 541 });
  let savedWithQuery;
  try {
    // 1. Hidden canvas resize guard: give canvas a 541x740 rect, switch to List view (0x0 while hidden), resize window.
    const canvas = $(ctx, '.mlv-canvas');
    let canvasRect = { x: 0, y: 0, top: 0, left: 0, width: 541, height: 740, right: 541, bottom: 740 };
    canvas.getBoundingClientRect = () => (canvas.hidden ? { x: 0, y: 0, top: 0, left: 0, width: 0, height: 0, right: 0, bottom: 0 } : canvasRect);
    ctx.app.view.handleResize();
    const vpBeforeList = plain(ctx.app.viewportState);

    ctx.app.setViewMode('list', { focus: true });
    ctx.window.dispatchEvent(new ctx.window.Event('resize'));
    assert.deepEqual(plain(ctx.app.viewportState), vpBeforeList, 'window resize while canvas is hidden does not corrupt viewport');
    assert.deepEqual(plain(ctx.app.getState().viewport), vpBeforeList);

    // Group collapse in List view does not mutate hidden canvas viewport.
    $(ctx, '.mlv-listview__row[data-claim-key="node:loop"] .mlv-listview__fold').click();
    assert.deepEqual(plain(ctx.app.viewportState), vpBeforeList, 'group collapse in List view leaves hidden canvas viewport untouched');
    $(ctx, '.mlv-listview__row[data-claim-key="node:loop"] .mlv-listview__fold').click();

    // 2. ShortcutSheet (?) close restores focus to List view even after a stale rebuild detaches the opener.
    const loadMain = $(ctx, '.mlv-listview__rowmain[data-claim-key="node:load"]');
    loadMain.focus();
    keydown(ctx, loadMain, '?');
    assert.equal(ctx.app.sheet.open, true);
    ctx.bridge.send({ v: 1, type: 'stale', files: [{ path: 'data.py', reason: 'changed' }] });
    keydown(ctx, ctx.document.activeElement, 'Escape');
    assert.equal(ctx.app.sheet.open, false);
    assert.ok($(ctx, '.mlv-listview').contains(ctx.document.activeElement), 'closing ? after list rebuild focuses connected List view row');
    assert.ok(ctx.document.activeElement.classList.contains('mlv-listview__rowmain'));
    ctx.bridge.send({ v: 1, type: 'stale', files: [] });

    // 3. Shift+0 (PhaseOverview) from List view -> Escape focuses visible canvas (not hidden List view or body).
    const row = $(ctx, '.mlv-listview__rowmain[tabindex="0"]');
    row.focus();
    keydown(ctx, row, '0', { shiftKey: true });
    assert.equal(ctx.app.viewMode, 'canvas');
    assert.equal(ctx.app.view.overviewOpen, true);
    keydown(ctx, ctx.document.activeElement, 'Escape');
    assert.equal(ctx.app.view.overviewOpen, false);
    assert.equal($(ctx, '.mlv-listview').contains(ctx.document.activeElement), false, 'overview Escape never focuses hidden List view');
    assert.notEqual(ctx.document.activeElement, ctx.document.body);
    assert.ok(canvas.contains(ctx.document.activeElement) || ctx.document.activeElement === canvas);

    // 4. Filter by search query in List view and save state for remount; also verify setFilters syncs searchInput.
    ctx.app.setViewMode('list', { focus: true });
    ctx.app.setFilters({ query: 'DataLoader' });
    assert.equal($(ctx, '.mlv-search .mlv-input').value, 'DataLoader', 'setFilters syncs chrome.searchInput.value');
    assert.equal($(ctx, '.mlv-header').getAttribute('data-search'), 'open', 'narrow header opens search box for non-empty query');
    savedWithQuery = plain(ctx.app.getState());

    // Explicit restoreState with viewMode: 'canvas' switches back from List view to Canvas.
    ctx.bridge.send({ v: 1, type: 'restoreState', state: { viewMode: 'canvas' } });
    assert.equal(ctx.app.viewMode, 'canvas', 'restoreState with explicit viewMode canvas switches back');

    // 5. Canvas revealClaim holdRevealFocus respects switching to List view before window focus arrives.
    ctx.app.clearFilters();
    assert.equal(ctx.app.revealClaim({ kind: 'node', id: 'step' }), true);
    ctx.app.setViewMode('list');
    if (ctx.document.activeElement && typeof ctx.document.activeElement.blur === 'function') {
      ctx.document.activeElement.blur();
    }
    ctx.window.dispatchEvent(new ctx.window.Event('focus'));
    assert.equal(ctx.document.activeElement.getAttribute('data-claim-key'), 'node:step', 'holdRevealFocus lands in List view after view switch');
  } finally {
    ctx.app.destroy();
  }

  // Remount with saved query at narrow 541 px width.
  const remounted = await mount(doc(), { width: 541, state: savedWithQuery });
  try {
    assert.equal(remounted.app.viewMode, 'list');
    assert.equal($(remounted, '.mlv-search .mlv-input').value, 'DataLoader', 'remount populates searchInput.value');
    assert.equal($(remounted, '.mlv-header').getAttribute('data-search'), 'open', 'remount opens search box at 541 px');
  } finally {
    remounted.app.destroy();
  }
});

test('List view handles sentinel phase id without duplication, keeps cross-boundary outgoing edges on collapse, filters phase finding counts, and matches path:line queries', async () => {
  // 1. Sentinel phase id "__workflow_findings__" does not collide with trailing workflow findings.
  const sentinelDoc = doc({
    phases: [{ id: '__workflow_findings__', label: 'Authored special phase' }],
    nodes: [
      { id: 'n1', label: 'First step', phase: '__workflow_findings__', basis: 'observed', evidence: ['e1'] },
    ],
    edges: [],
    findings: [
      { id: 'f-wf', title: 'Workflow-wide finding', message: 'Applies globally.', severity: 'low', nodeIds: [], basis: 'observed', evidence: ['e1'] },
    ],
    evidence: [{ id: 'e1', file: 'train.py', line: 1, endLine: 1, quote: 'x = 1' }],
  });
  const sCtx = await mount(sentinelDoc, { width: 1440, state: { workflowRevision: 'r1', viewMode: 'list' } });
  try {
    assert.equal($$(sCtx, '.mlv-listview__phase').length, 2, 'authored phase and trailing workflow findings stay distinct');
    assert.deepEqual(
      $$(sCtx, '.mlv-listview__row').map((r) => r.getAttribute('data-claim-key')),
      ['node:n1', 'issue:f-wf'],
      'zero duplicate rows on sentinel phase id',
    );
  } finally {
    sCtx.app.destroy();
  }

  // 2. Cross-boundary outgoing edge from a collapsed group stays visible while internal edges hide.
  const crossDoc = doc({
    nodes: [
      ...doc().nodes,
      { id: 'eval', label: 'Evaluate', phase: 'fit', kind: 'evaluation', basis: 'observed', evidence: ['e3'] },
    ],
    edges: [
      ...doc().edges,
      { id: 'c4', source: 'step', target: 'eval', label: 'trained weights', kind: 'data', basis: 'observed', evidence: ['e3'] },
    ],
  });
  const ctx = await mount(crossDoc, { width: 1440 });
  try {
    ctx.app.setViewMode('list', { focus: true });
    $(ctx, '.mlv-listview__row[data-claim-key="node:loop"] .mlv-listview__fold').click();
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="edge:c3"]'), null, 'internal edge step->sched hidden on collapse');
    assert.ok($(ctx, '.mlv-listview__row[data-claim-key="edge:c2"]'), 'cross-boundary incoming edge aug->step stays visible');
    assert.ok($(ctx, '.mlv-listview__row[data-claim-key="edge:c4"]'), 'cross-boundary outgoing edge step->eval stays visible');
    $(ctx, '.mlv-listview__row[data-claim-key="node:loop"] .mlv-listview__fold').click();

    // 3. Phase header finding counts reflect active List view filter pill & search query.
    $(ctx, '.mlv-listview__filter[data-list-filter="notObserved"]').click();
    assert.equal(
      $(ctx, '.mlv-listview__phase[data-phase-id="data"] .mlv-listview__phasefindings'),
      null,
      'Data phase shows no finding badge when Not observed excludes its findings',
    );
    assert.equal(
      $(ctx, '.mlv-listview__phase[data-phase-id="fit"] .mlv-listview__phasefindtext').textContent,
      '1 finding touches this phase',
      'Fit phase shows its 1 visible Not observed finding',
    );
    $(ctx, '.mlv-listview__filter[data-list-filter="all"]').click();

    // 4. path:line search queries match claims citing that span and nearest-line fallback nodes.
    const input = $(ctx, '.mlv-search .mlv-input');
    input.value = 'train.py:9';
    input.dispatchEvent(new ctx.window.Event('input', { bubbles: true }));
    const keysLine9 = $$(ctx, '.mlv-listview__row').map((r) => r.getAttribute('data-claim-key'));
    assert.ok(keysLine9.includes('node:step'), 'train.py:9 matches step citing line 9');
    assert.ok(keysLine9.includes('issue:f-amp'), 'train.py:9 matches finding citing line 9');
    assert.equal(keysLine9.includes('node:load'), false, 'train.py:9 excludes data.py-only step');

    input.value = 'train.py:13';
    input.dispatchEvent(new ctx.window.Event('input', { bubbles: true }));
    const keysLine13 = $$(ctx, '.mlv-listview__row').map((r) => r.getAttribute('data-claim-key'));
    assert.ok(keysLine13.length > 0, 'train.py:13 matches nearest node fallback instead of empty state');
    assert.ok(keysLine13.includes('node:step'), 'train.py:13 resolves nearest node Optimizer step');
  } finally {
    ctx.app.destroy();
  }
});

test('switching to List view while a collapsed-group descendant is selected focuses the collapsed parent group row', async () => {
  for (const sel of [
    { kind: 'node', id: 'step' },
    { kind: 'edge', id: 'c3' },
    { kind: 'issue', id: 'f-amp' },
  ]) {
    const ctx = await mount(doc(), { width: 1440 });
    try {
      ctx.app.select(sel);
      ctx.app.view.toggleCollapse('loop');
      assert.equal(ctx.app.view.collapsed.has('loop'), true);

      // 1. Switch to List view via keyboard `v`.
      const canvas = $(ctx, '.mlv-canvas');
      const focusedCanvasTarget = ctx.document.activeElement && canvas.contains(ctx.document.activeElement)
        ? ctx.document.activeElement
        : canvas;
      focusedCanvasTarget.focus();
      keydown(ctx, focusedCanvasTarget, 'v');
      assert.equal(ctx.app.viewMode, 'list');
      assert.equal(
        ctx.document.activeElement.getAttribute('data-claim-key'),
        'node:loop',
        `${sel.kind}:${sel.id} via v focuses collapsed parent group row`,
      );
      assert.ok($(ctx, '.mlv-listview').contains(ctx.document.activeElement));
      assert.equal(canvas.contains(ctx.document.activeElement), false);

      // 2. Switch back to Canvas, re-collapse, and switch to List view via header button click.
      ctx.app.setViewMode('canvas', { focus: true });
      ctx.app.select(sel);
      ctx.app.view.toggleCollapse('loop');
      $(ctx, '.mlv-header__view').click();
      assert.equal(ctx.app.viewMode, 'list');
      assert.equal(
        ctx.document.activeElement.getAttribute('data-claim-key'),
        'node:loop',
        `${sel.kind}:${sel.id} via header button focuses collapsed parent group row`,
      );
      assert.ok($(ctx, '.mlv-listview').contains(ctx.document.activeElement));
    } finally {
      ctx.app.destroy();
    }
  }
});

test('async stale walk advancement in List view preserves focus in Refine composer, ShortcutSheet, and Search while advancing focus when in List view', async () => {
  const twoFileDoc = doc({
    nodes: [
      { id: 'load', label: 'Load batches', phase: 'data', kind: 'dataset', basis: 'observed', evidence: ['e1'] },
      { id: 'step', label: 'Optimizer step', phase: 'fit', kind: 'optimizer', basis: 'observed', evidence: ['e2'] },
    ],
    edges: [],
    findings: [],
  });
  const startStaleWalk = async () => {
    const ctx = await mount(twoFileDoc, { width: 1440 });
    ctx.app.setViewMode('list', { focus: true });
    ctx.bridge.send({
      v: 1,
      type: 'stale',
      files: [
        { path: 'data.py', reason: 'changed' },
        { path: 'train.py', reason: 'changed' },
      ],
    });
    assert.equal(ctx.app.walk.start('changed'), true);
    assert.deepEqual(plain(ctx.app.walk.current()), { kind: 'node', id: 'load' });
    return ctx;
  };

  // (a) Open Refine… composer with focus inside custom input -> async stale advances walk without stealing focus.
  {
    const ctx = await startStaleWalk();
    try {
      $(ctx, '.mlv-workflow__refine').click();
      const intent = $(ctx, '.mlv-workflow__intent');
      intent.value = 'custom';
      intent.dispatchEvent(new ctx.window.Event('change', { bubbles: true }));
      const custom = $(ctx, '.mlv-workflow__custom');
      custom.focus();
      assert.equal(ctx.document.activeElement, custom);

      ctx.bridge.send({ v: 1, type: 'stale', files: [{ path: 'train.py', reason: 'changed' }] });
      assert.deepEqual(plain(ctx.app.walk.current()), { kind: 'node', id: 'step' });
      assert.equal(ctx.document.activeElement, custom, 'Refine composer keeps focus during async stale walk advance');
      assert.equal($(ctx, '.mlv-workflow__composer').hidden, false);
    } finally {
      ctx.app.destroy();
    }
  }

  // (b) Open ? ShortcutSheet with focus on its close button -> async stale advances walk without stealing focus.
  {
    const ctx = await startStaleWalk();
    try {
      ctx.app.toggleShortcuts(true);
      const closeBtn = $(ctx, '.mlv-sheet__head button');
      assert.ok(closeBtn);
      closeBtn.focus();
      assert.equal(ctx.document.activeElement, closeBtn);

      ctx.bridge.send({ v: 1, type: 'stale', files: [{ path: 'train.py', reason: 'changed' }] });
      assert.deepEqual(plain(ctx.app.walk.current()), { kind: 'node', id: 'step' });
      assert.equal(ctx.document.activeElement, closeBtn, 'ShortcutSheet keeps focus during async stale walk advance');
      assert.equal(ctx.app.sheet.open, true);
    } finally {
      ctx.app.destroy();
    }
  }

  // (c) Focus chrome.searchInput -> async stale advances walk without stealing focus from search input.
  {
    const ctx = await startStaleWalk();
    try {
      const searchInput = $(ctx, '.mlv-search .mlv-input');
      searchInput.focus();
      assert.equal(ctx.document.activeElement, searchInput);

      ctx.bridge.send({ v: 1, type: 'stale', files: [{ path: 'train.py', reason: 'changed' }] });
      assert.deepEqual(plain(ctx.app.walk.current()), { kind: 'node', id: 'step' });
      assert.equal(ctx.document.activeElement, searchInput, 'search input keeps focus during async stale walk advance');
    } finally {
      ctx.app.destroy();
    }
  }

  // (d) Focus IS on the walked List view row -> async stale advancement moves focus to the next walked row.
  {
    const ctx = await startStaleWalk();
    try {
      const loadMain = $(ctx, '.mlv-listview__rowmain[data-claim-key="node:load"]');
      loadMain.focus();
      assert.equal(ctx.document.activeElement, loadMain);

      ctx.bridge.send({ v: 1, type: 'stale', files: [{ path: 'train.py', reason: 'changed' }] });
      assert.deepEqual(plain(ctx.app.walk.current()), { kind: 'node', id: 'step' });
      assert.equal(
        ctx.document.activeElement.getAttribute('data-claim-key'),
        'node:step',
        'focus advances to next walked row when focus was already in List view',
      );
    } finally {
      ctx.app.destroy();
    }
  }
});

test('group rowlead layout, edge finding aria-label, revealed group fold preservation, Clear filters scroll, Show on canvas sheet open, Outline sync, and restoreState focus transitions', async () => {
  // 1. Edge aria-label announces attached findings, and group fold/rowmain are siblings inside .mlv-listview__rowlead.
  const edgeFindingDoc = doc({
    findings: [
      ...doc().findings,
      {
        id: 'f-edge-c2',
        title: 'Batch transform mismatch',
        message: 'Connection c2 drops metadata.',
        severity: 'high',
        nodeIds: [],
        edgeIds: ['c2'],
        basis: 'observed',
        evidence: ['e2'],
      },
    ],
  });
  const ctx = await mount(edgeFindingDoc, { width: 1440 });
  const scrollCalls = [];
  const origScroll = ctx.window.HTMLElement.prototype.scrollIntoView;
  ctx.window.HTMLElement.prototype.scrollIntoView = function (arg) {
    scrollCalls.push({ key: this.getAttribute('data-claim-key'), arg });
  };
  try {
    ctx.app.setViewMode('list', { focus: true });
    const loopLead = $(ctx, '.mlv-listview__row[data-claim-key="node:loop"] .mlv-listview__rowlead');
    assert.ok(loopLead, 'group row wraps fold and rowmain in .mlv-listview__rowlead');
    assert.equal(loopLead.children[0].classList.contains('mlv-listview__fold'), true);
    assert.equal(loopLead.children[1].classList.contains('mlv-listview__rowmain'), true);

    const c2Label = $(ctx, '.mlv-listview__rowmain[data-claim-key="edge:c2"]').getAttribute('aria-label');
    assert.match(c2Label, /1 finding, highest severity high/, 'connection aria-label announces attached findings');

    // 2. Toggling a revealed group row while an unrelated search query is active keeps the group row visible.
    const input = $(ctx, '.mlv-search .mlv-input');
    input.value = 'DataLoader';
    input.dispatchEvent(new ctx.window.Event('input', { bubbles: true }));
    assert.equal($(ctx, '.mlv-listview__row[data-claim-key="node:loop"]'), null, 'precondition: loop excluded by query');
    assert.equal(ctx.app.revealClaim({ kind: 'node', id: 'loop' }), true);
    assert.ok($(ctx, '.mlv-listview__row[data-claim-key="node:loop"]'), 'loop pinned by revealClaim');
    $(ctx, '.mlv-listview__row[data-claim-key="node:loop"] .mlv-listview__fold').click();
    assert.ok($(ctx, '.mlv-listview__row[data-claim-key="node:loop"]'), 'folding revealed group keeps it visible');
    const loopMain = $(ctx, '.mlv-listview__rowmain[data-claim-key="node:loop"]');
    loopMain.focus();
    keydown(ctx, loopMain, ' ');
    assert.ok($(ctx, '.mlv-listview__row[data-claim-key="node:loop"]'), 'keyboard-toggling revealed group keeps it visible');

    // 3. Clicking Clear filters from empty state scrolls restored row into view.
    input.value = 'no-match-anywhere-zzz';
    input.dispatchEvent(new ctx.window.Event('input', { bubbles: true }));
    scrollCalls.length = 0;
    const clearBtn = $(ctx, '.mlv-listview__clearbtn');
    clearBtn.focus();
    clearBtn.click();
    assert.ok(
      scrollCalls.some((c) => c.key && c.arg && c.arg.block === 'nearest'),
      'Clear filters scrolls restored row into view with block: nearest',
    );

    // 4. Outline tab stays synchronized when v or z expands a collapsed ancestor group, and v brings an off-screen finding into view.
    ctx.app.select({ kind: 'node', id: 'step' });
    ctx.app.setRailTab('outline');
    ctx.app.view.toggleCollapse('loop');
    assert.equal(ctx.app.view.collapsed.has('loop'), true);
    assert.equal(
      $(ctx, '.mlv-outline__item[data-outline-id="loop"]').getAttribute('aria-expanded'),
      'false',
      'precondition: Outline shows loop collapsed',
    );
    ctx.app.setViewMode('canvas', { focus: true });
    assert.equal(ctx.app.view.collapsed.has('loop'), false, 'switching to Canvas expands ancestor group');
    assert.equal(
      $(ctx, '.mlv-outline__item[data-outline-id="loop"]').getAttribute('aria-expanded'),
      'true',
      'Outline refreshes to show expanded group after setViewMode(canvas)',
    );

    // Repeat for zoomToSelection (z) while already on Canvas with loop collapsed and step selected.
    ctx.app.view.toggleCollapse('loop');
    assert.equal($(ctx, '.mlv-outline__item[data-outline-id="loop"]').getAttribute('aria-expanded'), 'false');
    ctx.app.zoomToSelection();
    assert.equal(ctx.app.view.collapsed.has('loop'), false);
    assert.equal(
      $(ctx, '.mlv-outline__item[data-outline-id="loop"]').getAttribute('aria-expanded'),
      'true',
      'Outline refreshes to show expanded group after zoomToSelection',
    );

    // Switching from List view to Canvas via v brings an off-screen selected finding into view.
    ctx.app.setViewMode('list', { focus: true });
    ctx.app.select({ kind: 'issue', id: 'f-amp' });
    ctx.app.view.viewport.set({ x: -3000, y: -3000, zoom: 1 });
    ctx.app.setViewMode('canvas', { focus: true });
    assert.notEqual(ctx.app.viewportState.x, -3000, 'setViewMode(canvas) pans off-screen selected finding into view');

    // 5. Non-focus restoreState({ viewMode: 'list' }) while focus is in overview, legend, or walkbar far lands focus in List view.
    ctx.app.toggleOverview(false);
    assert.equal(ctx.app.view.overviewOpen, true);
    assert.ok(ctx.app.view.overviewElement.contains(ctx.document.activeElement));
    ctx.bridge.send({ v: 1, type: 'restoreState', state: { viewMode: 'list' } });
    assert.equal(ctx.app.viewMode, 'list');
    assert.ok($(ctx, '.mlv-listview').contains(ctx.document.activeElement), 'restoreState(list) from PhaseOverview focuses List view');

    ctx.app.setViewMode('canvas', { focus: true });
    ctx.app.setLegend(true);
    const legendBtn = $(ctx, '.mlv-legend button');
    if (legendBtn) legendBtn.focus();
    ctx.bridge.send({ v: 1, type: 'restoreState', state: { viewMode: 'list' } });
    assert.equal(ctx.app.viewMode, 'list');
    assert.ok($(ctx, '.mlv-listview').contains(ctx.document.activeElement), 'restoreState(list) from Legend focuses List view');

    ctx.app.setViewMode('canvas', { focus: true });
    ctx.app.walk.start('all');
    ctx.app.select({ kind: 'edge', id: 'c2' });
    ctx.app.view.viewport.set({ x: -2000, y: -2000, zoom: 2 });
    ctx.app.far.sync();
    const farBtn = $(ctx, '.mlv-walkbar__far');
    if (farBtn && !farBtn.hidden) farBtn.focus();
    ctx.bridge.send({ v: 1, type: 'restoreState', state: { viewMode: 'list' } });
    assert.equal(ctx.app.viewMode, 'list');
    assert.ok($(ctx, '.mlv-listview').contains(ctx.document.activeElement), 'restoreState(list) from walkbar far focuses List view');
    ctx.app.walk.stop();
  } finally {
    ctx.window.HTMLElement.prototype.scrollIntoView = origScroll;
    ctx.app.destroy();
  }

  // 6. Show on canvas from List view at 541 px opens the collapsed bottom sheet on Selection.
  const narrow = await mount(doc(), { width: 541 });
  try {
    narrow.app.setViewMode('list', { focus: true });
    const rail = $(narrow, '.mlv-rail');
    assert.equal(rail.getAttribute('data-mode'), 'sheet');
    assert.equal(rail.getAttribute('data-expanded'), 'false', 'sheet starts collapsed at 541 px');
    $(narrow, '.mlv-listview__row[data-claim-key="issue:f-amp"] .mlv-listview__tocanvas').click();
    assert.equal(narrow.app.viewMode, 'canvas');
    assert.equal(rail.getAttribute('data-expanded'), 'true', 'Show on canvas opens bottom sheet at 541 px');
    assert.equal(narrow.app.getState().railTab, 'inspector', 'Show on canvas opens Selection tab');
  } finally {
    narrow.app.destroy();
  }
});
