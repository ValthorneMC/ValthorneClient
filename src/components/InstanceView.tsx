import React, { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import LaunchButton from './LaunchButton';
import { logger } from '@/utils/logger';
import PlayTimeStats from './PlayTimeStats';
import { useAnimatedBackgrounds } from '@/hooks/useAnimatedBackgrounds';
import { useBackgroundVideoPlayback } from '@/hooks/useBackgroundVideoPlayback';


import minecraftIcon from '@/assets/icons/minecraft.svg';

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

interface InstanceViewProps {
  progress: number | null;
  onReloadDistribution: () => Promise<void>;
  instanceId: string;
  distribution: DistributionManifest;
  onLaunch: (instance: any, signal: AbortSignal, launchId: number) => Promise<boolean>;
  isJavaInstalling?: boolean;
}

// Global cache for videos per instance
const videoCache = new Map<string, { assetUrl: string; loaded: boolean }>();

const InstanceView: React.FC<InstanceViewProps> = ({
  instanceId,
  distribution,
  onReloadDistribution,
  onLaunch,
  progress,
  isJavaInstalling = false,
}) => {
  const { t } = useTranslation('instance');
  const [localVideoPath, setLocalVideoPath] = useState<string | null>(null);
  const [videoLoaded, setVideoLoaded] = useState(false);
  const [isReloading, setIsReloading] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const animatedBackgrounds = useAnimatedBackgrounds();
  useBackgroundVideoPlayback(videoRef, localVideoPath);

  const instance = distribution.instances.find(inst => inst.id === instanceId);

  // Download video when background_video is available
  useEffect(() => {
    if (!animatedBackgrounds) {
      setLocalVideoPath(null);
      setVideoLoaded(false);
      return;
    }
    let cancelled = false;
    const cacheKey = `${instanceId}-${instance?.background_video}`;
    const cached = videoCache.get(cacheKey);

    // If we have the video cached, use it directly
    if (cached) {
      setLocalVideoPath(cached.assetUrl);
      setVideoLoaded(cached.loaded);
      return;
    }

    // If there's no cache, reset states only if the instance changed
    if (!cached) {
      setVideoLoaded(false);
    }

    if (instance?.background_video && instanceId) {
      invoke<string>('get_instance_background_video', {
        instanceId: instanceId,
        videoPath: instance.background_video
      })
        .then((localPath) => {
          // Stream directly from disk via the asset protocol instead of pulling the whole
          // file across IPC as bytes.
          if (cancelled) return;
          const assetUrl = convertFileSrc(localPath);
          setLocalVideoPath(assetUrl);
          // Save to cache without marking as loaded yet (will be marked when the video loads)
          videoCache.set(cacheKey, { assetUrl, loaded: false });
        })
        .catch((error) => {
          if (cancelled) return;
          void logger.error('Error downloading video', error, 'InstanceView');
          setLocalVideoPath(null);
        });
    } else {
      setLocalVideoPath(null);
    }
    return () => { cancelled = true; };
  }, [instance?.background_video, instanceId, animatedBackgrounds]);

  if (!instance) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
        <h2 className="text-lg font-semibold">{t('notFound.title')}</h2>
        <p className="text-sm text-muted-foreground">{t('notFound.body')}</p>
      </div>
    );
  }

  const chip = 'flex h-11 items-center gap-2 rounded-xl border border-white/15 bg-black/75 px-4 text-base font-bold';

  return (
    <div className="relative h-full w-full overflow-hidden bg-black">
      {animatedBackgrounds && localVideoPath && (
        <video
          key={localVideoPath}
          ref={videoRef}
          autoPlay
          loop
          muted
          playsInline
          className={cn('absolute inset-0 h-full w-full object-cover transition-opacity duration-500', videoLoaded ? 'opacity-50' : 'opacity-0')}
          onError={(e) => {
            void logger.error('Error loading video', e, 'InstanceView');
          }}
          onLoadedData={() => {
            setVideoLoaded(true);
            const cacheKey = `${instanceId}-${instance?.background_video}`;
            if (videoCache.has(cacheKey)) {
              videoCache.set(cacheKey, { assetUrl: localVideoPath, loaded: true });
            }
          }}
        >
          <source src={localVideoPath} type="video/mp4" />
          {t('videoUnsupported')}
        </video>
      )}

      <div className="relative flex h-full flex-col items-center justify-end gap-4 pb-12">
        <div className="flex items-center gap-3">
          <span className={chip}>
            <img src={minecraftIcon} alt="Minecraft" className="h-4 w-4 brightness-0 invert" />
            {instance.minecraft_version}
          </span>
          <button
            type="button"
            disabled={isReloading}
            aria-label={t('reloadDistribution')}
            onClick={async () => {
              setIsReloading(true);
              // Long enough for the fade to be seen even when the answer is instant
              await Promise.all([onReloadDistribution(), new Promise((resolve) => setTimeout(resolve, 450))]);
              setIsReloading(false);
            }}
            className={cn(chip, 'transition-colors hover:border-primary hover:bg-black hover:text-primary')}
          >
            <span className={cn('transition-[opacity,filter] duration-300', isReloading && 'opacity-0 blur-sm')}>v{instance.version}</span>
          </button>
        </div>

        <LaunchButton
          onLaunch={(signal, launchId) => onLaunch(instance, signal, launchId)}
          isJavaInstalling={isJavaInstalling}
          instanceId={instanceId}
          progress={progress}
        />

        <div className="h-5 text-xs text-muted-foreground">
          <PlayTimeStats instanceId={instanceId} />
        </div>
      </div>
    </div>
  );
};

export default InstanceView;
