// Hover and focus mode on the canvas, with the real 400 ms / 120 ms intent timers: the trace and
// its tooltip, the findings a connection's card lists, and what lights and streams.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadBundle, recordingBridge, WEBVIEW_ROOT } from './helpers.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function workflow(revision = 'r1') {
  return {
    workflowVersion: '1.0', title: 'Hover fixture',
    producer: { kind: 'host-llm', host: 'codex' }, revision: { id: revision },
    request: { question: 'q', scope: 's' },
    phases: [{ id: 'load', label: 'Load' }, { id: 'loop', label: 'Loop' }],
    nodes: [
      { id: 'read', label: 'Read', phase: 'load', basis: 'observed', evidence: ['e'] },
      { id: 'other', label: 'Other', phase: 'load', basis: 'observed', evidence: ['e'] },
      { id: 'loop', label: 'Loop', phase: 'loop', kind: 'group', basis: 'inferred', evidence: [] },
      { id: 'step', label: 'Step', phase: 'loop', parent: 'loop', basis: 'observed', evidence: ['e'] },
      { id: 'eval', label: 'Eval', phase: 'loop', parent: 'loop', basis: 'observed', evidence: ['e'] },
    ],
    edges: [
      { id: 'a', source: 'read', target: 'step', label: 'batches', basis: 'observed', evidence: ['e'] },
      { id: 'b', source: 'step', target: 'eval', label: 'weights', basis: 'observed', evidence: ['e'] },
    ],
    findings: [],
    evidence: [{ id: 'e', file: 'train.py', line: 1, endLine: 1, quote: 'x' }],
    coverage: { status: 'scoped', summary: 's', inspectedFiles: ['train.py'], limitations: [] },
  };
}

async function mount({ reducedMotion = false } = {}) {
  const ctx = await loadBundle();
  if (reducedMotion) {
    ctx.window.matchMedia = (query) => ({
      media: query, matches: /prefers-reduced-motion:\s*reduce/.test(query),
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    });
  }
  const app = ctx.MLView.mountWorkflow(ctx.document.getElementById('mlview-root'), workflow(), recordingBridge(ctx.window, 'vscode'));
  const canvas = ctx.document.querySelector('.mlv-canvas');
  const tooltip = ctx.document.querySelector('.mlv-tooltip');
  const pointer = (type, element) => element.dispatchEvent(new ctx.window.Event(type, { bubbles: false }));
  return { ...ctx, app, canvas, tooltip, pointer };
}

test('collapsing the hovered group clears the trace and the stale tooltip', async () => {
  const ctx = await mount();
  const header = ctx.document.querySelector('[data-node-id="loop"] .mlv-group__header');
  ctx.pointer('pointerenter', header);
  await wait(450);
  assert.equal(ctx.canvas.classList.contains('is-tracing'), true, 'precondition: the settled hover traces');
  header.dispatchEvent(new ctx.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  assert.ok(ctx.app.getState().collapsed.includes('loop'));
  assert.equal(ctx.canvas.classList.contains('is-tracing'), false, 'no whole-diagram dim over the new scene');
  assert.equal(ctx.tooltip.hidden, true);
  // Hover still works afterwards: the next settle traces and leaving clears it.
  const card = ctx.document.querySelector('[data-node-id="read"]');
  ctx.pointer('pointerenter', card);
  await wait(450);
  assert.equal(ctx.canvas.classList.contains('is-tracing'), true);
  ctx.pointer('pointerleave', card);
  await wait(200);
  assert.equal(ctx.canvas.classList.contains('is-tracing'), false);
  ctx.app.destroy();
});

test('Space on a focused group header collapses it once, and again expands it', async () => {
  const ctx = await mount();
  const space = (element) => element.dispatchEvent(new ctx.window.KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
  const header = () => ctx.document.querySelector('[data-node-id="loop"] .mlv-group__header');
  // Right after a click the group is selected and its header has the focus: the state the canvas's
  // own Space also acts on.
  header().dispatchEvent(new ctx.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  await wait(450);
  assert.equal(JSON.stringify(ctx.app.getState().selection), JSON.stringify({ kind: 'node', id: 'loop' }), 'precondition: the click selected the group');
  header().focus();
  space(header());
  assert.ok(ctx.app.getState().collapsed.includes('loop'), 'one Space collapses the group: one toggle, not two');
  const card = ctx.document.querySelector('[data-node-id="loop"]');
  (card.querySelector('.mlv-group__header') || card).focus();
  space(card.querySelector('.mlv-group__header') || card);
  assert.ok(!ctx.app.getState().collapsed.includes('loop'), 'a second Space expands it');
  ctx.app.destroy();
});

test('a revision arriving under a hovered card leaves no dimming and no tooltip', async () => {
  const ctx = await mount();
  const card = ctx.document.querySelector('[data-node-id="read"]');
  ctx.pointer('pointerenter', card);
  await wait(450);
  assert.equal(ctx.canvas.classList.contains('is-tracing'), true);
  assert.equal(ctx.tooltip.hidden, false);
  ctx.app.setWorkflow(workflow('r2'));
  assert.equal(ctx.canvas.classList.contains('is-tracing'), false);
  assert.equal(ctx.tooltip.hidden, true);
  assert.equal(ctx.document.querySelectorAll('.mlv-node.is-lit').length, 0);
  ctx.app.destroy();
});

test('a hover pending at rebuild time does not fire over the new scene', async () => {
  const ctx = await mount();
  ctx.pointer('pointerenter', ctx.document.querySelector('[data-node-id="read"]'));
  await wait(100);
  ctx.app.setWorkflow(workflow('r2'));
  await wait(450);
  assert.equal(ctx.canvas.classList.contains('is-tracing'), false);
  ctx.app.destroy();
});

test('reduced motion keeps the hover-intent delays, so a sweep does not toggle the dim', async () => {
  const ctx = await mount({ reducedMotion: true });
  const cards = ['read', 'other', 'step'].map((id) => ctx.document.querySelector(`[data-node-id="${id}"]`));
  let toggles = 0;
  const observer = new ctx.window.MutationObserver((records) => {
    for (const record of records) if (record.attributeName === 'class') toggles++;
  });
  observer.observe(ctx.canvas, { attributes: true, attributeFilter: ['class'] });
  for (const card of cards) {
    ctx.pointer('pointerenter', card);
    assert.equal(ctx.canvas.classList.contains('is-tracing'), false, 'entering a card is not an immediate trace');
    ctx.pointer('pointerleave', card);
  }
  await wait(450);
  await Promise.resolve();
  assert.equal(ctx.canvas.classList.contains('is-tracing'), false);
  assert.equal(toggles, 0, 'the sweep never touched the canvas classes');
  ctx.pointer('pointerenter', cards[0]);
  await wait(450);
  assert.equal(ctx.canvas.classList.contains('is-tracing'), true, 'a settled hover still traces');
  observer.disconnect();
  ctx.app.destroy();
});

/* ── A connection's card lists its findings ─────────────────────────────── */

/** `workflow()` plus a merged pair (m1, m2: same ends and kind) and three edge findings. */
function edgeFindingWorkflow() {
  const doc = workflow();
  doc.edges.push(
    { id: 'm1', source: 'read', target: 'other', label: 'rows', kind: 'data', basis: 'observed', evidence: ['e'] },
    { id: 'm2', source: 'read', target: 'other', label: 'labels', kind: 'data', basis: 'observed', evidence: ['e'] },
  );
  doc.findings = [
    { id: 'f-edge', title: 'Weights leak into eval', message: 'm', severity: 'medium', nodeIds: [], edgeIds: ['b'], basis: 'inferred', evidence: ['e'] },
    { id: 'f-shared', title: 'Rows and labels drift', message: 'm', severity: 'high', nodeIds: [], edgeIds: ['m1', 'm2'], basis: 'inferred', evidence: ['e'] },
    { id: 'f-one', title: 'Labels unchecked', message: 'm', severity: 'low', nodeIds: [], edgeIds: ['m2'], basis: 'inferred', evidence: ['e'] },
  ];
  return doc;
}

async function mountEdges(doc = edgeFindingWorkflow()) {
  const ctx = await loadBundle();
  const app = ctx.MLView.mountWorkflow(ctx.document.getElementById('mlview-root'), doc, recordingBridge(ctx.window, 'vscode'));
  const tooltip = ctx.document.querySelector('.mlv-tooltip');
  const hit = (id) => ctx.document.querySelector(`.mlv-edge[data-edge-id="${id}"] .mlv-edge__hit`);
  const pointer = (type, element) => element.dispatchEvent(new ctx.window.Event(type, { bubbles: false }));
  /** The hover card's finding rows, as "<glyph severity> <short label> · <code> <title>". */
  const rows = () => Array.from(tooltip.querySelectorAll('.mlv-tooltip__row'))
    .filter((row) => row.querySelector('.mlv-glyph'))
    .map((row) => row.querySelector('.mlv-glyph').getAttribute('class').replace(/.*mlv-glyph--/, '') + row.textContent);
  return { ...ctx, app, canvas: ctx.document.querySelector('.mlv-canvas'), tooltip, hit, pointer, rows };
}

test('hovering a connection shows its finding on the card, as hovering a card does', async () => {
  const ctx = await mountEdges();
  ctx.pointer('pointerenter', ctx.hit('b'));
  await wait(450);
  assert.equal(ctx.tooltip.hidden, false);
  assert.deepEqual(ctx.rows(), ['medium F1 · f-edge Weights leak into eval']);
  ctx.app.destroy();
});

test('a merged route lists a finding its members share once, in document order', async () => {
  const ctx = await mountEdges();
  const merged = ctx.document.querySelector('.mlv-edge[data-edge-id="m1"]');
  assert.equal(merged.getAttribute('data-edge-ids'), 'm1 m2', 'precondition: m1 and m2 are one route');
  ctx.pointer('pointerenter', ctx.hit('m1'));
  await wait(450);
  assert.match(ctx.tooltip.textContent, /2 merged connections/);
  assert.deepEqual(ctx.rows(), ['high F2 · f-shared Rows and labels drift', 'low F3 · f-one Labels unchecked']);
  ctx.app.destroy();
});

test('a merged route lists its findings in document order, not in member order', async () => {
  // m1 carries only the later-declared finding and m2 only the earlier one, so walking the
  // members in route order meets them the wrong way round.
  const doc = edgeFindingWorkflow();
  doc.findings.find((f) => f.id === 'f-shared').edgeIds = ['m2'];
  doc.findings.find((f) => f.id === 'f-one').edgeIds = ['m1'];
  const ctx = await mountEdges(doc);
  assert.equal(ctx.document.querySelector('.mlv-edge[data-edge-id="m1"]').getAttribute('data-edge-ids'), 'm1 m2');
  ctx.pointer('pointerenter', ctx.hit('m1'));
  await wait(450);
  assert.deepEqual(ctx.rows(), ['high F2 · f-shared Rows and labels drift', 'low F3 · f-one Labels unchecked']);
  ctx.app.destroy();
});

test('a collapsed group card lists the findings its badge counts, including a hidden connection', async () => {
  // `b` joins two steps inside `loop`; collapsing the group hides the cable and its marker.
  const doc = edgeFindingWorkflow();
  doc.findings.push({ id: 'f-child', title: 'Step reuses a stale batch', message: 'm', severity: 'low', nodeIds: ['step'], edgeIds: [], basis: 'inferred', evidence: ['e'] });
  const ctx = await mountEdges(doc);
  ctx.app.view.toggleCollapse('loop');
  assert.equal(ctx.document.querySelector('.mlv-edge[data-edge-id="b"]'), null, 'precondition: the cable is hidden');
  const card = ctx.document.querySelector('.mlv-node[data-node-id="loop"]');
  assert.match(card.getAttribute('aria-label'), /2 findings, highest severity medium/);
  ctx.pointer('pointerenter', card);
  await wait(450);
  assert.deepEqual(ctx.rows(), ['medium F1 · f-edge Weights leak into eval', 'low F4 · f-child Step reuses a stale batch']);
  ctx.app.destroy();
});

test('the edge Inspector lists the findings the connection card shows', async () => {
  const ctx = await mountEdges();
  ctx.app.select({ kind: 'edge', id: 'b' }, { tab: 'inspector' });
  const issue = ctx.document.querySelector('.mlv-insp__issue[data-issue-id="f-edge"]');
  assert.ok(issue, 'the Inspector names the finding');
  assert.match(issue.textContent, /Weights leak into eval/);
  ctx.app.setFilters({ severities: ['high'] });
  ctx.app.select({ kind: 'edge', id: 'b' }, { tab: 'inspector' });
  assert.equal(ctx.document.querySelector('.mlv-insp__issue[data-issue-id="f-edge"]'), null, 'the filter applies there too');
  ctx.app.destroy();
});

test('the severity filter hides a filtered finding from the connection card', async () => {
  const ctx = await mountEdges();
  ctx.app.setFilters({ severities: ['medium', 'low'] });
  ctx.pointer('pointerenter', ctx.hit('m1'));
  await wait(450);
  assert.deepEqual(ctx.rows(), ['low F3 · f-one Labels unchecked']);
  ctx.app.setFilters({ severities: ['high'] });
  ctx.pointer('pointerenter', ctx.hit('b'));
  await wait(450);
  assert.equal(ctx.tooltip.hidden, false);
  assert.deepEqual(ctx.rows(), [], 'the card still opens, without the filtered finding');
  ctx.app.destroy();
});

test('the rim of a severity marker opens its connection card at high zoom', async () => {
  // The disc (8.5 world px) is centred on the cable, but EDGE_PICK_PX (10 screen px) shrinks in
  // world units as the zoom grows: at 2.5x the pick reaches 4 px, so the outer ring of the
  // marker is within no cable's pick distance. The marker owns its whole disc all the same.
  const ctx = await mountEdges();
  const zoom = 2.5;
  ctx.app.view.viewport.set({ zoom });
  const marker = ctx.document.querySelector('.mlv-edge[data-edge-id="b"] .mlv-edge-marker');
  const [mx, my] = marker.getAttribute('transform').match(/-?\d+(?:\.\d+)?/g).map(Number);
  const route = ctx.app.view.routes.find((r) => r.id === 'b');
  const horizontal = route.points.some((p, i) => i > 0 && p.y === my && route.points[i - 1].y === my);
  const point = horizontal ? { x: mx, y: my + 7 } : { x: mx + 7, y: my };
  const distance = (r) => {
    let best = Infinity;
    for (let i = 1; i < r.points.length; i++) {
      const a = r.points[i - 1];
      const b = r.points[i];
      const len2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
      const t = len2 ? Math.max(0, Math.min(1, ((point.x - a.x) * (b.x - a.x) + (point.y - a.y) * (b.y - a.y)) / len2)) : 0;
      best = Math.min(best, Math.hypot(point.x - (a.x + t * (b.x - a.x)), point.y - (a.y + t * (b.y - a.y))));
    }
    return best;
  };
  assert.ok(ctx.app.view.routes.every((r) => distance(r) > 10 / zoom), 'precondition: no cable is within the pick distance');
  const vp = ctx.app.getState().viewport;
  ctx.canvas.dispatchEvent(new ctx.window.MouseEvent('pointermove', { bubbles: true, clientX: point.x * vp.zoom + vp.x, clientY: point.y * vp.zoom + vp.y }));
  assert.ok(ctx.document.querySelector('.mlv-edge[data-edge-id="b"]').classList.contains('is-hover'));
  await wait(450);
  assert.equal(ctx.tooltip.hidden, false);
  assert.deepEqual(ctx.rows(), ['medium F1 · f-edge Weights leak into eval']);
  // The card sits above the whole disc (8.5 world px), not over its top half: jsdom cannot
  // measure the card, so its anchor is the disc's top minus the 12 px gap.
  assert.equal(ctx.tooltip.style.left, Math.round(mx * vp.zoom + vp.x) + 'px');
  assert.equal(ctx.tooltip.style.top, Math.round((my - 8.5) * vp.zoom + vp.y - 12) + 'px');
  ctx.app.destroy();
});

/* ── Hover lights a card's direct connections; focus mode keeps the lineage ── */

/**
 * root -> src -> mid -> next -> far is a chain across two phases; `loop` groups the
 * four-step cycle l1 -> l2 -> l3 -> l4 -> l1, fed from root and src and feeding
 * summary -> sink in a third phase.
 */
function reachWorkflow() {
  const n = (id, phase, extra = {}) => ({ id, label: id, phase, basis: 'observed', evidence: ['e'], ...extra });
  const e = (id, source, target) => ({ id, source, target, label: id, basis: 'observed', evidence: ['e'] });
  return {
    workflowVersion: '1.0', title: 'Reach fixture',
    producer: { kind: 'host-llm', host: 'codex' }, revision: { id: 'r1' },
    request: { question: 'q', scope: 's' },
    phases: [{ id: 'prep', label: 'Prep' }, { id: 'train', label: 'Train' }, { id: 'report', label: 'Report' }],
    nodes: [
      n('root', 'prep'), n('src', 'prep'), n('mid', 'train'), n('next', 'train'), n('far', 'train'),
      n('loop', 'train', { kind: 'group', basis: 'inferred', evidence: [] }),
      n('l1', 'train', { parent: 'loop' }), n('l2', 'train', { parent: 'loop' }),
      n('l3', 'train', { parent: 'loop' }), n('l4', 'train', { parent: 'loop' }),
      n('summary', 'report'), n('sink', 'report'),
    ],
    edges: [
      e('e-root', 'root', 'src'), e('e-in', 'src', 'mid'), e('e-out', 'mid', 'next'), e('e-far', 'next', 'far'),
      e('x1', 'root', 'l1'), e('x2', 'src', 'l2'),
      e('c12', 'l1', 'l2'), e('c23', 'l2', 'l3'), e('c34', 'l3', 'l4'), e('c41', 'l4', 'l1'),
      e('y', 'l4', 'summary'), e('z', 'summary', 'sink'),
    ],
    findings: [],
    evidence: [{ id: 'e', file: 'train.py', line: 1, endLine: 1, quote: 'x' }],
    coverage: { status: 'scoped', summary: 's', inspectedFiles: ['train.py'], limitations: [] },
  };
}

async function mountReach(doc = reachWorkflow()) {
  const ctx = await loadBundle();
  const app = ctx.MLView.mountWorkflow(ctx.document.getElementById('mlview-root'), doc, recordingBridge(ctx.window, 'vscode'));
  const ids = (selector, attr) => Array.from(ctx.document.querySelectorAll(selector), (el) => el.getAttribute(attr)).sort();
  return {
    ...ctx, app,
    canvas: ctx.document.querySelector('.mlv-canvas'),
    card: (id) => ctx.document.querySelector(`.mlv-node[data-node-id="${id}"]`),
    pointer: (type, element) => element.dispatchEvent(new ctx.window.Event(type, { bubbles: false })),
    litNodes: () => ids('.mlv-node.is-lit', 'data-node-id'),
    litEdges: () => ids('.mlv-edge.is-lit', 'data-edge-id'),
    flowing: () => ids('.mlv-edge.is-flowing', 'data-edge-id'),
    toasts: () => Array.from(ctx.document.querySelectorAll('.mlv-toast'), (t) => t.textContent),
  };
}

test('hovering a mid-chain card lights only its neighbours, not a card two hops away', async () => {
  const ctx = await mountReach();
  const card = ctx.card('mid');
  ctx.pointer('pointerenter', card);
  await wait(450);
  assert.equal(ctx.canvas.classList.contains('is-tracing'), true, 'a settled hover traces');
  assert.deepEqual(ctx.litNodes(), ['mid', 'next', 'src']);
  assert.deepEqual(ctx.litEdges(), ['e-in', 'e-out']);
  assert.equal(ctx.card('root').classList.contains('is-lit'), false, 'two hops upstream stays dim');
  assert.equal(ctx.card('far').classList.contains('is-lit'), false, 'two hops downstream stays dim');
  ctx.pointer('pointerleave', card);
  await wait(200);
  assert.equal(ctx.canvas.classList.contains('is-tracing'), false);
  assert.deepEqual(ctx.litNodes(), []);
  ctx.app.destroy();
});

test('focus mode on the same card still lights and streams the whole chain', async () => {
  const ctx = await mountReach();
  ctx.app.select({ kind: 'node', id: 'mid' });
  ctx.app.view.toggleFocusMode(ctx.app.selection);
  assert.equal(ctx.canvas.classList.contains('is-focusing'), true);
  const chain = ['e-far', 'e-in', 'e-out', 'e-root'];
  assert.deepEqual(ctx.litNodes(), ['far', 'mid', 'next', 'root', 'src']);
  assert.deepEqual(ctx.litEdges(), chain);
  assert.deepEqual(ctx.flowing(), chain, 'focus mode streams the full lineage');
  // A hover while focus mode is latched changes nothing.
  ctx.app.view.setHover('l2');
  assert.deepEqual(ctx.litNodes(), ['far', 'mid', 'next', 'root', 'src']);
  assert.deepEqual(ctx.flowing(), chain);
  ctx.app.view.setHover(null);
  ctx.app.view.toggleFocusMode(ctx.app.selection);
  assert.equal(ctx.canvas.classList.contains('is-focusing'), false);
  assert.deepEqual(ctx.litNodes(), []);
  // The shortcut sheet names focus mode as what lights the full lineage.
  ctx.app.toggleShortcuts(true);
  assert.match(ctx.document.querySelector('.mlv-sheet').textContent, /Focus mode: light the full lineage of the selection/);
  ctx.app.destroy();
});

test('hovering a card inside a loop does not light the whole loop', async () => {
  const ctx = await mountReach();
  ctx.app.view.setHover('l2');
  assert.deepEqual(ctx.litNodes(), ['l1', 'l2', 'l3', 'src']);
  assert.deepEqual(ctx.litEdges(), ['c12', 'c23', 'x2']);
  assert.equal(ctx.card('l4').classList.contains('is-lit'), false, 'the far side of the loop stays dim');
  ctx.app.view.setHover(null);
  // Focus mode on the same card does light the whole loop and what it reaches.
  ctx.app.select({ kind: 'node', id: 'l2' });
  ctx.app.view.toggleFocusMode(ctx.app.selection);
  for (const id of ['l1', 'l3', 'l4', 'root', 'src', 'summary', 'sink']) {
    assert.ok(ctx.card(id).classList.contains('is-lit'), id + ' is in the focused lineage');
  }
  ctx.app.destroy();
});

test('the hover stream runs only along the direct connections it lit', async () => {
  const ctx = await mountReach();
  ctx.app.view.setHover('mid');
  assert.deepEqual(ctx.flowing(), ['e-in', 'e-out']);
  // Clicking the hovered card re-runs the hover rung of the stop cascade; it
  // must stay the direct stream, not grow into the lineage.
  ctx.app.select({ kind: 'node', id: 'mid' });
  assert.deepEqual(ctx.flowing(), ['e-in', 'e-out']);
  assert.deepEqual(ctx.litEdges(), ['e-in', 'e-out']);
  ctx.app.view.setHover(null);
  ctx.app.clearSelection();
  ctx.app.view.setHover('l2');
  assert.deepEqual(ctx.flowing(), ['c12', 'c23', 'x2']);
  ctx.app.view.setHover(null);
  assert.deepEqual(ctx.flowing(), []);
  ctx.app.destroy();
});

test('a collapsed group lights like the steps it hides, one hop only', async () => {
  const ctx = await mountReach();
  ctx.app.view.toggleCollapse('loop');
  ctx.app.view.setHover('loop');
  assert.deepEqual(ctx.litNodes(), ['loop', 'root', 'src', 'summary']);
  assert.deepEqual(ctx.litEdges(), ['x1', 'x2', 'y']);
  assert.deepEqual(ctx.flowing(), ['x1', 'x2', 'y']);
  assert.equal(ctx.card('sink').classList.contains('is-lit'), false, 'two hops past the group stays dim');
  ctx.app.view.setHover('summary');
  assert.deepEqual(ctx.litNodes(), ['loop', 'sink', 'summary'], 'a neighbour lights the group card');
  ctx.app.destroy();
});

test('a trunk opens for a lit direct connection, stays folded for one two hops away, and folds when the hover ends', async () => {
  const ctx = await mountReach();
  const bundle = ctx.document.querySelector('.mlv-bundle[data-bundle-id="bundle:prep>train"]');
  assert.ok(bundle, 'precondition: the prep -> train connections are bundled');
  const bundled = () => ctx.document.querySelector('.mlv-edge[data-edge-id="e-in"]').classList.contains('is-bundled');
  assert.equal(bundled(), true, 'precondition: e-in is folded into the trunk');
  ctx.app.view.setHover('next');
  assert.equal(bundle.classList.contains('is-expanded'), false, 'e-in is two hops from next');
  assert.equal(bundled(), true);
  ctx.app.view.setHover('mid');
  assert.equal(bundle.classList.contains('is-expanded'), true, 'e-in is wired to mid');
  assert.equal(bundled(), false);
  ctx.app.view.setHover(null);
  assert.equal(bundle.classList.contains('is-expanded'), false, 'the trunk folds again when the hover ends');
  assert.equal(bundled(), true);
  // Focus mode on `next` reaches e-in through its lineage, so the trunk opens,
  // and folds again when focus mode is turned off.
  ctx.app.select({ kind: 'node', id: 'next' });
  ctx.app.view.toggleFocusMode(ctx.app.selection);
  assert.equal(bundle.classList.contains('is-expanded'), true, 'focus mode reaches e-in through the lineage');
  ctx.app.view.toggleFocusMode(ctx.app.selection);
  assert.equal(bundle.classList.contains('is-expanded'), false, 'the trunk folds again when focus mode ends');
  ctx.app.destroy();
});

test('a hover denser than the flow cap names the card, and focus mode names the lineage', async () => {
  const leaves = Array.from({ length: 121 }, (_, i) => 'leaf-' + i);
  const doc = reachWorkflow();
  doc.phases = [{ id: 'p', label: 'P' }];
  doc.nodes = ['hub', ...leaves].map((id) => ({ id, label: id, phase: 'p', basis: 'observed', evidence: ['e'] }));
  doc.edges = leaves.map((id) => ({ id: 'to-' + id, source: 'hub', target: id, label: id, basis: 'observed', evidence: ['e'] }));
  const ctx = await mountReach(doc);
  ctx.app.view.setHover('hub');
  assert.equal(ctx.litEdges().length, 121);
  assert.deepEqual(ctx.flowing(), [], 'over the cap nothing animates');
  // The hover copy names the single-connection hover.
  assert.deepEqual(ctx.toasts(), ['This card has 121 connections, past the 120 the animation can carry. Hover a single connection to see its flow.']);
  ctx.app.view.setHover(null);
  ctx.app.select({ kind: 'node', id: 'hub' });
  ctx.app.view.toggleFocusMode(ctx.app.selection);
  assert.equal(ctx.toasts().at(-1), 'This lineage has 121 connections, past the 120 the animation can carry. Hover a single connection, or walk them with e, to see each flow.');
  ctx.app.destroy();
});

test('focus mode re-streams the full lineage when the stop cascade runs again', async () => {
  const ctx = await mountReach();
  const chain = ['e-far', 'e-in', 'e-out', 'e-root'];
  ctx.app.select({ kind: 'node', id: 'mid' });
  ctx.app.view.toggleFocusMode(ctx.app.selection);
  assert.deepEqual(ctx.flowing(), chain);
  // Turning the flow layer off and on re-runs the cascade's focus-mode rung.
  ctx.app.setFlow(false);
  assert.deepEqual(ctx.flowing(), []);
  ctx.app.setFlow(true);
  assert.deepEqual(ctx.flowing(), chain, 'the latched stream is still the whole chain');
  // Selecting the chain's end moves focus there; its direct reach would be e-far alone.
  ctx.app.select({ kind: 'node', id: 'far' });
  assert.deepEqual(ctx.litEdges(), chain);
  assert.deepEqual(ctx.flowing(), chain);
  ctx.app.destroy();
});

test('selecting a connection while focus mode is latched folds the trunk its stream opened', async () => {
  const ctx = await mountReach();
  const bundle = ctx.document.querySelector('.mlv-bundle[data-bundle-id="bundle:prep>train"]');
  const bundled = () => ctx.document.querySelector('.mlv-edge[data-edge-id="e-in"]').classList.contains('is-bundled');
  ctx.app.select({ kind: 'node', id: 'next' });
  ctx.app.view.toggleFocusMode(ctx.app.selection);
  assert.equal(bundle.classList.contains('is-expanded'), true, 'precondition: the lineage stream opened the trunk');
  ctx.app.select({ kind: 'edge', id: 'z' });
  assert.deepEqual(ctx.litEdges(), []);
  assert.deepEqual(ctx.flowing(), []);
  assert.equal(bundle.classList.contains('is-expanded'), false, 'nothing on the trunk is lit or flowing');
  assert.equal(bundled(), true);
  ctx.app.destroy();
});

test('turning focus mode off with the pointer on a card brings back its hover', async () => {
  const ctx = await mountReach();
  const bundle = ctx.document.querySelector('.mlv-bundle[data-bundle-id="bundle:prep>train"]');
  ctx.app.view.setHover('mid');
  ctx.app.select({ kind: 'node', id: 'mid' });
  ctx.app.view.toggleFocusMode(ctx.app.selection);
  ctx.app.view.toggleFocusMode(ctx.app.selection);
  assert.equal(ctx.canvas.classList.contains('is-focusing'), false);
  assert.equal(ctx.canvas.classList.contains('is-tracing'), true, 'the hovered card is traced again');
  assert.deepEqual(ctx.litEdges(), ['e-in', 'e-out']);
  assert.deepEqual(ctx.flowing(), ['e-in', 'e-out']);
  // A later stop cascade streams only what is lit, and opens the trunk its cable is in.
  ctx.app.clearSelection();
  assert.deepEqual(ctx.flowing(), ['e-in', 'e-out']);
  assert.deepEqual(ctx.litEdges(), ['e-in', 'e-out']);
  assert.equal(bundle.classList.contains('is-expanded'), true);
  ctx.app.view.setHover(null);
  assert.deepEqual(ctx.flowing(), []);
  assert.equal(bundle.classList.contains('is-expanded'), false);
  ctx.app.destroy();
});

test('a hover dims nothing; only focus mode dims, and makes the dimmed cards inert', async () => {
  // No page of this file loads the stylesheet, so the rule is read from the shipped
  // stylesheet's text.
  const css = await readFile(join(WEBVIEW_ROOT, 'dist', 'mlview.css'), 'utf8');
  const declarations = (selector) => {
    const out = {};
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!m[1].split(',').map((s) => s.trim()).includes(selector)) continue;
      for (const decl of m[2].split(';')) {
        const i = decl.indexOf(':');
        if (i > 0) out[decl.slice(0, i).trim()] = decl.slice(i + 1).trim();
      }
    }
    return out;
  };
  // A hover lights the direct connections and dims nothing: fading every other card, as focus mode
  // does, would take their titles below a readable contrast whenever the pointer crossed a card.
  const fading = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[1].includes('.is-tracing') && /(^|[;\s])(opacity|filter)\s*:/.test(m[2]));
  assert.deepEqual(fading.map((m) => m[1].trim()), [], 'no hover rule fades or desaturates anything');
  assert.match(declarations('.mlv-canvas.is-tracing .mlv-node.is-lit')['box-shadow'] || '', /var\(--mlv-text-2\)/, 'the lit neighbours are ringed');
  const focusing = declarations('.mlv-canvas.is-focusing .mlv-node:not(.is-lit)');
  assert.equal(focusing.opacity, '.22');
  assert.equal(focusing['pointer-events'], 'none');
});

test('selecting a finding while focus mode is latched stops the old stream, collapses its trunk, allows card hovers, and resumes focus on clear', async () => {
  const doc = reachWorkflow();
  doc.findings = [{ id: 'f-sink', title: 'Sink warning', message: 'Check sink', severity: 'medium', nodeIds: ['sink'], basis: 'observed', evidence: ['e'] }];
  const ctx = await mountReach(doc);
  const bundle = ctx.document.querySelector('.mlv-bundle[data-bundle-id="bundle:prep>train"]');
  ctx.app.select({ kind: 'node', id: 'next' });
  ctx.app.view.toggleFocusMode(ctx.app.selection);
  assert.equal(ctx.canvas.classList.contains('is-focusing'), true);
  assert.equal(bundle.classList.contains('is-expanded'), true);

  // Selecting a finding suspends focus lighting/streaming and restores hover on the un-dimmed canvas.
  ctx.app.select({ kind: 'issue', id: 'f-sink' });
  assert.equal(ctx.canvas.classList.contains('is-focusing'), false);
  assert.deepEqual(ctx.litEdges(), []);
  assert.deepEqual(ctx.flowing(), []);
  assert.equal(bundle.classList.contains('is-expanded'), false);
  ctx.app.view.setHover('mid');
  assert.equal(ctx.canvas.classList.contains('is-tracing'), true);
  assert.deepEqual(ctx.litNodes(), ['mid', 'next', 'src']);
  assert.equal(ctx.document.querySelector('.mlv-tooltip').hidden, false);

  // Clearing selection resumes focus mode cleanly and clears the temporary hover.
  ctx.app.clearSelection();
  assert.equal(ctx.canvas.classList.contains('is-focusing'), true);
  assert.equal(ctx.canvas.classList.contains('is-tracing'), false);
  assert.equal(bundle.classList.contains('is-expanded'), true);
  assert.equal(ctx.document.querySelector('.mlv-tooltip').hidden, true);
  ctx.app.destroy();
});

test('moving the pointer over an open Legend never hovers underlying cables or opens an edge tooltip', async () => {
  const ctx = await mountReach();
  ctx.app.setLegend(true);
  const legend = ctx.document.querySelector('.mlv-legend');
  assert.equal(legend.hidden, false);
  const route = ctx.app.view.routes[0];
  assert.ok(route && route.points.length >= 2);
  const pt = route.points[0];
  const vp = ctx.app.view.viewport.vp;
  ctx.canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0 });
  const target = legend.querySelector('.mlv-legend__body') || legend;
  target.dispatchEvent(new ctx.window.MouseEvent('pointermove', {
    bubbles: true,
    clientX: pt.x * vp.zoom + vp.x,
    clientY: pt.y * vp.zoom + vp.y,
  }));
  await wait(450);
  assert.equal(ctx.document.querySelector('.mlv-edge.is-hover'), null);
  assert.equal(ctx.document.querySelector('.mlv-tooltip').hidden, true);
  ctx.app.destroy();
});

test('collapsing a group with a selected child transfers selection and aria-activedescendant to the group card, and selecting an edge clears aria-activedescendant', async () => {
  const ctx = await mount();
  try {
    ctx.app.select({ kind: 'node', id: 'step' });
    const stepEl = ctx.document.querySelector('[data-node-id="step"]');
    assert.equal(ctx.canvas.getAttribute('aria-activedescendant'), stepEl.id);

    ctx.app.view.toggleCollapse('loop');
    const loopEl = ctx.document.querySelector('[data-node-id="loop"]');
    assert.ok(loopEl && loopEl.isConnected);
    assert.equal(loopEl.classList.contains('is-selected'), true, 'collapsed ancestor takes .is-selected');
    assert.equal(ctx.canvas.getAttribute('aria-activedescendant'), loopEl.id, 'aria-activedescendant points to connected collapsed group card');
    assert.equal(ctx.document.getElementById(ctx.canvas.getAttribute('aria-activedescendant')), loopEl);

    ctx.app.select({ kind: 'edge', id: 'a' });
    assert.equal(ctx.canvas.hasAttribute('aria-activedescendant'), false, 'selecting an edge clears aria-activedescendant');
  } finally {
    ctx.app.destroy();
  }
});

test('turning focus mode off while an edge is selected preserves the edge latched flow', async () => {
  const ctx = await mountReach();
  try {
    ctx.app.select({ kind: 'node', id: 'next' });
    ctx.app.view.toggleFocusMode(ctx.app.selection);
    assert.equal(ctx.canvas.classList.contains('is-focusing'), true);

    ctx.app.select({ kind: 'edge', id: 'z' });
    const edgeEl = ctx.document.querySelector('.mlv-edge[data-edge-id="z"]');
    assert.equal(edgeEl.classList.contains('is-flowing--pulse'), true, 'precondition: selecting edge latches pulse flow');
    ctx.app.view.toggleFocusMode(ctx.app.selection);
    assert.equal(ctx.canvas.classList.contains('is-focusing'), false);
    assert.equal(edgeEl.classList.contains('is-flowing--pulse'), true, 'selected edge retains latched pulse flow after focus mode turns off');
    assert.equal(ctx.app.view.flow.controller.flowing, true);
  } finally {
    ctx.app.destroy();
  }
});

test('opening Phase Overview, Legend, or Shortcuts cancels pending node and edge hover timers', async () => {
  const ctx = await mountReach();
  try {
    const card = ctx.card('mid');
    const tooltip = ctx.document.querySelector('.mlv-tooltip');
    // 1. Node hover timer pending -> open Phase Overview -> timer must not fire over overview.
    ctx.pointer('pointerenter', card);
    ctx.app.toggleOverview();
    assert.equal(ctx.app.view.overviewOpen, true);
    await wait(450);
    assert.equal(tooltip.hidden, true, 'pending node tooltip does not appear over overview');
    assert.equal(ctx.canvas.classList.contains('is-tracing'), false, 'pending node trace does not activate under overview');
    // Moving over the card while overview is open must also not start a new hover timer.
    ctx.pointer('pointerenter', card);
    await wait(450);
    assert.equal(tooltip.hidden, true);
    assert.equal(ctx.canvas.classList.contains('is-tracing'), false);
    ctx.app.toggleOverview();

    // 2. Node hover timer pending -> open Legend -> timer cancelled.
    ctx.pointer('pointerenter', card);
    ctx.app.setLegend(true);
    await wait(450);
    assert.equal(tooltip.hidden, true, 'pending node tooltip does not appear over Legend');
    assert.equal(ctx.canvas.classList.contains('is-tracing'), false);
    ctx.app.setLegend(false);

    // 3. Edge hover timer pending -> open Shortcuts -> timer cancelled.
    const route = ctx.app.view.routes[0];
    assert.ok(route && route.points.length >= 2);
    const pt = route.points[0];
    const vp = ctx.app.view.viewport.vp;
    ctx.canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0 });
    ctx.canvas.dispatchEvent(new ctx.window.MouseEvent('pointermove', {
      bubbles: true,
      clientX: pt.x * vp.zoom + vp.x,
      clientY: pt.y * vp.zoom + vp.y,
    }));
    ctx.app.toggleShortcuts(true);
    await wait(450);
    assert.equal(tooltip.hidden, true, 'pending edge tooltip does not appear over Shortcuts');
    assert.equal(ctx.document.querySelector('.mlv-edge.is-hover'), null);
    ctx.app.toggleShortcuts(false);
  } finally {
    ctx.app.destroy();
  }
});

test('suspending focus mode while hovering another card drops hover and leaves no unlit flow or expanded bundles', async () => {
  const doc = reachWorkflow();
  doc.findings = [{ id: 'f-sink', title: 'Sink risk', message: 'm', severity: 'high', nodeIds: ['sink'], basis: 'observed', evidence: ['e'] }];
  const ctx = await mountReach(doc);
  try {
    const bundle = ctx.document.querySelector('.mlv-bundle[data-bundle-id="bundle:prep>train"]');
    assert.ok(bundle);
    ctx.app.select({ kind: 'node', id: 'summary' });
    ctx.app.view.toggleFocusMode(ctx.app.selection);
    assert.equal(ctx.canvas.classList.contains('is-focusing'), true);

    // Hover a card outside focus lighting while focus mode is latched, then suspend focus via a finding selection.
    ctx.app.view.setHover('mid');
    assert.equal(ctx.app.view.emphasis.hoverNodeId, 'mid');
    ctx.app.select({ kind: 'issue', id: 'f-sink' });
    assert.equal(ctx.app.view.emphasis.hoverNodeId, null, 'suspending focus drops stashed hover');
    assert.deepEqual(ctx.flowing(), [], 'no unlit direct hover stream runs after suspending focus');
    assert.deepEqual(ctx.litEdges(), []);
    assert.equal(bundle.classList.contains('is-expanded'), false, 'unrelated cross-lane trunk stays folded');
  } finally {
    ctx.app.destroy();
  }
});

test('hovering a keyboard-focused non-last edge preserves DOM focus and blurring keeps hover while pointer owns it', async () => {
  const ctx = await mountReach();
  try {
    const edgeGroup = ctx.document.querySelector('.mlv-edges');
    const edges = Array.from(edgeGroup.querySelectorAll('.mlv-edge[data-edge-id]'));
    assert.ok(edges.length >= 2, 'precondition: multiple rendered edges');
    const first = edges[0];
    const edgeId = first.getAttribute('data-edge-id');
    const route = ctx.app.view.routes.find((r) => r.id === edgeId);
    assert.ok(route && first !== edgeGroup.lastChild);

    const hit = first.querySelector('.mlv-edge__hit');
    hit.focus();
    assert.equal(ctx.document.activeElement, hit);
    assert.equal(first.classList.contains('is-hover'), true);

    // Entering hover on the focused non-last edge must not reparent it or drop DOM focus.
    ctx.app.view.edgeHover.enter(route);
    assert.equal(ctx.document.activeElement, hit, 'hovering a focused edge keeps DOM focus');
    assert.notEqual(edgeGroup.lastChild, first, 'focused edge is not reparented while focused');
    assert.equal(first.classList.contains('is-hover'), true);

    // Leaving or dropping pointer hover while the edge still holds DOM focus keeps .is-hover and pulse flow.
    ctx.app.view.edgeHover.leave(route);
    await wait(220);
    assert.equal(ctx.document.activeElement, hit);
    assert.equal(first.classList.contains('is-hover'), true, 'pointer leave preserves .is-hover while edge is focused');
    assert.equal(first.classList.contains('is-flowing--pulse'), true, 'pointer leave preserves pulse flow while edge is focused');

    ctx.app.view.edgeHover.enter(route);
    ctx.app.view.edgeHover.drop();
    assert.equal(first.classList.contains('is-hover'), true, 'edgeHover.drop preserves .is-hover while edge is focused');
    assert.equal(first.classList.contains('is-flowing--pulse'), true, 'edgeHover.drop preserves pulse flow while edge is focused');

    // Blurring the edge while the pointer still owns it keeps .is-hover until pointer leaves.
    ctx.app.view.edgeHover.enter(route);
    hit.blur();
    assert.equal(first.classList.contains('is-hover'), true, 'blur preserves .is-hover while edgeHover owns route');
    ctx.app.view.edgeHover.leave(route);
    await wait(220);
    assert.equal(first.classList.contains('is-hover'), false, 'leaving hover removes .is-hover');
    assert.equal(ctx.app.view.flow.controller.flowing, false, 'flow stops once neither focused nor hovered');
  } finally {
    ctx.app.destroy();
  }
});
