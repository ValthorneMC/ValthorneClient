import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, LogOut, Plus } from 'lucide-react';
import { Avatar } from '@/components/Avatar';
import { cn } from '@/lib/utils';
import { usePresence } from '@/hooks/usePresence';

interface AuthSession {
  access_token: string;
  username: string;
  uuid: string;
  user_type: string;
  expires_at?: number;
  refresh_token?: string;
}

interface Account {
  id: string;
  user: AuthSession;
  isActive: boolean;
}

interface UserProfileProps {
  accounts: Account[];
  currentAccount: Account | null;
  onSwitchAccount: (account: Account) => void;
  onLogoutAccount: (accountId: string) => void;
  onAddAccount: () => void;
}

const row = 'flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm transition-colors hover:bg-secondary';

const UserProfile: React.FC<UserProfileProps> = ({
  accounts,
  currentAccount,
  onSwitchAccount,
  onLogoutAccount,
  onAddAccount
}) => {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const menu = usePresence(open, 130);
  const shown = currentAccount ?? accounts[0];

  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === 'Escape' : !root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  if (!shown) return null;

  return (
    <div ref={root} className="relative">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
        className="flex h-10 items-center gap-2 rounded-lg border bg-background pl-2 pr-3 text-sm font-medium transition-colors hover:bg-muted"
      >
        <Avatar uuid={shown.user.uuid} username={shown.user.username} size={32} overlay className="h-6 w-6 rounded" />
        {shown.user.username}
        <ChevronDown aria-hidden="true" className={cn('h-4 w-4 text-muted-foreground transition-transform', open && 'rotate-180')} />
      </button>

      {menu.mounted && (
        <div data-closing={menu.closing || undefined} className="menu-motion absolute right-0 top-full mt-2 w-56 origin-top-right rounded-xl border bg-popover p-1">
          {accounts.map((account) => (
            <button
              key={account.id}
              type="button"
              aria-pressed={account.id === currentAccount?.id}
              className={row}
              onClick={() => {
                setOpen(false);
                if (account.id !== currentAccount?.id) onSwitchAccount(account);
              }}
            >
              <Avatar uuid={account.user.uuid} username={account.user.username} size={32} overlay className="h-6 w-6 rounded" />
              <span className="min-w-0 flex-1 truncate">{account.user.username}</span>
              {account.id === currentAccount?.id && <Check aria-hidden="true" className="h-4 w-4 text-primary" />}
            </button>
          ))}
          <div className="my-1 border-t" />
          <button type="button" className={row} onClick={() => { setOpen(false); onAddAccount(); }}>
            <Plus aria-hidden="true" className="mx-1 h-4 w-4 text-muted-foreground" />
            {t('account.add')}
          </button>
          {currentAccount && (
            <button type="button" className={cn(row, 'text-destructive')} onClick={() => { setOpen(false); onLogoutAccount(currentAccount.id); }}>
              <LogOut aria-hidden="true" className="mx-1 h-4 w-4" />
              {t('account.logout')}
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export default UserProfile;
