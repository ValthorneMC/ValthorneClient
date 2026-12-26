import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ImageUp, Info, Pencil, Plus, Save, Trash2, Upload, X } from 'lucide-react';
import { SkinPreviewRenderer } from './SkinPreviewRenderer';
import { SkinThumbnail } from './SkinThumbnail';
import { VirtualSkinGrid } from './VirtualSkinGrid';
import { releaseTexture } from '@/lib/skin-rendering/skin-rendering';
import { useSkinObjectUrls } from '@/hooks/skin-rendering/useSkinObjectUrls';
import { SkinData, SkinModel, CapeData } from '@/types/skin';
import { SkinStorageService } from '@/services/skin/skinStorage';
import { getBestSkinTextureUrl } from '@/services/avatarService';
import { invoke } from '@tauri-apps/api/core';
import { useDropzone } from 'react-dropzone';
import { logger } from '@/utils/logger';
import { translateBackendError } from '@/i18n';
import { downloadTexture, inspectSkin, skinErrorKey } from '@/services/skin/skinTexture';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/Spinner';
import { cn } from '@/lib/utils';
import { usePresence } from '@/hooks/usePresence';

interface SkinManagerProps {
  currentUser: any;
  addToast?: (message: string, type?: 'success' | 'error' | 'info', duration?: number) => void;
}

interface MojangSkin {
  id: string;
  state: string;
  url: string;
  variant: 'CLASSIC' | 'SLIM';
}

interface EnsureSessionResponse {
  status: string;
  data?: {
    session: {
      access_token: string;
      refresh_token: string | null;
      expires_at: number;
    };
    refreshed: boolean;
  };
  code?: string;
  message?: string;
}

interface ProfileResponse {
  status: string;
  profile?: any;
  code?: string;
  message?: string;
}

// In-memory cache (lives as long as the app is open) to avoid showing the capes
// spinner again every time the skins tab is entered during the same launcher session.
const capesSessionCache: Record<string, CapeData[]> = {};


const CAPE_SPRITE_SCALE = 6;
const CAPE_SPRITE_WIDTH = 10 * CAPE_SPRITE_SCALE;
const CAPE_SPRITE_HEIGHT = 16 * CAPE_SPRITE_SCALE;

const CapeSprite: React.FC<{ url: string; alt: string }> = ({ url, alt }) => (
  <div
    role="img"
    aria-label={alt}
    style={{
      width: CAPE_SPRITE_WIDTH,
      height: CAPE_SPRITE_HEIGHT,
      backgroundImage: `url(${url})`,
      backgroundSize: `${64 * CAPE_SPRITE_SCALE}px ${32 * CAPE_SPRITE_SCALE}px`,
      backgroundPosition: `-${1 * CAPE_SPRITE_SCALE}px -${1 * CAPE_SPRITE_SCALE}px`,
      backgroundRepeat: 'no-repeat',
      imageRendering: 'pixelated',
    }}
  />
);


const card = 'group relative aspect-[31/40] w-full overflow-hidden rounded-xl border-2 bg-card transition-colors';
const selected = 'border-primary';

const refreshAvatars = () => {
  const timestamp = Date.now();

  document
    .querySelectorAll('img[src*="minotar.net"], img[src*="mc-heads.net"]')
    .forEach((img: any) => {
    try {
      const url = new URL(img.src);
      url.searchParams.set('t', timestamp.toString());
      img.src = url.toString();
    } catch (e) {
      const separator = img.src.includes('?') ? '&' : '?';
      img.src = `${img.src}${separator}t=${timestamp}`;
    }
  });
};

export const SkinManager: React.FC<SkinManagerProps> = ({ currentUser, addToast }) => {
  const { t } = useTranslation('skins');
  const { t: tCommon } = useTranslation('common');
  const [skins, setSkins] = useState<SkinData[]>([]);
  const [selectedSkinId, setSelectedSkinId] = useState<string | null>(null);
  const [externalActiveSkin, setExternalActiveSkin] = useState<SkinData | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [isLoadingInitial, setIsLoadingInitial] = useState(true);
  const [isImportingExternal, setIsImportingExternal] = useState(false);
  const hasInitialized = useRef(false);
  const blobUrlsRef = useSkinObjectUrls();
  const skinsRef = useRef<SkinData[]>([]);
  const selectedSkinIdRef = useRef<string | null>(null);

  useEffect(() => { skinsRef.current = skins; }, [skins]);
  useEffect(() => { selectedSkinIdRef.current = selectedSkinId; }, [selectedSkinId]);

  const [capes, setCapes] = useState<CapeData[]>([]);
  const [isLoadingCapes, setIsLoadingCapes] = useState(false);
  const [isUpdatingCape, setIsUpdatingCape] = useState(false);

  const [showEditModal, setShowEditModal] = useState(false);
  const editModal = usePresence(showEditModal);
  const [pendingVariant, setPendingVariant] = useState<SkinModel>('classic');
  const [pendingCapeId, setPendingCapeId] = useState<string>('none');
  const [pendingTextureFile, setPendingTextureFile] = useState<File | null>(null);
  const [pendingTexturePreviewUrl, setPendingTexturePreviewUrl] = useState<string | null>(null);
  const [isSavingEdits, setIsSavingEdits] = useState(false);
  const [pageElement, setPageElement] = useState<HTMLDivElement | null>(null);

  useEffect(() => () => {
    if (pendingTexturePreviewUrl) {
      releaseTexture(pendingTexturePreviewUrl);
      URL.revokeObjectURL(pendingTexturePreviewUrl);
    }
  }, [pendingTexturePreviewUrl]);

  // The skin actually equipped right now: an external (unsaved) skin takes priority
  // over the local library, since it reflects the true current state on Mojang.
  const activeSkin = externalActiveSkin ?? skins.find((s) => s.id === selectedSkinId);
  const hasActiveCape = capes.some((c) => c.state === 'ACTIVE');
  const activeCape = capes.find((c) => c.state === 'ACTIVE');

  const buildExternalSkinFromMojang = useCallback((mojangSkin: MojangSkin): SkinData => ({
    id: `external_${mojangSkin.id || mojangSkin.url}`,
    name: t('currentSkinName'),
    url: mojangSkin.url,
    textureId: mojangSkin.id,
    variant: mojangSkin.variant === 'SLIM' ? 'slim' : 'classic',
    uploadedAt: new Date(),
    isActive: true,
    isMojangSynced: true,
    isExternal: true,
  }), []);

  const getSkinUrl = useCallback((skin: SkinData): string => {
    if (skin.previewUrl) return skin.previewUrl;
    if (blobUrlsRef.current.has(skin.id)) {
      return blobUrlsRef.current.get(skin.id)!;
    }

    if (skin.fileData && skin.fileData instanceof ArrayBuffer && skin.fileData.byteLength > 0) {
      try {
        const uint8Array = new Uint8Array(skin.fileData);
        const buffer = new ArrayBuffer(uint8Array.length);
        const view = new Uint8Array(buffer);
        view.set(uint8Array);
        const blob = new Blob([buffer], { type: 'image/png' });
        const blobUrl = URL.createObjectURL(blob);
        blobUrlsRef.current.set(skin.id, blobUrl);
        return blobUrl;
      } catch (err) {
        // continue
      }
    }

    if (skin.url && skin.url.trim() !== '') {
      return skin.url;
    }

    return currentUser?.uuid ? getBestSkinTextureUrl(currentUser.uuid) : '';
  }, [currentUser?.uuid]);

  const lastUploadTimeRef = useRef<number>(0);
  const MIN_UPLOAD_INTERVAL = 2000;

  const tokenRequestRef = useRef<Promise<string | null> | null>(null);
  const getValidMinecraftToken = useCallback(async (): Promise<string | null> => {
    if (tokenRequestRef.current) {
      return tokenRequestRef.current;
    }

    const requestPromise = (async () => {
      try {
        if (currentUser?.access_token && currentUser?.username) {
          const sessionResponse: EnsureSessionResponse = await invoke('ensure_valid_session', {
            username: currentUser.username
          });

          if (sessionResponse.status === 'Ok' && sessionResponse.data?.session) {
            return sessionResponse.data.session.access_token;
          }
        }

        const savedSession = localStorage.getItem('valthorne_session');
        if (savedSession) {
          try {
            const session = JSON.parse(savedSession);
            if (session?.username) {
              const sessionResponse: EnsureSessionResponse = await invoke('ensure_valid_session', {
                username: session.username
              });

              if (sessionResponse.status === 'Ok' && sessionResponse.data?.session) {
                return sessionResponse.data.session.access_token;
              }
            }
          } catch (parseError) {
            // ignore
          }
        }

        return null;
      } catch (error) {
        console.error('❌ Error getting token:', error);
        return null;
      } finally {
        setTimeout(() => {
          tokenRequestRef.current = null;
        }, 5000);
      }
    })();

    tokenRequestRef.current = requestPromise;
    return requestPromise;
  }, [currentUser]);

  const loadCapes = useCallback(async () => {
    const cacheKey = currentUser?.uuid || currentUser?.username;
    const cached = cacheKey ? capesSessionCache[cacheKey] : undefined;

    // If we already loaded this account's capes in this launcher session, they are shown
    // instantly (without a spinner) while they refresh in the background.
    if (cached) {
      setCapes(cached);
    } else {
      setIsLoadingCapes(true);
    }

    try {
      const accessToken = await getValidMinecraftToken();
      if (!accessToken) {
        if (!cached) setCapes([]);
        return;
      }

      const playerCapes = await invoke<CapeData[]>('get_player_capes', { accessToken });
      setCapes(playerCapes || []);
      if (cacheKey) capesSessionCache[cacheKey] = playerCapes || [];

      const active = (playerCapes || []).find((c) => c.state === 'ACTIVE');
      SkinStorageService.setLocalActiveCapeId(active?.id ?? null);
    } catch (error) {
      void logger.warn('Error loading capes', String(error), 'SkinManager');
      if (!cached) setCapes([]);
    } finally {
      setIsLoadingCapes(false);
    }
  }, [getValidMinecraftToken, currentUser?.uuid, currentUser?.username]);

  // Single source of truth for "what does Mojang actually say is equipped right now".
  // Reconciles both the left preview and the right library's selection against it, so
  // they can never disagree - whether the mismatch came from this app or from an
  // external change (minecraft.net, another launcher).
  const syncEquippedSkinFromMojang = useCallback(async () => {
    const accessToken = await getValidMinecraftToken();
    if (!accessToken) return;

    const profileResponse = await invoke<ProfileResponse>('get_minecraft_profile_safe', { accessToken });
    if (profileResponse.status !== 'Ok' || !profileResponse.profile) return;

    const profile = profileResponse.profile as any;
    const mojangSkins = profile.skins || [];
    const activeMojangSkin = mojangSkins.find((s: MojangSkin) => s.state === 'ACTIVE');

    if (!activeMojangSkin) {
      setExternalActiveSkin(null);
      if (selectedSkinIdRef.current) {
        await SkinStorageService.setActiveSkin('');
        setSelectedSkinId(null);
        refreshAvatars();
      }
    } else {
      const matchingLocalSkin = skinsRef.current.find((skin) =>
        (skin.url && skin.url === activeMojangSkin.url) ||
        (skin.textureId && skin.textureId === activeMojangSkin.id)
      );

      if (matchingLocalSkin) {
        setExternalActiveSkin(null);
        if (selectedSkinIdRef.current !== matchingLocalSkin.id) {
          await SkinStorageService.setActiveSkin(matchingLocalSkin.id);
          setSelectedSkinId(matchingLocalSkin.id);
          refreshAvatars();
        }
      } else {
        setExternalActiveSkin(buildExternalSkinFromMojang(activeMojangSkin));
        if (selectedSkinIdRef.current) {
          await SkinStorageService.setActiveSkin('');
          setSelectedSkinId(null);
          refreshAvatars();
        }
      }
    }

    const mojangCapes = profile.capes || [];
    const activeMojangCape = mojangCapes.find((c: CapeData) => c.state === 'ACTIVE');
    const localActiveCapeId = SkinStorageService.getLocalActiveCapeId();
    if ((activeMojangCape?.id ?? null) !== localActiveCapeId) {
      setCapes(mojangCapes);
      SkinStorageService.setLocalActiveCapeId(activeMojangCape?.id ?? null);
    }
  }, [getValidMinecraftToken, buildExternalSkinFromMojang]);

  useEffect(() => {
    if (hasInitialized.current) return;
    hasInitialized.current = true;

    let cancelled = false;
    let syncInterval: ReturnType<typeof setInterval> | null = null;

    const initializeSkins = async () => {
      try {
        const savedSkins = await SkinStorageService.getStoredSkins(false);
        const activeSkin = await SkinStorageService.getActiveSkin(savedSkins);
        if (cancelled) return;

        if (cancelled) return;

        setSkins([...savedSkins]);
        setSelectedSkinId(activeSkin?.id || null);
        skinsRef.current = savedSkins;
        selectedSkinIdRef.current = activeSkin?.id || null;
        setIsLoadingInitial(false);

        void loadCapes();
        void syncEquippedSkinFromMojang();

        syncInterval = setInterval(() => {
          void syncEquippedSkinFromMojang();
        }, 30000);
      } catch (error) {
        if (cancelled) return;
        console.error('❌ Error loading skins from localStorage:', error);
        addToast?.(t('toast.loadFailed'), 'error');
        setIsLoadingInitial(false);
      }
    };

    void initializeSkins();

    return () => {
      cancelled = true;
      hasInitialized.current = false;
      if (syncInterval) clearInterval(syncInterval);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addToast]);

  const handleUploadSkin = useCallback(async (file: File) => {
    if (!file) return;

    if (file.type !== 'image/png') {
      addToast?.(t('toast.onlyPng'), 'error');
      return;
    }

    if (file.size > 24 * 1024) {
      addToast?.(t('toast.tooLarge'), 'error');
      return;
    }

    setIsUploading(true);

    try {
      const buffer = await file.arrayBuffer();
      const info = await inspectSkin(buffer);
      if (info && (info.width !== 64 || (info.height !== 64 && info.height !== 32))) {
        addToast?.(t('toast.badSize'), 'error');
        return;
      }

      const newSkin: SkinData = {
        id: `skin_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        name: file.name.replace('.png', ''),
        fileData: buffer,
        url: '',
        textureId: '',
        variant: info?.variant ?? 'classic',
        uploadedAt: new Date(),
        isActive: false,
        isMojangSynced: false
      };

      await SkinStorageService.saveSkin(newSkin);

      const updatedSkins = await SkinStorageService.getStoredSkins(false);
      setSkins([...updatedSkins]);

      addToast?.(t('toast.saved'), 'success');
    } catch (error) {
      void logger.error('Error saving skin', error, 'SkinManager');
      addToast?.(t('toast.uploadFailed', { message: translateBackendError(error) || tCommon('unknownError') }), 'error');
    } finally {
      setIsUploading(false);
    }
  }, [addToast]);

  const getSkinWithFileData = useCallback(async (skinId: string): Promise<SkinData | null> => {
    return SkinStorageService.getStoredSkin(skinId);
  }, []);

  const getSkinFileData = useCallback(async (skin: SkinData): Promise<ArrayBuffer> => {
    try {
      const fileDataArray = await invoke<number[]>('load_skin_file', { skinId: skin.id });
      const uint8Array = new Uint8Array(fileDataArray);
      const buffer = new ArrayBuffer(uint8Array.length);
      const view = new Uint8Array(buffer);
      view.set(uint8Array);
      return buffer;
    } catch (err) {
      // continuar
    }

    if (skin.fileData && skin.fileData instanceof ArrayBuffer && skin.fileData.byteLength > 0) {
      await SkinStorageService.saveSkin(skin);
      return skin.fileData;
    }

    if (skin.url && skin.url.trim() !== '') {
      const arrayBuffer = await downloadTexture(skin.url);

      const updatedSkin = { ...skin, fileData: arrayBuffer };
      await SkinStorageService.saveSkin(updatedSkin);

      return arrayBuffer;
    }

    throw new Error(`La skin "${skin.name || skin.id}" no tiene datos disponibles. Por favor, vuelve a subirla.`);
  }, []);

  const saveMojangSkin = useCallback(async (mojang: { url: string; textureId: string; variant: SkinModel }, name: string) => {
    const skin: SkinData = {
      id: `skin_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
      name,
      fileData: await downloadTexture(mojang.url),
      url: mojang.url,
      textureId: mojang.textureId,
      variant: mojang.variant,
      uploadedAt: new Date(),
      isActive: false,
      isMojangSynced: true,
    };
    await SkinStorageService.saveSkin(skin);
    setSkins([...(await SkinStorageService.getStoredSkins(false))]);
    return skin;
  }, []);

  // A skin put on elsewhere (minecraft.net, another launcher) is saved before it is replaced.
  const keepCurrentSkin = useCallback(async (accessToken: string) => {
    const response = await invoke<ProfileResponse>('get_minecraft_profile_safe', { accessToken });
    const worn = (response.status === 'Ok' ? response.profile?.skins ?? [] : []).find((s: MojangSkin) => s.state === 'ACTIVE');
    if (!worn?.url) return;
    const stored = await SkinStorageService.getStoredSkins(false);
    if (stored.some((s) => (s.url && s.url === worn.url) || (s.textureId && s.textureId === worn.id))) return;
    await saveMojangSkin(
      { url: worn.url, textureId: worn.id, variant: worn.variant === 'SLIM' ? 'slim' : 'classic' },
      t('previousSkinName'),
    );
  }, [saveMojangSkin, t]);

  const handleSelectSkin = useCallback(async (skin: SkinData) => {
    if (isUploading || (!externalActiveSkin && selectedSkinId === skin.id)) return;

    const previous = { id: selectedSkinId, external: externalActiveSkin };
    const revert = async (error: unknown) => {
      void logger.warn('Skin not changed', String(error), 'SkinManager');
      await SkinStorageService.setActiveSkin(previous.id ?? '');
      setSelectedSkinId(previous.id);
      setExternalActiveSkin(previous.external);
      refreshAvatars();
      addToast?.(t(`toast.${skinErrorKey(error)}`), 'error');
    };

    // Optimistically resolve the "which skin is active" mismatch immediately - don't wait
    // for the next periodic Mojang sync to clear the external-skin card.
    setExternalActiveSkin(null);
    await SkinStorageService.setActiveSkin(skin.id);
    setSelectedSkinId(skin.id);

    const allSkins = await SkinStorageService.getStoredSkins(false);
    setSkins([...allSkins]);

    refreshAvatars();
    setIsUploading(true);

    const timeSinceLastUpload = Date.now() - lastUploadTimeRef.current;
    if (timeSinceLastUpload < MIN_UPLOAD_INTERVAL) {
      await new Promise(resolve => setTimeout(resolve, MIN_UPLOAD_INTERVAL - timeSinceLastUpload));
    }

    try {
      const fileData = await getSkinFileData(skin);

      const accessToken = await getValidMinecraftToken();
      if (!accessToken) throw new Error('401');
      await keepCurrentSkin(accessToken);

      const tempFilePath = await invoke<string>('create_temp_file', {
        fileName: `skin_${Date.now()}.png`,
        fileData: Array.from(new Uint8Array(fileData))
      });

      const currentStoredSkin = await getSkinWithFileData(skin.id);
      const variant = currentStoredSkin?.variant || skin.variant || 'classic';

      lastUploadTimeRef.current = Date.now();
      await invoke('upload_skin_to_mojang', {
        filePath: tempFilePath,
        variant: variant,
        accessToken
      });

      try {
          const profileResponse = await invoke<ProfileResponse>('get_minecraft_profile_safe', {
            accessToken
          });
          if (profileResponse.status === 'Ok' && profileResponse.profile) {
            const profile = profileResponse.profile as any;
            const mojangSkins = profile.skins || [];
            const activeMojangSkin = mojangSkins.find((s: MojangSkin) => s.state === 'ACTIVE');
            if (activeMojangSkin) {
              const updatedSkin: SkinData = {
                ...(currentStoredSkin || skin),
                fileData: fileData,
                url: activeMojangSkin.url || skin.url || '',
                textureId: activeMojangSkin.id || skin.textureId || '',
                isMojangSynced: true
              };
              await SkinStorageService.saveSkin(updatedSkin);

              const updatedSkins = await SkinStorageService.getStoredSkins(false);
              setSkins([...updatedSkins]);
            }
          }
      } catch (err) {
        // The next periodic sync picks up the new URL
      }
    } catch (error) {
      await revert(error);
    } finally {
      setIsUploading(false);
    }
  }, [isUploading, selectedSkinId, externalActiveSkin, addToast, getValidMinecraftToken, getSkinFileData, getSkinWithFileData, keepCurrentSkin, t]);

  // Downloads the texture of whatever skin is currently active on Mojang but not saved
  // locally, and adds it to the library as a normal (editable, deletable) skin.
  const handleImportExternalSkin = useCallback(async () => {
    if (!externalActiveSkin || isImportingExternal) return;

    setIsImportingExternal(true);
    try {
      const importedSkin = await saveMojangSkin(externalActiveSkin, t('importedName'));
      await SkinStorageService.setActiveSkin(importedSkin.id);

      setExternalActiveSkin(null);
      setSelectedSkinId(importedSkin.id);
      const updatedSkins = await SkinStorageService.getStoredSkins(false);
      setSkins([...updatedSkins]);
      addToast?.(t('toast.imported'), 'success');
    } catch (error) {
      void logger.error('Error importing external skin', error, 'SkinManager');
      addToast?.(t('toast.importFailed'), 'error');
    } finally {
      setIsImportingExternal(false);
    }
  }, [externalActiveSkin, isImportingExternal, addToast, saveMojangSkin, t]);

  const handleDeleteSkin = useCallback(async (skinId: string, event: React.MouseEvent) => {
    event.stopPropagation();

    if (selectedSkinId === skinId) {
      addToast?.(t('toast.cannotDeleteSelected'), 'error');
      return;
    }

    try {
      if (blobUrlsRef.current.has(skinId)) {
        blobUrlsRef.current.delete(skinId);
      }

      await SkinStorageService.deleteSkin(skinId);
      const updatedSkins = await SkinStorageService.getStoredSkins(false);
      setSkins([...updatedSkins]);
      addToast?.(t('toast.deleted'), 'success');
      refreshAvatars();
    } catch (error) {
      void logger.error('Error deleting skin', error, 'SkinManager');
      addToast?.(t('toast.deleteFailed'), 'error');
    }
  }, [selectedSkinId, addToast]);

  const handleSelectCape = useCallback(async (cape: CapeData) => {
    if (isUpdatingCape) return;
    setIsUpdatingCape(true);

    const previousCapes = capes;
    const nextCapes = capes.map((c) => ({ ...c, state: c.id === cape.id ? 'ACTIVE' : 'INACTIVE' }));
    setCapes(nextCapes);
    SkinStorageService.setLocalActiveCapeId(cape.id);

    try {
      const accessToken = await getValidMinecraftToken();
      if (!accessToken) {
        addToast?.(t('toast.noSessionForCape'), 'error');
        setCapes(previousCapes);
        return;
      }

      await invoke('set_active_cape', { capeId: cape.id, accessToken });
      const cacheKey = currentUser?.uuid || currentUser?.username;
      if (cacheKey) capesSessionCache[cacheKey] = nextCapes;
      addToast?.(t('toast.capeApplied'), 'success');
      refreshAvatars();
    } catch (error) {
      void logger.error('Error activating cape', error, 'SkinManager');
      addToast?.(t('toast.capeApplyFailed'), 'error');
      setCapes(previousCapes);
      SkinStorageService.setLocalActiveCapeId(previousCapes.find((c) => c.state === 'ACTIVE')?.id ?? null);
    } finally {
      setIsUpdatingCape(false);
    }
  }, [isUpdatingCape, capes, addToast, getValidMinecraftToken, currentUser?.uuid, currentUser?.username]);

  const handleRemoveCape = useCallback(async () => {
    if (isUpdatingCape) return;
    setIsUpdatingCape(true);

    const previousCapes = capes;
    const nextCapes = capes.map((c) => ({ ...c, state: 'INACTIVE' }));
    setCapes(nextCapes);
    SkinStorageService.setLocalActiveCapeId(null);

    try {
      const accessToken = await getValidMinecraftToken();
      if (!accessToken) {
        addToast?.(t('toast.noSessionForCapeRemoval'), 'error');
        setCapes(previousCapes);
        return;
      }

      await invoke('remove_active_cape', { accessToken });
      const cacheKey = currentUser?.uuid || currentUser?.username;
      if (cacheKey) capesSessionCache[cacheKey] = nextCapes;
      addToast?.(t('toast.capeRemoved'), 'success');
      refreshAvatars();
    } catch (error) {
      void logger.error('Error removing cape', error, 'SkinManager');
      addToast?.(t('toast.capeRemoveFailed'), 'error');
      setCapes(previousCapes);
    } finally {
      setIsUpdatingCape(false);
    }
  }, [isUpdatingCape, capes, addToast, getValidMinecraftToken, currentUser?.uuid, currentUser?.username]);

  const handleOpenEditModal = useCallback((skin: SkinData, activeCapeId: string | null) => {
    setPendingVariant(skin.variant);
    setPendingCapeId(activeCapeId ?? 'none');
    setPendingTextureFile(null);
    setPendingTexturePreviewUrl(null);
    setShowEditModal(true);
  }, []);

  const handleCloseEditModal = useCallback(() => {
    setShowEditModal(false);
    setPendingTextureFile(null);
    setPendingTexturePreviewUrl(null);
  }, [pendingTexturePreviewUrl]);

  const handleEditFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    if (file.type !== 'image/png') {
      addToast?.(t('toast.onlyPng'), 'error');
      return;
    }

    if (file.size > 24 * 1024) {
      addToast?.(t('toast.tooLarge'), 'error');
      return;
    }


    setPendingTextureFile(file);
    setPendingTexturePreviewUrl(URL.createObjectURL(file));
    void file.arrayBuffer().then(inspectSkin).then((info) => {
      if (info) setPendingVariant(info.variant);
    });
  }, [addToast, pendingTexturePreviewUrl]);

  const handleSaveSkinEdits = useCallback(async () => {
    if (!activeSkin || isSavingEdits) return;

    setIsSavingEdits(true);
    let uploadFailure: unknown;

    try {
      let workingSkin: SkinData = { ...activeSkin, variant: pendingVariant };
      const variantChanged = pendingVariant !== activeSkin.variant;
      let textureChanged = false;

      if (pendingTextureFile) {
        const rawBuffer = await pendingTextureFile.arrayBuffer();
        const uint8Array = new Uint8Array(rawBuffer);
        const buffer = new ArrayBuffer(uint8Array.length);
        new Uint8Array(buffer).set(uint8Array);

        workingSkin = { ...workingSkin, fileData: buffer, url: '', textureId: '', isMojangSynced: false };
        textureChanged = true;
      }

      await SkinStorageService.saveSkin(workingSkin);

      if (textureChanged) {
        if (blobUrlsRef.current.has(activeSkin.id)) {
          blobUrlsRef.current.delete(activeSkin.id);
        }
      }

      setSkins([...(await SkinStorageService.getStoredSkins(false))]);

      if (textureChanged || variantChanged) {
        const timeSinceLastUpload = Date.now() - lastUploadTimeRef.current;
        if (timeSinceLastUpload < MIN_UPLOAD_INTERVAL) {
          await new Promise((resolve) => setTimeout(resolve, MIN_UPLOAD_INTERVAL - timeSinceLastUpload));
        }

        try {
          const fileData = await getSkinFileData(workingSkin);
          const accessToken = await getValidMinecraftToken();

          if (!accessToken) throw new Error('401');
          {
            const tempFilePath = await invoke<string>('create_temp_file', {
              fileName: `skin_${Date.now()}.png`,
              fileData: Array.from(new Uint8Array(fileData)),
            });

            lastUploadTimeRef.current = Date.now();
            await invoke('upload_skin_to_mojang', {
              filePath: tempFilePath,
              variant: pendingVariant,
              accessToken,
            });

            try {
              const profileResponse = await invoke<ProfileResponse>('get_minecraft_profile_safe', { accessToken });
              if (profileResponse.status === 'Ok' && profileResponse.profile) {
                const profile = profileResponse.profile as any;
                const mojangSkins = profile.skins || [];
                const activeMojangSkin = mojangSkins.find((s: MojangSkin) => s.state === 'ACTIVE');
                if (activeMojangSkin) {
                  const finalSkin: SkinData = {
                    ...workingSkin,
                    url: activeMojangSkin.url || workingSkin.url || '',
                    textureId: activeMojangSkin.id || workingSkin.textureId || '',
                    isMojangSynced: true,
                  };
                  await SkinStorageService.saveSkin(finalSkin);
                  setSkins([...(await SkinStorageService.getStoredSkins(false))]);
                }
              }
            } catch {
              // ignore, the texture is already active locally
            }
          }
        } catch (uploadError) {
          uploadFailure = uploadError;
          void logger.warn('Error subiendo textura editada a Mojang', String(uploadError), 'SkinManager');
        }
      }

      const currentActiveCapeId = capes.find((c) => c.state === 'ACTIVE')?.id ?? 'none';
      if (pendingCapeId !== currentActiveCapeId) {
        if (pendingCapeId === 'none') {
          await handleRemoveCape();
        } else {
          const cape = capes.find((c) => c.id === pendingCapeId);
          if (cape) await handleSelectCape(cape);
        }
      }

      refreshAvatars();
      if (uploadFailure) addToast?.(t(`toast.${skinErrorKey(uploadFailure)}`), 'error');
      else addToast?.(t('toast.updated'), 'success');
      handleCloseEditModal();
    } catch (error) {
      void logger.error('Error guardando cambios de skin', error, 'SkinManager');
      addToast?.(t('toast.saveChangesFailed'), 'error');
    } finally {
      setIsSavingEdits(false);
    }
  }, [
    activeSkin,
    isSavingEdits,
    pendingVariant,
    pendingTextureFile,
    pendingCapeId,
    capes,
    addToast,
    getSkinFileData,
    getValidMinecraftToken,
    handleRemoveCape,
    handleSelectCape,
    handleCloseEditModal,
  ]);

  const onDrop = useCallback((acceptedFiles: File[]) => {
    if (acceptedFiles.length > 0) {
      handleUploadSkin(acceptedFiles[0]);
    }
  }, [handleUploadSkin]);

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    accept: { 'image/png': ['.png'] },
    multiple: false,
    disabled: isUploading,
    noClick: true,
    noKeyboard: false
  });

  const activeSkinTextureForCapes = activeSkin
    ? getSkinUrl(activeSkin)
    : currentUser?.uuid
      ? getBestSkinTextureUrl(currentUser.uuid)
      : '';

  return (
    <div ref={setPageElement} className="h-full w-full relative overflow-hidden animate-fade-in">
      <div className="h-full min-h-0 grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,2.5fr)] gap-8 p-6 overflow-hidden">
        <div className="flex flex-col min-h-0 overflow-hidden">
          <h1 className="font-heading mb-4 text-2xl font-extrabold">
            {t('title')}
          </h1>

          <div className="relative w-full h-[calc(80vh-1rem)] min-h-[280px] flex items-center justify-center">
            {!showEditModal && <SkinPreviewRenderer
              key={`main-preview-${activeSkin?.id ?? 'default'}-${activeSkin?.variant ?? 'classic'}`}
              textureSrc={activeSkinTextureForCapes}
              capeSrc={hasActiveCape ? activeCape?.url : undefined}
              variant={activeSkin?.variant === 'slim' ? 'SLIM' : 'CLASSIC'}
              framing="page"
              className="w-full h-full"
              bleedElement={pageElement}
              nametag={currentUser?.username}
              showDragHint
              subtitle={
                activeSkin ? (
                  activeSkin.isExternal ? (
                    <Button
                      variant="primary"
                      onClick={handleImportExternalSkin}
                      disabled={isImportingExternal}
                      className="pointer-events-auto"
                    >
                      {isImportingExternal ? <Spinner /> : <Save className="h-4 w-4" />}
                      {t('saveToYourSkins')}
                    </Button>
                  ) : (
                    <Button
                      onClick={() => handleOpenEditModal(activeSkin, hasActiveCape ? activeCape?.id ?? null : null)}
                      className="pointer-events-auto"
                    >
                      <Pencil className="h-4 w-4" />
                      {t('editSkin')}
                    </Button>
                  )
                ) : undefined
              }
            />}

            {isUploading && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/70">
                <Spinner className="h-6 w-6" />
              </div>
            )}
          </div>
        </div>

        {/* Contenido scrollable: skins */}
        <div
          {...getRootProps()}
          data-skin-scroll
          className="overflow-y-auto min-h-0 pt-1"
        >
          <input {...getInputProps()} />

          {isDragActive && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90">
              <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-primary px-12 py-8">
                <Upload className="h-8 w-8 text-primary" />
                <p className="font-semibold">{t('dropHere')}</p>
              </div>
            </div>
          )}

          {/* Skins section */}
          <section>
            <h2 className="font-heading mb-3 text-base font-bold">{t('yourSkins')}</h2>

            {isLoadingInitial ? (
              <div className="flex h-40 items-center justify-center">
                <Spinner className="h-6 w-6" />
              </div>
            ) : (
              <VirtualSkinGrid>
                <button
                  type="button"
                  disabled={isUploading}
                  onClick={() => {
                    if (!isUploading) {
                      const input = document.createElement('input');
                      input.type = 'file';
                      input.accept = 'image/png';
                      input.onchange = (e) => {
                        const file = (e.target as HTMLInputElement).files?.[0];
                        if (file) handleUploadSkin(file);
                      };
                      input.click();
                    }
                  }}
                  className="flex aspect-[31/40] w-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-input px-3 text-center transition-colors hover:bg-muted disabled:opacity-50"
                >
                  <Plus className="h-5 w-5 text-muted-foreground" />
                  <span className="text-xs font-semibold">{t('addSkin')}</span>
                  <span className="text-[10px] text-muted-foreground">{t('addSkinHint')}</span>
                </button>

                {externalActiveSkin && (
                  <div
                    className={cn(card, selected)}
                  >
                    <SkinThumbnail src={externalActiveSkin.url} slim={externalActiveSkin.variant === 'slim'} label={externalActiveSkin.name} />
                    <button
                      type="button"
                      aria-label={t('importSkin', { name: externalActiveSkin.name })}
                      disabled={isImportingExternal}
                      onClick={handleImportExternalSkin}
                      className="absolute inset-0 z-10 rounded-xl"
                    />

                    <div className="pointer-events-none absolute left-2 top-2 z-20 rounded bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground">
                      {t('current')}
                    </div>

                    <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-center gap-1 bg-black/90 px-2 py-2 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
                      <p className="text-white text-[11px] font-medium text-center leading-tight">
                        {isImportingExternal ? t('importing') : t('notInLibrary')}
                      </p>
                    </div>
                  </div>
                )}

                {skins.map((skin) => {
                  const isSelected = !externalActiveSkin && selectedSkinId === skin.id;
                  const skinUrl = getSkinUrl(skin);

                  return (
                    <div
                      key={skin.id}
                      className={cn(card, isSelected ? selected : 'hover:border-[#3a3a3a]', isUploading && 'pointer-events-none opacity-50')}
                    >
                      <SkinThumbnail src={skinUrl} slim={skin.variant === 'slim'} label={skin.name} />
                      <button
                        type="button"
                        aria-label={skin.name}
                        aria-pressed={isSelected}
                        disabled={isUploading}
                        onClick={() => handleSelectSkin(skin)}
                        className="absolute inset-0 z-10 rounded-xl"
                      />

                      {!isSelected && (
                        <button
                          type="button"
                          aria-label={t('deleteSkin', { name: skin.name })}
                          disabled={isUploading}
                          onClick={(e) => handleDeleteSkin(skin.id, e)}
                          className="absolute right-2 top-2 z-20 flex h-7 w-7 items-center justify-center rounded-md bg-secondary text-muted-foreground opacity-0 transition hover:bg-destructive hover:text-white group-focus-within:opacity-100 group-hover:opacity-100"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}

                      <div className="pointer-events-none absolute inset-x-0 bottom-0 px-2 py-2 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
                        <p className="truncate text-center text-[11px] font-medium">{skin.name}</p>
                      </div>
                    </div>
                  );
                })}
              </VirtualSkinGrid>
            )}
          </section>
        </div>
      </div>

      {editModal.mounted && activeSkin && (
        <div data-closing={editModal.closing || undefined} className="overlay-motion fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
          <div role="dialog" aria-modal="true" className="flex max-h-[calc(100%-3rem)] w-full max-w-[38rem] flex-col rounded-xl border bg-card">
            <div className="flex items-center justify-between gap-4 border-b px-5 py-4">
              <h2 className="font-heading text-lg font-bold">{t('editingSkin')}</h2>
              <Button variant="ghost" size="icon" onClick={handleCloseEditModal} aria-label={tCommon('close')}>
                <X className="h-4 w-4" />
              </Button>
            </div>

            <div className="min-h-0 overflow-y-auto p-5">
              <div className="flex flex-col gap-6 md:flex-row">
                {/* Preview */}
                <div className="w-full md:w-[16rem] h-[20rem] md:h-[25rem] min-w-0 md:min-w-[16rem] shrink-0 md:self-center">
                  <SkinPreviewRenderer
                    key={`edit-preview-${pendingTexturePreviewUrl ?? activeSkin.id}-${pendingVariant}-${pendingCapeId}`}
                    textureSrc={pendingTexturePreviewUrl ?? getSkinUrl(activeSkin)}
                    capeSrc={pendingCapeId !== 'none' ? capes.find((c) => c.id === pendingCapeId)?.url : undefined}
                    variant={pendingVariant === 'slim' ? 'SLIM' : 'CLASSIC'}
                    framing="modal"
                    showDragHint
                    className="h-full w-full overflow-hidden rounded-lg bg-black"
                  />
                </div>

                {/* Controles */}
                <div className="flex min-w-0 flex-1 flex-col gap-4">
                  <div>
                    <h3 className="mb-2 text-sm font-semibold">{t('texture')}</h3>
                    <label className="inline-flex h-9 items-center gap-2 rounded-lg bg-secondary px-4 text-sm font-semibold transition-colors hover:bg-[#232323] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-primary">
                      <ImageUp className="w-4 h-4" />
                      {t('replaceTexture')}
                      <input type="file" accept="image/png" className="sr-only" onChange={handleEditFileChange} />
                    </label>
                  </div>

                  <div>
                    <h3 className="mb-2 text-sm font-semibold">{t('armType')}</h3>
                    <div className="flex gap-2">
                      {(['classic', 'slim'] as SkinModel[]).map((variant) => (
                        <button
                          key={variant}
                          type="button"
                          aria-pressed={pendingVariant === variant}
                          onClick={() => setPendingVariant(variant)}
                          className={cn('flex h-9 items-center gap-2 rounded-lg px-3 text-sm font-medium transition-colors', pendingVariant === variant ? 'bg-secondary' : 'text-muted-foreground hover:bg-muted')}
                        >
                          <span className={cn('h-4 w-4 rounded-full', pendingVariant === variant ? 'border-[5px] border-primary' : 'border-2 border-[#444]')} />
                          {variant === 'classic' ? 'Wide' : 'Slim'}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <h3 className="mb-2 text-sm font-semibold">{t('cape')}</h3>

                    {isLoadingCapes ? (
                      <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                        <Spinner className="h-3.5 w-3.5" />
                        {t('loadingCapes')}
                      </div>
                    ) : capes.length === 0 ? (
                      <div className="flex items-start gap-2 rounded-lg bg-muted px-3 py-2.5">
                        <Info className="w-4 h-4 shrink-0 mt-0.5 text-muted-foreground" />
                        <p className="text-xs leading-snug text-muted-foreground">
                          {t('noCapesHint')}
                        </p>
                      </div>
                    ) : (
                      <div className="grid grid-cols-[repeat(4,max-content)] gap-2">
                        <button
                          onClick={() => setPendingCapeId('none')}
                          title={t('noCape')}
                          style={{ width: CAPE_SPRITE_WIDTH + 4, height: CAPE_SPRITE_HEIGHT + 4 }}
                          className={cn('flex shrink-0 items-center justify-center rounded-lg border-2 bg-black', pendingCapeId === 'none' ? 'border-primary' : 'border-border hover:border-[#3a3a3a]')}
                        >
                          <X className="h-4 w-4 text-muted-foreground" />
                        </button>
                        {capes.map((cape) => (
                          <button
                            key={cape.id}
                            onClick={() => setPendingCapeId(cape.id)}
                            title={cape.alias}
                            style={{ width: CAPE_SPRITE_WIDTH + 4, height: CAPE_SPRITE_HEIGHT + 4 }}
                            className={cn('shrink-0 overflow-hidden rounded-lg border-2 bg-black', pendingCapeId === cape.id ? 'border-primary' : 'border-border hover:border-[#3a3a3a]')}
                          >
                            <CapeSprite url={cape.url} alt={cape.alias} />
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 border-t px-5 py-4">
              <Button variant="outline" onClick={handleCloseEditModal} disabled={isSavingEdits}>
                <X className="h-4 w-4" />
                {tCommon('cancel')}
              </Button>
              <Button variant="primary" onClick={handleSaveSkinEdits} disabled={isSavingEdits}>
                {isSavingEdits ? <Spinner /> : <Save className="h-4 w-4" />}
                {t('saveSkin')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
