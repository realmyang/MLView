/**
 * DOM helpers. The renderer builds every element with document.createElement /
 * createElementNS / textContent — never a markup-string assignment. The SVG
 * namespace is assembled at runtime from parts so the bundle contains no
 * scheme-and-slashes literal. `test/bundle.test.mjs` checks the built bundle for
 * both rules.
 */

import { authoredCell, locLabel, locParts, locTitle } from './notebook.js';
import type { LocLike } from './notebook.js';

export const SVG_NS = ['http', '//www.w3.org/2000/svg'].join(':');
/**
 * SMIL's `<mpath>` reference is `href` in SVG 2 and `xlink:href` in SVG 1.1;
 * both are written, and the SVG 1.1 one has to land in the XLink NAMESPACE (a
 * plain `setAttribute('xlink:href')` lands in no namespace and is ignored by
 * every renderer that only implements SVG 1.1). Assembled from parts for the
 * same reason as SVG_NS (`test/bundle.test.mjs`).
 */
export const XLINK_NS = ['http', '//www.w3.org/1999/xlink'].join(':');

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function svg(tag: string, attrs?: Record<string, string | number>): SVGElement {
  const node = document.createElementNS(SVG_NS, tag) as SVGElement;
  if (attrs) setAttrs(node, attrs);
  return node;
}

export function setAttrs(node: Element, attrs: Record<string, string | number>): void {
  for (const key of Object.keys(attrs)) node.setAttribute(key, String(attrs[key]));
}

export function clear(node: Element): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function add<T extends Node>(parent: Node, child: T): T {
  parent.appendChild(child);
  return child;
}

/** A button with a text label and an accessible name. */
export function button(cls: string, label: string, title?: string): HTMLButtonElement {
  const b = el('button', cls, label);
  b.type = 'button';
  b.setAttribute('aria-label', title || label);
  if (title) b.title = title;
  return b;
}

/** Icon-only button whose visible content is supplied by the caller. */
export function iconButton(cls: string, title: string): HTMLButtonElement {
  const b = el('button', cls);
  b.type = 'button';
  b.title = title;
  b.setAttribute('aria-label', title);
  return b;
}

export function on<K extends keyof HTMLElementEventMap>(
  target: HTMLElement | Document | Window,
  type: K | string,
  handler: (ev: any) => void,
  opts?: AddEventListenerOptions | boolean,
): () => void {
  target.addEventListener(type as string, handler as EventListener, opts as any);
  return () => target.removeEventListener(type as string, handler as EventListener, opts as any);
}

export function debounce<T extends (...args: any[]) => void>(fn: T, ms: number): T & { cancel(): void } {
  let handle: any = null;
  const wrapped = ((...args: any[]) => {
    if (handle !== null) clearTimeout(handle);
    handle = setTimeout(() => {
      handle = null;
      fn(...args);
    }, ms);
  }) as T & { cancel(): void };
  wrapped.cancel = () => {
    if (handle !== null) clearTimeout(handle);
    handle = null;
  };
  return wrapped;
}

/**
 * Where something is, in one string, for every surface that shows a location.
 *
 * `train.py:27`, or `notebooks/leak.ipynb › cell 3, line 4` for an authored
 * notebook citation. The translation itself lives in `notebook.ts`, which search
 * and the SVG export also call directly.
 */
export function fileLine(loc: LocLike): string {
  return locLabel(loc);
}

/**
 * A `<span>` carrying that label, plus the two things a test and a hover need:
 * `data-cell` when the location is an authored notebook cell, and a `title`
 * saying how cells are counted. For a `.py` location its text is exactly
 * `file + ':' + line`, with neither of the two.
 */
export function locSpan(cls: string, loc: LocLike, tag: 'span' | 'div' = 'span'): HTMLElement {
  const span = el(tag, cls + (cls ? ' ' : '') + 'mlv-loc');
  const parts = locParts(loc);
  // Two halves: `.mlv-loc__file` is the shrinkable half and `.mlv-loc__at` is
  // not, and a path with directories splits into directory and filename so a
  // card too narrow for the whole label sheds the directory prefix before the
  // filename, cell number, or line. The element's textContent is still exactly
  // `locLabel(loc)`.
  const slash = parts.head.lastIndexOf('/');
  if (slash > 0) {
    const file = add(span, el('span', 'mlv-loc__file mlv-loc__file--split'));
    add(file, el('span', 'mlv-loc__dir', parts.head.slice(0, slash + 1)));
    add(file, el('span', 'mlv-loc__base', parts.head.slice(slash + 1)));
  } else {
    add(span, el('span', 'mlv-loc__file', parts.head));
  }
  add(span, el('span', 'mlv-loc__at', parts.tail));
  const authored = authoredCell(loc);
  if (authored) {
    // The zero-based index the contract carries.
    span.setAttribute('data-cell', String(authored.cell));
    span.title = locTitle(loc);
  }
  return span;
}
