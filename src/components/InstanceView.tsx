import React, { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import LaunchButton from './LaunchButton';
import AppBackground from '@/components/AppBackground';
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
  onReloadDistribution: () => Promise<void>;
  instanceId: string;
  distribution: DistributionManifest;
  onLaunch: (instance: any) => Promise<void>;
  isJavaInstalling?: boolean;
}

// Global cache for videos per instance
const videoCache = new Map<string, { assetUrl: string; loaded: boolean }>();

const InstanceView: React.FC<InstanceViewProps> = ({
  instanceId,
  distribution,
  onReloadDistribution,
  onLaunch,
  isJavaInstalling = false,
}) => {
  const { t } = useTranslation('instance');
  const [isVisible, setIsVisible] = useState(false);
  const [localVideoPath, setLocalVideoPath] = useState<string | null>(null);
  const [videoLoaded, setVideoLoaded] = useState(false);
  const [showTitle, setShowTitle] = useState(true);
  const [isReloading, setIsReloading] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const animatedBackgrounds = useAnimatedBackgrounds();
  useBackgroundVideoPlayback(videoRef, localVideoPath);

  const instance = distribution.instances.find(inst => inst.id === instanceId);

  // Animate on instance change
  useEffect(() => {
    if (instanceId) {
      setIsVisible(false);
      const timer = setTimeout(() => setIsVisible(true), 50);
      return () => clearTimeout(timer);
    }
  }, [instanceId]);

  // Download video when background_video is available
  useEffect(() => {
    if (!animatedBackgrounds) {
      setLocalVideoPath(null);
      setVideoLoaded(false);
      setShowTitle(true);
      return;
    }
    let cancelled = false;
    const cacheKey = `${instanceId}-${instance?.background_video}`;
    const cached = videoCache.get(cacheKey);

    // If we have the video cached, use it directly
    if (cached) {
      setLocalVideoPath(cached.assetUrl);
      setVideoLoaded(cached.loaded);
      setShowTitle(!cached.loaded); // Only show the title if it wasn't loaded
      return;
    }

    // If there's no cache, reset states only if the instance changed
    if (!cached) {
      setVideoLoaded(false);
      setShowTitle(true);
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

  // Fade out the title when the video is loaded
  useEffect(() => {
    if (videoLoaded) {
      const timer = setTimeout(() => {
        setShowTitle(false);
      }, 500); // Wait 500ms before starting the fade
      return () => clearTimeout(timer);
    }
  }, [videoLoaded]);

  if (!instance) {
    return (
      <div className={`flex items-center justify-center h-full transition-all duration-500 ${isVisible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-4'}`}>
        <div className="text-center">
          <h2 className="text-2xl font-bold text-white mb-4">
            {t('notFound.title')}
          </h2>
          <p className="text-gray-300">
            {t('notFound.body')}
          </p>
        </div>
      </div>
    );
  }


  return (
    <div className="relative h-full w-full overflow-hidden">
      <AppBackground>
        {animatedBackgrounds && localVideoPath ? (
          <video
            key={localVideoPath}
            ref={videoRef}
            autoPlay
            loop
            muted
            playsInline
            className="w-full h-full object-cover"
            style={{ 
              position: 'absolute', 
              top: 0, 
              left: 0, 
              width: '100%', 
              height: '100%',
              opacity: 0.8,
              filter: 'blur(2px)'
            }}
            onError={(e) => {
              void logger.error('Error loading video', e, 'InstanceView');
            }}
            onLoadedData={() => {
              setVideoLoaded(true);
              // Update cache when the video loads
              const cacheKey = `${instanceId}-${instance?.background_video}`;
              if (videoCache.has(cacheKey)) {
                videoCache.set(cacheKey, { assetUrl: localVideoPath, loaded: true });
              }
            }}
          >
            <source src={localVideoPath} type="video/mp4" />
            {t('videoUnsupported')}
          </video>
        ) : null}
      </AppBackground>

      {/* Instance title - fades out once the video is loaded */}
      {showTitle && instance && (
        <div 
          className={`absolute inset-0 z-15 flex items-center justify-center transition-all duration-700 ${
            videoLoaded ? 'opacity-0' : isVisible ? 'opacity-100 translate-y-0 scale-100' : 'opacity-0 translate-y-8 scale-95'
          }`}
          style={{
            fontFamily: '"Bebas Neue", cursive, sans-serif'
          }}
        >
          <h1 className="font-display text-6xl md:text-8xl font-bold text-white drop-shadow-2xl tracking-wider">
            {instance.name}
          </h1>
        </div>
      )}


      <div className="relative z-20 h-full flex flex-col">
        {/* Spacer to push the content down */}
        <div className="flex-1" />
        
        {/* Tags and button at the bottom */}
        <div className={`pb-12 flex flex-col items-center gap-6 transition-all duration-700 ${isVisible ? 'opacity-100 translate-y-0 scale-100' : 'opacity-0 translate-y-8 scale-95'}`}>
          {/* Tags */}
          <div className="flex items-center justify-center space-x-4 mb-4">
            <span 
              className="px-4 py-2 rounded-2xl border flex items-center space-x-2 shadow-xl backdrop-blur-xl transition-all duration-500 ease-out"
              style={{
                background: 'rgba(0, 0, 0, 0.6)',
                backdropFilter: 'blur(24px)',
                WebkitBackdropFilter: 'blur(24px)',
                boxShadow: '0 8px 32px 0 rgba(0, 0, 0, 0.7)',
                borderColor: 'rgba(255, 255, 255, 0.2)',
                borderWidth: '1px'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.35)';
                e.currentTarget.style.background = 'rgba(0, 0, 0, 0.65)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.2)';
                e.currentTarget.style.background = 'rgba(0, 0, 0, 0.6)';
              }}
            >
              <img src={minecraftIcon} alt="Minecraft" className="w-4 h-4 filter brightness-0 invert" />
              <span className="text-white font-semibold text-sm">{instance.minecraft_version}</span>
            </span>
            <button
              type="button"
              disabled={isReloading}
              title={t('reloadDistribution')}
              onClick={async () => {
                setIsReloading(true);
                await onReloadDistribution();
                setIsReloading(false);
              }}
              className="flex items-center gap-2 cursor-pointer px-4 py-2 rounded-2xl border shadow-xl backdrop-blur-xl transition-all duration-500 ease-out"
              style={{
                background: 'rgba(0, 0, 0, 0.6)',
                backdropFilter: 'blur(24px)',
                WebkitBackdropFilter: 'blur(24px)',
                boxShadow: '0 8px 32px 0 rgba(0, 0, 0, 0.7)',
                borderColor: 'rgba(255, 255, 255, 0.2)',
                borderWidth: '1px'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.35)';
                e.currentTarget.style.background = 'rgba(0, 0, 0, 0.65)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.2)';
                e.currentTarget.style.background = 'rgba(0, 0, 0, 0.6)';
              }}
            >
              <span className="text-white font-semibold text-sm">v{instance.version}</span>
              <RefreshCw className={`w-3.5 h-3.5 text-white/70 ${isReloading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="flex flex-col items-center gap-4">
            <div className="flex flex-col items-center gap-2">
              <LaunchButton
                onLaunch={() => onLaunch(instance)}
                className="text-center"
                isJavaInstalling={isJavaInstalling}
                instanceId={instanceId}
              />
              <PlayTimeStats instanceId={instanceId} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};



export default InstanceView;
