const renderedHtml = new WeakMap<Element, string>();
let toastTimer: ReturnType<typeof setTimeout> | undefined;

/** Sets innerHTML only when it changed; the 1-second poll would otherwise rebuild everything and drop hover state. */
export function setHtml(el: Element, html: string): void {
  if (renderedHtml.get(el) === html) return;
  renderedHtml.set(el, html);
  el.innerHTML = html;
}

export function showToast(message: string): void {
  const toast = document.getElementById('toast')!;
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toast.hidden = true), 3000);
}

/** localStorage that never throws; values are conveniences (layout, sizes), so a miss falls back quietly. */
export const storage = {
  get<T>(key: string, fallback: T): T {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : (JSON.parse(raw) as T);
    } catch {
      return fallback;
    }
  },
  set(key: string, value: unknown): void {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // storage full or blocked: the setting just won't survive a restart
    }
  },
};

/**
 * Drag handle on the inner edge of a side panel (`side` is where the panel sits);
 * the width is remembered across launches.
 */
export function makeResizer(
  handle: HTMLElement,
  panel: HTMLElement,
  storageKey: string,
  minWidth: number,
  side: 'left' | 'right',
): void {
  const saved = storage.get<number | null>(storageKey, null);
  if (saved) panel.style.width = `${saved}px`;
  const direction = side === 'left' ? 1 : -1;
  handle.onpointerdown = (down) => {
    handle.setPointerCapture(down.pointerId);
    const startX = down.clientX;
    const startWidth = panel.offsetWidth;
    handle.onpointermove = (move) => {
      panel.style.width = `${Math.max(minWidth, startWidth + direction * (move.clientX - startX))}px`;
    };
    handle.onpointerup = () => {
      handle.onpointermove = null;
      storage.set(storageKey, panel.offsetWidth);
    };
  };
}
