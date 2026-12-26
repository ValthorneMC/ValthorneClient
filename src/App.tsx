import { useState, useEffect, useRef } from "react";
import type { ComponentProps, Dispatch, SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import { Download, RotateCw, TriangleAlert, X } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { listenScoped } from "@/utils/listenScoped";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { register } from "@tauri-apps/plugin-global-shortcut";
import { Button } from "@/components/ui/button";
import Loader from "@/components/Loader";
import { Toaster } from "@/components/ui/Toaster";
import CrashDialog from "@/components/CrashDialog";
import { usePresence } from "@/hooks/usePresence";
import { toastStore } from "@/utils/toast";
import { addAppToast } from "@/utils/appToast";
import Sidebar from "@/components/Sidebar";
import UserProfile from "@/components/UserProfile";
import { deferredView } from "@/components/DeferredView";

import { sendNotificationSafe, initializeNotificationPermissions } from "@/utils/notifications";
import { showIndeterminateProgressBar, hideProgressBar } from "@/utils/progressBar";
import { prepareAndLaunch } from "@/services/preparedLaunch";
import { UpdaterService } from "@/services/updater";
import { SessionService } from "@/services/sessions";
import valthorneLogoFullText from "@/assets/logo_full_text.svg";
import microsoftIcon from "@/assets/icons/microsoft.svg";
import { logger } from "@/utils/logger";
import { i18n, translateBackendError } from "@/i18n";

const SettingsView = deferredView(() => import('@/components/SettingsView'));
const InstanceView = deferredView(() => import('@/components/InstanceView'), 'instance');
const SkinManager = deferredView<ComponentProps<typeof import('@/components/skin/SkinManager').SkinManager>>(() => import('@/components/skin/SkinManager').then(module => ({ default: module.SkinManager })), 'skins');

// Function to update Discord presence
const updateDiscordPresence = async (state: string, details: string) => {
  try {
    // First check whether Discord RPC is enabled
    const config = await invoke<{ enabled: boolean }>('load_discord_rpc_config');
    if (!config.enabled) return;

    // Check whether it's initialized
    const isEnabled = await invoke<boolean>('is_discord_rpc_enabled');
    if (!isEnabled) return;

    await invoke('update_discord_presence', {
      state,
      details: details || '',
      buttonLabel: i18n.t('discordPresence.joinButton', { ns: 'common' }),
    });
  } catch (error) {
    // Silence Discord RPC errors so as not to bother the user
    void logger.debug('Discord RPC update failed (may not be enabled)', 'updateDiscordPresence');
  }
};
type AssetDownloadProgress = {
  current: number;
  total: number;
  percentage: number;
  current_file: string;
  status: string;
};


const checkJavaInstalled = async (javaVersion: string): Promise<boolean> => {
  try {
    const result = await invoke<string>('check_java_version', { version: javaVersion });
    return result === 'installed';
  } catch (error) {
    void logger.error('Error checking Java version', error, 'checkJavaInstalled');
    return false;
  }
};


const ensureJavaInstalled = async (
  minecraftVersion: string,
  setJavaProgress?: (progress: number) => void,
  launchId?: number
): Promise<string> => {
  const javaVersion = await invoke<string>('get_required_java_version_command', {
    minecraftVersion,
  });

  const isInstalled = await checkJavaInstalled(javaVersion);
  if (isInstalled) {
    return javaVersion;
  }

  let unlistenProgress: (() => void) | undefined;
  let unlistenCompleted: (() => void) | undefined;
  const cleanupListeners = () => {
    const progress = unlistenProgress, completed = unlistenCompleted;
    unlistenProgress = unlistenCompleted = undefined;
    progress?.(); completed?.();
  };
  try {
    // Show indeterminate progress indicator when starting the download
    void showIndeterminateProgressBar();

    // Listen for Java progress events
    unlistenProgress = await listen('java-download-progress', (e: any) => {
      const data = e.payload as { percentage: number; status: string };
      if (setJavaProgress) {
        setJavaProgress(data.percentage);
      }
    });
    
    unlistenCompleted = await listen('java-download-completed', async (e: any) => {
      try {
        await hideProgressBar();
        // Show notification
        await sendNotificationSafe({
          title: i18n.t('javaInstalled.title', { ns: 'notifications' }),
          body: i18n.t('javaInstalled.body', { ns: 'notifications', version: e.payload.version || '' }),
        });
      } catch {}
      cleanupListeners();
    });
    
    await invoke<string>('download_java', { version: javaVersion, launchId });
    return javaVersion;
  } catch (error) {
    if (error !== 'LAUNCH_CANCELLED') void logger.error('Error downloading Java', error, 'ensureJavaInstalled');
    await hideProgressBar();
    throw error;
  } finally {
    cleanupListeners();
  }
};

const launchInstance = async (
  instance: any,
  currentAccount: Account | null,
  addToast: (message: string, type?: 'success' | 'error' | 'info', duration?: number) => void,
  signal: AbortSignal,
  launchId: number,
  setIsDownloadingAssets?: (downloading: boolean) => void,
  setDownloadProgress?: Dispatch<SetStateAction<AssetDownloadProgress | null>>,
  onAuthError?: () => void
): Promise<boolean> => {
  let javaVersion = '';

  try {
    javaVersion = await ensureJavaInstalled(instance.minecraft_version, percentage =>
      setDownloadProgress?.({ current: percentage, total: 100, percentage, current_file: '', status: 'Downloading' }),
      launchId
    );
    setDownloadProgress?.(null);
    if (signal.aborted) return false;

    const javaPath = await invoke<string>('get_java_path', { version: javaVersion });

    await invoke<string>('create_instance_directory', {
      instanceId: instance.id,
      javaVersion: javaVersion
    });

    let accessToken = currentAccount?.user.access_token || '';
    if (currentAccount?.user.username) {
      try {
        const sessionResponse = await invoke<EnsureSessionResponse>('ensure_valid_session', {
          username: currentAccount.user.username
        });
        
        if (sessionResponse.status === 'Ok' && sessionResponse.data?.session) {
          accessToken = sessionResponse.data.session.access_token;
          if (sessionResponse.data.refreshed) {
            addToast(i18n.t('sessionRenewed', { ns: 'auth' }), 'info', 2000);
          }
        } else if (sessionResponse.status === 'Err') {
          addToast(i18n.t('sessionExpired', { ns: 'auth' }), 'error');
          if (onAuthError) {
            onAuthError();
          }
          return false;
        }
      } catch (error) {
        void logger.error('Error validating session', error, 'launchInstance');
      }
    }

    const [minRam, maxRam] = await invoke<[number, number]>('load_ram_config');
    if (signal.aborted) return false;

    setIsDownloadingAssets?.(true);
    setDownloadProgress?.(null);
    void showIndeterminateProgressBar();
    await prepareAndLaunch({
      instanceId: instance.id,
      javaPath: javaPath,
      minecraftVersion: instance.minecraft_version,
      accessToken: accessToken,
      minRamGb: minRam,
      maxRamGb: maxRam,
      launchId
    }, payload => setDownloadProgress?.(payload), () => {
      setDownloadProgress?.({ current: 100, total: 100, percentage: 100, current_file: '', status: 'Completed' });
      void sendNotificationSafe({
        title: i18n.t('instanceReady.title', { ns: 'notifications' }),
        body: i18n.t('instanceReady.body', { ns: 'notifications', name: instance.name }),
      }).catch(() => {});
    });

    if (setIsDownloadingAssets) setIsDownloadingAssets(false);
    if (setDownloadProgress) setDownloadProgress(null);
    void logger.info(`Instance launched successfully: ${instance.name}`, 'launchInstance');
    return true;
  } catch (error) {
    // Cancelling is not a failure; the button going back to Play says it all
    const cancelled = signal.aborted;
    if (!cancelled) void logger.error('Error launching instance', error, 'launchInstance');

    if (setIsDownloadingAssets) {
      setIsDownloadingAssets(false);
    }
    if (setDownloadProgress) {
      setDownloadProgress(null);
    }

    if (cancelled) return false;

    if (error && typeof error === 'string') {
      try {
        const errorData = JSON.parse(error);
        if (errorData.status === 'Err' && ['NO_SESSION', 'NO_REFRESH', 'REFRESH_FAILED', 'PROFILE_401'].includes(errorData.code)) {
          addToast(i18n.t('sessionExpired', { ns: 'auth' }), 'error');
          if (onAuthError) {
            onAuthError();
          }
          return false;
        }
      } catch {
      }
    }

    addToast(i18n.t('launchFailed', { ns: 'instance', name: instance.name }), 'error');
    throw error;
  } finally {
    await hideProgressBar().catch(() => {});
    setIsDownloadingAssets?.(false);
  }
};


if (typeof window !== 'undefined') {
  document.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    return false;
  });

  document.addEventListener('keydown', (e) => {

    if (
      e.key === 'F12' ||
      (e.ctrlKey && e.shiftKey && e.key === 'I') ||
      (e.ctrlKey && e.key === 'U') ||
      (e.key === 'F5' && e.ctrlKey) 
    ) {
      e.preventDefault();
      return false;
    }
  });
}

interface AuthSession {
  access_token: string;
  username: string;
  uuid: string;
  user_type: string;
  expires_at?: number;
  refresh_token?: string;
}

interface EnsureSessionResponse {
  status: 'Ok' | 'Err';
  data?: {
    session?: {
      id: string;
      username: string;
      access_token: string;
      refresh_token: string | null;
      expires_at: number;
      created_at: number;
      updated_at: number;
    };
    refreshed?: boolean;
    code?: string;
    message?: string;
  };
}

interface Account {
  id: string;
  user: AuthSession;
  isActive: boolean;
}


interface DistributionManifest {
  distribution: {
    name: string;
    version: string;
    description: string;
    base_url: string;
    last_updated: string;
  };
  instances: Array<{
    id: string;
    name: string;
    description: string;
    version: string;
    minecraft_version: string;
    icon?: string;
    background?: string;
    background_video?: string;
    last_updated?: string;
    instance_url: string;
    mod_loader?: {
      type: string;
      version: string;
    };
  }>;
}


function App() {
  const { t } = useTranslation(['common', 'auth', 'instance', 'updater', 'notifications']);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const devToolsOpenRef = useRef(false);
  const [currentAccount, setCurrentAccount] = useState<Account | null>(null);
  const [distribution, setDistribution] = useState<DistributionManifest | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [showLoader, setShowLoader] = useState(false);
  const [loaderText, setLoaderText] = useState(() => i18n.t('signingIn', { ns: 'auth' }));
  const [isTransitioning, setIsTransitioning] = useState(false);
  const [isLoginVisible, setIsLoginVisible] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [scrollToUpdates, setScrollToUpdates] = useState(false);
  const [distributionLoaded, setDistributionLoaded] = useState(false);
  const [skinViewOpen, setSkinViewOpen] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<AssetDownloadProgress | null>(null);
  const [isDownloadingAssets, setIsDownloadingAssets] = useState(false);
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
  const [updateDialogState, setUpdateDialogState] = useState<{ isDownloadReady: boolean; hasUpdateAvailable: boolean; version: string | null } | null>(null);
  const loaderOverlay = usePresence(showLoader);
  const initialized = useRef(false);

  const [updateDownloadProgress, setUpdateDownloadProgress] = useState<number | null>(null);
  const [updateDownloadVersion, setUpdateDownloadVersion] = useState<string | null>(null);
  const [updateReadyVersion, setUpdateReadyVersion] = useState<string | null>(null);
  const [closeDialogOpen, setCloseDialogOpen] = useState(false);


  // On the play screen the button itself shows the download
  const onPlayScreen = !!currentAccount && !settingsOpen && !skinViewOpen;
  useEffect(() => {
    if (!downloadProgress || onPlayScreen) {
      toastStore.remove('assets');
      return;
    }
    const complete = downloadProgress.status === 'Completed';
    toastStore.show({
      id: 'assets',
      type: complete ? 'success' : 'info',
      title: complete ? t('instance:assetsDownloaded') : t('instance:downloadingAssetsShort'),
      progress: downloadProgress.percentage,
      duration: Infinity,
      onDismiss: () => setDownloadProgress(null),
    });
  }, [downloadProgress, onPlayScreen, t]);

  useEffect(() => {
    // Settings already shows update progress inline
    if (settingsOpen || updateDownloadProgress === null || !updateDownloadVersion) {
      toastStore.remove('update-download');
      return;
    }
    toastStore.show({
      id: 'update-download',
      type: 'info',
      title: t('updater:newUpdateDownloading'),
      description: t('updater:version', { version: updateDownloadVersion }),
      progress: updateDownloadProgress,
      duration: Infinity,
      onDismiss: () => {
        setUpdateDownloadProgress(null);
        setUpdateDownloadVersion(null);
      },
    });
  }, [updateDownloadProgress, updateDownloadVersion, settingsOpen, t]);

  useEffect(() => {
    if (settingsOpen || !updateReadyVersion) {
      toastStore.remove('update-ready');
      return;
    }
    toastStore.show({
      id: 'update-ready',
      type: 'success',
      title: t('updater:newUpdateReady'),
      description: t('updater:version', { version: updateReadyVersion }),
      duration: Infinity,
      action: {
        label: t('updater:dialog.installNow'),
        onClick: () => {
          setScrollToUpdates(true);
          setSettingsOpen(true);
          setSkinViewOpen(false);
          setUpdateReadyVersion(null);
        },
      },
      onDismiss: () => setUpdateReadyVersion(null),
    });
  }, [updateReadyVersion, settingsOpen, t]);

  useEffect(() => {
    void logger.info('Application started', 'APP');
    void initializeNotificationPermissions();
    (async () => {
      try {
        await getCurrentWindow().setTheme('dark');
      } catch {}
    })();

    (async () => {
      try {
        await register('CommandOrControl+Shift+D', async () => {
          try {
            await invoke('toggle_devtools');
            devToolsOpenRef.current = !devToolsOpenRef.current;
          } catch (error) {
          }
        });
      } catch (error) {
      }
    })();

    (async () => {
      try {
        const config = await invoke<{ enabled: boolean }>('load_discord_rpc_config');
        if (config.enabled) {
          await invoke('initialize_discord_rpc');
          await updateDiscordPresence(t('common:discordPresence.inClient'), '');
        }
      } catch (error) {
        void logger.debug('Discord RPC initialization failed', 'App');
      }
    })();
  }, []);
  
  useEffect(() => {
    return listenScoped('close-requested-during-download', () => {
      setCloseDialogOpen(true);
    });
  }, []);
  

  const checkForUpdatesOnStartup = async () => {
    try {
      // Update state for an already-installed version is discarded backend-side,
      // so download_ready here means a genuinely pending update.
      const state = await UpdaterService.getUpdateState();

      if (state.download_ready) {
        try {
          const result = await UpdaterService.installUpdate();
          if (result.success) {
            addToast(t('updater:installedRestart'), 'success');
            return;
          } else {
            void logger.error('Error installing automatic update', result.message, 'checkForUpdatesOnStartup');
            if (state.available_version) {
              setUpdateReadyVersion(state.available_version);
            }
            return;
          }
        } catch (error) {
          void logger.error('Error installing automatic update', error, 'checkForUpdatesOnStartup');
          if (state.available_version) {
            setUpdateReadyVersion(state.available_version);
          }
          return;
        }
      }

      const result = await UpdaterService.checkForUpdates();
      
      if (result.available) {
        const newState = await UpdaterService.getUpdateState();
        if (newState.available_version && !newState.downloaded) {
          setUpdateDownloadVersion(newState.available_version);
          setUpdateDownloadProgress(0);
          
          const downloadResult = await UpdaterService.downloadUpdateSilent(false);
          if (!downloadResult.success) {
            setUpdateDownloadProgress(null);
            setUpdateDownloadVersion(null);
            addToast(t('updater:downloadFailed'), 'error');
            const finalState = await UpdaterService.getUpdateState();
            if (finalState.available_version) {
              setUpdateDialogState({ isDownloadReady: false, hasUpdateAvailable: true, version: finalState.available_version });
              setUpdateDialogOpen(true);
            }
          } else {
            // on macOS, WKWebView can throttle/delay event
            // delivery while the window is unfocused, leaving the toast stuck even
            // though the download already finished
            setUpdateDownloadProgress(null);
            setUpdateDownloadVersion(null);
            const finalState = await UpdaterService.getUpdateState();
            if (finalState.download_ready && finalState.available_version) {
              setUpdateReadyVersion(finalState.available_version);
            }
          }
        }
      }
    } catch (error) {
      void logger.error('Error checking for updates on startup', error, 'checkForUpdatesOnStartup');
    }
  };

  const checkForUpdatesPeriodic = async () => {
    try {
      const shouldCheck = await UpdaterService.shouldCheckForUpdates();
      if (!shouldCheck) {
        console.log('Not time to check for updates');
        return;
      }

      console.log('Checking for updates periodically...');
      const result = await UpdaterService.checkForUpdates();
      if (result.available) {
        const state = await UpdaterService.getUpdateState();
        if (state.available_version && !state.downloaded) {
          console.log('New update available in periodic check, starting download...');
          setUpdateDownloadVersion(state.available_version);
          setUpdateDownloadProgress(0);
          
          const downloadResult = await UpdaterService.downloadUpdateSilent(false);
          if (!downloadResult.success) {
            setUpdateDownloadProgress(null);
            setUpdateDownloadVersion(null);
            addToast(t('updater:downloadFailed'), 'error');
            const newState = await UpdaterService.getUpdateState();
            if (newState.available_version && !newState.download_ready) {
              setUpdateDialogState({ isDownloadReady: false, hasUpdateAvailable: true, version: newState.available_version });
              setUpdateDialogOpen(true);
            }
          } else {
            setUpdateDownloadProgress(null);
            setUpdateDownloadVersion(null);
            const newState = await UpdaterService.getUpdateState();
            if (newState.download_ready && newState.available_version) {
              setUpdateReadyVersion(newState.available_version);
            }
          }
        }
      }
    } catch (error) {
      void logger.error('Error checking for updates in periodic check', error, 'checkForUpdatesPeriodic');
    }
  };

  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    const hideInitialLoader = () => {
      const loaderElement = document.querySelector('.initial-loader') as HTMLElement;
      if (loaderElement) {
        loaderElement.classList.add('hidden');
      }
    };
    const initialLoaderTimer = setTimeout(hideInitialLoader, 100);

    loadDistribution();
    checkExistingSession().catch((error) => {
      void logger.error('Error in checkExistingSession', error, 'useEffect');
    });
    
    const initialUpdateTimer = setTimeout(() => {
      checkForUpdatesOnStartup();
    }, 2000);

    const updateCheckInterval = setInterval(() => {
      checkForUpdatesPeriodic();
    }, 30 * 60 * 1000); // 30 minutos

    let disposed = false;
    let updateReadyTimer: ReturnType<typeof setTimeout> | undefined;
    
    const unlistenUpdateStart = listenScoped('update-download-start', async () => {
      void showIndeterminateProgressBar();
      try {
        const state = await UpdaterService.getUpdateState();
        if (disposed) return;
        if (state.available_version) {
          setUpdateDownloadVersion(state.available_version);
          setUpdateDownloadProgress(0);
        }
      } catch (error) {
        if (disposed) return;
        void logger.error('Error getting update state', error, 'update-download-start');
        setUpdateDownloadProgress(0);
      }
    });

    const unlistenUpdateProgress = listenScoped<number>('update-download-progress', (event) => {
      const progress = event.payload;
      setUpdateDownloadProgress(progress);
    });

    const unlistenUpdateComplete = listenScoped('update-download-complete', async () => {
      setUpdateDownloadProgress(100);
      await hideProgressBar();
      if (disposed) return;
      updateReadyTimer = setTimeout(async () => {
        const state = await UpdaterService.getUpdateState();
        if (disposed) return;
        if (state.available_version && state.available_version === state.current_version) {
          await invoke('clear_update_state');
          setUpdateDownloadProgress(null);
          setUpdateDownloadVersion(null);
          return;
        }
        if (state.download_ready && state.available_version) {
          setUpdateDownloadProgress(null);
          setUpdateDownloadVersion(null);
          setUpdateReadyVersion(state.available_version);
        }
      }, 500);
    });

    return () => {
      disposed = true;
      clearTimeout(updateReadyTimer);
      clearInterval(updateCheckInterval);
      clearTimeout(initialLoaderTimer);
      clearTimeout(initialUpdateTimer);
      if (unlistenUpdateStart) unlistenUpdateStart();
      if (unlistenUpdateProgress) unlistenUpdateProgress();
      if (unlistenUpdateComplete) unlistenUpdateComplete();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (accounts.length === 0 && !isLoginVisible) {
      const timer = setTimeout(() => {
        setIsLoginVisible(true);
      }, 100);
      return () => clearTimeout(timer);
    }
  }, [accounts.length, isLoginVisible]);

  // Discord shows "playing" only while the game is actually running
  const [isPlaying, setIsPlaying] = useState(false);
  useEffect(() => {
    const started = () => setIsPlaying(true);
    window.addEventListener('last_played_updated', started);
    const unlisten = listenScoped('minecraft_exited', () => setIsPlaying(false));
    return () => {
      window.removeEventListener('last_played_updated', started);
      unlisten();
    };
  }, []);

  useEffect(() => {
    const instanceName = distribution?.instances[0]?.name || t('instance:unknown');
    void updateDiscordPresence(isPlaying ? `Jugando ${instanceName}` : t('common:discordPresence.inClient'), '');
  }, [isPlaying, currentAccount]);

  useEffect(() => {
    if (accounts.length === 0) return;

    const validateAllTokens = async () => {
      const validAccounts: Account[] = [];

      for (const account of accounts) {
        const isValid = await validateAccountToken(account);
        if (isValid) {
          validAccounts.push(account);
        } else {
          void logger.warn(`Invalid token for account ${account.user.username}, deleting...`, 'validateAllTokens');
        }
      }

      if (validAccounts.length !== accounts.length) {
        setAccounts(validAccounts);

        if (currentAccount && !validAccounts.find(acc => acc.id === currentAccount.id)) {
          if (validAccounts.length > 0) {
            setCurrentAccount(validAccounts[0]);
            addToast(t('auth:activeAccountChanged', { username: validAccounts[0].user.username }), 'info');
          } else {
            setCurrentAccount(null);
            setIsLoginVisible(true);
            addToast(t('auth:allAccountsExpired'), 'info');
          }
        }
      }
    };
    validateAllTokens();
    const interval = setInterval(validateAllTokens, 5 * 60 * 1000); 

    return () => clearInterval(interval);
  }, [accounts, currentAccount]);


  const addToast = addAppToast;

  // Single Valthorne instance (no more selection between multiple instances)
  const mainInstance = distribution
    ? distribution.instances.find(inst => inst.id === 'valthorne') || distribution.instances[0] || null
    : null;

  const handleGoHome = () => {
    setSkinViewOpen(false);
    setSettingsOpen(false);
  };

  const handleAddAccount = async () => {
    setCurrentAccount(null);
    setSkinViewOpen(false);
    setSettingsOpen(false);
    setIsLoginVisible(true);

    addToast(t('auth:loginToAddAccount'), 'info');
  };

  const handleSwitchAccount = (account: Account) => {
    validateAccountToken(account).then(isValid => {
      if (!isValid) {
        addToast(t('auth:tokenExpired', { username: account.user.username }), 'error');
        handleLogoutAccount(account.id);
        return;
      }

      setCurrentAccount(account);

      const updatedAccounts = accounts.map(acc => ({
        ...acc,
        isActive: acc.id === account.id
      }));
      setAccounts(updatedAccounts);
      addToast(t('auth:switchedAccount', { username: account.user.username }), 'success');
    }).catch(error => {
      void logger.error('Error switching account', error, 'handleSwitchAccount');
      addToast(t('auth:switchAccountFailed'), 'error');
    });
  };

  const validateAccountToken = async (account: Account): Promise<boolean> => {
    try {
      const refreshed = await SessionService.validateAndRefreshToken(account.user.username);
      if (refreshed && refreshed.access_token && refreshed.username === account.user.username) {
        account.user.access_token = refreshed.access_token;
        account.user.expires_at = refreshed.expires_at;
      }
      return true;
    } catch (error) {
      void logger.error(`Token validation/refresh failed for account ${account.user.username}`, error, 'validateAccountToken');
      return false;
    }
  };

  const handleLogoutAccount = async (accountId: string) => {
    const updatedAccounts = accounts.filter(acc => acc.id !== accountId);

    if (updatedAccounts.length === 0) {
      try {
        await SessionService.clearAllSessions();
      } catch (error) {
        void logger.error('Error clearing all sessions from database', error, 'handleLogoutAccount');
      }

      setAccounts([]);
      setCurrentAccount(null);
      setIsLoginVisible(true);
      addToast(t('auth:allAccountsLoggedOut'), 'info');
    } else {
      const newActiveAccount = updatedAccounts[0];
      setCurrentAccount(newActiveAccount);

      try {
        const accountToRemove = accounts.find(acc => acc.id === accountId);
        if (accountToRemove) {
          await SessionService.deleteSession(accountToRemove.user.username);
        }
      } catch (error) {
        void logger.error('Error deleting session from database', error, 'handleLogoutAccount');
      }

      setAccounts(updatedAccounts);
      addToast(t('auth:loggedOut'), 'info');
    }
    setSkinViewOpen(false);
    setSettingsOpen(false);
  };

  const handleSettingsToggle = () => {
    if (!settingsOpen) {
      setSkinViewOpen(false);
      setScrollToUpdates(false);
      setSettingsOpen(true);
    } else {
      setSettingsOpen(false);
      setScrollToUpdates(false);
    }
  };

  const handleSkinToggle = () => {
    if (!skinViewOpen) {
      setSettingsOpen(false);
      setSkinViewOpen(true);
    } else {
      setSkinViewOpen(false);
    }
  };


  // Same version and publish date keeps the previous object, so nothing re-renders.
  const lastDistributionFetch = useRef(Date.now());
  const refreshDistribution = async () => {
    lastDistributionFetch.current = Date.now();
    const manifest = await invoke<DistributionManifest>('load_distribution_manifest');
    setDistribution(previous =>
      previous?.distribution.version === manifest.distribution.version &&
      previous.distribution.last_updated === manifest.distribution.last_updated
        ? previous
        : manifest
    );
  };

  // Polls only while the window is visible, and catches up when the user comes back to it.
  useEffect(() => {
    if (!distributionLoaded) return;
    const refreshIfOlderThan = (maxAge: number) => {
      if (document.visibilityState !== 'visible' || Date.now() - lastDistributionFetch.current < maxAge) return;
      refreshDistribution().catch((error) => {
        void logger.error('Error refreshing distribution', error, 'refreshDistribution');
      });
    };
    const onReturn = () => refreshIfOlderThan(60 * 1000);
    const interval = setInterval(() => refreshIfOlderThan(5 * 60 * 1000), 60 * 1000);
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [distributionLoaded]);

  const handleReloadDistribution = async () => {
    try {
      await refreshDistribution();
    } catch (error) {
      void logger.error('Error reloading distribution', error, 'handleReloadDistribution');
      addToast(t('instance:distributionFailed'), 'error');
    }
  };

  const loadDistribution = async (retryCount = 0) => {
    if (distributionLoaded) return;
    try {
      const manifest = await invoke<DistributionManifest>('load_distribution_manifest');
      setDistribution(manifest);
      setDistributionLoaded(true);
    } catch (error) {
      if (retryCount === 0) {
        addToast(t('instance:distributionFailed'), 'error');
      }
      const delay = Math.min(5000 * (retryCount + 1), 30000);
      setTimeout(() => loadDistribution(retryCount + 1), delay);
    }
  };

  const checkExistingSession = async () => {
    try {
      const activeSession = await SessionService.getActiveSession();

      if (activeSession) {
        if (SessionService.isSessionExpired(activeSession)) {
          await SessionService.deleteSession(activeSession.username);
          setIsLoginVisible(true);
          return;
        }

        if (SessionService.isSessionExpiringSoon(activeSession, 10)) {
          try {
            await SessionService.refreshActiveSession(activeSession.username);
          } catch (refreshError) {
            void logger.error('Session refresh failed', refreshError, 'checkExistingSession');
          }
        }

        const account: Account = {
          id: activeSession.username,
          user: {
            access_token: activeSession.access_token,
            username: activeSession.username,
            uuid: activeSession.uuid,
            user_type: 'microsoft',
            expires_at: activeSession.expires_at
          },
          isActive: true
        };

        setAccounts([account]);
        setCurrentAccount(account);
      }
    } catch (error) {
      void logger.error('Error checking existing session', error, 'checkExistingSession');
      const savedAccounts = localStorage.getItem('valthorne_accounts');
      const activeAccountId = localStorage.getItem('valthorne_active_account');

      if (savedAccounts && activeAccountId) {
        try {
          const accountsData = JSON.parse(savedAccounts);
          setAccounts(accountsData);

          const activeAccount = accountsData.find((acc: Account) => acc.id === activeAccountId);
          if (activeAccount) {
            setCurrentAccount(activeAccount);
          }
        } catch (parseError) {
          void logger.error('Error parsing saved accounts', parseError, 'checkExistingSession');
        }
      }
    }
  };

  const handleMicrosoftAuth = async () => {
    setIsLoading(true);
    setLoaderText(t('auth:signingIn'));
    setShowLoader(true);

    try {
      const userSession = await invoke<AuthSession>('start_microsoft_auth', {
        windowTitle: t('auth:msWindowTitle'),
      });

      const newAccount: Account = {
        id: userSession.username,
        user: userSession,
        isActive: true
      };

      const expiresAt = userSession.expires_at || Math.floor(Date.now() / 1000) + 3600;

      try {
        await SessionService.saveSession(
          userSession.username,
          userSession.uuid,
          userSession.access_token,
          userSession.refresh_token || null,
          expiresAt
        );
        void logger.info(`Session saved successfully for user: ${userSession.username}`, 'handleMicrosoftAuth');
      } catch (sessionError) {
        void logger.error('CRITICAL: Error saving session to database', sessionError, 'handleMicrosoftAuth');
        addToast(t('auth:sessionSaveCritical'), 'error', 10000);
        setIsLoading(false);
        setShowLoader(false);
        throw sessionError;
      }

      const updatedAccounts = [...accounts.filter(a => a.user.username !== newAccount.user.username), newAccount];
      setCurrentAccount(newAccount);
      setAccounts(updatedAccounts);

      addToast(t('auth:success'), 'success');
      setIsTransitioning(true);

      setTimeout(() => {
        setIsLoading(false);
        setShowLoader(false);
        setLoaderText(t('auth:signingIn'));

        setTimeout(() => {
          setIsTransitioning(false);
        }, 500);
      }, 1000);

    } catch (error) {
      void logger.error('Microsoft auth error', error, 'handleMicrosoftAuth');
      addToast(t('auth:failed', { error: translateBackendError(error) }), 'error');
      setIsLoading(false);
      setShowLoader(false);
      setLoaderText(t('auth:signingIn'));
      setIsTransitioning(false);
    }
  };




  return (
    <div className="relative flex h-screen overflow-hidden bg-background">
          {currentAccount && (
               <Sidebar
                 onHomeSelect={handleGoHome}
                 handleSettingsToggle={handleSettingsToggle}
                 handleSkinToggle={handleSkinToggle}
                 currentUser={currentAccount.user}
                 settingsOpen={settingsOpen}
                 skinOpen={skinViewOpen}
                 isHome={!settingsOpen && !skinViewOpen}
               />
          )}

          <div className={`flex-1 flex flex-col min-h-0 ${currentAccount ? 'ml-20' : ''}`}>
            {accounts.length > 0 && (
              <div className="absolute right-6 top-6 z-50">
                <UserProfile
                  accounts={accounts}
                  currentAccount={currentAccount}
                  onSwitchAccount={handleSwitchAccount}
                  onLogoutAccount={handleLogoutAccount}
                  onAddAccount={handleAddAccount}
                />
              </div>
            )}

                 <main className={`relative min-h-0 flex-1 transition-opacity duration-200 ${isTransitioning ? 'opacity-0' : 'opacity-100'}`}>
                  {!currentAccount ? (
                <div className={`flex h-full flex-col items-center justify-center gap-12 p-8 transition-opacity duration-300 ${isLoginVisible ? 'opacity-100' : 'opacity-0'}`}>
                  <img src={valthorneLogoFullText} alt="Valthorne" className="w-[24rem] max-w-full select-none object-contain" />
                  <Button variant="hero" size="hero" onClick={handleMicrosoftAuth} disabled={isLoading} className="w-[26rem] gap-4">
                    <img src={microsoftIcon} alt="" className="h-7 w-7" />
                    {t('auth:signIn')}
                  </Button>
                </div>
               ) : skinViewOpen ? (
                 <SkinManager
                   currentUser={currentAccount?.user}
                   addToast={addToast}
                 />
               ) : settingsOpen ? (
                 <SettingsView
                   addToast={addToast}
                   scrollToUpdates={scrollToUpdates}
                 />
               ) : !distribution || !mainInstance ? (
                <div className="flex h-full items-center justify-center">
                  <Loader text={t('instance:loadingDistribution')} showReloadAfter={30} />
                </div>
               ) : (
                   <InstanceView
                     instanceId={mainInstance.id}
                     distribution={distribution}
                     onReloadDistribution={handleReloadDistribution}
                     isJavaInstalling={showLoader || isDownloadingAssets}
                     progress={downloadProgress?.percentage ?? null}
                     onLaunch={(instance: any, signal: AbortSignal, launchId: number) =>
                       launchInstance(
                         instance,
                         currentAccount,
                         addToast,
                         signal,
                         launchId,
                         setIsDownloadingAssets,
                         setDownloadProgress,
                         () => {
                           setCurrentAccount(null);
                           setIsLoginVisible(true);
                        }
                       )
                     }
                   />
               )}
             </main>
      </div>


      {loaderOverlay.mounted && (
        <div data-closing={loaderOverlay.closing || undefined} className="overlay-motion fixed inset-0 z-50 flex items-center justify-center bg-black/90">
          <Loader text={loaderText} />
        </div>
      )}

      <Toaster />
      <CrashDialog />

      {/* Update Dialog */}
      {updateDialogState && (
        <Modal
          open={updateDialogOpen}
          onClose={() => setUpdateDialogOpen(false)}
          icon={<Download />}
          title={updateDialogState.isDownloadReady ? t('updater:dialog.readyTitle') : t('updater:dialog.availableTitle')}
          description={
            updateDialogState.isDownloadReady
              ? t('updater:dialog.readyBody')
              : t('updater:dialog.availableBody', { version: updateDialogState.version })
          }
          actions={
            updateDialogState.isDownloadReady
              ? [
                  {
                    label: t('updater:dialog.installNow'),
                    icon: <RotateCw className="h-4 w-4" />,
                    variant: 'primary',
                    onClick: async () => {
                      setUpdateDialogOpen(false);
                      await new Promise(resolve => setTimeout(resolve, 200));
                      try {
                        const result = await UpdaterService.installUpdate();
                        if (result.success) {
                          addToast(t('updater:installedRestart'), 'success');
                        } else {
                          addToast(result.message, 'error');
                        }
                      } catch (error) {
                        addToast(t('updater:installFailed'), 'error');
                      }
                    },
                  },
                ]
              : [
                  {
                    label: t('updater:dialog.download'),
                    icon: <Download className="h-4 w-4" />,
                    variant: 'primary',
                    onClick: async () => {
                      setUpdateDialogOpen(false);
                      await new Promise(resolve => setTimeout(resolve, 200));
                      try {
                        const result = await UpdaterService.downloadUpdateSilent(false);
                        if (result.success) {
                          addToast(t('updater:downloadedShort'), 'success');
                          const newState = await UpdaterService.getUpdateState();
                          if (newState.download_ready) {
                            setUpdateDialogState({ isDownloadReady: true, hasUpdateAvailable: false, version: newState.available_version });
                            setTimeout(() => setUpdateDialogOpen(true), 500);
                          }
                        } else {
                          addToast(t('updater:downloadFailed'), 'error');
                        }
                      } catch (error) {
                        addToast(t('updater:downloadFailed'), 'error');
                      }
                    },
                  },
                  {
                    label: t('updater:dialog.later'),
                    variant: 'secondary',
                    onClick: () => setUpdateDialogOpen(false),
                  },
                ]
          }
        />
      )}

      {/* Close confirmation dialog shown during a download */}
      <Modal
        open={closeDialogOpen}
        onClose={() => setCloseDialogOpen(false)}
        tone="danger"
        icon={<TriangleAlert />}
        title={t('common:closeDialog.title')}
        description={t('common:closeDialog.body')}
        actions={[
          {
            label: t('common:close'),
            variant: 'danger',
            onClick: async () => {
              setCloseDialogOpen(false);
              await new Promise(resolve => setTimeout(resolve, 200));
              await invoke('set_downloading_state', { isDownloading: false });
              const { getCurrentWindow } = await import('@tauri-apps/api/window');
              await getCurrentWindow().close();
            },
          },
          {
            label: t('common:cancel'),
            icon: <X className="h-4 w-4" />,
            variant: 'secondary',
            onClick: () => setCloseDialogOpen(false),
          },
        ]}
      />
    </div>
  );
}

export default App;
