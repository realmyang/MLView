// The stale marks are graphics, so WCAG 1.4.11 asks for 3:1 against what they sit on, and
// editorWarning.foreground alone is 2.93:1 on the Light Modern widget background (THEMES below).
// This resolves the colour each stale rule uses, through the tokens, for VS Code's default themes,
// and checks it against the card surface and the canvas background.
//
// jsdom has no cascade for custom properties or color-mix(), so the few tokens involved are
// mapped here to the VS Code colours tokens.css reads, and color-mix(in srgb, ...) is computed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import vm from 'node:vm';
import { build } from 'esbuild';
import { WEBVIEW_ROOT } from './helpers.mjs';

const STYLES = join(WEBVIEW_ROOT, 'src', 'styles');
const css = async (name) => (await readFile(join(STYLES, name), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');

/**
 * VS Code 1.139 colours (theme files in extensions/theme-defaults/themes, and the colour
 * registry's default where a theme leaves a key out: no default theme sets
 * editorWarning.foreground). `surface` is what --mlv-surface reads: editorWidget.background, or
 * editor.background in High Contrast (tokens.css); `border` is widget.border, or contrastBorder
 * in High Contrast.
 */
const THEMES = {
  'Light Modern': { warning: '#BF8803', text: '#3B3B3B', surface: '#F8F8F8', bg: '#FFFFFF', border: '#E5E5E5' },
  '2026 Light': { warning: '#BF8803', text: '#202020', surface: '#FAFAFD', bg: '#FFFFFF', border: '#E2E2E5' },
  'Dark Modern': { warning: '#CCA700', text: '#CCCCCC', surface: '#202020', bg: '#1F1F1F', border: '#313131' },
  '2026 Dark': { warning: '#CCA700', text: '#BBBEBF', surface: '#202122', bg: '#121314', border: '#2A2B2C' },
  'Dark High Contrast': { warning: '#FFD370', text: '#FFFFFF', surface: '#000000', bg: '#000000', border: '#6FC3DF' },
  'Light High Contrast': { warning: '#895503', text: '#292929', surface: '#FFFFFF', bg: '#FFFFFF', border: '#0F4A85' },
};

/** The value of `property` in the first rule whose selector list is exactly `selector`, or null. */
function find(text, selector, property) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rule = new RegExp('(?:^|})\\s*' + escaped + '\\s*\\{([^}]*)\\}', 'm').exec(text);
  if (!rule) return null;
  const decl = new RegExp('(?:^|;)\\s*' + property.replace(/-/g, '\\-') + '\\s*:\\s*([^;]+)').exec(rule[1]);
  return decl ? decl[1].trim() : null;
}

function declaration(text, selector, property) {
  const value = find(text, selector, property);
  assert.ok(value, selector + ' sets no ' + property);
  return value;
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

const hex = (value) => {
  const h = value.replace('#', '');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
};

/** A colour expression as [r, g, b], with `vars` for the custom properties it reads. */
function resolve(expr, vars) {
  const text = expr.trim();
  if (text.startsWith('#')) return hex(text);
  if (text.startsWith('var(')) {
    const [name, fallback] = args(text.slice(4, -1));
    if (vars[name] !== undefined) return resolve(vars[name], vars);
    assert.ok(fallback, 'unresolved ' + name);
    return resolve(fallback, vars);
  }
  if (text.startsWith('color-mix(')) {
    const [space, a, b] = args(text.slice('color-mix('.length, -1));
    assert.equal(space, 'in srgb');
    const share = (part) => {
      const m = /\s(\d+(?:\.\d+)?)%$/.exec(part);
      return m ? { color: part.slice(0, m.index), p: Number(m[1]) / 100 } : { color: part, p: null };
    };
    const left = share(a);
    const right = share(b);
    const pl = left.p !== null ? left.p : right.p !== null ? 1 - right.p : 0.5;
    const ca = resolve(left.color, vars);
    const cb = resolve(right.color, vars);
    return ca.map((v, i) => v * pl + cb[i] * (1 - pl));
  }
  throw new Error('cannot resolve ' + text);
}

function luminance([r, g, b]) {
  const lin = (v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

const contrast = (a, b) => {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

test('the stale marks clear 3:1 against the card surface and the canvas in every default theme', async () => {
  const tokens = await css('tokens.css');
  const node = await css('node.css');
  const edge = await css('edge.css');
  const ink = find(tokens, '.mlv-root', '--mlv-stale-ink');
  const marks = {
    'card corner mark': declaration(node, '.mlv-node__stale', 'color'),
    'card dashed border': declaration(node, '.mlv-node.is-stale', 'border-color'),
    'connection mark ring': declaration(edge, '.mlv-edge__stalebg', 'stroke'),
    'connection mark glyph': declaration(edge, '.mlv-edge__staleicon', 'stroke'),
  };
  const failures = [];
  for (const [theme, c] of Object.entries(THEMES)) {
    const vars = {
      '--vscode-editorWarning-foreground': c.warning,
      '--vscode-editor-foreground': c.text,
      '--mlv-sev-medium': 'var(--vscode-editorWarning-foreground)',
      '--mlv-text': 'var(--vscode-editor-foreground)',
      '--mlv-surface': c.surface,
      '--mlv-bg': c.bg,
      '--mlv-border': c.border,
    };
    if (ink) vars['--mlv-stale-ink'] = ink;
    for (const [mark, expr] of Object.entries(marks)) {
      const colour = resolve(expr, vars);
      for (const [under, ground] of [['surface', c.surface], ['background', c.bg]]) {
        const ratio = contrast(colour, hex(ground));
        if (ratio < 3) failures.push(`${theme}: ${mark} on the ${under} is ${ratio.toFixed(2)}:1`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('search jump chip, hostnotice warning icon, and medium severity glyph clear WCAG 2.1 AA across all eight harness themes and standalone light', async () => {
  const tokens = await css('tokens.css');
  const node = await css('node.css');
  const workflow = await css('workflow.css');
  const chromepanels = await css('chromepanels.css');
  const chrome = await css('chrome.css');

  const parseRules = (text) => {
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
  };
  const ruleDecls = (text, selector) => {
    const r = parseRules(text).find((item) => item.selector === selector);
    assert.ok(r, 'missing rule ' + selector);
    return r.decls;
  };
  const rgba = (expr, vars, depth = 0) => {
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
      if (vars[name] !== undefined) return rgba(vars[name], vars, depth + 1);
      assert.ok(fallback, 'unresolved ' + name);
      return rgba(fallback, vars, depth + 1);
    }
    if (text.startsWith('color-mix(')) {
      const [space, first, second] = args(text.slice(10, -1));
      assert.equal(space, 'in srgb');
      const m = /^(.*\S)\s+([\d.]+)%$/.exec(first);
      assert.ok(m, 'colour-mix share in ' + first);
      const p = Number(m[2]) / 100;
      const a = rgba(m[1], vars, depth + 1);
      const b = rgba(second, vars, depth + 1);
      const alpha = a[3] * p + b[3] * (1 - p);
      return [...[0, 1, 2].map((i) => (a[i] * a[3] * p + b[i] * b[3] * (1 - p)) / alpha), alpha];
    }
    throw new Error('cannot resolve ' + text);
  };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat([1]);

  const light = ruleDecls(tokens, ':root, .mlv-root[data-theme="light"]');
  const root = ruleDecls(tokens, '.mlv-root');
  const darkRoot = ruleDecls(tokens, 'body.vscode-dark .mlv-root, :root[data-theme="dark"] .mlv-root, .mlv-root[data-theme="dark"], body.vscode-high-contrast .mlv-root, body.vscode-high-contrast-light .mlv-root, :root[data-theme="hc"] .mlv-root, .mlv-root[data-theme="hc"]');
  const kinds = {
    dark: ruleDecls(tokens, 'body.vscode-dark, :root[data-theme="dark"], .mlv-root[data-theme="dark"]'),
    hc: ruleDecls(tokens, 'body.vscode-high-contrast, body.vscode-high-contrast-light, :root[data-theme="hc"], .mlv-root[data-theme="hc"]'),
  };

  const jumpDecls = ruleDecls(chromepanels, '.mlv-result__jump');
  const jumpSelectedDecls = ruleDecls(chrome, '.mlv-result:hover .mlv-result__jump, .mlv-result[aria-selected="true"] .mlv-result__jump');
  const warnIconColor = declaration(workflow, '.mlv-hostnotice--warn .mlv-hostnotice__icon', 'color');
  const medGlyph = ruleDecls(node, '.mlv-glyph--medium');

  const code = await readFile(join(WEBVIEW_ROOT, 'tools', 'screenshots', 'themes.js'), 'utf8');
  const themeList = [];
  for (const name of ['dark-modern', 'dark-plus', 'dark-2026', 'light-modern', 'light-plus', 'light-2026', 'hc-dark', 'hc-light']) {
    const vars = {};
    const sandbox = {
      window: {},
      document: {
        documentElement: { style: { setProperty: (k, v) => { vars[k] = v; }, background: '' } },
        body: { className: '', setAttribute() {} },
      },
    };
    vm.runInNewContext(code, sandbox);
    const theme = sandbox.window.MLVIEW_SCREENSHOT_APPLY_THEME(name, 'darwin');
    themeList.push({ label: theme.label, kind: theme.kind, vars });
  }
  themeList.push({ label: 'Standalone light', kind: 'light', vars: {} });

  const failures = [];
  for (const theme of themeList) {
    const vars = {
      ...theme.vars,
      ...light,
      ...(kinds[theme.kind] || {}),
      ...root,
      ...(theme.kind === 'dark' || theme.kind === 'hc' ? darkRoot : {}),
    };
    const bg = rgba('var(--mlv-bg)', vars);
    const surface = over(rgba('var(--mlv-surface)', vars), bg);
    const surface2OnSurface = over(rgba('var(--mlv-surface-2)', vars), surface);
    const surface2OnBg = over(rgba('var(--mlv-surface-2)', vars), bg);

    // 1. .mlv-result__jump text (>= 4.5:1 unselected and selected).
    const jumpText = rgba(jumpDecls.color, vars);
    const jumpUnselectedBg = over(rgba(jumpDecls.background, vars), surface);
    const jumpSelectedBg = over(rgba(jumpSelectedDecls.background, vars), surface2OnSurface);
    for (const [state, ground] of [['unselected', jumpUnselectedBg], ['selected', jumpSelectedBg]]) {
      const r = contrast(over(jumpText, ground), ground);
      if (r < 4.5) failures.push(`${theme.label}: .mlv-result__jump (${state}) is ${r.toFixed(2)}:1`);
    }

    // 2. .mlv-hostnotice--warn .mlv-hostnotice__icon (>= 3:1 on hostnotice ground).
    const iconColor = over(rgba(warnIconColor, vars), surface2OnBg);
    const iconRatio = contrast(iconColor, surface2OnBg);
    if (iconRatio < 3) failures.push(`${theme.label}: .mlv-hostnotice--warn icon is ${iconRatio.toFixed(2)}:1`);

    // 3. .mlv-glyph--medium shape (>= 3:1 on surface and surface-2) and inner "!" ink (>= 4.5:1 on shape).
    const shapeVars = { ...vars, ...medGlyph };
    const shape = rgba('var(--mlv-sev-marker)', shapeVars);
    for (const [where, ground] of [['surface', surface], ['surface-2', surface2OnSurface]]) {
      const r = contrast(over(shape, ground), ground);
      if (r < 3) failures.push(`${theme.label}: .mlv-glyph--medium shape on ${where} is ${r.toFixed(2)}:1`);
    }
    if (theme.kind !== 'hc') {
      const shapeOpaque = over(shape, surface);
      const glyphInk = over(rgba('var(--mlv-sev-marker-ink)', shapeVars), shapeOpaque);
      const inkRatio = contrast(glyphInk, shapeOpaque);
      if (inkRatio < 4.5) failures.push(`${theme.label}: .mlv-glyph--medium ink is ${inkRatio.toFixed(2)}:1`);
    }
  }
  assert.deepEqual(failures, []);
});

test('live DOM [data-sev="medium"] graphics, high-contrast theme selectors, and SVG/PNG export medium markers clear WCAG 2.1 AA', async () => {
  const tokens = await css('tokens.css');
  const node = await css('node.css');
  const edge = await css('edge.css');
  const overview = await css('overview.css');
  const weight = await css('weight.css');

  // Dual-keyed HC selectors cover VS Code body classes in overview.css and weight.css.
  assert.match(overview, /body\.vscode-high-contrast\s+\.mlv-ovblock/);
  assert.match(overview, /body\.vscode-high-contrast-light\s+\.mlv-ovblock/);
  assert.match(overview, /body\.vscode-high-contrast\s+\.mlv-phaseindex__row\[data-in-view="true"\]/);
  assert.match(weight, /body\.vscode-high-contrast\s+\.mlv-edge__weightbg/);
  assert.match(weight, /body\.vscode-high-contrast-light\s+\.mlv-edge__weightbg/);

  assert.equal(declaration(node, '[data-sev="medium"]', '--mlv-sev'), 'var(--mlv-sev-medium-marker)');
  const trunkOpacity = Number(declaration(edge, '.mlv-bundle.has-issue .mlv-bundle__trunk', 'opacity'));
  assert.ok(trunkOpacity >= 0.85, `medium issue bundle trunk opacity is ${trunkOpacity}`);

  const { outputFiles } = await build({
    stdin: {
      contents: "export { paletteFor, resolvePalette, severityColor, severityInk, PALETTE_TOKENS } from './export/palette.ts';",
      resolveDir: join(WEBVIEW_ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const exportPalette = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'));

  const parseRules = (text) => {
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
  };
  const ruleDecls = (text, selector) => {
    const r = parseRules(text).find((item) => item.selector === selector);
    assert.ok(r, 'missing rule ' + selector);
    return r.decls;
  };
  const rgba = (expr, vars, depth = 0) => {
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
      if (vars[name] !== undefined) return rgba(vars[name], vars, depth + 1);
      assert.ok(fallback, 'unresolved ' + name);
      return rgba(fallback, vars, depth + 1);
    }
    if (text.startsWith('color-mix(')) {
      const [space, first, second] = args(text.slice(10, -1));
      assert.equal(space, 'in srgb');
      const m = /^(.*\S)\s+([\d.]+)%$/.exec(first);
      assert.ok(m, 'colour-mix share in ' + first);
      const p = Number(m[2]) / 100;
      const a = rgba(m[1], vars, depth + 1);
      const b = rgba(second, vars, depth + 1);
      const alpha = a[3] * p + b[3] * (1 - p);
      return [...[0, 1, 2].map((i) => (a[i] * a[3] * p + b[i] * b[3] * (1 - p)) / alpha), alpha];
    }
    throw new Error('cannot resolve ' + text);
  };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat([1]);
  const toHex = (c) => '#' + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();

  const light = ruleDecls(tokens, ':root, .mlv-root[data-theme="light"]');
  const root = ruleDecls(tokens, '.mlv-root');
  const darkRoot = ruleDecls(tokens, 'body.vscode-dark .mlv-root, :root[data-theme="dark"] .mlv-root, .mlv-root[data-theme="dark"], body.vscode-high-contrast .mlv-root, body.vscode-high-contrast-light .mlv-root, :root[data-theme="hc"] .mlv-root, .mlv-root[data-theme="hc"]');
  const kinds = {
    dark: ruleDecls(tokens, 'body.vscode-dark, :root[data-theme="dark"], .mlv-root[data-theme="dark"]'),
    hc: ruleDecls(tokens, 'body.vscode-high-contrast, body.vscode-high-contrast-light, :root[data-theme="hc"], .mlv-root[data-theme="hc"]'),
  };

  const code = await readFile(join(WEBVIEW_ROOT, 'tools', 'screenshots', 'themes.js'), 'utf8');
  const themeList = [];
  for (const name of ['dark-modern', 'dark-plus', 'dark-2026', 'light-modern', 'light-plus', 'light-2026', 'hc-dark', 'hc-light']) {
    const vars = {};
    const sandbox = {
      window: {},
      document: {
        documentElement: { style: { setProperty: (k, v) => { vars[k] = v; }, background: '' } },
        body: { className: '', setAttribute() {} },
      },
    };
    vm.runInNewContext(code, sandbox);
    const theme = sandbox.window.MLVIEW_SCREENSHOT_APPLY_THEME(name, 'darwin');
    themeList.push({ label: theme.label, kind: theme.kind, vars });
  }
  themeList.push({ label: 'Standalone light', kind: 'light', vars: {} });

  const failures = [];
  for (const theme of themeList) {
    const vars = {
      ...theme.vars,
      ...light,
      ...(kinds[theme.kind] || {}),
      ...root,
      ...(theme.kind === 'dark' || theme.kind === 'hc' ? darkRoot : {}),
    };
    const bg = rgba('var(--mlv-bg)', vars);
    const surface = over(rgba('var(--mlv-surface)', vars), bg);
    const text = rgba('var(--mlv-text)', vars);
    const laneTint = Number(vars['--mlv-lane-tint'] || 0);
    const lane = over([text[0], text[1], text[2], laneTint], bg);

    // 1. Live DOM [data-sev="medium"] stroke and bundle trunk (at opacity 0.85) on canvas and lane.
    const liveSev = rgba('var(--mlv-sev-medium-marker)', vars);
    for (const [where, ground] of [['canvas', bg], ['lane', lane], ['surface', surface]]) {
      const edgeRatio = contrast(over(liveSev, ground), ground);
      if (edgeRatio < 3) failures.push(`${theme.label}: live [data-sev="medium"] on ${where} is ${edgeRatio.toFixed(2)}:1`);
      const trunkColor = [liveSev[0], liveSev[1], liveSev[2], liveSev[3] * trunkOpacity];
      const trunkRatio = contrast(over(trunkColor, ground), ground);
      if (trunkRatio < 3) failures.push(`${theme.label}: live medium bundle trunk on ${where} is ${trunkRatio.toFixed(2)}:1`);
    }

    // 2. Export palette (resolvePalette when host supplies raw tokens without color-mix literals).
    const computed = {
      '--mlv-bg': toHex(bg),
      '--mlv-surface': toHex(surface),
      '--mlv-text': toHex(text),
      '--mlv-sev-medium': toHex(rgba('var(--mlv-sev-medium)', vars)),
      '--mlv-sev-medium-ink': toHex(rgba('var(--mlv-sev-medium-ink)', vars)),
    };
    const fakeRoot = {
      ownerDocument: {
        defaultView: {
          getComputedStyle: () => ({ getPropertyValue: (prop) => computed[prop] || '' }),
        },
      },
    };
    const palette = exportPalette.resolvePalette(fakeRoot, theme.kind);
    const marker = hex(exportPalette.severityColor(palette, 'medium'));
    const markerInk = hex(exportPalette.severityInk(palette, 'medium'));
    for (const [where, ground] of [['surface', surface], ['lane', lane]]) {
      const ratio = contrast(marker, ground);
      if (ratio < 3) failures.push(`${theme.label}: export severityColor(medium) on ${where} is ${ratio.toFixed(2)}:1`);
    }
    if (theme.kind !== 'hc') {
      const inkRatio = contrast(markerInk, marker);
      if (inkRatio < 4.5) failures.push(`${theme.label}: export severityInk(medium) on marker is ${inkRatio.toFixed(2)}:1`);
    }
  }

  // Also check static paletteFor defaults (light, dark, hc).
  for (const kind of ['light', 'dark', 'hc']) {
    const p = exportPalette.paletteFor(kind);
    const marker = hex(exportPalette.severityColor(p, 'medium'));
    const surface = hex(p.surface);
    const ratio = contrast(marker, surface);
    if (ratio < 3) failures.push(`paletteFor(${kind}): severityColor(medium) on surface is ${ratio.toFixed(2)}:1`);
    if (kind !== 'hc') {
      const inkRatio = contrast(hex(exportPalette.severityInk(p, 'medium')), marker);
      if (inkRatio < 4.5) failures.push(`paletteFor(${kind}): severityInk(medium) on marker is ${inkRatio.toFixed(2)}:1`);
    }
  }
  assert.deepEqual(failures, []);
});

test('bundle trunks and spurs, Dark 2026 card borders, hovered card borders, and standalone HC severities clear 3:1 across all themes', async () => {
  const tokens = await css('tokens.css');
  const node = await css('node.css');
  const edge = await css('edge.css');

  const parseRules = (text) => {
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
  };
  const ruleDecls = (text, selector) => {
    const r = parseRules(text).find((item) => item.selector === selector);
    assert.ok(r, 'missing rule ' + selector);
    return r.decls;
  };

  const trunkOpacity = Number(ruleDecls(edge, '.mlv-bundle__trunk').opacity);
  const spurOpacity = Number(ruleDecls(edge, '.mlv-bundle__spur').opacity);
  assert.equal(trunkOpacity, 1, 'bundle trunk is opaque');
  assert.equal(spurOpacity, 1, 'bundle spur is opaque');
  assert.equal(declaration(node, '.mlv-node:hover', 'border-color'), 'var(--mlv-edge)');

  const { outputFiles } = await build({
    stdin: {
      contents: "export { paletteFor, severityColor, NODE_EDGE_MIX } from './export/palette.ts';",
      resolveDir: join(WEBVIEW_ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const exportPalette = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'));
  assert.equal(exportPalette.NODE_EDGE_MIX.dark, 0.52);
  const rgba = (expr, vars, depth = 0) => {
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
      if (vars[name] !== undefined) return rgba(vars[name], vars, depth + 1);
      assert.ok(fallback, 'unresolved ' + name);
      return rgba(fallback, vars, depth + 1);
    }
    if (text.startsWith('color-mix(')) {
      const [space, first, second] = args(text.slice(10, -1));
      assert.equal(space, 'in srgb');
      const m = /^(.*\S)\s+([\d.]+)%$/.exec(first);
      assert.ok(m, 'colour-mix share in ' + first);
      const p = Number(m[2]) / 100;
      const a = rgba(m[1], vars, depth + 1);
      const b = rgba(second, vars, depth + 1);
      const alpha = a[3] * p + b[3] * (1 - p);
      return [...[0, 1, 2].map((i) => (a[i] * a[3] * p + b[i] * b[3] * (1 - p)) / alpha), alpha];
    }
    throw new Error('cannot resolve ' + text);
  };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat([1]);

  const light = ruleDecls(tokens, ':root, .mlv-root[data-theme="light"]');
  const root = ruleDecls(tokens, '.mlv-root');
  const darkRoot = ruleDecls(tokens, 'body.vscode-dark .mlv-root, :root[data-theme="dark"] .mlv-root, .mlv-root[data-theme="dark"], body.vscode-high-contrast .mlv-root, body.vscode-high-contrast-light .mlv-root, :root[data-theme="hc"] .mlv-root, .mlv-root[data-theme="hc"]');
  const kinds = {
    dark: ruleDecls(tokens, 'body.vscode-dark, :root[data-theme="dark"], .mlv-root[data-theme="dark"]'),
    hc: ruleDecls(tokens, 'body.vscode-high-contrast, body.vscode-high-contrast-light, :root[data-theme="hc"], .mlv-root[data-theme="hc"]'),
  };

  const code = await readFile(join(WEBVIEW_ROOT, 'tools', 'screenshots', 'themes.js'), 'utf8');
  const themeList = [];
  for (const name of ['dark-modern', 'dark-plus', 'dark-2026', 'light-modern', 'light-plus', 'light-2026', 'hc-dark', 'hc-light']) {
    const vars = {};
    const sandbox = {
      window: {},
      document: {
        documentElement: { style: { setProperty: (k, v) => { vars[k] = v; }, background: '' } },
        body: { className: '', setAttribute() {} },
      },
    };
    vm.runInNewContext(code, sandbox);
    const theme = sandbox.window.MLVIEW_SCREENSHOT_APPLY_THEME(name, 'darwin');
    themeList.push({ label: theme.label, kind: theme.kind, vars });
  }
  themeList.push(
    { label: 'Standalone light', kind: 'light', vars: {} },
    { label: 'Standalone dark', kind: 'dark', vars: {} },
    { label: 'Standalone hc', kind: 'hc', vars: {} },
  );

  const failures = [];
  for (const theme of themeList) {
    const vars = {
      ...theme.vars,
      ...light,
      ...(kinds[theme.kind] || {}),
      ...root,
      ...(theme.kind === 'dark' || theme.kind === 'hc' ? darkRoot : {}),
    };
    const bg = rgba('var(--mlv-bg)', vars);
    const surface = over(rgba('var(--mlv-surface)', vars), bg);
    const text = rgba('var(--mlv-text)', vars);
    const lane = over([text[0], text[1], text[2], Number(vars['--mlv-lane-tint'] || 0)], bg);
    const edgeColor = rgba('var(--mlv-edge)', vars);
    const nodeEdge = rgba('var(--mlv-node-edge)', vars);

    // 1. Neutral bundle trunk and spur (>= 3:1 on canvas and lane).
    for (const [label, op] of [['trunk', trunkOpacity], ['spur', spurOpacity]]) {
      const stroke = [edgeColor[0], edgeColor[1], edgeColor[2], edgeColor[3] * op];
      for (const [where, ground] of [['canvas', bg], ['lane', lane]]) {
        const r = contrast(over(stroke, ground), ground);
        if (r < 3) failures.push(`${theme.label}: bundle ${label} on ${where} is ${r.toFixed(2)}:1`);
      }
    }

    // 2. Card border (--mlv-node-edge) and hovered card border (--mlv-edge) >= 3:1 on canvas and surface.
    for (const [label, c] of [['--mlv-node-edge', nodeEdge], ['hover --mlv-edge', edgeColor]]) {
      for (const [where, ground] of [['canvas', bg], ['surface', surface]]) {
        const r = contrast(over(c, ground), ground);
        if (r < 3) failures.push(`${theme.label}: ${label} on ${where} is ${r.toFixed(2)}:1`);
      }
    }

    // 3. All three severity tokens clear 3:1 on surface and canvas (including standalone HC on #000000).
    for (const [sev, token] of [['high', 'var(--mlv-sev-high)'], ['medium', 'var(--mlv-sev-medium-marker)'], ['low', 'var(--mlv-sev-low)']]) {
      const c = rgba(token, vars);
      for (const [where, ground] of [['canvas', bg], ['surface', surface]]) {
        const r = contrast(over(c, ground), ground);
        if (r < 3) failures.push(`${theme.label}: ${sev} severity on ${where} is ${r.toFixed(2)}:1`);
      }
    }
  }

  // Standalone HC export palette severities clear 3:1 on #000000.
  const hcPalette = exportPalette.paletteFor('hc');
  for (const sev of ['high', 'medium', 'low']) {
    const r = contrast(hex(exportPalette.severityColor(hcPalette, sev)), hex(hcPalette.surface));
    if (r < 3) failures.push(`paletteFor(hc): ${sev} severity on surface is ${r.toFixed(2)}:1`);
  }

  // 4. Primary button resting and hovered clear WCAG 2.1 AA (4.5:1) across all 8 harness + 3 standalone themes.
  const baseCss = await css('base.css');
  const primary = ruleDecls(baseCss, '.mlv-btn--primary');
  const primaryHover = ruleDecls(baseCss, '.mlv-btn--primary:hover');
  assert.equal(primaryHover.filter, undefined, '.mlv-btn--primary:hover must not use filter: brightness(...)');
  for (const theme of themeList) {
    const vars = {
      ...theme.vars,
      ...light,
      ...(kinds[theme.kind] || {}),
      ...root,
      ...(theme.kind === 'dark' || theme.kind === 'hc' ? darkRoot : {}),
    };
    const bg = rgba('var(--mlv-bg)', vars);
    const surface = over(rgba('var(--mlv-surface)', vars), bg);
    const fg = rgba(primary.color, vars);
    for (const [label, decls] of [['resting', primary], ['hover', primaryHover]]) {
      const btnBg = over(rgba(decls.background, vars), surface);
      const r = contrast(over(fg, btnBg), btnBg);
      if (r < 4.5) failures.push(`${theme.label}: .mlv-btn--primary (${label}) is ${r.toFixed(2)}:1`);
    }
  }
  assert.deepEqual(failures, []);
});
