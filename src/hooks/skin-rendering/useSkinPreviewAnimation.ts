// Click impulse and damage flash ported from Modrinth; the character itself is driven by
// PlayerAnimator. Per-frame values live in refs and are updated from the render loop.

import { useCallback, useRef } from 'react';
import type { Object3D } from 'three';

import { PlayerAnimator } from '@/lib/skin-rendering/cem/player-animator';

const CLICK_IMPULSE_MAX_ENERGY = 5;
const CLICK_IMPULSE_ENERGY_PER_CLICK = 1;
const DAMAGE_FLASH_MIN_CLICKS_PER_SECOND = 2;
const CLICK_IMPULSE_DECAY_PER_SECOND =
  DAMAGE_FLASH_MIN_CLICKS_PER_SECOND * CLICK_IMPULSE_ENERGY_PER_CLICK;
const CLICK_IMPULSE_BASE_SPEED = 18;
const CLICK_IMPULSE_SPEED_BOOST = 7;
const CLICK_IMPULSE_OFFSET_X = 0.035;
const CLICK_IMPULSE_ROTATION_Z = 0.055;
const CLICK_IMPULSE_SCALE_X = 0.018;
const CLICK_IMPULSE_SCALE_Y = 0.025;
const DAMAGE_FLASH_DURATION_SECONDS = 0.2;
const DAMAGE_FLASH_REPEAT_DELAY_SECONDS = 0.5;
const DAMAGE_FLASH_MAX_INTENSITY = 0.7;

interface SkinPreviewAnimationImpulse {
  clickImpulseOffsetX: number;
  clickImpulseRotationZ: number;
  clickImpulseScaleX: number;
  clickImpulseScaleY: number;
  damageFlashIntensity: number;
}

export function useSkinPreviewAnimation(scripted: boolean) {
  const animatorRef = useRef<PlayerAnimator | null>(null);

  const impulseRef = useRef<SkinPreviewAnimationImpulse>({
    clickImpulseOffsetX: 0,
    clickImpulseRotationZ: 0,
    clickImpulseScaleX: 1,
    clickImpulseScaleY: 1,
    damageFlashIntensity: 0,
  });
  const clickImpulseEnergyRef = useRef(0);
  const clickImpulsePhaseRef = useRef(0);
  const damageFlashRemainingRef = useRef(0);
  const damageFlashCooldownRef = useRef(0);

  const initializeAnimations = useCallback(
    (loadedScene: Object3D) => {
      animatorRef.current = new PlayerAnimator(loadedScene, scripted);
    },
    [scripted],
  );

  const triggerDamageFlash = useCallback(() => {
    damageFlashRemainingRef.current = DAMAGE_FLASH_DURATION_SECONDS;
    damageFlashCooldownRef.current = DAMAGE_FLASH_DURATION_SECONDS + DAMAGE_FLASH_REPEAT_DELAY_SECONDS;
    impulseRef.current.damageFlashIntensity = DAMAGE_FLASH_MAX_INTENSITY;
  }, []);

  const addClickImpulse = useCallback(() => {
    clickImpulseEnergyRef.current = Math.min(
      CLICK_IMPULSE_MAX_ENERGY,
      clickImpulseEnergyRef.current + CLICK_IMPULSE_ENERGY_PER_CLICK,
    );

    if (
      clickImpulseEnergyRef.current >= CLICK_IMPULSE_MAX_ENERGY &&
      damageFlashCooldownRef.current <= 0
    ) {
      triggerDamageFlash();
    }
  }, [triggerDamageFlash]);

  const playClickInteraction = useCallback(() => {
    addClickImpulse();
    animatorRef.current?.swing();
  }, [addClickImpulse]);

  const cleanupAnimationState = useCallback(() => {
    animatorRef.current?.dispose();
    animatorRef.current = null;
    damageFlashRemainingRef.current = 0;
    damageFlashCooldownRef.current = 0;
    impulseRef.current.damageFlashIntensity = 0;
  }, []);

  // Update per-frame values; called every animation frame by the render loop.
  const update = useCallback((delta: number) => {
    animatorRef.current?.update(delta);

    // Click impulse
    const energy = Math.max(
      0,
      clickImpulseEnergyRef.current - CLICK_IMPULSE_DECAY_PER_SECOND * delta,
    );
    clickImpulseEnergyRef.current = energy;

    if (energy <= 0) {
      impulseRef.current.clickImpulseOffsetX = 0;
      impulseRef.current.clickImpulseRotationZ = 0;
      impulseRef.current.clickImpulseScaleX = 1;
      impulseRef.current.clickImpulseScaleY = 1;
    } else {
      const intensity = energy / CLICK_IMPULSE_MAX_ENERGY;
      clickImpulsePhaseRef.current +=
        delta * (CLICK_IMPULSE_BASE_SPEED + energy * CLICK_IMPULSE_SPEED_BOOST);

      const shake = Math.sin(clickImpulsePhaseRef.current) * intensity;
      const squash = Math.abs(Math.sin(clickImpulsePhaseRef.current * 1.7)) * intensity;

      impulseRef.current.clickImpulseOffsetX = shake * CLICK_IMPULSE_OFFSET_X;
      impulseRef.current.clickImpulseRotationZ = shake * CLICK_IMPULSE_ROTATION_Z;
      impulseRef.current.clickImpulseScaleX = 1 + squash * CLICK_IMPULSE_SCALE_X;
      impulseRef.current.clickImpulseScaleY = 1 - squash * CLICK_IMPULSE_SCALE_Y;
    }

    // Damage flash
    damageFlashCooldownRef.current = Math.max(0, damageFlashCooldownRef.current - delta);

    if (damageFlashRemainingRef.current <= 0) {
      impulseRef.current.damageFlashIntensity = 0;
    } else {
      damageFlashRemainingRef.current = Math.max(0, damageFlashRemainingRef.current - delta);
      impulseRef.current.damageFlashIntensity =
        DAMAGE_FLASH_MAX_INTENSITY * (damageFlashRemainingRef.current / DAMAGE_FLASH_DURATION_SECONDS);
    }
  }, []);

  return {
    impulseRef,
    cleanupAnimationState,
    initializeAnimations,
    playClickInteraction,
    update,
  };
}
