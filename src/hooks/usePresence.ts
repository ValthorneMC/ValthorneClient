import { useEffect, useState } from 'react';

/** Keeps something mounted long enough to animate out. */
export function usePresence(open: boolean, exitMs = 180) {
  const [mounted, setMounted] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const timer = setTimeout(() => setMounted(false), exitMs);
    return () => clearTimeout(timer);
  }, [open, exitMs]);

  return { mounted: open || mounted, closing: !open };
}
