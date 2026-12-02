import {
	type CSSProperties,
	type MouseEvent,
	type RefObject,
	useCallback,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { videoExtensions } from "../catalog/video-files";
import type { DictionaryMode } from "../dictionary/preferences";
import { ManualPath } from "../local-fs/ManualPath";
import type { useNativePicker } from "../local-fs/native-picker";
import { useViewActivity } from "../navigation/view-activity";
import { InlineError } from "../Shared";
import { SettingsLink } from "../settings/SettingsNavigation";
import type {
	MaterialReadingToken,
	PlaybackJobResponse,
	PlaybackPlanResponse,
	TimedTextCue,
	VideoDisplayPreferences,
} from "./api";
import type { BelowSubtitleFont, SubtitlePlacement } from "./preferences";
import { SubtitleSurface } from "./SubtitleSurface";
import type { LoopWindow } from "./timeline";
import { VideoControls } from "./VideoControls";
import type { VideoLookupHandler } from "./VideoLookupText";

const STAGE_LABELS: Record<
	NonNullable<PlaybackJobResponse["stage"]>,
	string
> = {
	queued: "正在排队准备播放…",
	remuxing: "正在封装兼容格式…",
	transcoding: "正在转码为兼容格式…",
	finalizing: "正在完成播放准备…",
};

const STAGE_DOUBLE_CLICK_MS = 400;

export function VideoStage({
	videoRef,
	fullscreenHostRef,
	fullscreenPortalRef,
	streamUrl,
	aspectRatio,
	plan,
	planPending,
	planError,
	preparingJob,
	mediaError,
	bindingPath,
	picker,
	bindingPending,
	bindingError,
	onBindPath,
	onConfirmFingerprint,
	onRetryPlan,
	onCancelJob,
	onFallbackTranscode,
	onClearMediaError,
	onVideoMetadata,
	onVideoTimeUpdate,
	onVideoPlay,
	onVideoPause,
	onVideoSeeked,
	onVideoRateChange,
	onVideoError,
	onVideoEnded,
	onVideoClick,
	subtitleProps,
	controlsProps,
	fullscreen,
	idle,
	onPointerActivity,
	selectionToolbar,
}: {
	videoRef: RefObject<HTMLVideoElement | null>;
	fullscreenHostRef: RefObject<HTMLDivElement | null>;
	fullscreenPortalRef: (node: HTMLDivElement | null) => void;
	streamUrl: string | null;
	aspectRatio: number;
	plan: PlaybackPlanResponse | null;
	planPending: boolean;
	planError: Error | null;
	preparingJob: PlaybackJobResponse | null;
	mediaError: string | null;
	bindingPath: string;
	picker: ReturnType<typeof useNativePicker<"video">>;
	bindingPending: boolean;
	bindingError: Error | null;
	onBindPath: (path: string) => void;
	onConfirmFingerprint: () => void;
	onRetryPlan: () => void;
	onCancelJob: (jobId: string) => void;
	onFallbackTranscode: () => void;
	onClearMediaError: () => void;
	onVideoMetadata: (video: HTMLVideoElement) => void;
	onVideoTimeUpdate: (video: HTMLVideoElement) => void;
	onVideoPlay: (video: HTMLVideoElement) => void;
	onVideoPause: (video: HTMLVideoElement) => void;
	onVideoSeeked: (video: HTMLVideoElement) => void;
	onVideoRateChange: (video: HTMLVideoElement) => void;
	onVideoError: (video: HTMLVideoElement) => void;
	onVideoEnded: (video: HTMLVideoElement) => void;
	onVideoClick: () => void;
	subtitleProps: {
		placement: SubtitlePlacement;
		showPrimary: boolean;
		showSecondary: boolean;
		subtitleScale: number;
		belowFont: BelowSubtitleFont;
		primaryCue: TimedTextCue | null;
		secondaryCues: readonly TimedTextCue[];
		tokensForCue: (
			cueId: string,
		) => readonly MaterialReadingToken[] | undefined;
		dictionaryMode: DictionaryMode;
		dictionaryEnabled: boolean;
		onLookup: VideoLookupHandler;
	};
	controlsProps: Omit<
		Parameters<typeof VideoControls>[0],
		"fullscreen" | "idle" | "onPointerActivity" | "buffered"
	>;
	fullscreen: boolean;
	idle: boolean;
	onPointerActivity: () => void;
	selectionToolbar: React.ReactNode;
}) {
	const { active, activation } = useViewActivity();
	const [buffered, setBuffered] = useState<TimeRanges | null>(null);
	const pendingClickRef = useRef<{
		timer: ReturnType<typeof setTimeout>;
		timeStamp: number;
		detail: number;
		paused: boolean;
	} | null>(null);
	const onVideoClickRef = useRef(onVideoClick);
	onVideoClickRef.current = onVideoClick;
	const cancelPendingClick = useCallback(() => {
		if (pendingClickRef.current !== null) {
			clearTimeout(pendingClickRef.current.timer);
			pendingClickRef.current = null;
		}
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: A click belongs to one visible activation and one media element.
	useLayoutEffect(
		() => cancelPendingClick,
		[active, activation, streamUrl, mediaError, cancelPendingClick],
	);

	const handleFrameClick = (event: MouseEvent<HTMLVideoElement>) => {
		if (!active) return;
		const video = event.currentTarget;
		const pending = pendingClickRef.current;
		cancelPendingClick();
		if (pending && pending.paused === video.paused) {
			if (
				pending.detail === 1 &&
				event.detail === 2 &&
				event.timeStamp - pending.timeStamp < STAGE_DOUBLE_CLICK_MS
			) {
				controlsProps.onToggleFullscreen();
				return;
			}
			// An unrelated click or a delayed timer leaves the first click as a single.
			onVideoClickRef.current();
		}
		const paused = video.paused;
		pendingClickRef.current = {
			timer: setTimeout(() => {
				pendingClickRef.current = null;
				if (videoRef.current === video && video.paused === paused)
					onVideoClickRef.current();
			}, STAGE_DOUBLE_CLICK_MS),
			timeStamp: event.timeStamp,
			detail: event.detail,
			paused,
		};
	};
	const stageStyle = {
		"--video-aspect": String(aspectRatio > 0 ? aspectRatio : 16 / 9),
		"--video-chrome-height":
			subtitleProps.placement === "below" &&
			(subtitleProps.showPrimary || subtitleProps.showSecondary)
				? "184px"
				: "88px",
	} as CSSProperties;

	const isSubtitleOnly = plan?.status === "subtitle_only";
	const isPreparing = plan?.status === "preparing";
	const jobStatus = preparingJob?.status ?? (isPreparing ? "preparing" : null);
	const jobStage = preparingJob?.stage ?? (isPreparing ? plan.stage : null);
	const jobProgress =
		preparingJob?.progress ?? (isPreparing ? plan.progress : null);
	const showBelowSubtitle = !fullscreen && subtitleProps.placement === "below";
	const showOverlaySubtitle =
		fullscreen || subtitleProps.placement === "overlay";

	return (
		<div
			ref={fullscreenHostRef}
			className="video-stage-column"
			tabIndex={-1}
			data-fullscreen={fullscreen || undefined}
			data-idle={idle || undefined}
			style={stageStyle}
			onPointerMove={onPointerActivity}
		>
			<div className="video-stage-inner">
				<div
					className="video-frame-box"
					data-recovery={isSubtitleOnly ? "true" : undefined}
				>
					{streamUrl && !mediaError ? (
						// biome-ignore lint/a11y/useMediaCaption: Bilingual subtitles are rendered in an interactive DOM layer for instant dictionary lookup.
						<video
							ref={videoRef}
							className="video-element"
							src={streamUrl}
							preload="metadata"
							playsInline
							onLoadStart={() => setBuffered(null)}
							onEmptied={() => setBuffered(null)}
							onProgress={(event) => setBuffered(event.currentTarget.buffered)}
							onLoadedMetadata={(event) => onVideoMetadata(event.currentTarget)}
							onTimeUpdate={(event) => onVideoTimeUpdate(event.currentTarget)}
							onPlay={(event) => {
								if (pendingClickRef.current?.paused) cancelPendingClick();
								onVideoPlay(event.currentTarget);
							}}
							onPause={(event) => {
								if (pendingClickRef.current?.paused === false)
									cancelPendingClick();
								onVideoPause(event.currentTarget);
							}}
							onSeeked={(event) => onVideoSeeked(event.currentTarget)}
							onRateChange={(event) => onVideoRateChange(event.currentTarget)}
							onError={(event) => onVideoError(event.currentTarget)}
							onEnded={(event) => onVideoEnded(event.currentTarget)}
							onClick={handleFrameClick}
						/>
					) : mediaError ? (
						<div className="video-stage-state video-stage-dark">
							<p className="video-stage-title">视频解码失败</p>
							<p className="video-stage-message">{mediaError}</p>
							<div className="video-stage-actions">
								{plan?.status === "ready" && plan.can_fallback_transcode && (
									<button
										type="button"
										className="button primary"
										onClick={onFallbackTranscode}
									>
										使用兼容转码重新准备
									</button>
								)}
								<button
									type="button"
									className="button secondary"
									onClick={() => {
										onClearMediaError();
										onRetryPlan();
									}}
								>
									重试加载
								</button>
							</div>
						</div>
					) : isPreparing && jobStatus === "preparing" ? (
						<div className="video-stage-state video-stage-dark" role="status">
							<p className="video-stage-title">
								{jobStage ? STAGE_LABELS[jobStage] : "正在准备视频播放…"}
							</p>
							<div className="video-prep-progress">
								<div className="video-prep-track">
									<div
										className="video-prep-fill"
										data-indeterminate={
											jobProgress === null || jobProgress === undefined
												? "true"
												: undefined
										}
										style={
											jobProgress !== null && jobProgress !== undefined
												? {
														width: `${Math.max(0, Math.min(100, jobProgress * 100))}%`,
													}
												: undefined
										}
									/>
								</div>
								<span className="video-prep-pct">
									{jobProgress !== null && jobProgress !== undefined
										? `${Math.round(jobProgress * 100)}%`
										: "处理中"}
								</span>
							</div>
							<button
								type="button"
								className="button secondary"
								onClick={() => onCancelJob(plan.job_id)}
							>
								取消准备
							</button>
						</div>
					) : isPreparing &&
						(jobStatus === "failed" || jobStatus === "cancelled") ? (
						<div className="video-stage-state video-stage-dark">
							<p className="video-stage-title">
								{jobStatus === "cancelled" ? "已取消准备" : "播放准备失败"}
							</p>
							{preparingJob?.error && (
								<p className="video-stage-message">{preparingJob.error}</p>
							)}
							<div className="video-stage-actions">
								<button
									type="button"
									className="button primary"
									onClick={onRetryPlan}
								>
									重新准备
								</button>
							</div>
						</div>
					) : isSubtitleOnly ? (
						<div className="video-stage-state video-stage-recovery">
							<p className="video-stage-title">当前以纯字幕模式学习</p>
							<p className="video-stage-message">{plan.message}</p>
							{(plan.reason === "file_missing" ||
								plan.reason === "fingerprint_mismatch") && (
								<div className="video-recovery-controls">
									<div className="video-stage-actions">
										{plan.reason === "fingerprint_mismatch" && bindingPath && (
											<button
												type="button"
												className="button primary"
												disabled={bindingPending || picker.pending}
												onClick={onConfirmFingerprint}
											>
												确认使用当前文件更新绑定
											</button>
										)}
										<button
											type="button"
											className="button secondary"
											disabled={bindingPending || picker.pending}
											onClick={() =>
												void picker.pick("video", {
													mode: "file",
													title: "重新关联本机视频",
													initial_path: bindingPath,
													extensions: videoExtensions,
												})
											}
										>
											重新关联视频…
										</button>
									</div>
									<InlineError error={picker.errorFor("video")} />
									<ManualPath
										label="视频"
										value={bindingPath}
										disabled={bindingPending}
										onEdit={() => picker.cancel("video")}
										onApply={onBindPath}
									/>
									<InlineError error={bindingError} />
								</div>
							)}
							{(plan.reason === "ffmpeg_unavailable" ||
								plan.reason === "transcode_unavailable") && (
								<div className="video-stage-actions">
									<SettingsLink
										materialType="video"
										className="button primary"
										to="/settings?section=media-tools"
									>
										前往媒体工具设置
									</SettingsLink>
									<button
										type="button"
										className="button secondary"
										onClick={onRetryPlan}
									>
										重新检测
									</button>
								</div>
							)}
							{plan.reason === "unsupported_media" && (
								<div className="video-stage-actions">
									<button
										type="button"
										className="button primary"
										onClick={onRetryPlan}
									>
										重新检测
									</button>
									<SettingsLink
										materialType="video"
										className="button secondary"
										to="/settings?section=media-tools"
									>
										媒体工具设置
									</SettingsLink>
								</div>
							)}
						</div>
					) : planError ? (
						<div className="video-stage-state video-stage-recovery">
							<p className="video-stage-title">无法获取播放计划</p>
							<InlineError error={planError} />
							<button
								type="button"
								className="button primary"
								onClick={onRetryPlan}
							>
								重试
							</button>
						</div>
					) : (
						<div className="video-stage-state video-stage-dark" role="status">
							<p className="video-stage-message">
								{planPending ? "正在检查播放能力…" : "正在准备播放器…"}
							</p>
						</div>
					)}

					{showOverlaySubtitle && (
						<SubtitleSurface
							placement="overlay"
							showPrimary={subtitleProps.showPrimary}
							showSecondary={subtitleProps.showSecondary}
							subtitleScale={subtitleProps.subtitleScale}
							belowFont={subtitleProps.belowFont}
							primaryCue={subtitleProps.primaryCue}
							secondaryCues={subtitleProps.secondaryCues}
							tokensForCue={subtitleProps.tokensForCue}
							dictionaryMode={subtitleProps.dictionaryMode}
							dictionaryEnabled={subtitleProps.dictionaryEnabled}
							onLookup={subtitleProps.onLookup}
							fullscreen={fullscreen}
						/>
					)}
				</div>

				{showBelowSubtitle && (
					<SubtitleSurface
						placement="below"
						showPrimary={subtitleProps.showPrimary}
						showSecondary={subtitleProps.showSecondary}
						subtitleScale={subtitleProps.subtitleScale}
						belowFont={subtitleProps.belowFont}
						primaryCue={subtitleProps.primaryCue}
						secondaryCues={subtitleProps.secondaryCues}
						tokensForCue={subtitleProps.tokensForCue}
						dictionaryMode={subtitleProps.dictionaryMode}
						dictionaryEnabled={subtitleProps.dictionaryEnabled}
						onLookup={subtitleProps.onLookup}
					/>
				)}

				<VideoControls
					{...controlsProps}
					buffered={streamUrl && !mediaError ? buffered : null}
					fullscreen={fullscreen}
					idle={idle}
					onPointerActivity={onPointerActivity}
				/>
			</div>

			{fullscreen && (
				<>
					<div ref={fullscreenPortalRef} className="video-fullscreen-portal" />
					{selectionToolbar}
				</>
			)}
		</div>
	);
}
export type VideoStageControlsSubset = {
	displayPrefs: VideoDisplayPreferences;
	loopWindow: LoopWindow | null;
};
