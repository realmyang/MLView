/**
 * The search box controller: query state, the hit list and its keyboard model.
 *
 * A plain case-insensitive substring match (search.ts) over each step's id,
 * label, detail, kind, cited files and quotes, and each finding's code, title,
 * message, phase and file. The list is a listbox; Up/Down move the cursor and
 * Enter jumps to the hit.
 */

import { on } from '../dom.js';
import { renderSearchResults, moveSearchCursor } from './searchbox.js';
import { searchGraphDetailed, SearchHit, SearchResult } from '../search.js';
import type { GraphIndex } from '../layout/model.js';

/** The default budget, and the step "Show more" adds to it. */
export const SEARCH_PAGE = 40;

const EMPTY: SearchResult = { hits: [], total: 0, totalNodes: 0, totalIssues: 0, limit: SEARCH_PAGE, truncated: false };

export interface SearchHost {
  /** The graph to search, or null before the first document arrives. */
  index(): GraphIndex | null;
  /** Reveal what the user picked. */
  activate(hit: SearchHit): void;
  /** The query changed — the App mirrors it into the ViewState. */
  onQueryChanged(query: string): void;
  /** Escape in the search box returns focus to the diagram. */
  blurToCanvas(): void;
}

export class SearchController {
  private input: HTMLInputElement;
  private results: HTMLElement;
  private host: SearchHost;
  private result: SearchResult = EMPTY;
  private limit = SEARCH_PAGE;
  private cursor = -1;
  private disposers: Array<() => void> = [];

  constructor(input: HTMLInputElement, results: HTMLElement, host: SearchHost, searchWrap?: HTMLElement) {
    this.input = input;
    this.results = results;
    this.host = host;
    if (searchWrap) {
      const doc = input.ownerDocument;
      if (doc) {
        this.disposers.push(
          on(doc, 'pointerdown', (ev: PointerEvent) => {
            if (this.results.hidden) return;
            const target = ev.target as Node | null;
            if (target && (searchWrap.contains(target) || this.results.contains(target))) return;
            this.hideResults();
          }),
        );
      }
      const onFocusOut = (ev: FocusEvent) => {
        if (this.results.hidden) return;
        const next = ev.relatedTarget as Node | null;
        if (next && !searchWrap.contains(next) && !this.results.contains(next)) this.hideResults();
      };
      this.disposers.push(on(searchWrap, 'focusout', onFocusOut));
      this.disposers.push(on(this.results, 'focusout', onFocusOut));
    }
    this.disposers.push(
      on(this.results, 'keydown', (ev: KeyboardEvent) => {
        if (ev.defaultPrevented) return;
        const target = ev.target as HTMLElement | null;
        if (ev.key === 'Tab' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
          if (target && typeof target.closest === 'function' && target.closest('[data-search-more="1"]')) {
            if (ev.shiftKey) {
              ev.preventDefault();
              this.input.focus();
            } else {
              const nextStop = this.nextHeaderTabStop(searchWrap) || this.nextPostHeaderTabStop(searchWrap);
              ev.preventDefault();
              this.hideResults();
              if (nextStop) nextStop.focus();
              else this.host.blurToCanvas();
            }
          }
          return;
        }
        if (ev.key === 'Escape' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
          ev.preventDefault();
          ev.stopPropagation();
          this.hideResults();
          this.input.focus();
        }
      }),
    );
  }

  /** Find the active post-search tab stop in `.mlv-header__bar` so forward Tab from Show more does not skip it. */
  private nextHeaderTabStop(searchWrap?: HTMLElement): HTMLElement | null {
    if (!searchWrap || typeof searchWrap.closest !== 'function') return null;
    const bar = searchWrap.closest('.mlv-header__bar') as HTMLElement | null;
    if (!bar) return null;
    const rendered = typeof bar.getClientRects === 'function' && bar.getClientRects().length > 0;
    const candidates = bar.querySelectorAll('button, [role="button"], a[href], select, input, textarea, [tabindex]');
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i] as HTMLElement;
      if (searchWrap.contains(el)) continue;
      if (el.tabIndex < 0) continue;
      if ((el as HTMLButtonElement).disabled || el.hidden) continue;
      if (typeof el.closest === 'function' && el.closest('[hidden]')) continue;
      if (el.getAttribute('aria-hidden') === 'true') continue;
      if (rendered && (typeof el.getClientRects !== 'function' || el.getClientRects().length === 0)) continue;
      if ((searchWrap.compareDocumentPosition(el) & 4) !== 0) return el;
    }
    return null;
  }

  /** Find the first visible focusable control in a host notice after `.mlv-header`, if any. */
  private nextPostHeaderTabStop(searchWrap?: HTMLElement): HTMLElement | null {
    if (!searchWrap || typeof searchWrap.closest !== 'function') return null;
    const root = searchWrap.closest('.mlv-root') as HTMLElement | null;
    const header = searchWrap.closest('.mlv-header') as HTMLElement | null;
    if (!root || !header) return null;
    const notice = root.querySelector('.mlv-hostnotice') as HTMLElement | null;
    if (!notice || notice.hidden || notice.getAttribute('aria-hidden') === 'true') return null;
    if ((header.compareDocumentPosition(notice) & 4) === 0) return null;
    const rendered = typeof root.getClientRects === 'function' && root.getClientRects().length > 0;
    const candidates = notice.querySelectorAll('button, [role="button"], a[href], select, input, textarea, [tabindex]');
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i] as HTMLElement;
      if (el.tabIndex < 0) continue;
      if ((el as HTMLButtonElement).disabled || el.hidden) continue;
      if (typeof el.closest === 'function' && el.closest('[hidden]')) continue;
      if (el.getAttribute('aria-hidden') === 'true') continue;
      if (rendered && (typeof el.getClientRects !== 'function' || el.getClientRects().length === 0)) continue;
      return el;
    }
    return null;
  }

  /** Run a query typed into the box. A new query resets the budget. */
  run(query: string): void {
    this.limit = SEARCH_PAGE;
    this.execute(query);
    this.host.onQueryChanged(query);
  }

  private execute(query: string): void {
    const index = this.host.index();
    this.result = index ? searchGraphDetailed(index, query, this.limit) : EMPTY;
    this.cursor = this.result.hits.length ? 0 : -1;
    this.render();
  }

  /** "Show more": raise the budget by one page, re-run, and keep focus on the combobox input. */
  showMore(): void {
    this.limit += SEARCH_PAGE;
    this.execute(this.input.value);
    try {
      this.input.focus();
    } catch (_e) {
      /* a detached input cannot take focus */
    }
  }

  /** What the list is currently showing — the App's read-only view of it. */
  get hits(): SearchHit[] {
    return this.result.hits;
  }

  /** Empty the box and the hit list without announcing a query change. */
  clear(): void {
    this.input.value = '';
    this.result = EMPTY;
    this.limit = SEARCH_PAGE;
    this.cursor = -1;
    this.render();
  }

  focus(): void {
    this.input.focus();
    this.input.select();
  }

  hideResults(): void {
    this.results.hidden = true;
    this.input.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
  }

  /** Close an open search results dropdown; returns false when already hidden. */
  closeResults(): boolean {
    if (this.results.hidden) return false;
    this.hideResults();
    return true;
  }

  destroy(): void {
    for (const dispose of this.disposers) {
      try {
        dispose();
      } catch (_e) {
        /* already torn down */
      }
    }
    this.disposers = [];
  }

  /** Refresh open results against the current graph, or drop cached hits when hidden. */
  refresh(): void {
    if (!this.input.value) {
      if (this.result.hits.length) this.clear();
      return;
    }
    if (this.results.hidden) {
      this.result = EMPTY;
      this.limit = SEARCH_PAGE;
      this.cursor = -1;
      return;
    }
    this.limit = SEARCH_PAGE;
    this.execute(this.input.value);
  }

  handleKey(ev: KeyboardEvent): void {
    if (ev.key === 'Escape') {
      // Marked handled, so the panel's bootstrap keeps VS Code from also acting on it.
      ev.preventDefault();
      this.clear();
      this.host.onQueryChanged('');
      this.host.blurToCanvas();
      return;
    }
    if (ev.key === 'Tab' && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      if (!this.results.hidden && this.result.truncated) {
        const more = this.results.querySelector<HTMLElement>('[data-search-more="1"]');
        if (more) {
          ev.preventDefault();
          more.focus();
        }
      }
      return;
    }
    const hits = this.result.hits;
    if (!hits.length) return;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      this.cursor = moveSearchCursor(this.cursor, hits.length, ev.key === 'ArrowDown' ? 1 : -1);
      this.render();
    } else if (ev.key === 'Enter') {
      if (this.results.hidden) return;
      ev.preventDefault();
      const hit = hits[Math.max(0, this.cursor)];
      if (hit) {
        this.host.activate(hit);
        this.hideResults();
      }
    }
  }

  private render(): void {
    renderSearchResults(this.results, this.input, {
      query: this.input.value,
      result: this.result,
      cursor: this.cursor,
      onPick: (hit) => {
        this.host.activate(hit);
        this.hideResults();
      },
      onShowMore: () => this.showMore(),
    });
  }
}
