import React, { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, CircleCheck, Download, ExternalLink, FolderOpen, Gamepad2, RefreshCw, RotateCw, SlidersHorizontal, Wrench, X } from 'lucide-react';
import { openUrl } from '@tauri-apps/plugin-opener';
import { listenScoped } from '@/utils/listenScoped';
import { invoke } from '@tauri-apps/api/core';
import { platform } from '@tauri-apps/plugin-os';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/Switch';
import { Spinner } from '@/components/ui/Spinner';
import { cn } from '@/lib/utils';
import LanguageFlag from '@/components/LanguageFlag';
import { SUPPORTED_LANGUAGES, changeLanguage, type LanguagePreference } from '@/i18n';
import { UpdaterService } from '@/services/updater';
import type { UpdateState, UpdateProgress } from '@/types/updater';
import { logger } from '@/utils/logger';
import { Modal } from '@/components/ui/Modal';
import { setAnimatedBackgrounds, useAnimatedBackgrounds } from '@/hooks/useAnimatedBackgrounds';

type SectionId = 'general' | 'game' | 'updates';
type Preferences = { join_server: boolean; minimize_on_play: boolean; fullscreen: boolean };
type Versions = { launcher: string; pack: string | null; minecraft: string | null; fabric: string | null; java: number | null };

const RELEASES_URL = 'https://github.com/ValthorneMC/ValthorneClient/releases';
const FOLDERS = ['screenshots', 'resourcepacks', 'shaderpacks', 'crash-reports'] as const;

interface SettingsViewProps {
  addToast?: (message: string, type?: 'success' | 'error' | 'info', duration?: number) => void;
  scrollToUpdates?: boolean;
}

const field = 'w-full rounded-lg border border-input bg-black px-3 h-9 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none';

const choice = (selected: boolean, extra: string) =>
  cn('rounded-lg border text-sm transition-colors', selected ? 'border-primary bg-secondary' : 'border-input hover:bg-secondary', extra);

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="font-heading text-base font-bold">{title}</h2>
      {hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
      <div className="mt-3 divide-y rounded-xl border bg-card">{children}</div>
    </section>
  );
}

function Row({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6 px-4 py-3">
      <div>
        <p className="text-sm">{label}</p>
        <p className="mt-1 text-xs text-muted-foreground">{hint}</p>
      </div>
      {children}
    </div>
  );
}

const SettingsView: React.FC<SettingsViewProps> = ({ addToast, scrollToUpdates = false }) => {
  // Mirrors default_gc() in src-tauri/src/models.rs
  const recommendedGc = platform() === 'macos' ? 'ZGC' : 'G1';
  const { t, i18n } = useTranslation('settings');
  const { t: tCommon } = useTranslation('common');
  const { t: tUpdater } = useTranslation('updater');
  const animatedBackgrounds = useAnimatedBackgrounds();
  const language = i18n.resolvedLanguage;
  const [preferences, setPreferences] = useState<Preferences>({ join_server: false, minimize_on_play: false, fullscreen: false });
  const [versions, setVersions] = useState<Versions | null>(null);
  const [recommendedRam, setRecommendedRam] = useState<number | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [repair, setRepair] = useState<{ percentage: number } | null>(null);
  const [section, setSection] = useState<SectionId>(scrollToUpdates ? 'updates' : 'general');
  const [maxRam, setMaxRam] = useState(4.0);
  const [systemRam, setSystemRam] = useState(8);
  // Saved minimum and latest maximum, read on release
  const ramRef = React.useRef<[number, number]>([2, 4]);
  
  // JVM Advanced Settings
  const [jvmArgs, setJvmArgs] = useState('');
  const [garbageCollector, setGarbageCollector] = useState('G1');
  
  // Window Settings
  const [windowWidth, setWindowWidth] = useState(1280);
  const [windowHeight, setWindowHeight] = useState(720);

  // Update Settings
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);
  const [isCheckingUpdates, setIsCheckingUpdates] = useState(false);
  const [isDownloadingUpdate, setIsDownloadingUpdate] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<UpdateProgress | null>(null);

  // Discord RPC state
  const [discordRpcEnabled, setDiscordRpcEnabled] = useState(false);

  const handleLanguageChange = async (preference: LanguagePreference) => {
    try {
      await changeLanguage(preference);
    } catch (error) {
      void logger.error('Error saving language preference', error, 'SettingsView');
    }
  };

  useEffect(() => {
    void invoke<Preferences>('load_preferences')
      .then(saved => { if (saved) setPreferences(saved); })
      .catch(error => void logger.error('Error loading preferences', error, 'SettingsView'));
    void invoke<Versions>('installed_versions')
      .then(setVersions)
      .catch(error => void logger.error('Error reading versions', error, 'SettingsView'));
    void invoke<number | null>('get_recommended_ram')
      .then(setRecommendedRam)
      .catch(() => setRecommendedRam(null));
  }, []);

  const setPreference = async (change: Partial<Preferences>) => {
    const next = { ...preferences, ...change };
    setPreferences(next);
    try {
      await invoke('save_preferences', { preferences: next });
    } catch (error) {
      setPreferences(preferences);
      void logger.error('Error saving preferences', error, 'SettingsView');
    }
  };

  const openInstanceFolder = (folder: string) => invoke('open_instance_folder', { folder })
    .catch(error => void logger.error(`Could not open ${folder}`, error, 'SettingsView'));

  const handleRepair = async () => {
    setRepair({ percentage: 0 });
    const unlisten = listenScoped<{ percentage: number }>('asset-download-progress', event => setRepair({ percentage: event.payload.percentage }));
    try {
      const damaged = await invoke<number>('repair_instance');
      addToast?.(damaged > 0 ? t('repair.fixed', { count: damaged }) : t('repair.clean'), 'success', 5000);
    } catch (error) {
      void logger.error('Repair failed', error, 'SettingsView');
      const reason = ({ GAME_RUNNING: 'gameRunning', BUSY: 'busy', OFFLINE: 'offline' } as const)[String(error) as 'BUSY'] ?? 'failed';
      addToast?.(t(`repair.${reason}`), 'error', 5000);
    } finally {
      unlisten();
      setRepair(null);
    }
  };

  useEffect(() => {
    if (scrollToUpdates) setSection('updates');
  }, [scrollToUpdates]);

  // Get system RAM and load saved configuration
  useEffect(() => {
    const initializeConfig = async () => {
      try {
        // Get system RAM
        const ram = await invoke<number>('get_system_ram');
        setSystemRam(ram);
        
        // Load saved RAM configuration
        const [savedMinRam, savedMaxRam] = await invoke<[number, number]>('load_ram_config');
        
        // Validate saved values against system limits
        const maxRamLimit = Math.max(2, Math.floor(ram * 0.75));
        
        // Set values, ensuring they're within valid ranges
        const validMinRam = Math.max(0.5, Math.min(savedMinRam, maxRamLimit));
        const validMaxRam = Math.max(validMinRam, Math.min(savedMaxRam, maxRamLimit));
        
        setMaxRam(validMaxRam);
        ramRef.current = [validMinRam, validMaxRam];
        
        // Load advanced configuration
        const [savedJvmArgs, savedGc, savedWidth, savedHeight] = 
          await invoke<[string, string, number, number]>('load_advanced_config');
        
        setJvmArgs(savedJvmArgs);
        setGarbageCollector(savedGc);
        setWindowWidth(savedWidth);
        setWindowHeight(savedHeight);
        
      } catch (error) {
        void logger.error('Error initializing config', error, 'SettingsView');
        // Use defaults if loading fails
        setMaxRam(4.0);
        setJvmArgs('');
        setGarbageCollector('G1');
        setWindowWidth(1280);
        setWindowHeight(720);
      }
    };
    
    initializeConfig();
  }, []);

  // Initialize update state and event listeners
  useEffect(() => {
    const initializeUpdates = async () => {
      try {
        // Load current update state
        const state = await UpdaterService.getUpdateState();
        setUpdateState(state);

        // Set up progress callback
        UpdaterService.setProgressCallback((progress) => {
          setDownloadProgress(progress);
          // Compare progress, never the translated status text
          if (progress.percentage >= 100) {
            setIsDownloadingUpdate(false);
            // Refresh update state
            UpdaterService.getUpdateState().then(setUpdateState);
          }
        });

        // Start listening to update events
        await UpdaterService.startListeningToEvents();
      } catch (error) {
        void logger.error('Error initializing updates', error, 'SettingsView');
      }
    };

    initializeUpdates();
    initializeDiscordRpc();
  }, []);

  // Initialize Discord RPC state
  const initializeDiscordRpc = async () => {
    try {
      const config = await invoke<{ enabled: boolean }>('load_discord_rpc_config');
      setDiscordRpcEnabled(config.enabled);
    } catch (error) {
      void logger.error('Error loading Discord RPC config', error, 'SettingsView');
      setDiscordRpcEnabled(false);
    }
  };


  // Save configuration when values change
  const saveConfig = async (newMinRam: number, newMaxRam: number) => {
    try {
      await invoke('save_ram_config', { 
        minRam: newMinRam, 
        maxRam: newMaxRam 
      });
    } catch (error) {
      void logger.error('Error saving RAM config', error, 'SettingsView');
    }
  };

  // Save advanced settings; pass what just changed, state is not updated yet
  const saveAdvancedConfig = async (changed: { garbageCollector?: string; windowWidth?: number; windowHeight?: number } = {}) => {
    try {
      await invoke('save_advanced_config', {
        jvmArgs,
        garbageCollector,
        windowWidth,
        windowHeight,
        ...changed
      });
    } catch (error) {
      void logger.error('Error saving advanced config', error, 'SettingsView');
    }
  };

  const handleCheckForUpdates = async () => {
    setIsCheckingUpdates(true);
    try {
      await UpdaterService.checkForUpdates();
      const newState = await UpdaterService.getUpdateState();
      setUpdateState(newState);
    } catch (error) {
      void logger.error('Error checking for updates', error, 'SettingsView');
      if (addToast) {
        addToast(tUpdater('checkFailed'), 'error');
      }
    } finally {
      setIsCheckingUpdates(false);
    }
  };

  const handleDownloadUpdate = async () => {
    setIsDownloadingUpdate(true);
    setDownloadProgress(null);
    try {
      const result = await UpdaterService.downloadUpdateSilent(true);
      if (result.success) {
        const newState = await UpdaterService.getUpdateState();
        setUpdateState(newState);
      } else {
        if (addToast) {
          addToast(tUpdater('downloadFailed'), 'error');
        }
      }
    } catch (error) {
      void logger.error('Error downloading update', error, 'SettingsView');
      if (addToast) {
        addToast(tUpdater('downloadFailed'), 'error');
      }
    } finally {
      setIsDownloadingUpdate(false);
    }
  };

  const [installConfirmOpen, setInstallConfirmOpen] = useState(false);

  const handleInstallUpdate = async () => {
    if (!updateState?.download_ready) return;
    setInstallConfirmOpen(true);
  };

  const handleConfirmInstall = async () => {
    setInstallConfirmOpen(false);
    
      try {
        const result = await UpdaterService.installUpdate();
        if (result.success) {
          if (addToast) {
            addToast(tUpdater('installed'), 'success');
          }
        } else {
          if (addToast) {
            addToast(tUpdater('installFailed'), 'error');
          }
        }
      } catch (error) {
        void logger.error('Error installing update', error, 'SettingsView');
        if (addToast) {
          addToast(tUpdater('installFailed'), 'error');
        }
      }
  };

  const ramLimit = Math.max(2, Math.floor(systemRam * 0.75));
  const roundRam = (value: number) => Math.min(ramLimit, Math.max(0.5, Math.round(value * 2) / 2));

  // While dragging the thumb follows the pointer freely.
  const dragRam = (value: number) => {
    ramRef.current = [ramRef.current[0], value];
    setMaxRam(value);
  };

  // On release, snap to half gigabytes and save. The minimum only moves if the maximum drops below it.
  const commitRam = () => {
    const max = roundRam(ramRef.current[1]);
    const min = Math.min(ramRef.current[0], max);
    ramRef.current = [min, max];
    setMaxRam(max);
    void saveConfig(min, max);
  };

  const shownRam = roundRam(maxRam);
  const sections = [
    { id: 'general' as const, icon: SlidersHorizontal },
    { id: 'game' as const, icon: Gamepad2 },
    { id: 'updates' as const, icon: Download },
  ];

  // Number fields keep what is typed and clamp it on leaving.
  const sizeField = (label: string, value: number, set: (v: number) => void, key: 'windowWidth' | 'windowHeight', min: number, max: number) => (
    <label className="flex flex-1 flex-col gap-1.5 text-xs text-muted-foreground">
      {label}
      <input
        type="number"
        className={field}
        min={min}
        max={max}
        value={value || ''}
        onChange={(e) => set(parseInt(e.target.value) || 0)}
        onBlur={() => {
          const next = Math.min(max, Math.max(min, value || min));
          set(next);
          void saveAdvancedConfig({ [key]: next });
        }}
      />
    </label>
  );

  const toggleDiscord = async (newEnabled: boolean) => {
    try {
      if (newEnabled) {
        await invoke<string>('initialize_discord_rpc');
      } else {
        await invoke('shutdown_discord_rpc');
      }
      setDiscordRpcEnabled(newEnabled);
      await invoke('save_discord_rpc_config', { enabled: newEnabled });
    } catch (error) {
      void logger.error('Error toggling Discord RPC', error, 'SettingsView');
      addToast?.(t('discord.toastFailed'), 'error');
    }
  };

  const openFolder = async (command: 'open_frontend_log_folder' | 'open_backend_log_folder') => {
    try {
      await invoke(command);
    } catch (error) {
      void logger.error(`Failed to run ${command}`, error, 'SettingsView');
    }
  };

  const updateStatus = updateState?.download_ready
    ? t('updates.readyToInstall')
    : updateState?.available_version
      ? t('updates.newVersionAvailable', { version: updateState.available_version })
      : t('updates.upToDate');

  return (
    <div className="flex h-full animate-fade-in">
      <aside className="flex w-64 shrink-0 flex-col gap-1 border-r border-white/10 px-4 pt-6">
        <h1 className="font-heading mb-6 px-3 text-4xl font-extrabold">{t('title')}</h1>
        {sections.map(({ id, icon: Icon }) => (
          <button
            key={id}
            type="button"
            aria-current={section === id ? 'page' : undefined}
            onClick={() => setSection(id)}
            className={cn('flex items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-semibold transition-colors', section === id ? 'bg-[#161616] text-white' : 'text-muted-foreground hover:text-white')}
          >
            <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />
            {t(`sections.${id}`)}
            {id === 'updates' && (updateState?.available_version || updateState?.download_ready) && <span className="ml-auto h-2 w-2 rounded-full bg-primary" />}
          </button>
        ))}
      </aside>

      <div className="min-w-0 flex-1 overflow-y-auto">
        <div key={section} className="mx-auto flex max-w-2xl flex-col gap-8 px-8 pb-12 pt-24 animate-fade-in">
          {section === 'general' && (
            <>
                <Section title={t('language.title')}>
                  <div className="flex flex-wrap gap-2 p-3">
                    {SUPPORTED_LANGUAGES.map((option) => (
                      <button
                        key={option.code}
                        type="button"
                        aria-pressed={language === option.code}
                        onClick={() => void handleLanguageChange(option.code as LanguagePreference)}
                        className={choice(language === option.code, 'flex items-center gap-2 px-3 py-2')}
                      >
                        <LanguageFlag language={option.code as LanguagePreference} title={option.label} className="h-auto w-4 shrink-0 rounded-[2px]" />
                        {option.label}
                      </button>
                    ))}
                  </div>
                </Section>

                <Section title={t('performance.title')}>
                  <Row label={t('performance.animatedBackgrounds')} hint={t('performance.backgroundHint')}>
                    <Switch label={t('performance.animatedBackgrounds')} checked={animatedBackgrounds} onChange={setAnimatedBackgrounds} />
                  </Row>
                </Section>

                <Section title="Discord">
                  <Row label={t('discord.enable')} hint={t('discord.hint')}>
                    <Switch label={t('discord.enable')} checked={discordRpcEnabled} onChange={(value) => void toggleDiscord(value)} />
                  </Row>
                </Section>

                <Section title={t('logs.title')}>
                  <div className="grid grid-cols-2 gap-2 p-3">
                    <Button variant="outline" onClick={() => void openFolder('open_frontend_log_folder')}>
                      <FolderOpen aria-hidden="true" className="h-4 w-4" />
                      {t('logs.openFrontendFolder')}
                    </Button>
                    <Button variant="outline" onClick={() => void openFolder('open_backend_log_folder')}>
                      <FolderOpen aria-hidden="true" className="h-4 w-4" />
                      {t('logs.openBackendFolder')}
                    </Button>
                  </div>
                </Section>
            </>
          )}
          {section === 'game' && (
            <>
                <Section title={t('launch.title')}>
                  <Row label={t('launch.joinServer')} hint={t('launch.joinServerHint')}>
                    <Switch label={t('launch.joinServer')} checked={preferences.join_server} onChange={(value) => void setPreference({ join_server: value })} />
                  </Row>
                  <Row label={t('launch.minimize')} hint={t('launch.minimizeHint')}>
                    <Switch label={t('launch.minimize')} checked={preferences.minimize_on_play} onChange={(value) => void setPreference({ minimize_on_play: value })} />
                  </Row>
                </Section>

                <Section title={t('window.title')}>
                  <div className="flex items-center justify-between gap-6 px-4 py-3">
                    <p className="text-sm">{t('window.fullscreen')}</p>
                    <Switch label={t('window.fullscreen')} checked={preferences.fullscreen} onChange={(value) => void setPreference({ fullscreen: value })} />
                  </div>
                  <div className={cn('flex gap-3 px-4 py-3 transition-opacity', preferences.fullscreen && 'pointer-events-none opacity-40')} inert={preferences.fullscreen}>
                    {sizeField(t('window.width'), windowWidth, setWindowWidth, 'windowWidth', 800, 7680)}
                    {sizeField(t('window.height'), windowHeight, setWindowHeight, 'windowHeight', 600, 4320)}
                  </div>
                </Section>

                <Section title={t('java.title')}>
                  <div className="px-4 py-3">
                    <div className="flex items-center justify-between text-sm">
                      <span>{t('java.ram')}</span>
                      <span className="tabular-nums text-muted-foreground">{shownRam.toFixed(shownRam % 1 === 0 ? 0 : 1)} {t('java.gigabytes')}</span>
                    </div>
                    <input
                      type="range"
                      aria-label={t('java.ram')}
                      aria-valuetext={`${shownRam} ${t('java.gigabytes')}`}
                      className="range mt-2"
                      style={{ '--fill': `${((maxRam - 0.5) / (ramLimit - 0.5)) * 100}%` } as React.CSSProperties}
                      min={0.5}
                      max={ramLimit}
                      step={0.01}
                      value={maxRam}
                      onChange={(e) => dragRam(parseFloat(e.target.value))}
                      onPointerUp={commitRam}
                      onBlur={commitRam}
                      onKeyDown={(e) => {
                        const direction = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
                        if (!direction) return;
                        e.preventDefault();
                        dragRam(roundRam(maxRam + direction * 0.5));
                        commitRam();
                      }}
                    />
                    {recommendedRam !== null && (
                      // Lined up with the thumb's centre, which never reaches the very ends of the track
                      <div className="relative mt-1 h-7 text-xs text-muted-foreground">
                        <button
                          type="button"
                          onClick={() => { dragRam(recommendedRam); commitRam(); }}
                          className="absolute flex -translate-x-1/2 flex-col items-center gap-0.5 whitespace-nowrap transition-colors hover:text-white"
                          style={{ left: `calc(${((recommendedRam - 0.5) / (ramLimit - 0.5)) * 100}% + ${8 - ((recommendedRam - 0.5) / (ramLimit - 0.5)) * 16}px)` }}
                        >
                          <span aria-hidden="true" className="h-1.5 w-px bg-current" />
                          {t('java.recommended', { value: recommendedRam })}
                        </button>
                      </div>
                    )}
                  </div>
                  <div>
                    <button
                      type="button"
                      aria-expanded={advancedOpen}
                      onClick={() => setAdvancedOpen(!advancedOpen)}
                      className="flex w-full items-center justify-between px-4 py-3 text-sm text-muted-foreground transition-colors hover:text-white"
                    >
                      {t('jvm.advanced')}
                      <ChevronDown aria-hidden="true" className={cn('h-4 w-4 transition-transform', advancedOpen && 'rotate-180')} />
                    </button>
                    <div className={cn('grid transition-[grid-template-rows] duration-200', advancedOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]')}>
                      <div className="min-h-0 overflow-hidden" inert={!advancedOpen}>
                        <div className="px-4 pb-3">
                          <p className="text-sm">{t('jvm.garbageCollector')}</p>
                          <div className="mt-2 grid grid-cols-2 gap-2">
                            {['G1', 'ZGC'].map((gc) => (
                              <button
                                key={gc}
                                type="button"
                                aria-pressed={garbageCollector === gc}
                                onClick={() => {
                                  setGarbageCollector(gc);
                                  void saveAdvancedConfig({ garbageCollector: gc });
                                }}
                                className={choice(garbageCollector === gc, 'px-3 py-2 text-left')}
                              >
                                <span className="block font-semibold">{gc}</span>
                                <span className="block text-xs text-muted-foreground">
                                  {gc === recommendedGc ? t('jvm.gcRecommended') : t(gc === 'G1' ? 'jvm.gcBalanced' : 'jvm.gcLowLatency')}
                                </span>
                              </button>
                            ))}
                          </div>
                          <label className="mt-4 block">
                            <span className="text-sm">{t('jvm.extraArgs')}</span>
                            <textarea
                              value={jvmArgs}
                              onChange={(e) => setJvmArgs(e.target.value)}
                              onBlur={() => void saveAdvancedConfig()}
                              placeholder="-XX:+UseStringDeduplication"
                              className={cn(field, 'mt-2 h-20 resize-none py-2 font-mono text-xs')}
                            />
                          </label>
                        </div>
                      </div>
                    </div>
                  </div>
                </Section>

                <Section title={t('files.title')}>
                  <div className="grid grid-cols-2 gap-2 p-3">
                    {FOLDERS.map((folder) => (
                      <Button key={folder} variant="outline" onClick={() => void openInstanceFolder(folder)}>
                        <FolderOpen aria-hidden="true" className="h-4 w-4" />
                        {t(`files.${folder}`)}
                      </Button>
                    ))}
                  </div>
                  <Row label={t('repair.title')} hint={t('repair.hint')}>
                    <Button variant="outline" onClick={() => void handleRepair()} disabled={repair !== null} className="shrink-0 tabular-nums">
                      {repair ? <Spinner /> : <Wrench aria-hidden="true" className="h-4 w-4" />}
                      {repair ? `${Math.round(repair.percentage)}%` : t('repair.action')}
                    </Button>
                  </Row>
                </Section>
            </>
          )}
          {section === 'updates' && (
            <>
                  <Section title={t('updates.title')}>
                    <div className="flex flex-wrap items-center gap-3 px-4 py-3">
                      {updateState?.available_version || updateState?.download_ready
                        ? <Download aria-hidden="true" className="h-4 w-4 text-primary" />
                        : <CircleCheck aria-hidden="true" className="h-4 w-4 text-muted-foreground" />}
                      <span className="min-w-0 flex-1 text-sm">{updateStatus}</span>
                      {updateState?.download_ready ? (
                        <Button variant="primary" onClick={handleInstallUpdate}>
                          <RotateCw aria-hidden="true" className="h-4 w-4" />
                          {t('updates.install')}
                        </Button>
                      ) : updateState?.available_version ? (
                        <Button variant="primary" onClick={handleDownloadUpdate} disabled={isDownloadingUpdate}>
                          {isDownloadingUpdate ? <Spinner /> : <Download aria-hidden="true" className="h-4 w-4" />}
                          {isDownloadingUpdate ? t('updates.downloading') : t('updates.download')}
                        </Button>
                      ) : (
                        <Button variant="outline" onClick={handleCheckForUpdates} disabled={isCheckingUpdates}>
                          {isCheckingUpdates ? <Spinner /> : <RefreshCw aria-hidden="true" className="h-4 w-4" />}
                          {isCheckingUpdates ? t('updates.checking') : t('updates.check')}
                        </Button>
                      )}
                    </div>
                    {downloadProgress && downloadProgress.percentage < 100 && (
                      <div className="px-4 py-3">
                        <div className="flex justify-between text-xs text-muted-foreground">
                          <span>{downloadProgress.status}</span>
                          <span className="tabular-nums">{Math.round(downloadProgress.percentage)}%</span>
                        </div>
                        <div className="mt-2 h-1 overflow-hidden rounded-full bg-[#262626]">
                          <div className="h-full bg-primary transition-[width] duration-300" style={{ width: `${downloadProgress.percentage}%` }} />
                        </div>
                      </div>
                    )}
                  </Section>

                  {versions && (
                    <Section title={t('versions.title')}>
                      <dl className="divide-y text-sm">
                        {([
                          ['launcher', versions.launcher],
                          ['pack', versions.pack],
                          ['minecraft', versions.minecraft],
                          ['fabric', versions.fabric],
                          ['java', versions.java],
                        ] as const).filter(([, value]) => value != null).map(([name, value]) => (
                          <div key={name} className="flex justify-between px-4 py-2.5">
                            <dt className="text-muted-foreground">{t(`versions.${name}`)}</dt>
                            <dd className="select-text tabular-nums">{value}</dd>
                          </div>
                        ))}
                      </dl>
                    </Section>
                  )}

                  <button
                    type="button"
                    onClick={() => void openUrl(RELEASES_URL).catch(error => void logger.error('Could not open the releases page', error, 'SettingsView'))}
                    className="-mt-4 flex items-center gap-1.5 self-start text-xs text-muted-foreground transition-colors hover:text-white"
                  >
                    {t('versions.releaseNotes')}
                    <ExternalLink aria-hidden="true" className="h-3 w-3" />
                  </button>
            </>
          )}
        </div>
      </div>

      {/* Confirmation dialog for installing the update */}
      <Modal
        open={installConfirmOpen}
        onClose={() => setInstallConfirmOpen(false)}
        icon={<Download />}
        title={t('updates.confirmTitle')}
        description={t('updates.confirmBody')}
        actions={[
          {
            label: t('updates.confirmInstall'),
            icon: <RotateCw className="h-4 w-4" />,
            variant: 'primary',
            onClick: handleConfirmInstall,
          },
          {
            label: tCommon('cancel'),
            icon: <X className="h-4 w-4" />,
            variant: 'secondary',
            onClick: () => setInstallConfirmOpen(false),
          },
        ]}
      />
    </div>
  );
};

export default SettingsView;
