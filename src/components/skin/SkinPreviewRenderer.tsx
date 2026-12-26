// Ported from Modrinth (packages/ui/src/components/skin/SkinPreviewRenderer.vue).
// Modrinth uses @tresjs/core (a Vue reconciler for Three.js) to declaratively describe the
// scene graph and drive a render loop. Since this is a React project (no Vue reconciler
// available), this component owns a plain Three.js WebGLRenderer/Scene/PerspectiveCamera
// directly and drives the render loop itself with requestAnimationFrame - the
// scene/animation/fit/controls *logic* ported into the hooks in `@/hooks/skin-rendering`
// is unchanged, only the "glue" that wires it to the DOM/render loop differs.

import { NameTag } from './NameTag';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Rotate3d } from 'lucide-react';
import {
  WebGLRenderer,
  Scene,
  PerspectiveCamera,
  Group,
  Mesh,
  SRGBColorSpace,
  NoToneMapping,
  AmbientLight,
  DirectionalLight,
  CircleGeometry,
  ShaderMaterial,
  Vector3,
} from 'three';
import { startPreviewLoop } from '@/lib/skin-rendering/preview-loop';
import type { Object3D } from 'three';

import {
  useSkinPreviewAnimation,
  useSkinPreviewControls,
  useSkinPreviewFit,
  useSkinPreviewLoading,
  useSkinPreviewScene,
} from '@/hooks/skin-rendering';
import { ClassicPlayerModel, SlimPlayerModel } from '@/lib/skin-rendering/models';
import { createRadialSpotlightShader, createDamageFlashUpdater } from '@/lib/skin-rendering/skin-preview-shader';
import type {
  SkinPreviewFitPadding,
  SkinPreviewFraming,
} from '@/lib/skin-rendering/types';

// Space between the top of the head and its name tag, in CSS pixels.
const NAMETAG_GAP = 10;

export interface SkinPreviewRendererProps {
  textureSrc: string;
  capeSrc?: string;
  variant?: 'SLIM' | 'CLASSIC' | 'UNKNOWN';
  fit?: boolean;
  lockFit?: boolean;
  framing?: SkinPreviewFraming;
  fitZoom?: number;
  fitPadding?: Partial<SkinPreviewFitPadding>;
  initialRotation?: number;
  className?: string;
  interactive?: boolean;
  /** Larger positioned element to draw over, so props are not cut at the preview's own edges. */
  bleedElement?: HTMLElement | null;
  /** Floating label with the username, Minecraft nameplate style (like on Modrinth). */
  nametag?: string;
  /** Floating content below the model (e.g. an "Edit skin" button), overlaid on the canvas. */
  subtitle?: React.ReactNode;
  /** Shows the "Drag to rotate" hint overlaid on the canvas. */
  showDragHint?: boolean;
}

export const SkinPreviewRenderer: React.FC<SkinPreviewRendererProps> = ({
  textureSrc,
  capeSrc,
  variant = 'CLASSIC',
  fit,
  lockFit = true,
  framing = 'page',
  fitZoom = 1,
  fitPadding,
  initialRotation = 15.75,
  className = '',
  interactive = true,
  bleedElement,
  nametag,
  subtitle,
  showDragHint = false,
}) => {
  const { t } = useTranslation('skins');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [canvasElement, setCanvasElement] = useState<HTMLCanvasElement | null>(null);
  const bleeds = bleedElement !== undefined;
  const [containerElement, setContainerElement] = useState<HTMLElement | null>(null);

  const interactionUntil = useRef(0);
  const damageFlash = useRef<(value: number) => void>(() => {});
  const [active, setActive] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let intersecting = false;
    const update = () => setActive(intersecting && !document.hidden);
    const observer = new IntersectionObserver(([entry]) => {
      intersecting = entry.isIntersecting;
      update();
    }, { rootMargin: '150px' });
    observer.observe(container);
    document.addEventListener('visibilitychange', update);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  const rendererRef = useRef<WebGLRenderer | null>(null);
  const threeSceneRef = useRef<Scene | null>(null);
  const cameraRef = useRef<PerspectiveCamera | null>(null);
  const modelGroupOuterRef = useRef<Group | null>(null);
  const modelGroupInnerRef = useRef<Group | null>(null);
  const spotlightMeshRef = useRef<Mesh | null>(null);
  const currentModelChildRef = useRef<Object3D | null>(null);

  const selectedModelSrc = variant === 'SLIM' ? SlimPlayerModel : ClassicPlayerModel;

  const {
    cleanupAnimationState,
    impulseRef,
    initializeAnimations,
    playClickInteraction,
    update: updateAnimation,
  } = useSkinPreviewAnimation(interactive);

  const { modelRotationRef, onCanvasClick, onPointerDown, onPointerMove, onPointerUp } =
    useSkinPreviewControls({
      initialRotation,
      onClickWithoutDrag: () => {
        if (interactive) playClickInteraction();
      },
    });

  const { isModelLoaded, isTextureLoaded, modelCenter, modelSize, scene, error, retry } = useSkinPreviewScene({
    enabled: active,
    selectedModelSrc,
    textureSrc,
    capeSrc,
    initializeAnimations,
    cleanupAnimationState,
  });

  const {
    cameraConfig,
    hasResolvedFit,
    modelGroupPosition,
    modelGroupScale,
    modelOffset,
    spotlightPosition,
    spotlightScale,
  } = useSkinPreviewFit({
    containerElement,
    fit,
    lockFit,
    framing,
    fitZoom,
    fitPadding,
    scale: undefined,
    fov: undefined,
    modelRotationRef,
    modelCenter,
    modelSize,
    isModelLoaded,
  });

  const isReady = isModelLoaded && isTextureLoaded && hasResolvedFit;
  const renderable = active && isReady && !error;
  const { isPreviewVisible, showLoading } = useSkinPreviewLoading(isReady || !!error);

  const radialSpotlightShader = useMemo(() => createRadialSpotlightShader(), []);

  const nametagRef = useRef<HTMLDivElement>(null);
  const headHeight = modelSize[1] / 2;
  const baseTransformRef = useRef({ position: modelGroupPosition, scale: modelGroupScale, offset: modelOffset, headHeight });
  baseTransformRef.current = { position: modelGroupPosition, scale: modelGroupScale, offset: modelOffset, headHeight };

  useEffect(() => {
    // Right after the keyed remount the state still holds the outgoing idle canvas.
    if (!renderable || canvasElement?.dataset.ready !== 'true') return;

    const renderer = new WebGLRenderer({
      canvas: canvasElement,
      alpha: true,
      antialias: false,
      powerPreference: 'low-power',
    });
    renderer.outputColorSpace = SRGBColorSpace;
    renderer.toneMapping = NoToneMapping;
    renderer.toneMappingExposure = 10.0;
    rendererRef.current = renderer;

    const scene3 = new Scene();
    threeSceneRef.current = scene3;

    const camera = new PerspectiveCamera(35, 1, 0.05, 1000);
    cameraRef.current = camera;

    const ambientLight = new AmbientLight(0xffffff, 2);
    const directionalLight = new DirectionalLight(0xffffff, 1.2);
    directionalLight.position.set(-3, 4, -2);
    scene3.add(ambientLight, directionalLight);

    const outerGroup = new Group();
    const innerGroup = new Group();
    outerGroup.add(innerGroup);
    scene3.add(outerGroup);
    modelGroupOuterRef.current = outerGroup;
    modelGroupInnerRef.current = innerGroup;

    const spotlightGeometry = new CircleGeometry(1, 128);
    const spotlightMaterial = new ShaderMaterial(radialSpotlightShader);
    const spotlightMesh = new Mesh(spotlightGeometry, spotlightMaterial);
    spotlightMesh.rotation.set(-Math.PI / 2, 0, 0);
    scene3.add(spotlightMesh);
    spotlightMeshRef.current = spotlightMesh;

    const headTop = new Vector3();
    const stopLoop = startPreviewLoop(delta => {
      updateAnimation(delta);

      const impulse = impulseRef.current;

      const { position, scale, offset, headHeight } = baseTransformRef.current;
      outerGroup.rotation.set(0, modelRotationRef.current, impulse.clickImpulseRotationZ);
      outerGroup.position.set(position[0] + impulse.clickImpulseOffsetX, position[1], position[2]);
      outerGroup.scale.set(scale[0] * impulse.clickImpulseScaleX, scale[1] * impulse.clickImpulseScaleY, scale[2]);
      innerGroup.position.set(...offset);

      const container = containerRef.current;
      if (rendererRef.current && cameraRef.current && container) {
        const canvas = rendererRef.current.domElement;
        const width = canvas.clientWidth || 1;
        const height = canvas.clientHeight || 1;
        if (canvas.width !== width || canvas.height !== height) {
          rendererRef.current.setSize(width, height, false);
        }

        // Frame the model on the preview box; a bleeding canvas just sees further around it.
        const box = container.getBoundingClientRect();
        const area = canvas.getBoundingClientRect();
        const boxWidth = box.width || 1;
        const boxHeight = box.height || 1;
        cameraRef.current.aspect = boxWidth / boxHeight;
        cameraRef.current.setViewOffset(
          boxWidth,
          boxHeight,
          area.left - box.left,
          area.top - box.top,
          width,
          height,
        );

        damageFlash.current(impulse.damageFlashIntensity);

        rendererRef.current.render(scene3, cameraRef.current);

        const tag = nametagRef.current;
        if (tag) {
          headTop.set(position[0], position[1] + headHeight * outerGroup.scale.y, position[2]).project(cameraRef.current);
          const x = ((headTop.x + 1) / 2) * width + area.left - box.left;
          const y = ((1 - headTop.y) / 2) * height + area.top - box.top;
          tag.style.transform = `translate(${Math.round(x)}px, ${Math.round(y) - NAMETAG_GAP}px) translate(-50%, -100%)`;
          tag.style.visibility = 'visible';
        }
      }
    }, () => performance.now() < interactionUntil.current);

    return () => {
      stopLoop();
      spotlightGeometry.dispose();
      spotlightMaterial.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      currentModelChildRef.current = null;
      rendererRef.current = null;
      threeSceneRef.current = null;
      cameraRef.current = null;
      modelGroupOuterRef.current = null;
      modelGroupInnerRef.current = null;
      spotlightMeshRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renderable, canvasElement]);

  // Swap the loaded skin model into the inner group whenever `scene` changes.
  useEffect(() => {
    const inner = modelGroupInnerRef.current;
    if (!inner) return;

    if (currentModelChildRef.current) {
      inner.remove(currentModelChildRef.current);
      currentModelChildRef.current = null;
    }

    if (scene) {
      inner.add(scene);
      currentModelChildRef.current = scene;
    }
    // Also re-run once the renderer/groups exist (`renderable`): the model can finish
    // loading before the lazy-mounted WebGL setup effect has populated `modelGroupInnerRef`.
    damageFlash.current = createDamageFlashUpdater(scene);
  }, [scene, renderable, canvasElement]);

  // Apply camera fov/position/lookAt whenever the computed fit changes.
  useEffect(() => {
    const camera = cameraRef.current;
    if (!camera) return;

    camera.fov = cameraConfig.fov;
    camera.position.set(...cameraConfig.position);
    camera.lookAt(...cameraConfig.target);
    camera.updateProjectionMatrix();
    // Also re-run once the camera exists (`renderable`, see note on the scene-attach effect).
  }, [cameraConfig, renderable, canvasElement]);

  // Apply spotlight position/scale whenever fit changes.
  useEffect(() => {
    const mesh = spotlightMeshRef.current;
    if (!mesh) return;

    mesh.position.set(...spotlightPosition);
    mesh.scale.set(...spotlightScale);
    // Also re-run once the spotlight mesh exists (`renderable`, see note above).
  }, [spotlightPosition, spotlightScale, renderable, canvasElement]);

  // Keep the container element ref for the fit hook's ResizeObserver.
  useEffect(() => {
    setContainerElement(containerRef.current);
  }, []);

  const keepSmooth = () => {
    interactionUntil.current = performance.now() + 2000;
  };
  const pointerHandlers = interactive
    ? {
        onPointerDown: (event: React.PointerEvent) => {
          keepSmooth();
          onPointerDown(event);
        },
        onPointerMove: (event: React.PointerEvent) => {
          if (event.buttons) keepSmooth();
          onPointerMove(event);
        },
        onPointerUp,
        onPointerLeave: onPointerUp,
        onClick: () => {
          keepSmooth();
          onCanvasClick();
        },
      }
    : {};

  const canvas = (
    <canvas
      key={renderable ? 'ready' : 'idle'}
      ref={setCanvasElement}
      data-ready={renderable}
      className={`w-full h-full block transition-opacity duration-500 ${
        bleeds ? 'absolute inset-0 z-30 pointer-events-none' : ''
      } ${isPreviewVisible ? 'opacity-100' : 'opacity-0'}`}
      style={{ imageRendering: 'pixelated' }}
    />
  );

  return (
    <div
      ref={containerRef}
      className={`relative w-full h-full overflow-hidden cursor-grab active:cursor-grabbing ${className}`}
      {...pointerHandlers}
    >
      {bleeds ? bleedElement && createPortal(canvas, bleedElement) : canvas}

      {active && !error && showLoading && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-white" />
        </div>
      )}

      {active && error && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-4 text-center text-sm text-white/70" role="alert">
          <p>{t('previewUnavailable')}</p>
          <button type="button" className="rounded-lg bg-secondary px-3 py-2 text-foreground" onClick={event => { event.stopPropagation(); retry(); }}>{t('retryPreview')}</button>
        </div>
      )}

      {nametag && <NameTag ref={nametagRef} name={nametag} visible={isPreviewVisible && !error} />}

      {showDragHint && (
        <div className="absolute inset-x-0 bottom-[14%] flex items-center justify-center pointer-events-none z-10">
          <span className="flex items-center gap-1.5 text-sm font-medium text-white/70">
            <Rotate3d className="w-4 h-4 shrink-0" />
            {t('dragToRotate')}
          </span>
        </div>
      )}

      {subtitle && (
        <div
          className="absolute inset-x-0 bottom-[3%] flex items-center justify-center z-10"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          {subtitle}
        </div>
      )}
    </div>
  );
};
