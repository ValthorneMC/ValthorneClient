import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleAlert, CircleCheck, Download, Info, X } from 'lucide-react';
import { toastStore, type ToastItem } from '@/utils/toast';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

const ICONS = { success: CircleCheck, error: CircleAlert, info: Info };
const TONES = { success: 'text-primary', error: 'text-destructive', info: 'text-muted-foreground' };

function Toast({ item }: { item: ToastItem }) {
  const { t } = useTranslation('common');
  // Anything about downloading or updating shares one icon.
  const Icon = item.progress !== undefined || item.action ? Download : ICONS[item.type];
  return (
    <div className="toast-row" data-closing={item.leaving || undefined}>
    <div>
    <div role="status" className="toast-card pointer-events-auto mt-2 w-80 rounded-xl border bg-popover p-3">
      <div className="flex items-start gap-3">
        <Icon aria-hidden="true" className={cn('mt-0.5 h-4 w-4 shrink-0', TONES[item.type])} />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium leading-5">{item.title}</p>
          {item.description && <p className="mt-0.5 text-xs text-muted-foreground">{item.description}</p>}
        </div>
        {item.progress !== undefined && <span className="text-xs tabular-nums leading-5 text-muted-foreground">{Math.round(item.progress)}%</span>}
        <button type="button" aria-label={t('close')} onClick={() => toastStore.dismiss(item.id)} className="rounded text-muted-foreground hover:text-foreground">
          <X className="h-4 w-4" />
        </button>
      </div>
      {item.progress !== undefined && (
        <div className="mt-3 h-1 overflow-hidden rounded-full bg-[#262626]">
          <div className="h-full bg-primary transition-[width] duration-300" style={{ width: `${item.progress}%` }} />
        </div>
      )}
      {item.action && (
        <Button size="sm" variant="primary" className="mt-3 w-full" onClick={() => { toastStore.remove(item.id); item.action?.onClick(); }}>
          {item.action.label}
        </Button>
      )}
    </div>
    </div>
    </div>
  );
}

export function Toaster() {
  const items = useSyncExternalStore(toastStore.subscribe, toastStore.get);
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex flex-col">
      {items.map((item) => <Toast key={item.id} item={item} />)}
    </div>
  );
}
