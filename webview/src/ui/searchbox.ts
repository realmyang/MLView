/**
 * The search results list. A plain listbox over the substring matches from
 * search.ts.
 *
 * Each row is the title (up to two lines) and the location under it, cut from its start so
 * the file name and the line stay; a count with its units heads the list.
 */

import { add, button, clear, el, on } from '../dom.js';
import { severityGlyph } from '../markers.js';
import type { SearchHit, SearchResult } from '../search.js';

/** The id of the nth option — the combobox's `aria-activedescendant` target. */
export function optionId(list: HTMLElement, index: number): string {
  return (list.id || 'mlv-search-results') + '-opt-' + index;
}

/** Longest location a row shows before it is cut from the start ("…/callbacks/finetuning.py:184"). */
const META_CHARS = 52;

/** A location cut from its start, keeping its end (the file name, the cell and the line). */
export function cutStart(text: string, max = META_CHARS): string {
  return text.length <= max ? text : '…' + text.slice(text.length - (max - 1));
}

const plural = (n: number, one: string, many: string): string => n + ' ' + (n === 1 ? one : many);

/** "12 matches: 9 steps, 3 findings" — every count names its unit. */
export function matchCountText(result: SearchResult): string {
  const parts: string[] = [];
  if (result.totalNodes) parts.push(plural(result.totalNodes, 'step', 'steps'));
  if (result.totalIssues) parts.push(plural(result.totalIssues, 'finding', 'findings'));
  return plural(result.total, 'match', 'matches') + (parts.length ? ': ' + parts.join(', ') : '');
}

export interface SearchListView {
  query: string;
  result: SearchResult;
  cursor: number;
  onPick(hit: SearchHit): void;
  /** Raise the budget and re-run — the "show more" affordance. */
  onShowMore(): void;
}

export function renderSearchResults(container: HTMLElement, input: HTMLInputElement, view: SearchListView): void {
  const { query, result, cursor, onPick } = view;
  const hits = result.hits;
  const listId = input.getAttribute('aria-controls') || container.id || 'mlv-search-results';
  clear(container);
  const list = add(container, el('ul', 'mlv-search__list'));
  list.id = listId;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Search results');
  if (!query) {
    container.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    return;
  }
  container.hidden = false;
  input.setAttribute('aria-expanded', 'true');
  if (!hits.length) {
    const empty = add(list, el('li', 'mlv-result__empty', 'No matches'));
    empty.setAttribute('role', 'presentation');
    input.removeAttribute('aria-activedescendant');
    return;
  }
  const count = add(list, el('li', 'mlv-result__count', matchCountText(result)));
  count.setAttribute('role', 'presentation');
  count.setAttribute('data-search-count', String(result.total));
  hits.forEach((hit, i) => {
    const li = add(list, el('li'));
    li.setAttribute('role', 'presentation');
    const row = el('button', 'mlv-result') as HTMLButtonElement;
    row.type = 'button';
    row.id = optionId(list, i);
    row.setAttribute('role', 'option');
    // An option is reached with the field's arrow keys (aria-activedescendant), never by Tab: the
    // header keeps one tab stop besides the field.
    row.tabIndex = -1;
    row.setAttribute('aria-selected', i === cursor ? 'true' : 'false');
    if (hit.severity) row.appendChild(severityGlyph(hit.severity, 12, ''));
    add(row, el('span', 'mlv-result__label', hit.label));
    if (hit.meta) {
      const meta = add(row, el('span', 'mlv-result__meta', cutStart(hit.meta)));
      if (meta.textContent !== hit.meta) meta.title = hit.meta;
    }
    // The `path:line` hit at the top says WHY it is first, and whether the
    // line is inside that node or merely the nearest one in the file.
    if (hit.location) {
      const where = hit.location.line === null ? 'first in file' : 'line ' + hit.location.line;
      const chip = add(row, el('span', 'mlv-result__jump', hit.location.exact ? 'jump to ' + where : 'nearest to ' + where));
      chip.setAttribute('data-search-jump', hit.location.exact ? 'exact' : 'nearest');
      li.setAttribute('data-search-pinned', '1');
    }
    on(row, 'click', () => onPick(hit));
    li.appendChild(row);
  });

  // A cut list says so: the foot sits outside the listbox so "Show more" is not an invalid
  // listbox child, while still visually part of the search dropdown.
  if (result.truncated) {
    const foot = add(container, el('div', 'mlv-result__foot'));
    foot.setAttribute('data-search-truncated', String(result.total));
    add(foot, el('span', '', 'showing ' + hits.length + ' of ' + result.total));
    const more = button('mlv-link mlv-link--inline', 'Show more', 'Show more search results');
    more.setAttribute('data-search-more', '1');
    on(more, 'click', (ev: Event) => {
      ev.preventDefault();
      view.onShowMore();
    });
    foot.appendChild(more);
  }
  // The outer half of the ARIA 1.2 combobox pattern is useless without the inner
  // half: focus stays in the text field, so the only way an assistive technology
  // can follow the cursor is aria-activedescendant.
  if (cursor >= 0 && cursor < hits.length) input.setAttribute('aria-activedescendant', optionId(list, cursor));
  else input.removeAttribute('aria-activedescendant');
}

/** The cursor after an arrow key in the results list, wrapping at the ends; -1 with no results. */
export function moveSearchCursor(cursor: number, total: number, delta: number): number {
  if (total <= 0) return -1;
  return (cursor + delta + total) % total;
}
