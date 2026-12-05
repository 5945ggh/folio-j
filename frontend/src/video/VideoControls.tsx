import {
	type CSSProperties,
	type KeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	type RefObject,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { videoTime } from "../catalog/video-files";
import "../switch.css";
import { useHoverMenu } from "../use-hover-menu";
import type { PlaybackAudioStream, VideoDisplayPreferences } from "./api";
import type { BelowSubtitleFont, SubtitlePlacement } from "./preferences";
import type { LoopWindow } from "./timeline";

export const PLAYBACK_RATES = [0.5, 0.75, 0.85, 1, 1.25, 1.5, 2] as const;

type OpenMenu = "subtitles" | "rate" | "more" | null;

function navigateRates(event: KeyboardEvent<HTMLDivElement>) {
	const items = Array.from(
		event.currentTarget.querySelectorAll<HTMLButtonElement>(
			'[role="menuitemradio"]',
		),
	);
	if (!(event.target instanceof HTMLButtonElement)) return;
	const index = items.indexOf(event.target);
	if (index < 0) return;
	let next: number;
	switch (event.key) {
		case "ArrowDown":
			next = (index + 1) % items.length;
			break;
		case "ArrowUp":
			next = (index + items.length - 1) % items.length;
			break;
		case "Home":
			next = 0;
			break;
		case "End":
			next = items.length - 1;
			break;
		default:
			return;
	}
	event.preventDefault();
	items[next]?.focus();
}

function formatOffsetBadge(offsetMs: number): string {
	const seconds = offsetMs / 1000;
	const sign = seconds > 0 ? "+" : "";
	return `${sign}${Number(seconds.toFixed(1))}s`;
}

function ControlIcon({
	name,
}: {
	name:
		| "play"
		| "pause"
		| "prev"
		| "replay"
		| "next"
		| "loop"
		| "volume"
		| "muted"
		| "subtitles"
		| "more"
		| "fullscreen"
		| "exit-fullscreen";
}) {
	switch (name) {
		case "play":
			return (
				<svg
					viewBox="0 0 24 24"
					width="18"
					height="18"
					fill="currentColor"
					aria-hidden="true"
				>
					<path d="M7 5.5v13l11-6.5z" />
				</svg>
			);
		case "pause":
			return (
				<svg
					viewBox="0 0 24 24"
					width="18"
					height="18"
					fill="currentColor"
					aria-hidden="true"
				>
					<path d="M6.5 5h4v14h-4zm7 0h4v14h-4z" />
				</svg>
			);
		case "prev":
			return (
				<svg
					viewBox="0 0 24 24"
					width="17"
					height="17"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M6 6v12M18 6l-8 6 8 6z" />
				</svg>
			);
		case "replay":
			return (
				<svg
					viewBox="0 0 24 24"
					width="17"
					height="17"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M4 12a8 8 0 1 0 2.3-5.6L4 8.7" />
					<path d="M4 4v4.7h4.7" />
				</svg>
			);
		case "next":
			return (
				<svg
					viewBox="0 0 24 24"
					width="17"
					height="17"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M18 6v12M6 6l8 6-8 6z" />
				</svg>
			);
		case "loop":
			return (
				<svg
					viewBox="0 0 24 24"
					width="17"
					height="17"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M17 2l4 4-4 4" />
					<path d="M3 11v-1a4 4 0 0 1 4-4h14" />
					<path d="M7 22l-4-4 4-4" />
					<path d="M21 13v1a4 4 0 0 1-4 4H3" />
				</svg>
			);
		case "volume":
			return (
				<svg
					viewBox="0 0 24 24"
					width="17"
					height="17"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.75"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M11 5 6 9H2v6h4l5 4V5zM15.5 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" />
				</svg>
			);
		case "muted":
			return (
				<svg
					viewBox="0 0 24 24"
					width="17"
					height="17"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.75"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M11 5 6 9H2v6h4l5 4V5zM22 9l-6 6M16 9l6 6" />
				</svg>
			);
		case "subtitles":
			return (
				<svg
					viewBox="0 0 24 24"
					width="17"
					height="17"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.7"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<rect x="3" y="5" width="18" height="14" rx="2.5" />
					<path d="M7 13h4M13 13h4M7 16h7" />
				</svg>
			);
		case "more":
			return (
				<svg
					viewBox="0 0 24 24"
					width="17"
					height="17"
					fill="currentColor"
					aria-hidden="true"
				>
					<circle cx="5.5" cy="12" r="1.5" />
					<circle cx="12" cy="12" r="1.5" />
					<circle cx="18.5" cy="12" r="1.5" />
				</svg>
			);
		case "fullscreen":
			return (
				<svg
					viewBox="0 0 24 24"
					width="17"
					height="17"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M8 3H4v4M16 3h4v4M8 21H4v-4M16 21h4v-4" />
				</svg>
			);
		case "exit-fullscreen":
			return (
				<svg
					viewBox="0 0 24 24"
					width="17"
					height="17"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M4 8h4V4M20 8h-4V4M4 16h4v4M20 16h-4v4" />
				</svg>
			);
	}
}

export function VideoControls({
	playing,
	canPlayMedia,
	hasPrimaryCues,
	buffered,
	currentTimeMs,
	durationMs,
	progressFillRef,
	loopWindow,
	volume,
	muted,
	playbackRate,
	displayPrefs,
	showRuby,
	onToggleRuby,
	subtitlePlacement,
	belowFont,
	fullscreen,
	syncOffsetMs,
	hasBinding,
	audioStreams,
	selectedAudioStream,
	canFallbackTranscode,
	openMenu,
	onOpenMenuChange,
	onTogglePlay,
	onSeek,
	onSeekBy,
	onPrevCue,
	onReplayCue,
	onNextCue,
	onToggleLoop,
	onToggleMute,
	onVolumeChange,
	onPlaybackRateChange,
	onDisplayPrefsChange,
	onSubtitlePlacementChange,
	onBelowFontChange,
	onSyncOffsetChange,
	onAudioStreamChange,
	onFallbackTranscode,
	onToggleFullscreen,
	onPointerActivity,
	isShortcutBlocked,
	idle = false,
}: {
	playing: boolean;
	canPlayMedia: boolean;
	hasPrimaryCues: boolean;
	buffered: TimeRanges | null;
	currentTimeMs: number;
	durationMs: number;
	progressFillRef?: RefObject<HTMLDivElement | null>;
	loopWindow: LoopWindow | null;
	volume: number;
	muted: boolean;
	playbackRate: number;
	displayPrefs: VideoDisplayPreferences;
	showRuby: boolean;
	onToggleRuby: () => void;
	subtitlePlacement: SubtitlePlacement;
	belowFont: BelowSubtitleFont;
	fullscreen: boolean;
	syncOffsetMs: number;
	hasBinding: boolean;
	audioStreams: readonly PlaybackAudioStream[];
	selectedAudioStream: number | null;
	canFallbackTranscode: boolean;
	openMenu: OpenMenu;
	onOpenMenuChange: (menu: OpenMenu) => void;
	onTogglePlay: () => void;
	onSeek: (timeMs: number) => void;
	onSeekBy: (deltaMs: number) => void;
	onPrevCue: () => void;
	onReplayCue: () => void;
	onNextCue: () => void;
	onToggleLoop: () => void;
	onToggleMute: () => void;
	onVolumeChange: (volume: number) => void;
	onPlaybackRateChange: (rate: number) => void;
	onDisplayPrefsChange: (patch: Partial<VideoDisplayPreferences>) => void;
	onSubtitlePlacementChange: (placement: SubtitlePlacement) => void;
	onBelowFontChange: (font: BelowSubtitleFont) => void;
	onSyncOffsetChange: (offsetMs: number) => void;
	onAudioStreamChange: (streamIndex: number) => void;
	onFallbackTranscode: () => void;
	onToggleFullscreen: () => void;
	onPointerActivity?: () => void;
	isShortcutBlocked?: () => boolean;
	idle?: boolean;
}) {
	const openAnchor = useRef<HTMLDivElement>(null);
	const returnFocusTo = useRef<HTMLButtonElement | null>(null);
	const trackRef = useRef<HTMLDivElement>(null);
	const [hoverPreview, setHoverPreview] = useState<{
		percent: number;
		timeMs: number;
	} | null>(null);
	const [draggingScrub, setDraggingScrub] = useState(false);
	function finishScrub(event: ReactPointerEvent<HTMLDivElement>) {
		if (!event.isPrimary) return;
		setDraggingScrub(false);
		setHoverPreview(null);
	}
	const [offsetDraft, setOffsetDraft] = useState(String(syncOffsetMs));
	const lastSyncedOffset = useRef(syncOffsetMs);
	if (lastSyncedOffset.current !== syncOffsetMs) {
		lastSyncedOffset.current = syncOffsetMs;
		setOffsetDraft(String(syncOffsetMs));
	}
	const offsetInputId = useId();
	const scaleInputId = useId();
	const menuId = useId();
	const moreMenuHover = useHoverMenu({
		open: openMenu === "more",
		onOpen: () => {
			onPointerActivity?.();
			onOpenMenuChange("more");
		},
		onClose: () => {
			returnFocusTo.current = null;
			onOpenMenuChange(null);
		},
	});
	useLayoutEffect(() => {
		const anchor = openAnchor.current;
		if (openMenu && anchor) {
			returnFocusTo.current = anchor.querySelector("button");
			if (openMenu === "rate") {
				const item =
					anchor.querySelector<HTMLButtonElement>('[aria-checked="true"]') ??
					anchor.querySelector<HTMLButtonElement>('[role="menuitemradio"]');
				item?.focus({ preventScroll: true });
			}
		} else {
			returnFocusTo.current?.focus({ preventScroll: true });
			returnFocusTo.current = null;
		}
	}, [openMenu]);
	// Moving subtitles also moves the controls and adds or removes the font options.
	const menuLayout = openMenu === "subtitles" ? subtitlePlacement : openMenu;
	useLayoutEffect(() => {
		if (!menuLayout) return;
		const panel = openAnchor.current?.querySelector<HTMLElement>(
			".video-ctrl-popover",
		);
		if (!panel) return;
		const place = () => {
			const parent = panel.offsetParent;
			if (!(parent instanceof HTMLElement)) return;
			const bounds = parent.getBoundingClientRect();
			const above = bounds.top - 14;
			const below = window.innerHeight - bounds.bottom - 14;
			const opensBelow =
				above < Math.min(420, panel.scrollHeight + 2) && below > above;
			panel.toggleAttribute("data-below", opensBelow);
			panel.style.setProperty(
				"--menu-space",
				`${Math.max(0, opensBelow ? below : above)}px`,
			);
		};
		place();
		// place() can resize the observed panel. Finish delivering notifications first.
		let frame = 0;
		const observer = new ResizeObserver(() => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(place);
		});
		observer.observe(panel);
		window.addEventListener("resize", place);
		window.addEventListener("scroll", place, true);
		return () => {
			observer.disconnect();
			cancelAnimationFrame(frame);
			window.removeEventListener("resize", place);
			window.removeEventListener("scroll", place, true);
		};
	}, [menuLayout]);

	useEffect(() => {
		if (!openMenu) return;
		const onDown = (event: PointerEvent) => {
			if (
				event.target instanceof Node &&
				openAnchor.current?.contains(event.target)
			) {
				return;
			}
			if (
				event.target instanceof Element &&
				event.target.closest(
					'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])',
				)
			)
				returnFocusTo.current = null;
			if (
				document.activeElement instanceof HTMLInputElement &&
				openAnchor.current?.contains(document.activeElement)
			)
				document.activeElement.blur();
			onOpenMenuChange(null);
		};
		document.addEventListener("pointerdown", onDown, true);
		return () => document.removeEventListener("pointerdown", onDown, true);
	}, [openMenu, onOpenMenuChange]);

	const safeDuration = Math.max(0, durationMs);
	const bufferedSegments = [];
	if (buffered && safeDuration > 0) {
		for (let index = 0; index < buffered.length; index++) {
			const start = Math.min(
				100,
				(buffered.start(index) * 100_000) / safeDuration,
			);
			const end = Math.min(100, (buffered.end(index) * 100_000) / safeDuration);
			bufferedSegments.push(
				<div
					key={start}
					className="video-progress-buffered"
					style={{ left: `${start}%`, width: `${end - start}%` }}
				/>,
			);
		}
	}
	const progressPct =
		safeDuration > 0
			? Math.max(0, Math.min(100, (currentTimeMs / safeDuration) * 100))
			: 0;
	const playLabel = playing ? "暂停 (Space)" : "播放 (Space)";
	const muteLabel = muted || volume === 0 ? "取消静音 (M)" : "静音 (M)";
	const fullscreenLabel = fullscreen ? "退出全屏 (F)" : "全屏 (F)";
	const loopRange =
		loopWindow && safeDuration > 0
			? {
					left: Math.max(
						0,
						Math.min(100, (loopWindow.startMs / safeDuration) * 100),
					),
					width: Math.max(
						1,
						Math.min(
							100,
							((loopWindow.endMs - loopWindow.startMs) / safeDuration) * 100,
						),
					),
				}
			: null;

	const timeFromClientX = (clientX: number) => {
		const rect = trackRef.current?.getBoundingClientRect();
		if (!rect || rect.width <= 0 || safeDuration <= 0) {
			return { percent: 0, timeMs: 0 };
		}
		const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
		return {
			percent: ratio * 100,
			timeMs: Math.round(ratio * safeDuration),
		};
	};

	const toggleMenu = (menu: Exclude<OpenMenu, null>) => {
		const keepMoreOpen =
			menu === "more" &&
			openMenu === "more" &&
			moreMenuHover.openedByHover.current;
		moreMenuHover.interact();
		onPointerActivity?.();
		if (keepMoreOpen) return;
		onOpenMenuChange(openMenu === menu ? null : menu);
	};

	const commitOffsetDraft = () => {
		const parsed = Number.parseInt(offsetDraft.trim(), 10);
		if (Number.isFinite(parsed)) {
			const clamped = Math.max(-600_000, Math.min(600_000, parsed));
			onSyncOffsetChange(clamped);
			setOffsetDraft(String(clamped));
		} else {
			setOffsetDraft(String(syncOffsetMs));
		}
	};

	return (
		<div
			className="video-controls"
			data-fullscreen={fullscreen || undefined}
			data-idle={idle || undefined}
			onPointerMove={onPointerActivity}
			onFocusCapture={onPointerActivity}
		>
			<div
				ref={trackRef}
				className="video-progress-track"
				data-dragging={draggingScrub || undefined}
				role="slider"
				tabIndex={canPlayMedia ? 0 : -1}
				aria-label="播放进度"
				aria-keyshortcuts="ArrowLeft ArrowRight"
				aria-valuemin={0}
				aria-valuemax={safeDuration}
				aria-valuenow={Math.round(currentTimeMs)}
				aria-valuetext={`${videoTime(currentTimeMs)} / ${videoTime(safeDuration)}`}
				onPointerDown={(event) => {
					if (!canPlayMedia || !event.isPrimary || event.button !== 0) return;
					event.preventDefault();
					event.currentTarget.focus({ preventScroll: true });
					event.currentTarget.setPointerCapture(event.pointerId);
					setDraggingScrub(true);
					const next = timeFromClientX(event.clientX);
					setHoverPreview(next);
					onSeek(next.timeMs);
				}}
				onPointerMove={(event) => {
					if (!event.isPrimary || safeDuration <= 0) return;
					const next = timeFromClientX(event.clientX);
					setHoverPreview(next);
					if (
						event.currentTarget.hasPointerCapture(event.pointerId) &&
						canPlayMedia
					) {
						onSeek(next.timeMs);
					}
				}}
				onPointerUp={(event) => {
					if (event.currentTarget.hasPointerCapture(event.pointerId)) {
						event.currentTarget.releasePointerCapture(event.pointerId);
					}
				}}
				onPointerCancel={finishScrub}
				onLostPointerCapture={finishScrub}
				onPointerLeave={() => {
					if (!draggingScrub) setHoverPreview(null);
				}}
				onKeyDown={(event) => {
					if (
						!canPlayMedia ||
						event.nativeEvent.isComposing ||
						openMenu !== null ||
						isShortcutBlocked?.() ||
						event.ctrlKey ||
						event.metaKey ||
						event.altKey ||
						event.shiftKey
					)
						return;
					if (event.key === "ArrowLeft") {
						event.preventDefault();
						onSeekBy(-5000);
					} else if (event.key === "ArrowRight") {
						event.preventDefault();
						onSeekBy(5000);
					}
				}}
			>
				<div className="video-progress-rail">
					{bufferedSegments}
					{loopRange && (
						<div
							className="video-progress-loop"
							style={{
								left: `${loopRange.left}%`,
								width: `${loopRange.width}%`,
							}}
						/>
					)}
					<div
						ref={progressFillRef}
						className="video-progress-fill"
						style={{ width: `${progressPct}%` }}
					/>
				</div>
				{hoverPreview && safeDuration > 0 && (
					<div
						className="video-progress-preview"
						style={{ left: `clamp(3em, ${hoverPreview.percent}%, 100% - 3em)` }}
					>
						{videoTime(hoverPreview.timeMs)}
					</div>
				)}
			</div>

			<div className="video-controls-row">
				<div className="video-controls-left">
					<button
						type="button"
						className="video-ctrl-btn"
						aria-label={playLabel}
						aria-keyshortcuts="Space"
						data-tooltip-align="start"
						data-tooltip={playLabel}
						disabled={!canPlayMedia}
						onClick={onTogglePlay}
					>
						<ControlIcon name={playing ? "pause" : "play"} />
					</button>
					<button
						type="button"
						className="video-ctrl-btn"
						aria-label="上一句 (Shift+←)"
						aria-keyshortcuts="Shift+ArrowLeft"
						data-tooltip="上一句 (Shift+←)"
						disabled={!canPlayMedia || !hasPrimaryCues}
						onClick={onPrevCue}
					>
						<ControlIcon name="prev" />
					</button>
					<button
						type="button"
						className="video-ctrl-btn"
						aria-label="重播当前句 (R)"
						aria-keyshortcuts="R"
						data-tooltip="重播当前句 (R)"
						disabled={!canPlayMedia || !hasPrimaryCues}
						onClick={onReplayCue}
					>
						<ControlIcon name="replay" />
					</button>
					<button
						type="button"
						className="video-ctrl-btn"
						aria-label="下一句 (Shift+→)"
						aria-keyshortcuts="Shift+ArrowRight"
						data-tooltip="下一句 (Shift+→)"
						disabled={!canPlayMedia || !hasPrimaryCues}
						onClick={onNextCue}
					>
						<ControlIcon name="next" />
					</button>
					<button
						type="button"
						className="video-ctrl-btn"
						aria-label="单句循环 (L)"
						aria-keyshortcuts="L"
						data-tooltip="单句循环 (L)"
						aria-pressed={loopWindow !== null}
						disabled={!canPlayMedia || !hasPrimaryCues}
						onClick={onToggleLoop}
					>
						<ControlIcon name="loop" />
					</button>

					<div className="video-volume-group">
						<button
							type="button"
							className="video-ctrl-btn"
							aria-label={muteLabel}
							aria-keyshortcuts="M"
							data-tooltip={muteLabel}
							onClick={onToggleMute}
						>
							<ControlIcon name={muted || volume === 0 ? "muted" : "volume"} />
						</button>
						<div className="video-volume-popover">
							<input
								type="range"
								className="video-volume-slider video-range"
								style={
									{
										"--range-fill": `${(muted ? 0 : volume) * 100}%`,
									} as CSSProperties
								}
								aria-label="音量"
								aria-keyshortcuts="ArrowUp ArrowDown"
								min={0}
								max={1}
								step={0.05}
								value={muted ? 0 : volume}
								onChange={(event) => onVolumeChange(Number(event.target.value))}
							/>
						</div>
					</div>

					<span className="video-timecode">
						{videoTime(currentTimeMs)} / {videoTime(safeDuration)}
					</span>
				</div>

				<div className="video-controls-right">
					<div
						className="video-ctrl-anchor"
						ref={openMenu === "subtitles" ? openAnchor : null}
					>
						<button
							type="button"
							className="video-ctrl-btn video-ctrl-subtitles"
							aria-label="字幕设置"
							data-tooltip="字幕设置"
							aria-expanded={openMenu === "subtitles"}
							aria-haspopup="dialog"
							aria-controls={openMenu === "subtitles" ? menuId : undefined}
							onClick={() => toggleMenu("subtitles")}
						>
							<ControlIcon name="subtitles" />
							{syncOffsetMs !== 0 && (
								<span className="video-offset-badge">
									{formatOffsetBadge(syncOffsetMs)}
								</span>
							)}
						</button>
						{openMenu === "subtitles" && (
							<div
								id={menuId}
								className="enter-motion video-ctrl-popover video-subtitle-menu"
								role="dialog"
								aria-label="字幕设置"
							>
								<label className="video-menu-switch">
									<span className="video-menu-switch-label">
										<span>主字幕</span>
										<span className="video-menu-hint">播放时 C</span>
									</span>
									<input
										type="checkbox"
										role="switch"
										className="app-switch reading-switch"
										aria-checked={displayPrefs.show_primary}
										aria-keyshortcuts="C"
										checked={displayPrefs.show_primary}
										onChange={(event) =>
											onDisplayPrefsChange({
												show_primary: event.target.checked,
											})
										}
									/>
								</label>
								<label className="video-menu-switch">
									<span className="video-menu-switch-label">
										<span>主字幕注音</span>
										<span className="video-menu-hint">Z</span>
									</span>
									<input
										type="checkbox"
										role="switch"
										aria-label="主字幕注音"
										aria-checked={showRuby}
										aria-keyshortcuts="Z"
										checked={showRuby}
										onChange={onToggleRuby}
										className="app-switch reading-switch"
									/>
								</label>
								<label className="video-menu-switch">
									<span className="video-menu-switch-label">
										<span>副字幕</span>
										<span className="video-menu-hint">播放时 V</span>
									</span>
									<input
										type="checkbox"
										role="switch"
										className="app-switch reading-switch"
										aria-checked={displayPrefs.show_secondary}
										aria-keyshortcuts="V"
										checked={displayPrefs.show_secondary}
										onChange={(event) =>
											onDisplayPrefsChange({
												show_secondary: event.target.checked,
											})
										}
									/>
								</label>

								<div className="video-menu-row">
									<span>字幕位置</span>
									<fieldset className="video-segmented" aria-label="字幕位置">
										<button
											type="button"
											aria-pressed={subtitlePlacement === "overlay"}
											onClick={() => onSubtitlePlacementChange("overlay")}
										>
											画面内
										</button>
										<button
											type="button"
											aria-pressed={subtitlePlacement === "below"}
											onClick={() => onSubtitlePlacementChange("below")}
										>
											画面外
										</button>
									</fieldset>
								</div>

								{subtitlePlacement === "below" && (
									<div className="video-menu-row">
										<span>字幕字体</span>
										<fieldset className="video-segmented" aria-label="字幕字体">
											<button
												type="button"
												aria-pressed={belowFont === "sans"}
												onClick={() => onBelowFontChange("sans")}
											>
												无衬线
											</button>
											<button
												type="button"
												aria-pressed={belowFont === "serif"}
												onClick={() => onBelowFontChange("serif")}
											>
												衬线
											</button>
										</fieldset>
									</div>
								)}

								<div className="video-menu-row">
									<label htmlFor={scaleInputId}>
										字号缩放{" "}
										<span>
											{Math.round(displayPrefs.subtitle_scale * 100)}%
										</span>
									</label>
									<input
										id={scaleInputId}
										className="video-range"
										style={
											{
												"--range-fill": `${((displayPrefs.subtitle_scale - 0.75) / 1.25) * 100}%`,
											} as CSSProperties
										}
										type="range"
										min={0.75}
										max={2}
										step={0.05}
										value={displayPrefs.subtitle_scale}
										onChange={(event) =>
											onDisplayPrefsChange({
												subtitle_scale: Number(event.target.value),
											})
										}
									/>
								</div>

								{hasBinding && (
									<div className="video-offset-section">
										<div className="video-offset-header">
											<label htmlFor={offsetInputId}>时间偏移 (ms)</label>
											<button
												type="button"
												className="video-link-action"
												disabled={syncOffsetMs === 0}
												onClick={() => onSyncOffsetChange(0)}
											>
												归零
											</button>
										</div>
										<div className="video-offset-steps">
											{([-500, -100, 100, 500] as const).map((delta) => (
												<button
													key={delta}
													type="button"
													onClick={() =>
														onSyncOffsetChange(
															Math.max(
																-600_000,
																Math.min(600_000, syncOffsetMs + delta),
															),
														)
													}
												>
													{delta > 0 ? `+${delta}` : String(delta)}
												</button>
											))}
										</div>
										<div className="video-offset-input-row">
											<input
												id={offsetInputId}
												type="number"
												step={50}
												min={-600_000}
												max={600_000}
												value={offsetDraft}
												onChange={(event) => setOffsetDraft(event.target.value)}
												onBlur={commitOffsetDraft}
												onKeyDown={(event) => {
													if (event.key === "Enter") {
														event.preventDefault();
														commitOffsetDraft();
													}
												}}
											/>
											<button type="button" onClick={commitOffsetDraft}>
												应用
											</button>
										</div>
									</div>
								)}
							</div>
						)}
					</div>

					<div
						className="video-ctrl-anchor"
						ref={openMenu === "rate" ? openAnchor : null}
					>
						<button
							type="button"
							className="video-ctrl-btn video-ctrl-rate"
							aria-label="播放倍速"
							data-tooltip="播放倍速"
							aria-expanded={openMenu === "rate"}
							aria-haspopup="menu"
							aria-controls={openMenu === "rate" ? menuId : undefined}
							onClick={() => toggleMenu("rate")}
						>
							{`${playbackRate}×`}
						</button>
						{openMenu === "rate" && (
							<div
								id={menuId}
								className="enter-motion video-ctrl-popover video-rate-menu"
								role="menu"
								onKeyDown={navigateRates}
								onBlur={(event) => {
									if (
										event.relatedTarget instanceof Node &&
										!openAnchor.current?.contains(event.relatedTarget)
									) {
										returnFocusTo.current = null;
										onOpenMenuChange(null);
									}
								}}
								aria-label="播放倍速"
							>
								{PLAYBACK_RATES.map((rate) => (
									<button
										key={rate}
										type="button"
										role="menuitemradio"
										tabIndex={-1}
										aria-checked={Math.abs(playbackRate - rate) < 0.01}
										onClick={() => {
											onPlaybackRateChange(rate);
											onOpenMenuChange(null);
										}}
									>
										<span>{`${rate}×`}</span>
										{Math.abs(playbackRate - rate) < 0.01 && (
											<span aria-hidden="true">✓</span>
										)}
									</button>
								))}
							</div>
						)}
					</div>

					<div
						className="video-ctrl-anchor"
						ref={openMenu === "more" ? openAnchor : null}
					>
						<button
							type="button"
							className="video-ctrl-btn"
							aria-label="更多播放选项"
							data-tooltip="更多播放选项"
							aria-expanded={openMenu === "more"}
							aria-haspopup="dialog"
							aria-controls={openMenu === "more" ? menuId : undefined}
							{...moreMenuHover.triggerProps}
							onClick={() => toggleMenu("more")}
						>
							<ControlIcon name="more" />
						</button>
						{openMenu === "more" && (
							<div
								id={menuId}
								className="enter-motion video-ctrl-popover video-more-menu"
								role="dialog"
								aria-label="更多播放选项"
								{...moreMenuHover.panelProps}
							>
								{audioStreams.length >= 2 && (
									<div className="video-menu-group">
										<p className="video-menu-group-label">音轨</p>
										{audioStreams.map((stream) => {
											const active = selectedAudioStream === stream.index;
											const label = [
												stream.title ||
													stream.language ||
													`音轨 ${stream.index}`,
												stream.codec_name,
												stream.channels ? `${stream.channels}ch` : null,
											]
												.filter(Boolean)
												.join(" · ");
											return (
												<button
													key={stream.index}
													type="button"
													className="video-menu-option"
													aria-pressed={active}
													onClick={() => {
														onAudioStreamChange(stream.index);
														onOpenMenuChange(null);
													}}
												>
													<span>{label}</span>
													{active && <span aria-hidden="true">✓</span>}
												</button>
											);
										})}
									</div>
								)}
								<label className="video-menu-switch">
									<span>查词自动暂停</span>
									<input
										type="checkbox"
										role="switch"
										className="app-switch reading-switch"
										aria-checked={displayPrefs.pause_on_lookup}
										checked={displayPrefs.pause_on_lookup}
										onChange={(event) =>
											onDisplayPrefsChange({
												pause_on_lookup: event.target.checked,
											})
										}
									/>
								</label>
								{canFallbackTranscode && (
									<button
										type="button"
										className="video-menu-action"
										onClick={() => {
											onOpenMenuChange(null);
											onFallbackTranscode();
										}}
									>
										使用兼容转码重新准备
									</button>
								)}
							</div>
						)}
					</div>

					<button
						type="button"
						className="video-ctrl-btn"
						aria-label={fullscreenLabel}
						aria-keyshortcuts="F"
						data-tooltip-align="end"
						data-tooltip={fullscreenLabel}
						onClick={onToggleFullscreen}
					>
						<ControlIcon name={fullscreen ? "exit-fullscreen" : "fullscreen"} />
					</button>
				</div>
			</div>
		</div>
	);
}
