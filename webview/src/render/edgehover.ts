/**
 * Edge hover: which cable the pointer owns, and when that becomes a gesture.
 *
 * Two jobs, kept apart from the canvas view because neither has anything to do
 * with pan, zoom, collapse or layout:
 *
 *  1. ARBITRATION. `.mlv-edge__hit` is a 12 px transparent stroke over the
 *     route, and edges sharing a gutter are drawn on top of one another, so DOM
 *     hit-testing hands the whole shared run to whichever `<g>` is last in
 *     document order, and a connection under the others would own none of its
 *     own pixels. The owner is therefore resolved from
 *     the route polylines (`render/edgepick.ts`), and the winner is raised so
 *     the DOM agrees with the geometry for as long as the pointer tracks it.
 *  2. INTENT. The same open and close delays the hover card uses
 *     (`HOVER_OPEN_MS` and `HOVER_CLOSE_MS` in canvas/host.ts).
 *     Nothing is ever built before the pointer settles, which is what keeps a
 *     sweep across the diagram free.
 */

import { on } from '../dom.js';
import { markerRoute, nearestRoute } from './edgepick.js';
import { EDGE_MARKER_R } from './edges.js';
import type { Point, RoutedEdge } from '../layout/routing.js';
import type { ViewportController } from './canvas.js';

/**
 * How close, in SCREEN px, the pointer must come to a cable for that cable to
 * own it. Wider than the 12 px hit stroke buys nothing; narrower makes a thin
 * edge hard to catch.
 */
export const EDGE_PICK_PX = 10;

/** Anything on this list owns its own pixels outright; cables never win there. */
const OPAQUE = '.mlv-node, .mlv-group, .mlv-phaseindex, .mlv-overview, .mlv-zoom, .mlv-tooltip, .mlv-toasts, .mlv-state, .mlv-farcap, .mlv-legend';

function elementHasFocus(element: SVGElement): boolean {
  const active = element.ownerDocument ? element.ownerDocument.activeElement : null;
  return !!active && element.contains(active);
}

export interface EdgeHoverHost {
  canvas: HTMLElement;
  viewport: ViewportController;
  routes(): RoutedEdge[];
  edges(): Map<string, SVGElement>;
  /**
   * Route id -> centre of the severity marker drawn on it, for the cables that
   * carry one. A pointer on a marker's disc belongs to that cable even where
   * the disc reaches past `EDGE_PICK_PX` (`markerRoute`).
   */
  markers?(): Map<string, Point>;
  /** The pointer settled on a cable: show its card and run the charge. */
  open(route: RoutedEdge): void;
  /** The pointer settled on nothing: hide and stop, honouring the latches. */
  close(): void;
  /** Hide the hover card outright: the scene it described is not on screen. */
  hide(): void;
  /**
   * `.is-hover` just moved. Fired IMMEDIATELY, not after the intent delay: the
   * bundle a cable belongs to has to open the moment the pointer owns it, or
   * the reader hovers a trunk and watches nothing happen for the open delay.
   */
  changed?(route: RoutedEdge | null): void;
  openDelayMs: number;
  closeDelayMs: number;
  /**
   * True while a keyboard move holds the hover back, until the pointer
   * really moves; no cable takes the pointer meanwhile.
   */
  held?(): boolean;
}

export class EdgeHover {
  private host: EdgeHoverHost;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private currentId: string | null = null;

  constructor(host: EdgeHoverHost) {
    this.host = host;
  }

  /** The cable the pointer owns right now, or null. */
  get hoveredId(): string | null {
    return this.currentId;
  }

  /** Bind the canvas-level arbitration. Returns its disposer. */
  wire(): () => void {
    return on(this.host.canvas, 'pointermove', (ev: PointerEvent) => this.resolve(ev));
  }

  /** A hit path took the pointer. The resolver may still overrule it. */
  enter(route: RoutedEdge): void {
    if (this.host.held && this.host.held()) return;
    this.set(route);
  }

  /**
   * Give the pointer up now, without the close delay: the cable's
   * `.is-hover`, a pending open and its hover card. Nothing happens when no cable has it.
   */
  drop(): void {
    const pending = this.timer !== null;
    if (pending) {
      clearTimeout(this.timer!);
      this.timer = null;
    }
    if (!this.currentId) {
      if (pending) this.host.close();
      return;
    }
    const previous = this.host.edges().get(this.currentId);
    if (previous && !elementHasFocus(previous)) previous.classList.remove('is-hover');
    this.currentId = null;
    if (this.host.changed) this.host.changed(null);
    this.host.close();
  }

  /** Only the cable that OWNS the pointer gives it up. */
  leave(route: RoutedEdge): void {
    if (this.currentId === route.id) this.set(null);
  }

  /**
   * The scene DOM was replaced: nothing is hovered, and a pending callback must
   * not fire — it holds a route from the replaced scene, whose geometry is not
   * what is drawn.
   */
  reset(): void {
    this.currentId = null;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    // A card describing a cable of the replaced scene must not stay up.
    this.host.hide();
  }

  destroy(): void {
    this.reset();
  }

  private resolve(ev: PointerEvent): void {
    if (this.host.held && this.host.held()) return;
    const routes = this.host.routes();
    if (!routes.length) return;
    if (this.host.canvas.classList.contains('is-panning')) return;
    const target = ev.target as HTMLElement | null;
    if (target && typeof target.closest === 'function' && target.closest(OPAQUE)) {
      if (this.currentId) this.set(null);
      return;
    }
    const rect = this.host.canvas.getBoundingClientRect();
    const vp = this.host.viewport.vp;
    const zoom = vp.zoom > 0 ? vp.zoom : 1;
    const point = { x: (ev.clientX - rect.left - vp.x) / zoom, y: (ev.clientY - rect.top - vp.y) / zoom };
    const markers = this.host.markers ? this.host.markers() : null;
    const onMarker = markers && markers.size ? markerRoute(routes, markers, point, EDGE_MARKER_R) : null;
    this.set(onMarker || nearestRoute(routes, point, EDGE_PICK_PX / zoom));
  }

  /** The one place `.is-hover` moves between cables. Idempotent per edge id. */
  private set(route: RoutedEdge | null): void {
    const id = route ? route.id : null;
    if (this.currentId === id) return;
    const edges = this.host.edges();
    if (this.currentId) {
      const previous = edges.get(this.currentId);
      if (previous && !elementHasFocus(previous)) previous.classList.remove('is-hover');
    }
    this.currentId = id;
    if (route) {
      const g = edges.get(route.id);
      if (g) {
        g.classList.add('is-hover');
        // Raise it, so the cable the user is on is also the one the DOM hands
        // the next pointer event to. Skip reparenting when this cable holds
        // DOM focus, because appendChild would drop focus via synthetic blur.
        const parent = g.parentNode;
        if (parent && parent.lastChild !== g && !elementHasFocus(g)) parent.appendChild(g);
      }
    }
    if (this.host.changed) this.host.changed(route);
    this.intent(route);
  }

  /** The hover-card delays, so nothing opens on the way past. */
  private intent(route: RoutedEdge | null): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const run = () => {
      if (route) this.host.open(route);
      else this.host.close();
    };
    // The intent delays hold under reduced motion too; they are
    // not animation, and dropping them would open a card per cable swept past.
    const delay = route ? this.host.openDelayMs : this.host.closeDelayMs;
    if (delay <= 0) {
      run();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      run();
    }, delay);
  }
}
