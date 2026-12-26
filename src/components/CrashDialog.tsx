import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { Check, Copy, FileText, TriangleAlert, X } from 'lucide-react';
import { Modal } from '@/components/ui/Modal';
import { useCrash } from '@/services/launchStore';
import { logger } from '@/utils/logger';

export default function CrashDialog() {
  const { t } = useTranslation('instance');
  const { t: tCommon } = useTranslation('common');
  const [crash, dismiss] = useCrash();
  const [copied, setCopied] = useState(false);

  useEffect(() => setCopied(false), [crash]);

  return (
    <Modal
      open={crash !== null}
      onClose={dismiss}
      tone="danger"
      icon={<TriangleAlert />}
      title={t('crash.title')}
      description={t('crash.body')}
      actions={[
        {
          label: t('crash.open'),
          icon: <FileText className="h-4 w-4" />,
          variant: 'primary',
          onClick: () => invoke<void>('open_crash_report', { report: crash?.report ?? null })
            .catch(error => void logger.error('Could not open the crash report', error, 'CrashDialog')),
        },
        {
          label: copied ? t('crash.copied') : t('crash.copy'),
          icon: copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />,
          variant: 'secondary',
          onClick: () => navigator.clipboard.writeText(crash?.details ?? '')
            .then(() => setCopied(true))
            .catch(error => void logger.error('Could not copy the crash report', error, 'CrashDialog')),
        },
        { label: tCommon('close'), icon: <X className="h-4 w-4" />, variant: 'secondary', onClick: dismiss },
      ]}
    />
  );
}
