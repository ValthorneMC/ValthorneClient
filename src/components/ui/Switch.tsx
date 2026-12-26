import { cn } from '@/lib/utils';

interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
}

export function Switch({ checked, onChange, label }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={cn('relative h-6 w-10 shrink-0 rounded-full transition-colors', checked ? 'bg-primary' : 'bg-[#2a2a2a]')}
    >
      <span className={cn('absolute left-1 top-1 h-4 w-4 rounded-full transition-transform', checked ? 'translate-x-4 bg-black' : 'bg-white')} />
    </button>
  );
}
