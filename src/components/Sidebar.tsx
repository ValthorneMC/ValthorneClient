import React from 'react';
import { useTranslation } from 'react-i18next';
import { House, Settings } from 'lucide-react';
import { Avatar } from '@/components/Avatar';
import { cn } from '@/lib/utils';

interface SidebarProps {
  onHomeSelect: () => void;
  handleSettingsToggle: () => void;
  handleSkinToggle: () => void;
  settingsOpen?: boolean;
  isHome?: boolean;
  skinOpen?: boolean;
  currentUser: { uuid: string; username: string };
}

function Item({ label, active, onClick, children }: { label: string; active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <div className="group relative">
      <button
        type="button"
        aria-label={label}
        aria-current={active ? 'page' : undefined}
        onClick={onClick}
        className={cn(
          'flex h-14 w-14 items-center justify-center rounded-2xl transition-colors',
          active ? 'text-white' : 'text-white/50 hover:text-white'
        )}
      >
        {children}
      </button>
      <span aria-hidden="true" className="pointer-events-none absolute left-full top-1/2 z-50 ml-3 -translate-y-1/2 whitespace-nowrap rounded-md border bg-popover px-2 py-1 text-xs opacity-0 transition-opacity group-hover:opacity-100">
        {label}
      </span>
    </div>
  );
}

const Sidebar: React.FC<SidebarProps> = ({
  onHomeSelect,
  handleSettingsToggle,
  handleSkinToggle,
  settingsOpen = false,
  isHome = false,
  skinOpen = false,
  currentUser,
}) => {
  const { t } = useTranslation('common');

  return (
    <nav className="fixed left-0 top-0 z-40 flex h-full w-20 flex-col items-center gap-3 border-r bg-background py-3">
      <Item label={t('sidebar.home')} active={isHome} onClick={onHomeSelect}>
        <House aria-hidden="true" className="h-8 w-8" />
      </Item>
      <div className="flex-1" />
      <Item label={t('sidebar.changeSkin')} active={skinOpen} onClick={handleSkinToggle}>
        <Avatar uuid={currentUser.uuid} username={currentUser.username} size={64} overlay className={cn('h-12 w-12 rounded-xl', skinOpen && 'ring-2 ring-white')} />
      </Item>
      <Item label={t('sidebar.settings')} active={settingsOpen} onClick={handleSettingsToggle}>
        <Settings aria-hidden="true" className="h-10 w-10" />
      </Item>
    </nav>
  );
};

export default Sidebar;
