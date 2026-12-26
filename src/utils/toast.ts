/** Every notification in the launcher goes through here, progress bars included. */
export type ToastType = 'success' | 'error' | 'info';

export interface ToastItem {
  id: string;
  type: ToastType;
  title: string;
  description?: string;
  /** 0-100. A toast with progress stays until it is dismissed. */
  progress?: number;
  action?: { label: string; onClick: () => void };
  onDismiss?: () => void;
  duration: number;
  /** Set while the exit animation plays. */
  leaving?: boolean;
}

let items: ToastItem[] = [];
let counter = 0;
const listeners = new Set<() => void>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

function publish(next: ToastItem[]) {
  items = next;
  listeners.forEach((listener) => listener());
}

const EXIT_MS = 320;
const exits = new Map<string, ReturnType<typeof setTimeout>>();

function remove(id: string) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  if (!items.some((item) => item.id === id && !item.leaving)) return;
  publish(items.map((item) => (item.id === id ? { ...item, leaving: true } : item)));
  exits.set(id, setTimeout(() => publish(items.filter((item) => item.id !== id)), EXIT_MS));
}

export const toastStore = {
  get: () => items,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  show(toast: Omit<ToastItem, 'id' | 'duration'> & { id?: string; duration?: number }) {
    const id = toast.id ?? `toast-${++counter}`;
    const item: ToastItem = { ...toast, id, duration: toast.duration ?? 5000 };
    clearTimeout(exits.get(id));
    const exists = items.some((other) => other.id === id);
    publish(exists ? items.map((other) => (other.id === id ? item : other)) : [...items, item].slice(-3));
    clearTimeout(timers.get(id));
    if (Number.isFinite(item.duration)) timers.set(id, setTimeout(() => remove(id), item.duration));
    return id;
  },
  /** Closes without telling the owner, for when the owner is the one closing it. */
  remove,
  /** Closed by the user. */
  dismiss(id: string) {
    const item = items.find((other) => other.id === id);
    remove(id);
    item?.onDismiss?.();
  },
};
