import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Square, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { cancelLaunch, startLaunch, stopGame, useLaunch, type LaunchRun } from '@/services/launchStore';

interface LaunchButtonProps {
	onLaunch: LaunchRun;
	disabled?: boolean;
	className?: string;
	isJavaInstalling?: boolean;
	instanceId?: string;
	/** Download progress of this launch, 0-100. Null while there is nothing to measure. */
	progress?: number | null;
}

/** How long the button has to be held to close the game. */
export const HOLD_MS = 900;

// Traces the button's outline from the top centre, clockwise (button is 432 x 90)
const OUTLINE = 'M216 1H413A18 18 0 0 1 431 19V71A18 18 0 0 1 413 89H19A18 18 0 0 1 1 71V19A18 18 0 0 1 19 1Z';

/**
 * The border fills as files arrive, led by a small glint, and dissolves once the game runs.
 * Holding the button to stop the game fills it again, in red.
 */
function ProgressRing({ progress, done, holding }: { progress: number | null; done: boolean; holding: boolean }) {
	const waiting = progress === null;
	const line = { d: OUTLINE, pathLength: 100, fill: 'none', strokeLinecap: 'round' as const };
	const smooth = 'transition-[stroke-dasharray,stroke-dashoffset] duration-300 ease-linear';
	return (
		<svg
			aria-hidden="true"
			viewBox="0 0 432 90"
			preserveAspectRatio="none"
			className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
		>
			<g className={cn('transition-opacity duration-1000', done && 'opacity-0')}>
			{!waiting && <path {...line} stroke="var(--primary)" strokeWidth="2" strokeDasharray={`${progress} 100`} className={smooth} />}
			<path
				{...line}
				stroke="#fff1bd"
				strokeWidth="2.5"
				strokeDasharray={waiting ? '10 90' : '3 97'}
				strokeDashoffset={waiting ? undefined : 3 - progress}
				className={waiting ? 'ring-seek' : smooth}
				style={{ filter: 'drop-shadow(0 0 5px var(--primary))' }}
			/>
			</g>
			<path
				{...line}
				strokeLinecap="butt"
				stroke="var(--destructive)"
				strokeWidth="3"
				strokeDasharray={holding ? '100 100' : '0 100'}
				style={{ transition: `stroke-dasharray ${holding ? HOLD_MS : 180}ms linear` }}
			/>
		</svg>
	);
}

const formatTime = (seconds: number): string => {
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	const secs = seconds % 60;
	if (hours > 0) return `${hours}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
	return `${minutes}:${secs.toString().padStart(2, '0')}`;
};

const LaunchButton: React.FC<LaunchButtonProps> = ({
	onLaunch,
	disabled = false,
	className = '',
	isJavaInstalling = false,
	instanceId = 'default',
	progress = null
}) => {
	const { t } = useTranslation('instance');
	const { state, startTime, cancelling } = useLaunch(instanceId);
	const [, tick] = useState(0);
	// The pointer is still on the button right after pressing Play. Cancel only shows
	// once it has left and come back, so the counter stays visible and a double
	// click does not undo the launch.
	const [armed, setArmed] = useState(true);
	const [holding, setHolding] = useState(false);
	const holdTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
	// Set when a hold closes the game: letting go lands on the Play button that
	// just came back, and must not start it again
	const swallowPlay = useRef(false);
	const playing = state === 'playing';
	const launching = state === 'launching';

	useEffect(() => {
		if (state === 'idle') return;
		const interval = setInterval(() => tick((n) => n + 1), 1000);
		return () => clearInterval(interval);
	}, [state]);

	const release = () => {
		clearTimeout(holdTimer.current);
		setHolding(false);
	};

	const press = () => {
		if (!playing || holding) return;
		setHolding(true);
		holdTimer.current = setTimeout(() => {
			setHolding(false);
			swallowPlay.current = true;
			void stopGame(instanceId);
		}, HOLD_MS);
	};

	// Switching window or leaving this view must not finish the hold on its own
	useEffect(() => {
		window.addEventListener('blur', release);
		return () => {
			window.removeEventListener('blur', release);
			clearTimeout(holdTimer.current);
		};
	}, []);
	useEffect(() => { if (!playing) release(); }, [playing]);

	const handlePlay = (event: React.MouseEvent) => {
		if (disabled || isJavaInstalling || swallowPlay.current || event.detail > 1) return;
		// detail is 0 when the button is activated from the keyboard
		setArmed(event.detail === 0);
		void startLaunch(instanceId, onLaunch);
	};

	const elapsed = state === 'idle' ? 0 : Math.max(0, Math.floor((Date.now() - startTime) / 1000));
	const reveal = playing || (launching && armed && !cancelling);
	const Icon = playing ? Square : X;

	return (
		<div className={cn('group relative select-none', className)} onPointerLeave={() => setArmed(true)}>
			{state === 'idle' ? (
				<Button
					variant="hero"
					size="hero"
					onClick={handlePlay}
					disabled={disabled || isJavaInstalling}
					onPointerDown={() => { swallowPlay.current = false; }}
					onKeyDown={(event) => {
						if (event.repeat) event.preventDefault();
						else swallowPlay.current = false;
					}}
				>
					{t('play')}
				</Button>
			) : (
				<Button
					variant="hero"
					size="hero"
					aria-label={playing ? t('holdToStop') : t('cancel')}
					disabled={cancelling}
					onClick={(event) => { if (launching && event.detail < 2) cancelLaunch(instanceId); }}
					onPointerDown={(event) => { if (event.button === 0) press(); }}
					onPointerUp={release}
					onPointerLeave={release}
					onPointerCancel={release}
					onBlur={release}
					onKeyDown={(event) => {
						if (event.key !== 'Enter' && event.key !== ' ') return;
						if (event.repeat) event.preventDefault();
						else press();
					}}
					onKeyUp={release}
					className={cn('relative disabled:opacity-100', reveal && 'hover:border-destructive focus-visible:border-destructive')}
				>
					<span aria-hidden="true" className={cn('marquee transition-opacity duration-200', playing && 'text-primary', cancelling && 'opacity-30', holding && 'opacity-0', reveal && 'group-hover:opacity-0 group-has-[:focus-visible]:opacity-0')}>
						{formatTime(elapsed).padEnd(10, ' ').split('').map((letter, index, all) => (
							<span key={index} className="marquee-letter" style={{ animationDelay: `${(2.5 / all.length) * (all.length - 1 - index) * -1}s` }}>
								{letter === ' ' ? '\u00A0' : letter}
							</span>
						))}
					</span>
					<Icon
						aria-hidden="true"
						fill={playing ? 'currentColor' : 'none'}
						strokeWidth={3}
						className={cn('absolute h-7 w-7 scale-75 text-destructive opacity-0 transition duration-200', holding && 'scale-100 opacity-100', reveal && 'group-hover:scale-100 group-hover:opacity-100 group-has-[:focus-visible]:scale-100 group-has-[:focus-visible]:opacity-100')}
					/>
				</Button>
			)}

			{state !== 'idle' && <ProgressRing progress={playing ? 100 : cancelling ? 0 : progress} done={playing || cancelling} holding={holding} />}
		</div>
	);
};

export default LaunchButton;
