/**
 * Drag-to-reorder for a vertical list, built on Pointer Events so it works with
 * mouse, touch and pen (HTML5 drag-and-drop never fires for touch).
 *
 * - Items carry `data-reorder-id="<id>"`; a drag handle inside an item carries
 *   `data-reorder-handle` and starts a drag at once (it has `touch-action:
 *   none`, so touch scrolling elsewhere in the list keeps working).
 * - With a mouse the whole item is a grab area too, after a 5px move, except on
 *   buttons, links and form fields.
 * - While dragging, the item follows the pointer, its siblings slide aside, the
 *   scroll container auto-scrolls near its edges and Escape cancels. The DOM
 *   order is never touched: on release `onReorder(orderedIds, move)` gets the
 *   new order (plus which item moved where) and the caller re-renders the list
 *   from data.
 * - A press or drag whose release the page never saw (the button was let go
 *   after switching apps, or a native context menu swallowed the mouseup) is
 *   dropped on the next pointer move without a pressed button, on window blur
 *   and on `contextmenu` — otherwise a plain hover would start or continue a
 *   drag that holds back list updates and blocks clicks into terminals.
 */

/** The item a drag moved: its id and its old / new index in the list. */
export interface ListReorderMove {
  id: string;
  from: number;
  to: number;
}

interface ListReorderOptions {
  /** The element that contains the items (direct or nested). */
  list: Ref<HTMLElement | null | undefined>;
  /** Drag only while this is true (e.g. not in a filtered view). */
  enabled: () => boolean;
  onStart?: (id: string) => void;
  /** Called after every drag (also when nothing moved / cancelled). */
  onEnd?: () => void;
  /** Called with the full new id order when the item landed elsewhere. */
  onReorder: (orderedIds: string[], move: ListReorderMove) => void;
}

const MOUSE_DRAG_THRESHOLD = 5;
const AUTO_SCROLL_EDGE = 48;
const AUTO_SCROLL_MAX_SPEED = 14;
const INTERACTIVE = 'button, a, input, select, textarea, label, [role="button"], [role="menuitem"], [contenteditable="true"]';

function scrollParent(el: HTMLElement): HTMLElement | null {
  let node: HTMLElement | null = el.parentElement;
  while (node) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) return node;
    node = node.parentElement;
  }
  return null;
}

export function useListReorder(options: ListReorderOptions) {
  /** Id of the item being dragged (for styling), null when idle. */
  const draggingId = ref<string | null>(null);

  // Pending mouse press on an item body (drag starts after the threshold).
  let pending: { id: string; el: HTMLElement; x: number; y: number; pointerId: number } | null = null;

  // Active drag.
  let drag: {
    id: string;
    pointerId: number;
    captureEl: HTMLElement;
    items: { id: string; el: HTMLElement; top: number; height: number }[];
    startIndex: number;
    targetIndex: number;
    slot: number;
    startY: number;
    lastY: number;
    scroller: HTMLElement | null;
    startScrollTop: number;
    raf: number;
  } | null = null;

  function itemElements(): HTMLElement[] {
    return Array.from(options.list.value?.querySelectorAll<HTMLElement>('[data-reorder-id]') ?? []);
  }

  function onPointerDown(event: PointerEvent) {
    if (!options.enabled() || drag || event.button !== 0 || !event.isPrimary) return;
    const target = event.target as HTMLElement | null;
    const item = target?.closest<HTMLElement>('[data-reorder-id]');
    if (!item || !options.list.value?.contains(item)) return;
    const id = item.dataset.reorderId!;

    if (target!.closest('[data-reorder-handle]')) {
      event.preventDefault();
      begin(id, event, target!.closest<HTMLElement>('[data-reorder-handle]')!);
      return;
    }
    // Item body: mouse only, never from a control (buttons keep their clicks).
    if (event.pointerType !== 'mouse' || target!.closest(INTERACTIVE)) return;
    pending = { id, el: item, x: event.clientX, y: event.clientY, pointerId: event.pointerId };
    window.addEventListener('pointermove', onPendingMove);
    window.addEventListener('pointerup', clearPending);
    window.addEventListener('pointercancel', clearPending);
    window.addEventListener('contextmenu', clearPending);
    window.addEventListener('blur', clearPending);
  }

  function onPendingMove(event: PointerEvent) {
    if (!pending || event.pointerId !== pending.pointerId) return;
    // The button is no longer held: its release happened where we could not see it.
    if ((event.buttons & 1) === 0) {
      clearPending();
      return;
    }
    if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) < MOUSE_DRAG_THRESHOLD) return;
    const { id, el, y } = pending;
    clearPending();
    begin(id, event, el, y);
  }

  function clearPending() {
    pending = null;
    window.removeEventListener('pointermove', onPendingMove);
    window.removeEventListener('pointerup', clearPending);
    window.removeEventListener('pointercancel', clearPending);
    window.removeEventListener('contextmenu', clearPending);
    window.removeEventListener('blur', clearPending);
  }

  function begin(id: string, event: PointerEvent, captureEl: HTMLElement, startY = event.clientY) {
    const els = itemElements();
    const items = els.map((el) => {
      const rect = el.getBoundingClientRect();
      return { id: el.dataset.reorderId!, el, top: rect.top, height: rect.height };
    });
    const startIndex = items.findIndex((i) => i.id === id);
    if (startIndex === -1 || items.length < 2) return;

    const dragged = items[startIndex]!;
    const next = items[startIndex + 1];
    const prev = items[startIndex - 1];
    const gap = next
      ? next.top - (dragged.top + dragged.height)
      : prev ? dragged.top - (prev.top + prev.height) : 0;

    const scroller = scrollParent(dragged.el);
    drag = {
      id,
      pointerId: event.pointerId,
      captureEl,
      items,
      startIndex,
      targetIndex: startIndex,
      slot: dragged.height + Math.max(0, gap),
      startY,
      lastY: event.clientY,
      scroller,
      startScrollTop: scroller?.scrollTop ?? 0,
      raf: 0,
    };

    try { captureEl.setPointerCapture(event.pointerId); } catch { /* pointer already released */ }
    captureEl.addEventListener('pointermove', onDragMove);
    captureEl.addEventListener('pointerup', onDragEnd);
    captureEl.addEventListener('pointercancel', onDragCancel);
    captureEl.addEventListener('lostpointercapture', onDragEnd);
    window.addEventListener('keydown', onDragKeydown, true);
    window.addEventListener('blur', onWindowBlur);
    scroller?.addEventListener('scroll', layout, { passive: true });

    for (const item of items) {
      item.el.style.transition = item.id === id ? 'none' : 'transform 150ms ease';
    }
    dragged.el.style.position = 'relative';
    dragged.el.style.zIndex = '20';
    dragged.el.dataset.reorderDragging = 'true';
    document.body.classList.add('reorder-dragging');
    draggingId.value = id;
    options.onStart?.(id);
    layout();
    drag.raf = requestAnimationFrame(autoScroll);
  }

  function onDragMove(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    // No button / contact any more, yet no pointerup arrived: the release was
    // lost, so the drop position is unknown — cancel rather than guess.
    if ((event.buttons & 1) === 0) {
      finish(false);
      return;
    }
    drag.lastY = event.clientY;
    layout();
  }

  /** Positions the dragged item under the pointer and slides siblings aside. */
  function layout() {
    if (!drag) return;
    const scrolled = (drag.scroller?.scrollTop ?? 0) - drag.startScrollTop;
    const dy = drag.lastY - drag.startY + scrolled;
    const dragged = drag.items[drag.startIndex]!;
    const center = dragged.top + dragged.height / 2 + dy;

    // Target slot = number of other items whose centre lies above the dragged centre.
    let target = 0;
    drag.items.forEach((item, i) => {
      if (i !== drag!.startIndex && item.top + item.height / 2 < center) target++;
    });
    drag.targetIndex = target;

    drag.items.forEach((item, i) => {
      if (i === drag!.startIndex) {
        item.el.style.transform = `translateY(${dy}px)`;
      } else if (i > drag!.startIndex && i <= target) {
        item.el.style.transform = `translateY(${-drag!.slot}px)`;
      } else if (i < drag!.startIndex && i >= target) {
        item.el.style.transform = `translateY(${drag!.slot}px)`;
      } else {
        item.el.style.transform = '';
      }
    });
  }

  function autoScroll() {
    if (!drag) return;
    const scroller = drag.scroller;
    if (scroller) {
      const rect = scroller.getBoundingClientRect();
      let speed = 0;
      if (drag.lastY < rect.top + AUTO_SCROLL_EDGE) {
        speed = -AUTO_SCROLL_MAX_SPEED * Math.min(1, (rect.top + AUTO_SCROLL_EDGE - drag.lastY) / AUTO_SCROLL_EDGE);
      } else if (drag.lastY > rect.bottom - AUTO_SCROLL_EDGE) {
        speed = AUTO_SCROLL_MAX_SPEED * Math.min(1, (drag.lastY - (rect.bottom - AUTO_SCROLL_EDGE)) / AUTO_SCROLL_EDGE);
      }
      if (speed) scroller.scrollTop += speed; // the scroll listener re-runs layout()
    }
    drag.raf = requestAnimationFrame(autoScroll);
  }

  function finish(commit: boolean) {
    if (!drag) return;
    const { id, items, startIndex, targetIndex, captureEl, scroller, raf } = drag;
    drag = null;
    cancelAnimationFrame(raf);
    captureEl.removeEventListener('pointermove', onDragMove);
    captureEl.removeEventListener('pointerup', onDragEnd);
    captureEl.removeEventListener('pointercancel', onDragCancel);
    captureEl.removeEventListener('lostpointercapture', onDragEnd);
    window.removeEventListener('keydown', onDragKeydown, true);
    window.removeEventListener('blur', onWindowBlur);
    scroller?.removeEventListener('scroll', layout);

    for (const item of items) {
      item.el.style.transition = 'none';
      item.el.style.transform = '';
      item.el.style.position = '';
      item.el.style.zIndex = '';
      delete item.el.dataset.reorderDragging;
    }
    // Restore the transition after the re-render has placed the items.
    requestAnimationFrame(() => {
      for (const item of items) item.el.style.transition = '';
    });
    document.body.classList.remove('reorder-dragging');
    draggingId.value = null;

    // A drag ends with a click on whatever is under the pointer — swallow it.
    window.addEventListener('click', swallowClick, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', swallowClick, { capture: true }), 0);

    if (commit && targetIndex !== startIndex) {
      const ids = items.map((i) => i.id);
      ids.splice(startIndex, 1);
      ids.splice(targetIndex, 0, id);
      options.onReorder(ids, { id, from: startIndex, to: targetIndex });
    }
    options.onEnd?.();
  }

  function swallowClick(event: MouseEvent) {
    event.stopPropagation();
    event.preventDefault();
  }

  function onDragEnd(event: PointerEvent) {
    if (drag && event.pointerId === drag.pointerId) finish(true);
  }

  function onDragCancel(event: PointerEvent) {
    if (drag && event.pointerId === drag.pointerId) finish(false);
  }

  /** Switching apps mid-drag: the release will not reach the page. */
  function onWindowBlur() {
    finish(false);
  }

  function onDragKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !drag) return;
    event.preventDefault();
    event.stopPropagation();
    finish(false);
  }

  onUnmounted(() => {
    clearPending();
    finish(false);
  });

  return { draggingId: readonly(draggingId), onPointerDown };
}
