import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Spinner } from '@/components/ui/Spinner';
import { Button } from '@/components/ui/button';

interface LoaderProps {
  text?: string;
  /** Offers to reload the launcher after this many seconds. */
  showReloadAfter?: number;
}

const Loader: React.FC<LoaderProps> = ({ text, showReloadAfter }) => {
  const { t } = useTranslation('common');
  const [showReload, setShowReload] = useState(false);

  useEffect(() => {
    if (!showReloadAfter) return;
    const timer = setTimeout(() => setShowReload(true), showReloadAfter * 1000);
    return () => clearTimeout(timer);
  }, [showReloadAfter]);

  return (
    <div role="status" className="flex flex-col items-center gap-4 text-sm text-muted-foreground">
      <Spinner className="h-6 w-6 text-foreground" />
      <span>{text ?? t('loading')}</span>
      {showReload && (
        <div className="flex flex-col items-center gap-2 animate-fade-in">
          <span>{t('loader.stillHere')}</span>
          <Button size="sm" variant="outline" onClick={() => window.location.reload()}>{t('loader.reload')}</Button>
        </div>
      )}
    </div>
  );
};

export default Loader;
