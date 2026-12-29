// Webview half of the host <-> webview protocol: one owner
// per frame, request/result pairs for export, copy and refine, viewport and
// composer preservation, and the theme guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBundle, recordingBridge } from './helpers.mjs';
import { benchmarkWorkflow } from '../tools/benchmark-model.mjs';

function workflow(revision = 'r1', overrides = {}) {
  return {
    workflowVersion: '1.0', title: 'Protocol fixture',
    producer: { kind: 'host-llm', host: 'codex', model: 'gpt-test' }, revision: { id: revision },
    request: { question: 'How is this model trained?', scope: 'src/', entrypoints: ['src/train.py'] },
    phases: [{ id: 'load', label: 'Load' }, { id: 'loop', label: 'Training' }],
    nodes: [
      { id: 'dataset', label: 'Read records', phase: 'load', basis: 'observed', evidence: ['ev-load'] },
      { id: 'step', label: 'Update weights', phase: 'loop', basis: 'observed', evidence: ['ev-step'] },
    ],
    edges: [{ id: 'flow', source: 'dataset', target: 'step', label: 'batches', basis: 'observed', evidence: ['ev-load'] }],
    findings: [{ id: 'loss-risk', title: 'Loss is aggregated late', message: 'The update uses a delayed aggregate.', severity: 'medium', nodeIds: ['step'], basis: 'inferred', evidence: ['ev-step'] }],
    evidence: [
      { id: 'ev-load', file: 'src/data.py', line: 10, endLine: 14, quote: 'load()' },
      { id: 'ev-step', file: 'src/train.py', line: 42, endLine: 47, quote: 'optimizer.step()' },
    ],
    coverage: { status: 'scoped', summary: 'Core training path inspected', inspectedFiles: ['src/train.py', 'src/data.py'], limitations: [] },
    ...overrides,
  };
}

async function mount(doc = workflow(), state = null) {
  const ctx = await loadBundle();
  const bridge = recordingBridge(ctx.window, 'vscode', state ? { state } : {});
  const app = ctx.MLView.mountWorkflow(ctx.document.getElementById('mlview-root'), doc, bridge);
  return { ...ctx, bridge, app };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const toasts = (ctx) => Array.from(ctx.document.querySelectorAll('.mlv-toast'), (t) => t.textContent);
const lastOf = (bridge, type) => bridge.posted.findLast((m) => m.type === type);
const reply = (ctx, request, outcome, extra = {}) =>
  ctx.bridge.send({ v: 1, type: 'actionResult', requestId: request.requestId, action: request.type, outcome, ...extra });

test('the App posts no ready, logs no known host frame, and applies one document object once', async () => {
  const ctx = await mount();
  assert.equal(ctx.bridge.posted.some((m) => m.type === 'ready'), false, 'only the host bootstrap posts ready');
  ctx.bridge.send({ v: 1, type: 'workflowError', message: 'Changes detected; checking diagram freshness.', retained: true, codes: ['checking'] });
  ctx.bridge.send({ v: 1, type: 'workflowError', message: '', retained: true, codes: [] });
  ctx.bridge.send({ v: 1, type: 'actionResult', requestId: 'r9-zzzz', action: 'copy', outcome: 'done' });
  assert.equal(ctx.bridge.posted.some((m) => m.type === 'log'), false, 'workflowError and actionResult are known frames');

  let renders = 0;
  const setWorkflow = ctx.app.setWorkflow.bind(ctx.app);
  ctx.app.setWorkflow = (doc, preserve) => { renders++; return setWorkflow(doc, preserve); };
  const next = workflow('r2');
  ctx.bridge.send({ v: 1, type: 'workflow', document: next });
  ctx.bridge.send({ v: 1, type: 'workflow', document: next });
  assert.equal(renders, 1, 'the same document object is applied once');
  assert.equal(ctx.document.getElementById('mlview-root').getAttribute('data-workflow-revision'), 'r2');
  ctx.bridge.send({ v: 1, type: 'workflow', document: workflow('r3') });
  assert.equal(renders, 2, 'one render per later frame');
  ctx.bridge.send({ v: 1, type: 'unknownFrame' });
  assert.ok(ctx.bridge.posted.some((m) => m.type === 'log' && /unknownFrame/.test(m.message)), 'truly unknown frames are still logged');
  ctx.app.destroy();
});

test('a re-sent revision keeps the viewport; a new revision fits', async () => {
  const ctx = await mount();
  const fitted = ctx.app.getState().viewport;
  assert.equal(ctx.app.getState().workflowRevision, 'r1');
  ctx.bridge.send({ v: 1, type: 'restoreState', state: { viewport: { x: -300, y: -200, zoom: 2 } } });
  ctx.bridge.send({ v: 1, type: 'workflow', document: workflow('r1') });
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.app.getState().viewport)), { x: -300, y: -200, zoom: 2 });
  ctx.bridge.send({ v: 1, type: 'workflow', document: workflow('r2') });
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.app.getState().viewport)), JSON.parse(JSON.stringify(fitted)));
  assert.equal(ctx.app.getState().workflowRevision, 'r2');
  ctx.app.destroy();
});

test('a remount restores the saved viewport only for the same revision', async () => {
  const saved = { x: -123, y: -45, zoom: 1.7 };
  const same = await mount(workflow('r1'), { viewport: saved, workflowRevision: 'r1' });
  assert.deepEqual(JSON.parse(JSON.stringify(same.app.getState().viewport)), saved);
  same.app.destroy();
  const other = await mount(workflow('r2'), { viewport: saved, workflowRevision: 'r1' });
  assert.notDeepEqual(JSON.parse(JSON.stringify(other.app.getState().viewport)), saved, 'a different revision fits');
  other.app.destroy();
  const legacy = await mount(workflow('r1'), { viewport: saved });
  assert.notDeepEqual(JSON.parse(JSON.stringify(legacy.app.getState().viewport)), saved, 'a state without workflowRevision fits');
  legacy.app.destroy();
});

test('an open composer keeps its text, focus and selection across re-posts and closes only on done', async () => {
  const ctx = await mount();
  const q = (selector) => ctx.document.querySelector(selector);
  ctx.app.select({ kind: 'node', id: 'step' }, { tab: 'inspector' });
  q('.mlv-workflow__refine').click();
  q('.mlv-workflow__intent').value = 'custom';
  q('.mlv-workflow__intent').dispatchEvent(new ctx.window.Event('change', { bubbles: true }));
  q('.mlv-workflow__custom').value = 'Why is the loss averaged twice?';
  q('.mlv-workflow__custom').focus();
  ctx.app.select({ kind: 'edge', id: 'flow' }, { tab: 'inspector' });

  ctx.bridge.send({ v: 1, type: 'workflow', document: workflow('r1') });
  assert.equal(q('.mlv-workflow__composer').hidden, false, 'a same-revision re-post keeps the composer open');
  assert.equal(q('.mlv-workflow__custom').value, 'Why is the loss averaged twice?');
  assert.equal(q('.mlv-workflow__intent').value, 'custom');
  assert.equal(ctx.document.activeElement, q('.mlv-workflow__custom'), 'focus returns to the field being typed in');
  // The composer names its target by label; the stable id stays on the attribute.
  assert.equal(q('.mlv-workflow__selection').textContent, 'Step: Update weights', 'same revision keeps the captured selection');
  assert.equal(q('.mlv-workflow__composer').getAttribute('data-selection-id'), 'step');

  ctx.bridge.send({ v: 1, type: 'workflow', document: workflow('r2') });
  assert.equal(q('.mlv-workflow__composer').hidden, false);
  assert.equal(q('.mlv-workflow__custom').value, 'Why is the loss averaged twice?', 'a new revision keeps the text');
  assert.equal(q('.mlv-workflow__selection').textContent, 'Connection: batches', 'a new revision re-captures the selection');
  assert.equal(q('.mlv-workflow__composer').getAttribute('data-selection-id'), 'flow');

  q('.mlv-workflow__composer').dispatchEvent(new ctx.window.Event('submit', { bubbles: true, cancelable: true }));
  const first = lastOf(ctx.bridge, 'refineWorkflow');
  assert.match(first.requestId, /^[A-Za-z0-9_-]{1,64}$/);
  assert.deepEqual(JSON.parse(JSON.stringify({ ...first, requestId: undefined })), {
    v: 1, type: 'refineWorkflow', revisionId: 'r2', intent: 'custom', customText: 'Why is the loss averaged twice?',
    selection: { kind: 'edge', id: 'flow' },
  });
  reply(ctx, first, 'failed', { message: 'the selection is invalid. Select the item again.' });
  assert.equal(q('.mlv-workflow__composer').hidden, false, 'a failed copy leaves the composer open');
  assert.equal(q('.mlv-workflow__status').getAttribute('role'), 'status');
  assert.equal(q('.mlv-workflow__status').textContent, 'the selection is invalid. Select the item again.');

  q('.mlv-workflow__composer').dispatchEvent(new ctx.window.Event('submit', { bubbles: true, cancelable: true }));
  const second = lastOf(ctx.bridge, 'refineWorkflow');
  assert.notEqual(second.requestId, first.requestId);
  reply(ctx, first, 'done');
  assert.equal(q('.mlv-workflow__composer').hidden, false, 'an answered request id is not answered twice');
  reply(ctx, second, 'done');
  assert.equal(q('.mlv-workflow__composer').hidden, true, 'done closes the composer');
  assert.equal(q('.mlv-workflow__custom').value, '', 'done clears the custom request');
  assert.equal(q('.mlv-workflow__status').textContent, '');
  assert.equal(ctx.document.activeElement, q('.mlv-workflow__refine'), 'focus returns to Refine');
  ctx.app.destroy();
});

test('built-in intents post no customText, and a revision that drops the selected finding clears it', async () => {
  const ctx = await mount();
  const q = (selector) => ctx.document.querySelector(selector);
  ctx.app.focusIssue('loss-risk');
  q('.mlv-workflow__refine').click();
  assert.equal(q('.mlv-workflow__selection').textContent, 'Finding: F1 · Loss is aggregated late');
  assert.equal(q('.mlv-workflow__composer').getAttribute('data-selection-kind'), 'issue');
  assert.equal(q('.mlv-workflow__composer').getAttribute('data-selection-id'), 'loss-risk');
  q('.mlv-workflow__custom').value = 'typed, then switched away';
  q('.mlv-workflow__intent').value = 'expand';
  q('.mlv-workflow__composer').dispatchEvent(new ctx.window.Event('submit', { bubbles: true, cancelable: true }));
  const expand = lastOf(ctx.bridge, 'refineWorkflow');
  assert.equal(expand.intent, 'expand');
  assert.equal('customText' in expand, false);

  ctx.bridge.send({ v: 1, type: 'workflow', document: workflow('r2', { findings: [] }) });
  assert.equal(ctx.app.getState().selection, null, 'a removed finding is not a selection');
  assert.equal(q('.mlv-workflow__selection').textContent, 'Whole diagram');
  q('.mlv-workflow__composer').dispatchEvent(new ctx.window.Event('submit', { bubbles: true, cancelable: true }));
  const posted = lastOf(ctx.bridge, 'refineWorkflow');
  assert.equal(posted.revisionId, 'r2');
  assert.equal('selection' in posted, false, 'the composer posts no stale finding id');
  ctx.app.destroy();
});

test('SVG export claims nothing before the host answers, then announces each outcome', async () => {
  const ctx = await mount();
  const live = ctx.app.liveEl;
  const exportSvg = () => {
    ctx.document.querySelector('.mlv-btn--more').click();
    ctx.document.querySelector('[data-export-action="svg"]').click();
    return lastOf(ctx.bridge, 'exportFile');
  };
  const frame = exportSvg();
  assert.equal(frame.kind, 'svg');
  assert.match(frame.requestId, /^[A-Za-z0-9_-]{1,64}$/);
  assert.equal(live.textContent, 'Saving SVG…');
  assert.equal(toasts(ctx).some((t) => /Exported/.test(t)), false, 'no success toast before the result');
  reply(ctx, frame, 'done', { name: 'diagram.svg' });
  assert.match(live.textContent, /^Exported 2 cards and 1 connections as diagram\.svg\.$/);
  assert.equal(toasts(ctx).some((t) => /Exported/.test(t)), false, 'success is the host notification, not a toast');

  reply(ctx, exportSvg(), 'cancelled');
  assert.equal(live.textContent, 'Export cancelled.');
  reply(ctx, exportSvg(), 'failed', { message: 'the file could not be written' });
  assert.equal(live.textContent, 'Export failed: the file could not be written');
  assert.ok(toasts(ctx).includes('Export failed: the file could not be written'));
  ctx.app.destroy();
});

function stubCanvas(window, url, seen) {
  window.HTMLCanvasElement.prototype.getContext = function () { return { setTransform() {}, drawImage() {} }; };
  window.HTMLCanvasElement.prototype.toDataURL = function () { seen.push([this.width, this.height]); return url; };
  window.Image = class {
    set src(_value) { setTimeout(() => this.onload && this.onload(), 0); }
  };
}

test('a PNG the browser could not allocate falls back to the SVG and posts nothing', async () => {
  const ctx = await mount();
  const seen = [];
  stubCanvas(ctx.window, 'data:,', seen);
  const before = ctx.bridge.posted.length;
  ctx.document.querySelector('.mlv-btn--more').click();
  ctx.document.querySelector('[data-export-action="png"]').click();
  await tick(20);
  assert.equal(seen.length, 1, 'the stub canvas was drawn');
  assert.equal(ctx.bridge.posted.slice(before).some((m) => m.type === 'exportFile'), false);
  assert.ok(toasts(ctx).includes('Could not draw the PNG here — save the SVG instead.'));
  ctx.app.destroy();
});

test('a tall PNG is drawn at a clamped scale and announces the size actually drawn', async () => {
  const ctx = await mount(benchmarkWorkflow(500));
  const seen = [];
  stubCanvas(ctx.window, 'data:image/png;base64,iVBORw0KGgo=', seen);
  ctx.document.querySelector('.mlv-btn--more').click();
  ctx.document.querySelector('[data-export-action="png"]').click();
  await tick(20);
  const frame = lastOf(ctx.bridge, 'exportFile');
  assert.equal(frame.kind, 'png');
  assert.equal(frame.base64, 'iVBORw0KGgo=');
  const [width, height] = seen[0];
  assert.ok(Math.max(width, height) <= 16384 && width * height <= 16384 * 16384, `canvas ${width}x${height} stays within browser limits`);
  assert.equal(ctx.app.liveEl.textContent, 'Saving PNG…');
  reply(ctx, frame, 'done', { name: 'tall.png' });
  assert.equal(ctx.app.liveEl.textContent, 'Exported ' + width + '×' + height + ' PNG as tall.png.');
  ctx.app.destroy();
});

test('SVG copies toast only when the host reports the clipboard written', async () => {
  const ctx = await mount();
  const copySvg = async () => {
    ctx.document.querySelector('.mlv-btn--more').click();
    ctx.document.querySelector('[data-export-action="copy-svg"]').click();
    await tick(0);
    return lastOf(ctx.bridge, 'copy');
  };
  const svgCopy = await copySvg();
  assert.match(svgCopy.text, /^<svg|<\?xml/);
  assert.match(svgCopy.requestId, /^[A-Za-z0-9_-]{1,64}$/);
  assert.equal(toasts(ctx).some((t) => /SVG copied/.test(t)), false, 'no toast before the result');
  reply(ctx, svgCopy, 'done');
  assert.ok(toasts(ctx).includes('SVG copied — 2 cards, 1 connections.'));
  reply(ctx, await copySvg(), 'failed', { message: 'the text is too large to copy' });
  assert.equal(ctx.app.liveEl.textContent, 'The SVG could not be copied.');
  ctx.app.destroy();
});

test('at most 32 requests wait for a result, and the oldest is forgotten first', async () => {
  const ctx = await mount();
  const ids = [];
  for (let i = 0; i < 33; i++) {
    ctx.document.querySelector('.mlv-btn--more').click();
    ctx.document.querySelector('[data-export-action="copy-svg"]').click();
    await tick(0);
    ids.push(lastOf(ctx.bridge, 'copy').requestId);
  }
  assert.equal(new Set(ids).size, 33, 'request ids are unique');
  ctx.bridge.send({ v: 1, type: 'actionResult', requestId: ids[0], action: 'copy', outcome: 'done' });
  assert.equal(toasts(ctx).some((t) => /SVG copied/.test(t)), false, 'the evicted request is not answered');
  ctx.bridge.send({ v: 1, type: 'actionResult', requestId: ids[32], action: 'copy', outcome: 'done' });
  assert.ok(toasts(ctx).includes('SVG copied — 2 cards, 1 connections.'));
  ctx.app.destroy();
});

test('a theme word outside light, dark and hc keeps the current theme', async () => {
  const ctx = await mount();
  const root = ctx.document.getElementById('mlview-root');
  ctx.app.setTheme('dark');
  assert.equal(root.getAttribute('data-theme'), 'dark');
  ctx.app.setTheme('high-contrast');
  assert.equal(root.getAttribute('data-theme'), 'dark');
  ctx.bridge.send({ v: 1, type: 'theme', kind: 'high-contrast-light' });
  assert.equal(root.getAttribute('data-theme'), 'dark');
  ctx.bridge.send({ v: 1, type: 'theme', kind: 'hc' });
  assert.equal(root.getAttribute('data-theme'), 'hc');
  ctx.app.destroy();
});

test('a remount with an old saved scope draws the whole document at the saved viewport', async () => {
  // A saved state may hold `scope` and `filters.stages`, keys the viewer does not write.
  // Both are ignored, never an error, and the viewport restores.
  const saved = { x: -123, y: -45, zoom: 1.7 };
  const ctx = await mount(workflow('r1'), {
    viewport: saved, workflowRevision: 'r1', scope: { spec: 'stage:loop', depth: 0 },
    filters: { severities: ['high', 'medium'], stages: ['loop'], query: '' },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.app.getState().viewport)), saved);
  assert.deepEqual(Array.from(ctx.document.querySelectorAll('[data-node-id]'), (n) => n.getAttribute('data-node-id')).sort(), ['dataset', 'step']);
  const state = JSON.parse(JSON.stringify(ctx.app.getState()));
  assert.equal('scope' in state, false, 'the key scope is not written back');
  assert.deepEqual(state.filters, { severities: ['high', 'medium'], query: '' }, 'the severities survive; the phase filter is dropped');
  ctx.app.destroy();
  // Without a saved viewport, a state that holds `scope` still fits the whole diagram.
  const fitted = await mount(workflow('r1'), { scope: { spec: 'stage:loop', depth: 0 } });
  assert.notDeepEqual(JSON.parse(JSON.stringify(fitted.app.getState().viewport)), saved);
  assert.equal(fitted.document.querySelectorAll('[data-node-id]').length, 2);
  fitted.app.destroy();
});

test('a refinement refusal is not shown again for a new revision', async () => {
  const ctx = await mount();
  const q = (selector) => ctx.document.querySelector(selector);
  q('.mlv-workflow__refine').click();
  q('.mlv-workflow__composer').dispatchEvent(new ctx.window.Event('submit', { bubbles: true, cancelable: true }));
  const refusal = 'the artifact file cannot be read right now (JSON parse error); the MLView helper refuses to publish over it. Repair or restore run.mlview.json first.';
  reply(ctx, lastOf(ctx.bridge, 'refineWorkflow'), 'failed', { message: refusal });
  assert.equal(q('.mlv-workflow__status').textContent, refusal);
  q('.mlv-workflow__intent').value = 'custom';
  q('.mlv-workflow__intent').dispatchEvent(new ctx.window.Event('change', { bubbles: true }));
  q('.mlv-workflow__custom').value = 'keep me';
  ctx.bridge.send({ v: 1, type: 'workflow', document: workflow('r2') });
  assert.equal(q('.mlv-workflow__status').textContent, '', 'a new revision starts without the old refusal');
  assert.equal(q('.mlv-workflow__composer').hidden, false);
  assert.equal(q('.mlv-workflow__custom').value, 'keep me');
  ctx.app.destroy();
});

// For the three tests below: two refusal messages, a retained workflowError frame with the given
// codes, and a viewer whose refinement was just refused with `message`.
const MISSING = 'the artifact file is missing, so there is nothing to refine. Restore it (for example from version control) or ask the assistant for a new analysis.';
const UNREADABLE = "the artifact file cannot be read right now (Expected property name or '}' in JSON at position 1 (line 1 column 2)); the MLView helper refuses to publish over it. Repair or restore run.mlview.json first.";
const banner = (ctx, codes) => ctx.bridge.send({ v: 1, type: 'workflowError', message: codes.length ? 'banner ' + codes.join(' ') : '', retained: true, codes });
async function refused(message) {
  const ctx = await mount();
  const q = (selector) => ctx.document.querySelector(selector);
  q('.mlv-workflow__refine').click();
  q('.mlv-workflow__composer').dispatchEvent(new ctx.window.Event('submit', { bubbles: true, cancelable: true }));
  reply(ctx, lastOf(ctx.bridge, 'refineWorkflow'), 'failed', { message });
  assert.equal(q('.mlv-workflow__status').textContent, message);
  return { ctx, q };
}

test('a missing-file refusal is cleared once the restored file is read again', async () => {
  // The frames of a file restored with r1's bytes: missing, checking, no code, then the document.
  const { ctx, q } = await refused(MISSING);
  banner(ctx, ['missing']);
  assert.equal(q('.mlv-workflow__status').textContent, MISSING, 'still missing: the refusal holds');
  banner(ctx, ['checking']);
  assert.equal(q('.mlv-workflow__status').textContent, MISSING, 'not settled yet');
  banner(ctx, []);
  assert.equal(q('.mlv-workflow__status').textContent, '');
  ctx.bridge.send({ v: 1, type: 'workflow', document: workflow('r1') });
  assert.equal(q('.mlv-workflow__status').textContent, '');
  assert.equal(q('.mlv-workflow__composer').hidden, false, 'the composer stays open');
  ctx.app.destroy();
});

test('an unreadable-file refusal is cleared when the file is repaired without a new workflow frame', async () => {
  // A repaired file that holds the displayed revision again brings no workflow frame:
  // only banners arrive.
  const { ctx, q } = await refused(UNREADABLE);
  for (const codes of [['parse'], ['parse', 'dirty'], ['invalid'], ['unreadable'], ['checking']]) {
    banner(ctx, codes);
    assert.equal(q('.mlv-workflow__status').textContent, UNREADABLE, codes.join(','));
  }
  banner(ctx, ['stale', 'dirty']);
  assert.equal(q('.mlv-workflow__status').textContent, '', 'a banner without file-state codes clears it');
  ctx.bridge.send({ v: 1, type: 'workflowError', message: 'x', retained: true });
  assert.equal(q('.mlv-workflow__status').textContent, '');
  ctx.app.destroy();
});

test('any applied workflow frame, even for the same revision, starts without the last refusal', async () => {
  const { ctx, q } = await refused(MISSING);
  q('.mlv-workflow__intent').value = 'custom';
  q('.mlv-workflow__intent').dispatchEvent(new ctx.window.Event('change', { bubbles: true }));
  q('.mlv-workflow__custom').value = 'keep me';
  ctx.bridge.send({ v: 1, type: 'workflow', document: workflow('r1') });
  assert.equal(q('.mlv-workflow__status').textContent, '');
  assert.equal(q('.mlv-workflow__composer').hidden, false);
  assert.equal(q('.mlv-workflow__custom').value, 'keep me', 'the typed request survives');
  // A banner without a code list (the extension's host always sends one) leaves the status alone.
  q('.mlv-workflow__composer').dispatchEvent(new ctx.window.Event('submit', { bubbles: true, cancelable: true }));
  reply(ctx, lastOf(ctx.bridge, 'refineWorkflow'), 'failed', { message: MISSING });
  ctx.bridge.send({ v: 1, type: 'workflowError', message: '', retained: true });
  assert.equal(q('.mlv-workflow__status').textContent, MISSING);
  ctx.app.destroy();
});

test('an open composer survives a webview recreation for the same revision', async () => {
  const first = await mount();
  const q = (ctx, selector) => ctx.document.querySelector(selector);
  assert.equal('composer' in first.app.getState(), false, 'absent at its default');
  q(first, '.mlv-workflow__refine').click();
  q(first, '.mlv-workflow__intent').value = 'custom';
  q(first, '.mlv-workflow__intent').dispatchEvent(new first.window.Event('change', { bubbles: true }));
  q(first, '.mlv-workflow__custom').value = 'Why is the loss averaged twice?';
  q(first, '.mlv-workflow__custom').dispatchEvent(new first.window.Event('input', { bubbles: true }));
  const state = JSON.parse(JSON.stringify(first.app.getState()));
  assert.deepEqual(state.composer, { open: true, intent: 'custom', custom: 'Why is the loss averaged twice?' });
  await tick(300);
  assert.deepEqual(JSON.parse(JSON.stringify(first.bridge.saved.composer)), state.composer, 'typing schedules a state save');
  first.app.destroy();

  const second = await mount(workflow('r1'), state);
  assert.equal(q(second, '.mlv-workflow__composer').hidden, false);
  assert.equal(q(second, '.mlv-workflow__refine').getAttribute('aria-expanded'), 'true');
  assert.equal(q(second, '.mlv-workflow__intent').value, 'custom');
  assert.equal(q(second, '.mlv-workflow__custom').hidden, false);
  assert.equal(q(second, '.mlv-workflow__custom').value, 'Why is the loss averaged twice?');
  second.app.destroy();

  const other = await mount(workflow('r2'), state);
  assert.equal(q(other, '.mlv-workflow__composer').hidden, true, 'a different revision starts closed');
  assert.equal(q(other, '.mlv-workflow__custom').value, '');
  other.app.destroy();

  const hostile = await mount(workflow('r1'), { ...state, composer: { open: 'yes', intent: 'rm -rf', custom: 'x'.repeat(900) } });
  assert.equal(q(hostile, '.mlv-workflow__composer').hidden, true);
  assert.equal(q(hostile, '.mlv-workflow__intent').value, 'explain');
  assert.equal(q(hostile, '.mlv-workflow__custom').value.length, 500);
  hostile.app.destroy();
});

test('malformed workflow frames are dropped without throwing or replacing the active document', async () => {
  const ctx = await mount(workflow('r1'));
  for (const badDoc of [
    null,
    undefined,
    'not-an-object',
    { revision: { id: 'r2' } },
    { workflowVersion: '2.0', revision: { id: 'r2' } },
    { workflowVersion: '1.0' },
    { workflowVersion: '1.0', revision: { id: '' } },
    { workflowVersion: '1.0', revision: { id: 123 } },
    { workflowVersion: '1.0', revision: { id: 'r2' } },
    {
      workflowVersion: '1.0', title: 'Malformed', revision: { id: 'r2' },
      producer: { host: 'codex' }, request: { question: 'q', scope: 's' },
      coverage: { status: 'scoped', summary: 's', inspectedFiles: [], limitations: [] },
      phases: [], nodes: [], edges: [], findings: [], evidence: 'not-an-array',
    },
    { ...workflow('r2'), title: undefined },
    { ...workflow('r2'), request: { question: null, scope: 's' } },
    { ...workflow('r2'), request: { question: 'q', scope: 42 } },
    { ...workflow('r2'), coverage: { status: null, summary: 's', inspectedFiles: [], limitations: [] } },
    { ...workflow('r2'), coverage: { status: 'scoped', summary: 123, inspectedFiles: [], limitations: [] } },
    { ...workflow('r2'), coverage: { status: 'scoped', summary: 's', inspectedFiles: [], limitations: 'none' } },
    { ...workflow('r2'), coverage: { status: 'scoped', summary: 's', inspectedFiles: 'train.py', limitations: [] } },
  ]) {
    assert.doesNotThrow(() => ctx.bridge.send({ v: 1, type: 'workflow', document: badDoc }));
  }
  assert.equal(ctx.app.getState().workflowRevision, 'r1');
  ctx.app.destroy();
});

test('late Refine actionResult replies after close, ShortcutSheet open, or newer submission are ignored', async () => {
  const ctx = await mount();
  const q = (selector) => ctx.document.querySelector(selector);
  try {
    // 1. Submit -> close Refine -> open ShortcutSheet -> late done must not steal focus from ShortcutSheet.
    q('.mlv-workflow__refine').click();
    q('.mlv-workflow__intent').value = 'custom';
    q('.mlv-workflow__intent').dispatchEvent(new ctx.window.Event('change', { bubbles: true }));
    q('.mlv-workflow__custom').value = 'Old draft';
    q('.mlv-workflow__composer').dispatchEvent(new ctx.window.Event('submit', { bubbles: true, cancelable: true }));
    const req1 = lastOf(ctx.bridge, 'refineWorkflow');
    q('.mlv-workflow__close').click();
    assert.equal(q('.mlv-workflow__composer').hidden, true);
    ctx.app.toggleShortcuts(true);
    const sheetPanel = q('.mlv-sheet__panel');
    assert.ok(sheetPanel.contains(ctx.document.activeElement), 'precondition: ShortcutSheet holds focus');
    reply(ctx, req1, 'done');
    assert.equal(ctx.app.sheet.open, true);
    assert.ok(sheetPanel.contains(ctx.document.activeElement), 'late done does not steal focus from ShortcutSheet');
    assert.equal(q('.mlv-workflow__composer').hidden, true);
    ctx.app.toggleShortcuts(false);

    // 2. Submit -> close Refine -> open ShortcutSheet -> late failed must not re-open Refine over ShortcutSheet.
    q('.mlv-workflow__refine').click();
    q('.mlv-workflow__composer').dispatchEvent(new ctx.window.Event('submit', { bubbles: true, cancelable: true }));
    const req2 = lastOf(ctx.bridge, 'refineWorkflow');
    ctx.app.toggleShortcuts(true);
    assert.equal(q('.mlv-workflow__composer').hidden, true);
    reply(ctx, req2, 'failed', { message: 'late error' });
    assert.equal(q('.mlv-workflow__composer').hidden, true, 'late failed does not re-open Refine over ShortcutSheet');
    ctx.app.toggleShortcuts(false);

    // 3. Stale first submission reply does not clobber a newer open draft submission.
    q('.mlv-workflow__refine').click();
    q('.mlv-workflow__intent').value = 'custom';
    q('.mlv-workflow__intent').dispatchEvent(new ctx.window.Event('change', { bubbles: true }));
    q('.mlv-workflow__custom').value = 'First draft';
    q('.mlv-workflow__composer').dispatchEvent(new ctx.window.Event('submit', { bubbles: true, cancelable: true }));
    const reqA = lastOf(ctx.bridge, 'refineWorkflow');
    q('.mlv-workflow__close').click();
    q('.mlv-workflow__refine').click();
    q('.mlv-workflow__custom').value = 'Second draft';
    q('.mlv-workflow__composer').dispatchEvent(new ctx.window.Event('submit', { bubbles: true, cancelable: true }));
    const reqB = lastOf(ctx.bridge, 'refineWorkflow');
    reply(ctx, reqA, 'done');
    assert.equal(q('.mlv-workflow__composer').hidden, false, 'stale reply leaves active submission open');
    assert.equal(q('.mlv-workflow__custom').value, 'Second draft', 'stale reply preserves newer custom text');
    reply(ctx, reqB, 'done');
    assert.equal(q('.mlv-workflow__composer').hidden, true);
    assert.equal(q('.mlv-workflow__custom').value, '');
  } finally {
    ctx.app.destroy();
  }
});
