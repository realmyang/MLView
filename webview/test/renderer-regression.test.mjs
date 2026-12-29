import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBundle, recordingBridge, rendererRegressionWorkflow as workflow } from './helpers.mjs';

async function mount(size = 48) {
  const ctx = await loadBundle();
  const bridge = recordingBridge(ctx.window, 'vscode');
  const app = ctx.MLView.mountWorkflow(ctx.document.getElementById('mlview-root'), workflow(size), bridge);
  return { ...ctx, bridge, app, canvas: ctx.document.querySelector('.mlv-canvas') };
}

function key(ctx, target, value, opts = {}) {
  target.dispatchEvent(new ctx.window.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...opts }));
}

test('large authored workflows render every phase, node, and routed connection', async () => {
  const ctx = await mount();
  assert.equal(ctx.document.querySelectorAll('.mlv-lane').length, 8);
  assert.equal(ctx.document.querySelectorAll('[data-node-id]').length, 48);
  assert.ok(ctx.document.querySelectorAll('[data-edge-id]').length >= 40);
  assert.ok(ctx.document.querySelectorAll('[data-edge-id] .mlv-edge__path').length >= 40);
  ctx.app.destroy();
});

test('layout remains stable across zoom, fit, selection, and filter repaint', async () => {
  const ctx = await mount();
  const positions = () => Array.from(ctx.document.querySelectorAll('.mlv-node')).map((node) => `${node.style.left}:${node.style.top}`).join('|');
  const before = positions();
  key(ctx, ctx.canvas, '+');
  assert.ok(ctx.app.getState().viewport.zoom > 0);
  key(ctx, ctx.canvas, '0');
  ctx.app.focusNode('node-9');
  ctx.app.setFilters({ severities: ['high'] });
  assert.equal(positions(), before);
  assert.match(ctx.document.querySelector('.mlv-world').style.transform, /scale\(/);
  ctx.app.destroy();
});

test('group hierarchy collapses and expands without losing descendants', async () => {
  const ctx = await mount();
  const group = ctx.document.querySelector('[data-node-id="node-0"]');
  (group.querySelector('.mlv-group__header') || group).dispatchEvent(new ctx.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  assert.ok(ctx.app.getState().collapsed.includes('node-0'));
  assert.equal(ctx.document.querySelector('[data-node-id="node-8"]'), null);
  const collapsed = ctx.document.querySelector('[data-node-id="node-0"]');
  (collapsed.querySelector('.mlv-group__header') || collapsed).dispatchEvent(new ctx.window.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  assert.equal(ctx.app.getState().collapsed.includes('node-0'), false);
  assert.ok(ctx.document.querySelector('[data-node-id="node-8"]'));
  ctx.app.destroy();
});

test('keyboard navigation, focus mode, and issue cycling operate on authored data', async () => {
  const ctx = await mount();
  ctx.app.focusNode('node-8');
  key(ctx, ctx.canvas, 'f');
  assert.ok(ctx.canvas.classList.contains('is-focusing'));
  key(ctx, ctx.canvas, 'f');
  key(ctx, ctx.canvas, 'n');
  assert.equal(ctx.app.getState().selection.kind, 'issue');
  key(ctx, ctx.canvas, 'Enter');
  assert.ok(ctx.bridge.posted.some((message) => message.type === 'openLocation'));
  ctx.app.destroy();
});

test('search finds authored labels and evidence locations and Enter selects a hit', async () => {
  const ctx = await mount();
  const input = ctx.document.querySelector('.mlv-search .mlv-input');
  input.value = 'Step 23';
  input.dispatchEvent(new ctx.window.Event('input', { bubbles: true }));
  assert.ok(ctx.document.querySelectorAll('.mlv-search__results .mlv-result').length >= 1);
  key(ctx, input, 'Enter');
  assert.equal(ctx.app.getState().selection.id, 'node-23');
  input.value = 'phase-7.py:24';
  input.dispatchEvent(new ctx.window.Event('input', { bubbles: true }));
  assert.ok(ctx.document.querySelectorAll('.mlv-search__results .mlv-result').length >= 1);
  ctx.app.destroy();
});

test('the whole-diagram SVG export contains the authored geometry and no external resources', async () => {
  // The export is always the whole diagram, opened from the ... menu.
  const ctx = await mount();
  ctx.document.querySelector('.mlv-btn--more').click();
  ctx.document.querySelector('[data-export-action="svg"]').click();
  const frame = ctx.bridge.posted.findLast((message) => message.type === 'exportFile' && message.kind === 'svg');
  const full = Buffer.from(frame.base64, 'base64').toString('utf8');
  assert.equal((full.match(/data-node-id=/g) || []).length, 48);
  assert.doesNotMatch(full, /<foreignObject|https?:\/\/(?!www\.w3\.org\/2000\/svg)/);
  assert.match(full, /Renderer regression fixture/);
  assert.match(full, /whole diagram/);
  ctx.app.destroy();
});

test('repeated authored revisions produce deterministic node geometry', async () => {
  const ctx = await mount();
  const geometry = () => Array.from(ctx.document.querySelectorAll('.mlv-node')).map((node) => [node.getAttribute('data-node-id'), node.style.left, node.style.top, node.style.width, node.style.height]);
  const first = geometry();
  ctx.app.setWorkflow({ ...workflow(), revision: { id: 'fixture-r2', parent: 'fixture-r1' } });
  assert.deepEqual(JSON.parse(JSON.stringify(geometry())), JSON.parse(JSON.stringify(first)));
  ctx.app.destroy();
});

test('a schema-valid 2,000-node parent chain mounts, renders outline, selection flow, review walk, and phase overview without stack overflow', async () => {
  const count = 2000;
  const nodes = Array.from({ length: count }, (_, i) => {
    const node = { id: 'n' + i, label: 'Step ' + i, phase: 'p0', basis: 'observed', evidence: ['e0'] };
    if (i > 0) node.parent = 'n' + (i - 1);
    return node;
  });
  const doc = {
    workflowVersion: '1.0',
    title: 'Deep chain',
    producer: { kind: 'host-llm', host: 'codex' },
    revision: { id: 'deep-r1' },
    request: { question: 'Trace nested chain', scope: 'deep.py' },
    phases: [{ id: 'p0', label: 'Phase 0' }],
    nodes,
    edges: [{ id: 'edge-0', source: 'n0', target: 'n' + (count - 1), label: 'end-to-end', basis: 'observed', evidence: ['e0'] }],
    findings: [{ id: 'f0', title: 'Leaf finding', message: 'Deep leaf issue', severity: 'high', nodeIds: ['n' + (count - 1)], basis: 'observed', evidence: ['e0'] }],
    evidence: [{ id: 'e0', file: 'deep.py', line: 1, endLine: 1, quote: 'run()' }],
    coverage: { status: 'scoped', summary: 'deep', inspectedFiles: ['deep.py'], limitations: [] },
  };
  const ctx = await loadBundle();
  const bridge = recordingBridge(ctx.window, 'vscode');
  const app = ctx.MLView.mountWorkflow(ctx.document.getElementById('mlview-root'), doc, bridge);
  try {
    assert.equal(ctx.document.querySelectorAll('[data-node-id]').length, count);
    app.setRailTab('outline');
    assert.equal(ctx.document.querySelectorAll('[data-outline-id]').length, count);
    app.select({ kind: 'node', id: 'n0' }, { showClaim: true });
    app.select({ kind: 'node', id: 'n' + (count - 1) }, { showClaim: true });
    assert.equal(app.walk.start('all'), true);
    app.toggleOverview();
    assert.equal(app.view.overviewOpen, true);
  } finally {
    app.destroy();
  }
});

test('destroying the viewer cancels in-flight viewport animation frames and blocks post-teardown state saves or requests', async () => {
  const ctx = await loadBundle();
  let nextRaf = 1;
  const scheduled = new Map();
  const cancelled = [];
  ctx.window.requestAnimationFrame = (cb) => {
    const id = nextRaf++;
    scheduled.set(id, cb);
    return id;
  };
  ctx.window.cancelAnimationFrame = (id) => {
    cancelled.push(id);
    scheduled.delete(id);
  };
  let saveCalls = 0;
  const bridge = recordingBridge(ctx.window, 'vscode');
  const origSave = bridge.saveState.bind(bridge);
  bridge.saveState = (state) => {
    saveCalls++;
    return origSave(state);
  };
  const app = ctx.MLView.mountWorkflow(ctx.document.getElementById('mlview-root'), workflow(48), bridge);
  app.view.goToPhase('phase-5');
  assert.ok(scheduled.size > 0, 'phase jump scheduled a viewport animation frame');
  const pendingCallbacks = Array.from(scheduled.values());

  app.destroy();
  const savesAtDestroy = saveCalls;
  const postedAtDestroy = bridge.posted.length;
  assert.ok(cancelled.length > 0, 'destroy cancelled the pending animation frame');
  assert.equal(scheduled.size, 0, 'no active animation frame remains queued');

  // Even if a host already dequeued a callback before cancel, it neither reschedules nor saves state.
  for (const cb of pendingCallbacks) cb(Date.now());
  assert.equal(scheduled.size, 0, 'destroyed animation callback never reschedules');
  assert.equal(app.postRequest({ v: 1, type: 'openLocation', file: 'phase-0.py', line: 1 }, () => {}), '');

  await new Promise((resolve) => setTimeout(resolve, 320));
  assert.equal(saveCalls, savesAtDestroy, 'saveState is never called after destroy');
  assert.equal(bridge.posted.length, postedAtDestroy, 'no messages are posted after destroy');
});

test('SVG export omits stale amber strokes and preserves high-severity and standard card borders on light themes', async () => {
  const doc = {
    workflowVersion: '1.0',
    title: 'Stale export check',
    producer: { kind: 'host-llm', host: 'codex' },
    revision: { id: 'exp-r1' },
    request: { question: 'Check export', scope: 'train.py' },
    phases: [{ id: 'p0', label: 'Train' }],
    nodes: [
      { id: 'grp', label: 'Loop group', phase: 'p0', kind: 'group', basis: 'observed', evidence: ['e0'] },
      { id: 'plain', label: 'Plain step', phase: 'p0', parent: 'grp', basis: 'observed', evidence: ['e0'] },
      { id: 'risky', label: 'Risky step', phase: 'p0', parent: 'grp', basis: 'observed', evidence: ['e0'] },
    ],
    edges: [{ id: 'c0', source: 'plain', target: 'risky', label: 'next', basis: 'observed', evidence: ['e0'] }],
    findings: [{ id: 'f0', title: 'High risk', message: 'Issue', severity: 'high', nodeIds: ['risky'], edgeIds: ['c0'], basis: 'observed', evidence: ['e0'] }],
    evidence: [{ id: 'e0', file: 'train.py', line: 1, endLine: 1, quote: 'fit()' }],
    coverage: { status: 'scoped', summary: 'scoped', inspectedFiles: ['train.py'], limitations: [] },
    verification: { files: { 'train.py': '0'.repeat(64) }, publishedAt: '2026-09-25T00:00:00Z' },
  };
  const ctx = await loadBundle();
  const bridge = recordingBridge(ctx.window, 'vscode');
  const app = ctx.MLView.mountWorkflow(ctx.document.getElementById('mlview-root'), doc, bridge);
  try {
    bridge.send({ v: 1, type: 'stale', files: [{ path: 'train.py', reason: 'changed' }] });
    ctx.document.querySelector('.mlv-btn--more').click();
    ctx.document.querySelector('[data-export-action="svg"]').click();
    const frame = bridge.posted.findLast((m) => m.type === 'exportFile' && m.kind === 'svg');
    const svg = Buffer.from(frame.base64, 'base64').toString('utf8');
    const grpGroup = svg.match(/<g data-node-id="grp"[\s\S]*?<\/g>/);
    const plainGroup = svg.match(/<g data-node-id="plain"[\s\S]*?<\/g>/);
    const riskyGroup = svg.match(/<g data-node-id="risky"[\s\S]*?<\/g>/);
    const edgePath = svg.match(/<path data-edge-id="c0"[^>]*\/>/);
    assert.ok(grpGroup && plainGroup && riskyGroup && edgePath);
    assert.doesNotMatch(plainGroup[0], /stroke="#(?:E8A317|BF8803)"/i, 'stale plain card does not paint raw amber stroke');
    assert.match(riskyGroup[0], /stroke="#D0342C"/i, 'stale high-severity card keeps its opaque high-severity stroke');
    assert.doesNotMatch(riskyGroup[0], /stroke-opacity="0\.75"/i, 'exported severity card border is opaque');
    assert.doesNotMatch(edgePath[0], /stroke-opacity="0\.85"/i, 'exported severity edge stroke is opaque');
    assert.doesNotMatch(plainGroup[0], /<title>[^<]*(?:changed|stale|missing)[^<]*<\/title>/i, 'static SVG card title omits ephemeral freshness wording');
    assert.doesNotMatch(grpGroup[0], /<title>[^<]*(?:changed|stale|missing)[^<]*<\/title>/i, 'static SVG group title omits ephemeral freshness wording');
  } finally {
    app.destroy();
  }
});

test('Object.prototype node IDs lay out, mount, and export SVG with finite geometry', async () => {
  const mkDoc = (revisionId, nodes, edges) => ({
    workflowVersion: '1.0',
    title: 'Prototype node IDs',
    producer: { kind: 'host-llm', host: 'codex' },
    revision: { id: revisionId },
    request: { question: 'Trace prototype names', scope: 'train.py' },
    phases: [{ id: 'p0', label: 'Train' }],
    nodes: nodes.map((id) => ({ id, label: 'Step ' + id, phase: 'p0', basis: 'observed', evidence: ['e0'] })),
    edges,
    findings: [],
    evidence: [{ id: 'e0', file: 'train.py', line: 1, endLine: 1, quote: 'step()' }],
    coverage: { status: 'scoped', summary: 'scoped', inspectedFiles: ['train.py'], limitations: [] },
  });
  const cases = [
    ['solo', mkDoc('proto-solo', ['constructor'], [])],
    ['siblings', mkDoc('proto-sib', ['constructor', 'toString', 'valueOf', 'hasOwnProperty'], [])],
    ['connected', mkDoc('proto-conn', ['constructor', 'toString', 'valueOf', 'hasOwnProperty'], [
      { id: 'c0', source: 'constructor', target: 'toString', label: 'a', basis: 'observed', evidence: ['e0'] },
      { id: 'c1', source: 'toString', target: 'valueOf', label: 'b', basis: 'observed', evidence: ['e0'] },
      { id: 'c2', source: 'valueOf', target: 'hasOwnProperty', label: 'c', basis: 'observed', evidence: ['e0'] },
    ])],
  ];
  for (const [name, doc] of cases) {
    const ctx = await loadBundle();
    const bridge = recordingBridge(ctx.window, 'vscode');
    const app = ctx.MLView.mountWorkflow(ctx.document.getElementById('mlview-root'), doc, bridge);
    try {
      for (const node of doc.nodes) {
        const box = app.view.frame.boxes.get(node.id);
        assert.ok(box, `${name}: box exists for ${node.id}`);
        for (const coord of ['x', 'y', 'w', 'h']) {
          assert.ok(Number.isFinite(box[coord]), `${name}: ${node.id}.${coord} is finite (${box[coord]})`);
        }
        assert.ok(ctx.document.querySelector(`[data-node-id="${node.id}"]`), `${name}: DOM renders ${node.id}`);
      }
      ctx.document.querySelector('.mlv-btn--more').click();
      ctx.document.querySelector('[data-export-action="svg"]').click();
      const frame = bridge.posted.findLast((m) => m.type === 'exportFile' && m.kind === 'svg');
      assert.ok(frame, `${name}: SVG export emitted`);
      const svg = Buffer.from(frame.base64, 'base64').toString('utf8');
      assert.match(svg, /<svg\b/);
      assert.match(svg, /data-node-id="constructor"/);
      assert.doesNotMatch(svg, /\bNaN\b/, `${name}: SVG contains no NaN coordinates`);
    } finally {
      app.destroy();
    }
  }
});

test('narrow lane and expanded group SVG headers keep label, count, basis tag, and severity cluster non-overlapping', async () => {
  const doc = {
    workflowVersion: '1.0',
    title: 'Narrow headers',
    producer: { kind: 'host-llm', host: 'codex' },
    revision: { id: 'narrow-r1' },
    request: { question: 'Check header spacing', scope: 'train.py' },
    phases: [{ id: 'p0', label: 'Extremely Long Training Phase Header Title That Must Truncate Cleanly' }],
    nodes: [
      { id: 'grp', label: 'Extremely Long Unresolved Group Title That Must Truncate Cleanly', phase: 'p0', kind: 'group', basis: 'unresolved', evidence: [] },
      { id: 's1', label: 'Single step', phase: 'p0', parent: 'grp', basis: 'observed', evidence: ['e0'] },
    ],
    edges: [],
    findings: [
      { id: 'f1', title: 'High', message: 'm', severity: 'high', nodeIds: ['s1'], basis: 'observed', evidence: ['e0'] },
      { id: 'f2', title: 'Medium', message: 'm', severity: 'medium', nodeIds: ['s1'], basis: 'observed', evidence: ['e0'] },
      { id: 'f3', title: 'Low', message: 'm', severity: 'low', nodeIds: ['s1'], basis: 'observed', evidence: ['e0'] },
    ],
    evidence: [{ id: 'e0', file: 'train.py', line: 1, endLine: 1, quote: 'step()' }],
    coverage: { status: 'scoped', summary: 'scoped', inspectedFiles: ['train.py'], limitations: [] },
  };
  const ctx = await loadBundle();
  const bridge = recordingBridge(ctx.window, 'vscode');
  const app = ctx.MLView.mountWorkflow(ctx.document.getElementById('mlview-root'), doc, bridge);
  try {
    ctx.document.querySelector('.mlv-btn--more').click();
    ctx.document.querySelector('[data-export-action="svg"]').click();
    const frame = bridge.posted.findLast((m) => m.type === 'exportFile' && m.kind === 'svg');
    assert.ok(frame);
    const svg = Buffer.from(frame.base64, 'base64').toString('utf8');

    // 1. Narrow lane header: steps text ends strictly before the first severity glyph in the cluster.
    const laneIdx = svg.indexOf('<g data-lane-id="p0"');
    const grpIdx = svg.indexOf('<g data-node-id="grp" data-group="1"');
    const stepIdx = svg.indexOf('<g data-node-id="s1"');
    assert.ok(laneIdx >= 0 && grpIdx > laneIdx && stepIdx > grpIdx, 'lane, group, and step groups exist in SVG');
    const laneMarkup = svg.slice(laneIdx, grpIdx);
    const laneSteps = /<text x="([\d.]+)"[^>]*font-size="10\.5"[^>]*>(\d+ steps?)<\/text>/.exec(laneMarkup);
    const laneGlyphs = [...laneMarkup.matchAll(/<g transform="translate\(([\d.]+),/g)].map((m) => Number(m[1]));
    assert.ok(laneSteps && laneGlyphs.length === 3, 'lane steps and 3-severity cluster present');
    const laneStepsEnd = Number(laneSteps[1]) + laneSteps[2].length * 10.5 * 0.51;
    assert.ok(laneStepsEnd < Math.min(...laneGlyphs), `lane steps (${laneStepsEnd.toFixed(1)}) end before cluster (${Math.min(...laneGlyphs).toFixed(1)})`);

    // 2. Narrow expanded group header: count pill -> basis tag -> severity cluster do not overlap.
    const grpMarkup = svg.slice(grpIdx, stepIdx);
    const countRect = /<rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)" height="15"/.exec(grpMarkup);
    const basisRect = /<g data-basis-tag="unresolved"><rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)"/.exec(grpMarkup);
    const grpGlyphs = [...grpMarkup.matchAll(/<g transform="translate\(([\d.]+),/g)].map((m) => Number(m[1]));
    assert.ok(countRect && basisRect && grpGlyphs.length === 3, 'group count pill, basis tag, and 3-severity cluster present');
    const countEnd = Number(countRect[1]) + Number(countRect[2]);
    const basisStart = Number(basisRect[1]);
    const basisEnd = basisStart + Number(basisRect[2]);
    const clusterStart = Math.min(...grpGlyphs);
    assert.ok(countEnd < basisStart, `group count (${countEnd.toFixed(1)}) ends before basis tag (${basisStart.toFixed(1)})`);
    assert.ok(basisEnd < clusterStart, `group basis tag (${basisEnd.toFixed(1)}) ends before cluster (${clusterStart.toFixed(1)})`);
  } finally {
    app.destroy();
  }
});

test('SVG export viewBox expands for weighted detour pills and near-boundary severity markers without clipping', async () => {
  const doc = {
    workflowVersion: '1.0',
    title: 'Outer detour markers and pills',
    producer: { kind: 'host-llm', host: 'codex' },
    revision: { id: 'detour-r1' },
    request: { question: 'Check export viewBox bounds', scope: 'train.py' },
    phases: [{ id: 'p0', label: 'Phase 0' }, { id: 'p1', label: 'Phase 1' }],
    nodes: [
      { id: 'grp', label: 'Inner loop', phase: 'p0', kind: 'group', basis: 'observed', evidence: ['e0'] },
      { id: 'a', label: 'Step A', phase: 'p0', parent: 'grp', basis: 'observed', evidence: ['e0'] },
      { id: 'b', label: 'Step B', phase: 'p0', parent: 'grp', basis: 'observed', evidence: ['e0'] },
      { id: 'c', label: 'Step C', phase: 'p1', basis: 'observed', evidence: ['e0'] },
    ],
    edges: [
      { id: 'e1', source: 'c', target: 'a', kind: 'data', label: 'fb1', basis: 'observed', evidence: ['e0'] },
      { id: 'e2', source: 'c', target: 'b', kind: 'data', label: 'fb2', basis: 'observed', evidence: ['e0'] },
      { id: 'e3', source: 'a', target: 'c', kind: 'data', label: 'fwd', basis: 'observed', evidence: ['e0'] },
    ],
    findings: [
      { id: 'f1', title: 'Loop risk', message: 'm', severity: 'high', nodeIds: [], edgeIds: ['e1', 'e2'], basis: 'observed', evidence: ['e0'] },
    ],
    evidence: [{ id: 'e0', file: 'train.py', line: 1, endLine: 1, quote: 'step()' }],
    coverage: { status: 'scoped', summary: 'scoped', inspectedFiles: ['train.py'], limitations: [] },
  };
  const ctx = await loadBundle();
  const bridge = recordingBridge(ctx.window, 'vscode');
  const app = ctx.MLView.mountWorkflow(ctx.document.getElementById('mlview-root'), doc, bridge);
  try {
    // Collapse group so e1 and e2 merge into a weighted (x2) back-edge detour with a severity marker.
    app.view.toggleCollapse('grp');
    ctx.document.querySelector('.mlv-btn--more').click();
    ctx.document.querySelector('[data-export-action="svg"]').click();
    const frame = bridge.posted.findLast((m) => m.type === 'exportFile' && m.kind === 'svg');
    assert.ok(frame);
    const svg = Buffer.from(frame.base64, 'base64').toString('utf8');
    const vb = /viewBox="([-\d.]+) ([-\d.]+) ([\d.]+) ([\d.]+)"/.exec(svg);
    assert.ok(vb, 'SVG carries a numeric viewBox');
    const [minX, minY, w, h] = vb.slice(1).map(Number);
    const maxX = minX + w;
    const maxY = minY + h;

    const pills = [...svg.matchAll(/<g data-weight="\d+"><rect x="([-\d.]+)" y="([-\d.]+)" width="([\d.]+)" height="([\d.]+)"/g)];
    assert.ok(pills.length >= 1, 'weighted merged detour emits a weight pill');
    for (const m of pills) {
      const [px, py, pw, ph] = m.slice(1).map(Number);
      assert.ok(px >= minX && py >= minY && px + pw <= maxX && py + ph <= maxY, `weight pill [${px},${py},${px + pw},${py + ph}] inside viewBox [${minX},${minY},${maxX},${maxY}]`);
    }

    const discs = [...svg.matchAll(/<circle cx="([-\d.]+)" cy="([-\d.]+)" r="([\d.]+)"/g)];
    assert.ok(discs.length >= 1, 'severity edge emits a marker disc');
    for (const m of discs) {
      const [cx, cy, r] = m.slice(1).map(Number);
      assert.ok(cx - r >= minX && cy - r >= minY && cx + r <= maxX && cy + r <= maxY, `marker disc (${cx},${cy},r=${r}) inside viewBox [${minX},${minY},${maxX},${maxY}]`);
    }
  } finally {
    app.destroy();
  }
});
