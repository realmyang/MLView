// The focus ring of the review walk's bar shows where the keyboard is, so WCAG 1.4.11 asks for 3:1
// against what it lies on. The ring is drawn 2 px off its button (base.css), so the bar's ground
// is on both sides of it; a button of the bar's last row has the ring's lower edge on the pane
// under the bar. The bar draws it in --mlv-focus-strong, since the theme's focusBorder alone can
// fall under 3:1 there. This resolves the ring's colour and the two grounds through the tokens,
// for the eight themes of the screenshot harness's table (webview/tools/screenshots/themes.js),
// and checks the ratio.
//
// jsdom has no cascade for custom properties or color-mix(), so the tokens are resolved here from
// tokens.css. The ratios are computed from the table's values.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import vm from 'node:vm';
import { WEBVIEW_ROOT } from './helpers.mjs';

const STYLES = join(WEBVIEW_ROOT, 'src', 'styles');
const css = async (name) => (await readFile(join(STYLES, name), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');

const THEMES = ['dark-modern', 'dark-plus', 'dark-2026', 'light-modern', 'light-plus', 'light-2026', 'hc-dark', 'hc-light'];

/** Each harness theme as { label, kind, vars }: the --vscode-* properties its table sets. */
async function harnessThemes() {
  const code = await readFile(join(WEBVIEW_ROOT, 'tools', 'screenshots', 'themes.js'), 'utf8');
  const sandbox = { window: {}, document: null };
  const out = {};
  for (const name of THEMES) {
    const vars = {};
    sandbox.document = {
      documentElement: { style: { setProperty: (k, v) => { vars[k] = v; }, background: '' } },
      body: { className: '', setAttribute() {} },
    };
    vm.runInNewContext(code, sandbox);
    const theme = sandbox.window.MLVIEW_SCREENSHOT_APPLY_THEME(name, 'darwin');
    out[name] = { label: theme.label, kind: theme.kind, vars };
  }
  return out;
}

/** Every rule as { selector, decls } (comments already stripped; a rule inside @media included). */
function rules(text) {
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(text))) {
    const decls = {};
    for (const part of m[2].split(';')) {
      const i = part.indexOf(':');
      if (i > 0) decls[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    out.push({ selector: m[1].trim().replace(/\s+/g, ' '), decls });
  }
  return out;
}

/** The declarations of the first rule whose selector list is exactly `selector`. */
function block(text, selector) {
  const rule = rules(text).find((r) => r.selector === selector);
  if (!rule) throw new Error('no rule ' + selector);
  return rule.decls;
}

/** Split `a, b, c` at top-level commas. */
function args(text) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
    else if (text[i] === ',' && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out;
}

/** A colour expression as [r, g, b, a], with `vars` for the custom properties it reads. */
function colour(expr, vars, depth = 0) {
  assert.ok(depth < 40, 'var() loop at ' + expr);
  const text = expr.trim();
  if (text === 'transparent') return [0, 0, 0, 0];
  if (text.startsWith('#')) {
    const h = text.slice(1);
    const full = h.length <= 4 ? h.split('').map((c) => c + c).join('') : h;
    const rgb = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
    return [...rgb, full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1];
  }
  if (text.startsWith('var(')) {
    const [name, fallback] = args(text.slice(4, -1));
    if (vars[name] !== undefined) return colour(vars[name], vars, depth + 1);
    assert.ok(fallback, 'unresolved ' + name);
    return colour(fallback, vars, depth + 1);
  }
  if (text.startsWith('color-mix(')) {
    const [space, first, second] = args(text.slice(10, -1));
    assert.equal(space, 'in srgb');
    const m = /^(.*\S)\s+([\d.]+)%$/.exec(first);
    assert.ok(m, 'colour-mix share in ' + first);
    const p = Number(m[2]) / 100;
    const a = colour(m[1], vars, depth + 1);
    const b = colour(second, vars, depth + 1);
    // Premultiplied interpolation, as CSS Color 5 mixes colours with alpha (Dark 2026's focusBorder).
    const alpha = a[3] * p + b[3] * (1 - p);
    return [...[0, 1, 2].map((i) => (a[i] * a[3] * p + b[i] * b[3] * (1 - p)) / alpha), alpha];
  }
  throw new Error('cannot resolve colour ' + text);
}

/** `top` painted over the opaque `under`. */
const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat([1]);

function luminance(rgb) {
  const c = rgb.slice(0, 3).map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

const LIGHT_ROOT = ':root, .mlv-root[data-theme="light"]';
const DARK_BODY = 'body.vscode-dark, :root[data-theme="dark"], .mlv-root[data-theme="dark"]';
const HC_BODY = 'body.vscode-high-contrast, body.vscode-high-contrast-light, :root[data-theme="hc"], .mlv-root[data-theme="hc"]';

test('the focus ring of the review walk\'s bar clears 3:1 against the bar and against the pane under it, in the eight harness themes', async (t) => {
  const tokens = await css('tokens.css');
  const workflow = await css('workflow.css');
  // One rule draws every ring in the bar: no focus rule of the workflow stylesheet sets its own.
  assert.equal(block(await css('base.css'), '.mlv-root :focus-visible').outline, '2px solid var(--mlv-focus)');
  const own = rules(workflow).filter((r) => /:focus/.test(r.selector) && Object.keys(r.decls).some((k) => k.startsWith('outline')));
  assert.deepEqual(own.map((r) => r.selector), []);
  const bar = block(workflow, '.mlv-walkbar');
  const light = block(tokens, LIGHT_ROOT);
  const root = block(tokens, '.mlv-root');
  const kinds = { dark: block(tokens, DARK_BODY), hc: block(tokens, HC_BODY) };

  const themes = await harnessThemes();
  assert.deepEqual(Object.keys(themes), THEMES);
  const failures = [];
  for (const [name, theme] of Object.entries(themes)) {
    // The custom properties in force on .mlv-root. A property the bar sets is computed from what
    // the bar inherits, so the var() in it reads these.
    const vars = { ...theme.vars, ...light, ...(kinds[theme.kind] || {}), ...root };
    const ring = colour(bar['--mlv-focus'] || 'var(--mlv-focus)', vars);
    const canvas = colour('var(--mlv-bg)', vars);
    const grounds = {
      'the bar': over(colour(bar.background, vars), canvas),
      'the pane under the bar': over(colour('var(--mlv-surface)', vars), canvas),
    };
    const ratios = [];
    for (const [what, ground] of Object.entries(grounds)) {
      const ratio = contrast(over(ring, ground), ground);
      ratios.push(`${what} ${ratio.toFixed(2)}:1`);
      if (ratio < 3) failures.push(`${theme.label}: the ring on ${what} is ${ratio.toFixed(2)}:1`);
    }
    t.diagnostic(`${theme.label}: ${ratios.join(', ')}`);
  }
  assert.deepEqual(failures, []);
});

test('focus rings on --mlv-surface-2 in hostnotice, Findings rows, and Selection issues clear 3:1 across all eight harness themes', async () => {
  const tokens = await css('tokens.css');
  const workflow = await css('workflow.css');
  const rail = await css('rail.css');
  const light = block(tokens, LIGHT_ROOT);
  const root = block(tokens, '.mlv-root');
  const kinds = { dark: block(tokens, DARK_BODY), hc: block(tokens, HC_BODY) };
  const surfaces = [
    ['.mlv-hostnotice', block(workflow, '.mlv-hostnotice'), 'var(--mlv-bg)'],
    ['.mlv-issue.is-selected', block(rail, '.mlv-issue'), 'var(--mlv-surface)'],
    ['.mlv-insp__issue', block(rail, '.mlv-insp__issue'), 'var(--mlv-surface)'],
  ];

  const themes = await harnessThemes();
  const failures = [];
  for (const theme of Object.values(themes)) {
    const vars = { ...theme.vars, ...light, ...(kinds[theme.kind] || {}), ...root };
    const canvas = colour('var(--mlv-bg)', vars);
    for (const [label, decls, underExpr] of surfaces) {
      const ring = colour(decls['--mlv-focus'] || 'var(--mlv-focus)', vars);
      const under = over(colour(underExpr, vars), canvas);
      const ground = over(colour('var(--mlv-surface-2)', vars), under);
      const ratio = contrast(over(ring, ground), ground);
      if (ratio < 3) failures.push(`${theme.label}: ${label} focus ring is ${ratio.toFixed(2)}:1`);
    }
  }
  assert.deepEqual(failures, []);
});

test('focus rings on expanded issue details, More menu items, and in-view phase index rows clear 3:1 across all eight harness themes', async () => {
  const tokens = await css('tokens.css');
  const rail = await css('rail.css');
  const chrome = await css('chrome.css');
  const overview = await css('overview.css');
  const light = block(tokens, LIGHT_ROOT);
  const root = block(tokens, '.mlv-root');
  const kinds = { dark: block(tokens, DARK_BODY), hc: block(tokens, HC_BODY) };

  const merged = (text, selector) => {
    const out = {};
    for (const r of rules(text)) {
      if (r.selector === selector) Object.assign(out, r.decls);
    }
    if (!Object.keys(out).length) throw new Error('no rule ' + selector);
    return out;
  };
  const issueDetail = merged(rail, '.mlv-issue__detail');
  const outlineRow = merged(rail, '.mlv-outline__row');
  const outlineFocus = merged(rail, '.mlv-outline__item:focus-visible > .mlv-outline__row');
  const menuItem = merged(chrome, '.mlv-moremenu__item:hover, .mlv-moremenu__item:focus-visible');
  const phaseRow = merged(overview, '.mlv-phaseindex__row');
  const phaseRowInView = merged(overview, '.mlv-phaseindex__row[data-in-view="true"]');

  // Status bar buttons and the canvas use inset focus rings so overflow: hidden never clips them.
  const canvasCss = await css('canvas.css');
  assert.equal(block(chrome, '.mlv-status__coverage:focus-visible')['outline-offset'], '-2px');
  assert.equal(block(canvasCss, '.mlv-zoom .mlv-zoom__btn:focus-visible')['outline-offset'], '-2px');
  const canvasFocus = block(canvasCss, '.mlv-canvas:focus-visible');
  assert.equal(canvasFocus['outline-offset'], '-2px');
  assert.match(canvasFocus.outline, /var\(--mlv-focus\)/);
  const statusCoverage = merged(chrome, '.mlv-status__coverage');
  const zoomBtn = merged(canvasCss, '.mlv-zoom .mlv-zoom__btn');
  const railGrip = merged(rail, '.mlv-rail__grip');
  const sheetGripFocusBar = merged(rail, '.mlv-rail[data-mode="sheet"] > .mlv-rail__grip:focus-visible::after');

  const themes = await harnessThemes();
  const failures = [];
  for (const theme of Object.values(themes)) {
    const vars = { ...theme.vars, ...light, ...(kinds[theme.kind] || {}), ...root };
    const canvas = colour('var(--mlv-bg)', vars);
    const surface = over(colour('var(--mlv-surface)', vars), canvas);
    const surface2OnSurface = over(colour('var(--mlv-surface-2)', vars), surface);

    // 1. .mlv-issue__detail (--mlv-surface-2 over --mlv-surface)
    {
      const ring = colour(issueDetail['--mlv-focus'] || 'var(--mlv-focus)', vars);
      const ratio = contrast(over(ring, surface2OnSurface), surface2OnSurface);
      if (ratio < 3) failures.push(`${theme.label}: .mlv-issue__detail focus ring is ${ratio.toFixed(2)}:1`);
    }

    // 2. .mlv-moremenu__item:focus-visible: either the focus ring clears 3:1 against the selected
    //    item ground, or (for solid menu selection highlights) the selection fill clears 3:1
    //    against the menu background.
    {
      const ring = colour(menuItem['--mlv-focus'] || 'var(--mlv-focus)', vars);
      const menuGround = over(colour('var(--vscode-menu-background, var(--mlv-surface))', vars), canvas);
      const itemGround = over(colour(menuItem.background, vars), menuGround);
      const ringRatio = contrast(over(ring, itemGround), itemGround);
      const fillRatio = contrast(itemGround, menuGround);
      if (Math.max(ringRatio, fillRatio) < 3) {
        failures.push(`${theme.label}: .mlv-moremenu__item:focus-visible indicator is ring ${ringRatio.toFixed(2)}:1 / fill ${fillRatio.toFixed(2)}:1`);
      }
    }

    // 3. .mlv-phaseindex__row[data-in-view="true"] (12% accent wash over --mlv-surface in non-HC; surface in HC)
    {
      const ring = colour(phaseRowInView['--mlv-focus'] || 'var(--mlv-focus)', vars);
      const ground = theme.kind === 'hc'
        ? surface
        : over(colour('color-mix(in srgb, var(--mlv-accent) 12%, transparent)', vars), surface);
      const ratio = contrast(over(ring, ground), ground);
      if (ratio < 3) failures.push(`${theme.label}: .mlv-phaseindex__row[data-in-view="true"] focus ring is ${ratio.toFixed(2)}:1`);
    }

    // 4. .mlv-phaseindex__row (resting --mlv-surface and hovered --mlv-surface-2)
    {
      const ring = colour(phaseRow['--mlv-focus'] || 'var(--mlv-focus)', vars);
      for (const [where, ground] of [['surface', surface], ['hover', surface2OnSurface]]) {
        const ratio = contrast(over(ring, ground), ground);
        if (ratio < 3) failures.push(`${theme.label}: .mlv-phaseindex__row (${where}) focus ring is ${ratio.toFixed(2)}:1`);
      }
    }

    // 5. .mlv-outline__item:focus-visible > .mlv-outline__row (resting --mlv-surface and hover/selected --mlv-surface-2)
    {
      const shadowColorMatch = /var\([^)]+\)/.exec(outlineFocus['box-shadow'] || '');
      const ringExpr = shadowColorMatch ? shadowColorMatch[0] : (outlineRow['--mlv-focus'] || 'var(--mlv-focus)');
      const ring = colour(ringExpr, vars);
      for (const [where, ground] of [['surface', surface], ['hover/selected', surface2OnSurface]]) {
        const ratio = contrast(over(ring, ground), ground);
        if (ratio < 3) failures.push(`${theme.label}: .mlv-outline__row (${where}) focus ring is ${ratio.toFixed(2)}:1`);
      }
    }

    // 6. Inset status bar controls (.mlv-status__coverage, .mlv-zoom .mlv-zoom__btn) on resting & hovered grounds
    for (const [label, decls] of [['.mlv-status__coverage', statusCoverage], ['.mlv-zoom .mlv-zoom__btn', zoomBtn]]) {
      const ring = colour(decls['--mlv-focus'] || 'var(--mlv-focus)', vars);
      for (const [where, ground] of [['surface', surface], ['hover', surface2OnSurface]]) {
        const ratio = contrast(over(ring, ground), ground);
        if (ratio < 3) failures.push(`${theme.label}: ${label} (${where}) focus ring is ${ratio.toFixed(2)}:1`);
      }
    }

    // 7. .mlv-rail__grip focus ring and sheet focused handle bar over walkbar (--mlv-surface-2 on --mlv-bg) and --mlv-surface
    {
      const walkbarGround = over(colour('var(--mlv-surface-2)', vars), canvas);
      const ring = colour(railGrip['--mlv-focus'] || 'var(--mlv-focus)', vars);
      const bar = colour(sheetGripFocusBar.background || 'var(--mlv-accent)', vars);
      for (const [where, ground] of [['walkbar', walkbarGround], ['surface', surface]]) {
        const ringRatio = contrast(over(ring, ground), ground);
        if (ringRatio < 3) failures.push(`${theme.label}: .mlv-rail__grip focus ring on ${where} is ${ringRatio.toFixed(2)}:1`);
        const barRatio = contrast(over(bar, ground), ground);
        if (barRatio < 3) failures.push(`${theme.label}: .mlv-rail__grip:focus-visible::after on ${where} is ${barRatio.toFixed(2)}:1`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('List view focus rings and active selection/walk left borders clear 3:1 across all eight harness themes', async () => {
  const tokens = await css('tokens.css');
  const list = await css('list.css');
  const light = block(tokens, LIGHT_ROOT);
  const root = block(tokens, '.mlv-root');
  const kinds = { dark: block(tokens, DARK_BODY), hc: block(tokens, HC_BODY) };

  const bar = block(list, '.mlv-listview__bar');
  const phaseHead = block(list, '.mlv-listview__phasehead');
  const row = block(list, '.mlv-listview__row');
  const rowSelected = block(list, '.mlv-listview__row.is-selected');
  const rowWalk = block(list, '.mlv-listview__row.is-walk');
  const detail = block(list, '.mlv-listview__detail');
  const quote = block(list, '.mlv-listview__quote');
  const quoteWalk = block(list, '.mlv-listview__quote.is-walk');

  const themes = await harnessThemes();
  const failures = [];
  for (const theme of Object.values(themes)) {
    const vars = { ...theme.vars, ...light, ...(kinds[theme.kind] || {}), ...root };
    const bg = colour('var(--mlv-bg)', vars);
    const surface = over(colour('var(--mlv-surface)', vars), bg);
    const surface2OnSurface = over(colour('var(--mlv-surface-2)', vars), surface);
    const plate = over(colour(phaseHead.background, vars), surface);
    const walkRowGround =
      theme.kind === 'hc'
        ? surface
        : over(colour(rowWalk.background, vars), surface);

    // 1. List toolbar (.mlv-listview__bar) focus ring on resting surface and hovered surface-2.
    {
      const ring = colour(bar['--mlv-focus'] || 'var(--mlv-focus)', vars);
      for (const [where, ground] of [['surface', surface], ['hover', surface2OnSurface]]) {
        const ratio = contrast(over(ring, ground), ground);
        if (ratio < 3) failures.push(`${theme.label}: .mlv-listview__bar (${where}) focus ring is ${ratio.toFixed(2)}:1`);
      }
    }

    // 2. Phase header (.mlv-listview__phasehead) focus ring on plate ground.
    {
      const ring = colour(phaseHead['--mlv-focus'] || 'var(--mlv-focus)', vars);
      const ratio = contrast(over(ring, plate), plate);
      if (ratio < 3) failures.push(`${theme.label}: .mlv-listview__phasehead focus ring is ${ratio.toFixed(2)}:1`);
    }

    // 3. Row focus ring on resting surface, selected/hover surface-2, walk wash, and exceptions bg.
    {
      const resolveIn = (expr, localDecls) => {
        const overridden = localDecls['--mlv-focus'];
        if (expr === 'var(--mlv-focus)' && overridden) return colour(overridden, vars);
        return colour(expr, vars);
      };
      const ring = resolveIn('var(--mlv-focus)', row);
      for (const [where, ground] of [
        ['surface', surface],
        ['hover/selected', surface2OnSurface],
        ['walk', walkRowGround],
        ['exceptions bg', bg],
      ]) {
        const ratio = contrast(over(ring, ground), ground);
        if (ratio < 3) failures.push(`${theme.label}: .mlv-listview__rowmain (${where}) focus ring is ${ratio.toFixed(2)}:1`);
      }

      // Active left border indicators on .is-selected and .is-walk rows.
      const selBorder = resolveIn(rowSelected['border-left-color'], row);
      const selRatio = contrast(over(selBorder, surface2OnSurface), surface2OnSurface);
      if (selRatio < 3) failures.push(`${theme.label}: .mlv-listview__row.is-selected border-left is ${selRatio.toFixed(2)}:1`);

      const walkBorder = resolveIn(rowWalk['border-left-color'], row);
      const walkRatio = contrast(over(walkBorder, walkRowGround), walkRowGround);
      if (walkRatio < 3) failures.push(`${theme.label}: .mlv-listview__row.is-walk border-left is ${walkRatio.toFixed(2)}:1`);
    }

    // 4. Detail drawer & inline quote focus rings + active walk quote border on --mlv-bg.
    {
      const detailRing = colour(detail['--mlv-focus'] || 'var(--mlv-focus)', vars);
      const detailRatio = contrast(over(detailRing, bg), bg);
      if (detailRatio < 3) failures.push(`${theme.label}: .mlv-listview__detail focus ring is ${detailRatio.toFixed(2)}:1`);

      const quoteRing = colour(quote['--mlv-focus'] || 'var(--mlv-focus)', vars);
      const quoteRatio = contrast(over(quoteRing, bg), bg);
      if (quoteRatio < 3) failures.push(`${theme.label}: .mlv-listview__quote focus ring is ${quoteRatio.toFixed(2)}:1`);

      const walkBorderMatch = /var\([^)]+\)/.exec(quoteWalk['border-left'] || '');
      assert.ok(walkBorderMatch, '.mlv-listview__quote.is-walk sets a token border-left colour');
      const walkExpr = walkBorderMatch[0] === 'var(--mlv-focus)' && quote['--mlv-focus']
        ? quote['--mlv-focus']
        : walkBorderMatch[0];
      const quoteWalkBorder = colour(walkExpr, vars);
      const quoteWalkRatio = contrast(over(quoteWalkBorder, bg), bg);
      if (quoteWalkRatio < 3) failures.push(`${theme.label}: .mlv-listview__quote.is-walk border-left is ${quoteWalkRatio.toFixed(2)}:1`);
    }
  }
  assert.deepEqual(failures, []);
});
