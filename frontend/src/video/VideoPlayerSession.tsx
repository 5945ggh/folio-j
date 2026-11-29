import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type CSSProperties,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Link, type Location } from "react-router";
import { bookDetailsKey, catalogKeys } from "../catalog/api";
import { RequestError } from "../content";
import { Dictionary, type DictionaryControl } from "../dictionary/Dictionary";
import type { DictionaryPassage } from "../dictionary/dictionary-passage";
import { useDictionaryPreferences } from "../dictionary/use-dictionary-preferences";
import { useNativePicker } from "../local-fs/native-picker";
import { type Material, recordOpened, usageKey } from "../materials/api";
import { registerPositionWriter } from "../materials/persistence";
import { freshestUsage, OpenAction } from "../materials/usage";
import { type ReturnDestination, settingsReturnState } from "../navigation";
import { useViewActivity } from "../navigation/view-activity";
import { InlineError } from "../Shared";
import { SettingsLink } from "../settings/SettingsNavigation";
import {
	cancelPlaybackJob,
	createPlaybackPlan,
	getPlaybackJob,
	getVideoPlayer,
	getVideoReadings,
	type MaterialReadingToken,
	type PlaybackJobResponse,
	type PlaybackPlanResponse,
	saveVideoPlaybackPosition,
	setVideoBinding,
	type TimedTextCue,
	updateVideoBindingPreferences,
	type VideoDisplayPreferences,
	type VideoPlayerResponse,
	videoKeys,
} from "./api";
import { BindingPreferencesQueue } from "./binding-preferences-queue";
import { detectBrowserCapabilities } from "./browser-capabilities";
import { VideoPositionQueue } from "./position-queue";
import {
	clampSidebarWidth,
	MAX_SIDEBAR_WIDTH,
	MIN_SIDEBAR_WIDTH,
	readVideoLocalPreferences,
	type VideoLocalPreferences,
	writeVideoLocalPreferences,
} from "./preferences";
import { SubtitleOnlyWorkspace } from "./SubtitleOnlyWorkspace";
import { SubtitleSidebar } from "./SubtitleSidebar";
import {
	computeLoopWindow,
	cueSeekMediaTimeMs,
	findActiveCueIndex,
	findActiveCues,
	nextCueIndex,
	previousCueIndex,
	resolveLoopTargetIndex,
	shouldClearLoopOnSeek,
	shouldWrapLoop,
	tokenHintsForCuePassage,
} from "./timeline";
import {
	readVideoSelection,
	type VideoSelection,
	VideoSelectionToolbar,
} from "./VideoLookupText";
import { VideoStage } from "./VideoStage";
import "./video-player.css";

const DEFAULT_DISPLAY_PREFS: VideoDisplayPreferences = {
	show_primary: true,
	show_secondary: true,
	show_sidebar: true,
	pause_on_lookup: true,
	subtitle_scale: 1,
};

function isEditableElement(target: EventTarget | null): boolean {
	if (!(target instanceof Element)) return false;
	if (target.closest(".dict-config, dialog")) return true;
	return Boolean(target.closest("input, textarea, select, [contenteditable]"));
}

export function VideoPlayerSession({
	id,
	initialMaterial,
	returnTo,
	location,
}: {
	id: string;
	initialMaterial?: Material;
	returnTo: ReturnDestination;
	location: Location;
}) {
	const host = useViewActivity();
	const client = useQueryClient();
	const rootRef = useRef<HTMLDivElement>(null);
	const fullscreenHostRef = useRef<HTMLDivElement>(null);
	const [normalPortal, setNormalPortal] = useState<HTMLDivElement | null>(null);
	const [fullscreenPortal, setFullscreenPortal] =
		useState<HTMLDivElement | null>(null);
	const videoRef = useRef<HTMLVideoElement | null>(null);
	const progressFillRef = useRef<HTMLDivElement | null>(null);

	const [localPrefs, setLocalPrefs] = useState<VideoLocalPreferences>(
		readVideoLocalPreferences,
	);
	const updateLocalPrefs = useCallback(
		(patch: Partial<VideoLocalPreferences>) => {
			setLocalPrefs((prev) => {
				const next = { ...prev, ...patch };
				writeVideoLocalPreferences(next);
				return next;
			});
		},
		[],
	);

	// 1. Parallel initial loading: GET /player + GET /readings + POST /playback-plan
	const playerQuery = useQuery({
		queryKey: videoKeys.player(id),
		queryFn: ({ signal }) => getVideoPlayer(id, signal),
		staleTime: 0,
		retry: false,
	});
	const player = playerQuery.data;
	const knownVersionId = player?.version_id ?? initialMaterial?.version_id;
	const knownGenerationId = player?.readings_generation_id ?? null;

	const readingsQuery = useQuery({
		queryKey: videoKeys.readings(id, knownVersionId ?? "", knownGenerationId),
		queryFn: ({ signal }) =>
			getVideoReadings(id, knownVersionId ?? "", knownGenerationId, signal),
		enabled: Boolean(knownVersionId),
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});

	const readingsByCue = useMemo(() => {
		const map = new Map<string, readonly MaterialReadingToken[]>();
		for (const resource of readingsQuery.data?.resources ?? []) {
			map.set(resource.resource_id, resource.tokens);
		}
		return map;
	}, [readingsQuery.data]);

	const tokensForCue = useCallback(
		(cueId: string) => readingsByCue.get(cueId),
		[readingsByCue],
	);

	// 2. Record opened once when player data is ready
	const [openAction] = useState(() => new OpenAction(crypto.randomUUID()));
	useEffect(() => {
		if (!host.active || !player || !playerQuery.isFetchedAfterMount) return;
		void openAction
			.run(player.usage.revision, async (actionId, revision) => {
				try {
					const fresh = await recordOpened(id, actionId, revision);
					client.setQueryData(
						usageKey(id),
						(previous: typeof fresh | undefined) =>
							freshestUsage(previous, fresh),
					);
					void client.invalidateQueries({ queryKey: catalogKeys.all });
				} catch (error) {
					if (error instanceof RequestError && error.status === 409) {
						void client.invalidateQueries({ queryKey: videoKeys.player(id) });
						return;
					}
					throw error;
				}
			})
			.catch(() => {
				// Usage recording failure must not block video learning.
			});
	}, [
		host.active,
		player,
		playerQuery.isFetchedAfterMount,
		openAction,
		id,
		client,
	]);

	// 3. Playback state & queues
	const [displayPrefs, setDisplayPrefs] = useState<VideoDisplayPreferences>(
		DEFAULT_DISPLAY_PREFS,
	);
	const [playbackRate, setPlaybackRate] = useState(1);
	const [syncOffsetMs, setSyncOffsetMs] = useState(0);
	const [selectedAudioStream, setSelectedAudioStream] = useState<number | null>(
		null,
	);
	const [mediaTimeMs, setMediaTimeMs] = useState(0);
	const [mediaDurationMs, setMediaDurationMs] = useState<number | null>(null);
	const [aspectRatio, setAspectRatio] = useState(16 / 9);
	const [playing, setPlaying] = useState(false);
	const [activeCueIndex, setActiveCueIndex] = useState<number | null>(null);
	const [interactionCueId, setInteractionCueId] = useState<string | null>(null);
	const [loopCueId, setLoopCueId] = useState<string | null>(null);
	const [followPlayback, setFollowPlayback] = useState(true);
	const [openMenu, setOpenMenu] = useState<
		"subtitles" | "rate" | "more" | null
	>(null);
	const [fullscreen, setFullscreen] = useState(false);
	const [idle, setIdle] = useState(false);
	const [positionError, setPositionError] = useState<Error | null>(null);
	const [bindingPrefError, setBindingPrefError] = useState<Error | null>(null);
	const [mediaError, setMediaError] = useState<string | null>(null);

	const initialHydrated = useRef(false);
	const mediaRestoredForStream = useRef<string | null>(null);
	const pendingResumePositionMs = useRef<number | null>(null);
	const pendingResumePlay = useRef(false);
	const currentTimeMsRef = useRef(0);
	const syncOffsetRef = useRef(syncOffsetMs);
	syncOffsetRef.current = syncOffsetMs;
	const mediaDurationRef = useRef<number | null>(mediaDurationMs);
	mediaDurationRef.current = mediaDurationMs;

	const positionQueueRef = useRef<VideoPositionQueue | null>(null);
	const bindingQueueRef = useRef<BindingPreferencesQueue | null>(null);
	const initialPlayerPositionRef = useRef<
		VideoPlayerResponse["playback_position"] | null
	>(null);
	if (player && !initialPlayerPositionRef.current) {
		initialPlayerPositionRef.current = player.playback_position;
	}

	useEffect(() => {
		if (!player) return;
		if (!initialHydrated.current) {
			initialHydrated.current = true;
			const saved = player.playback_position;
			setDisplayPrefs({ ...saved.display_prefs });
			setPlaybackRate(saved.playback_rate);
			setMediaTimeMs(saved.position_ms);
			currentTimeMsRef.current = saved.position_ms;
			pendingResumePositionMs.current = saved.position_ms;
			setSyncOffsetMs(player.binding?.sync_offset_ms ?? 0);
			setSelectedAudioStream(player.binding?.preferred_audio_stream ?? null);
			setActiveCueIndex(
				findActiveCueIndex(
					player.primary_cues,
					saved.position_ms - (player.binding?.sync_offset_ms ?? 0),
				),
			);
			const video = videoRef.current;
			if (video && video.readyState >= 1 && saved.position_ms > 0) {
				pendingResumePositionMs.current = null;
				video.currentTime = saved.position_ms / 1000;
				video.playbackRate = saved.playback_rate;
			}
		}
	}, [player]);

	// Setup serial CAS position queue & register flush barrier
	const playerVersionId = player?.version_id;
	useEffect(() => {
		const initialPos = initialPlayerPositionRef.current;
		if (!playerVersionId || !initialPos) return;
		const queue = new VideoPositionQueue({
			versionId: playerVersionId,
			initialRevision: initialPos.revision,
			initialValue: {
				position_ms: initialPos.position_ms,
				playback_rate: initialPos.playback_rate,
				display_prefs: initialPos.display_prefs,
			},
			save: (body) => saveVideoPlaybackPosition(id, body),
			resync: async () => {
				const fresh = await getVideoPlayer(id);
				return {
					versionId: fresh.version_id,
					position: fresh.playback_position,
				};
			},
			onStatus(status, error) {
				if (status === "error") {
					setPositionError(
						error instanceof Error ? error : new Error("保存播放进度失败。"),
					);
				} else if (status === "saved") {
					setPositionError(null);
				}
			},
			onSynced(saved) {
				client.setQueryData<VideoPlayerResponse>(
					videoKeys.player(id),
					(prev) => (prev ? { ...prev, playback_position: saved } : prev),
				);
			},
		});
		positionQueueRef.current = queue;
		const unregister = registerPositionWriter(id, queue);
		return () => {
			unregister();
			queue.stop();
			if (positionQueueRef.current === queue) positionQueueRef.current = null;
		};
	}, [id, playerVersionId, client]);

	// Setup serial CAS binding preferences queue
	useEffect(() => {
		const binding = player?.binding;
		if (!binding) {
			bindingQueueRef.current?.stop();
			bindingQueueRef.current = null;
			return;
		}
		if (bindingQueueRef.current) {
			bindingQueueRef.current.reset(binding.binding_revision, {
				sync_offset_ms: binding.sync_offset_ms,
				preferred_audio_stream: binding.preferred_audio_stream,
			});
			return;
		}
		const queue = new BindingPreferencesQueue({
			initialRevision: binding.binding_revision,
			initialValue: {
				sync_offset_ms: binding.sync_offset_ms,
				preferred_audio_stream: binding.preferred_audio_stream,
			},
			save: (body) => updateVideoBindingPreferences(id, body),
			resync: async () => {
				const fresh = await getVideoPlayer(id);
				if (fresh.binding) {
					setSyncOffsetMs(fresh.binding.sync_offset_ms);
					setSelectedAudioStream(fresh.binding.preferred_audio_stream);
				}
				return fresh.binding;
			},
			onSynced(saved) {
				setBindingPrefError(null);
				client.setQueryData<VideoPlayerResponse>(
					videoKeys.player(id),
					(prev) => (prev ? { ...prev, binding: saved } : prev),
				);
			},
			onError(error) {
				setBindingPrefError(
					error instanceof Error ? error : new Error("保存字幕同步偏好失败。"),
				);
			},
		});
		bindingQueueRef.current = queue;
	}, [id, player?.binding, client]);

	useEffect(() => {
		return () => {
			bindingQueueRef.current?.stop();
			bindingQueueRef.current = null;
		};
	}, []);

	// 4. Playback plan + job polling
	const [plan, setPlan] = useState<PlaybackPlanResponse | null>(null);
	const [planPending, setPlanPending] = useState(false);
	const [planError, setPlanError] = useState<Error | null>(null);
	const [preparingJob, setPreparingJob] = useState<PlaybackJobResponse | null>(
		null,
	);
	const planTicketRef = useRef(0);
	const planAbortRef = useRef<AbortController | null>(null);

	const runPlaybackPlan = useCallback(
		async (forceTranscode = false) => {
			const ticket = ++planTicketRef.current;
			planAbortRef.current?.abort();
			const controller = new AbortController();
			planAbortRef.current = controller;
			setPlanPending(true);
			setPlanError(null);
			setMediaError(null);
			try {
				const capabilities = await detectBrowserCapabilities();
				if (controller.signal.aborted || planTicketRef.current !== ticket)
					return;
				const nextPlan = await createPlaybackPlan(
					id,
					{ capabilities, force_transcode: forceTranscode },
					controller.signal,
				);
				if (controller.signal.aborted || planTicketRef.current !== ticket)
					return;
				setPlan(nextPlan);
				setPreparingJob(null);
				if ("selected_audio_stream" in nextPlan) {
					setSelectedAudioStream(nextPlan.selected_audio_stream);
				}
			} catch (error) {
				if (controller.signal.aborted || planTicketRef.current !== ticket)
					return;
				setPlanError(
					error instanceof Error ? error : new Error("获取播放计划失败。"),
				);
			} finally {
				if (planTicketRef.current === ticket) setPlanPending(false);
			}
		},
		[id],
	);

	// Initial playback plan launch in parallel with player/readings; re-evaluate on ViewActivity reactivation.
	const lastActivationRef = useRef<number>(-1);
	useEffect(() => {
		if (!host.active) {
			planAbortRef.current?.abort();
			return;
		}
		if (lastActivationRef.current === host.activation) return;
		const isReactivation = lastActivationRef.current !== -1;
		lastActivationRef.current = host.activation;
		if (isReactivation) {
			void playerQuery.refetch();
		}
		void runPlaybackPlan(false);
	}, [host.active, host.activation, runPlaybackPlan, playerQuery.refetch]);

	useEffect(() => () => planAbortRef.current?.abort(), []);

	// Job polling while plan.status === "preparing"
	const activeJobId =
		plan?.status === "preparing" &&
		(!preparingJob || preparingJob.status === "preparing")
			? plan.job_id
			: null;

	useEffect(() => {
		if (!host.active || !activeJobId) return;
		let stopped = false;
		const controller = new AbortController();
		const poll = async () => {
			while (!stopped) {
				try {
					const job = await getPlaybackJob(id, activeJobId, controller.signal);
					if (stopped) return;
					setPreparingJob(job);
					if (job.status === "ready") {
						void runPlaybackPlan(false);
						return;
					}
					if (job.status === "failed" || job.status === "cancelled") {
						return;
					}
				} catch {
					if (stopped) return;
				}
				await new Promise((resolve) => setTimeout(resolve, 650));
			}
		};
		void poll();
		return () => {
			stopped = true;
			controller.abort();
		};
	}, [host.active, activeJobId, id, runPlaybackPlan]);

	// 5. Pause video & flush position when ViewActivity pauses or page hides
	const pausePlayback = useCallback(() => {
		const video = videoRef.current;
		if (video && !video.paused) {
			video.pause();
		}
		setPlaying(false);
	}, []);

	useEffect(() => {
		if (!host.active) {
			pausePlayback();
			void positionQueueRef.current?.flush();
			void bindingQueueRef.current?.flush();
		}
	}, [host.active, pausePlayback]);

	useEffect(() => {
		const flushOnHide = () => {
			if (document.visibilityState === "hidden") {
				void positionQueueRef.current?.flush();
			}
		};
		const flushOnPageHide = () => {
			void positionQueueRef.current?.flush();
		};
		document.addEventListener("visibilitychange", flushOnHide);
		window.addEventListener("pagehide", flushOnPageHide);
		return () => {
			document.removeEventListener("visibilitychange", flushOnHide);
			window.removeEventListener("pagehide", flushOnPageHide);
		};
	}, []);

	// 6. Binding updates (from unbound workspace or recovery controls)
	const bindingMutation = useMutation({
		mutationFn: (mediaPath: string | null) => setVideoBinding(id, mediaPath),
		onSuccess: async () => {
			await Promise.all([
				client.invalidateQueries({ queryKey: videoKeys.player(id) }),
				client.invalidateQueries({ queryKey: bookDetailsKey(id) }),
				client.invalidateQueries({ queryKey: catalogKeys.all }),
			]);
			void runPlaybackPlan(false);
		},
	});
	const picker = useNativePicker<"video">(
		`video-player:${id}:${player?.binding?.binding_revision ?? 0}`,
		(_target, selected) => {
			bindingMutation.mutate(selected);
		},
	);

	// 7. Derived timeline values
	const primaryCues = player?.primary_cues ?? [];
	const secondaryCues = player?.secondary_cues ?? [];
	const effectiveDurationMs =
		mediaDurationMs ??
		player?.binding?.probe.duration_ms ??
		player?.duration_ms ??
		0;

	const activeCue =
		activeCueIndex !== null ? (primaryCues[activeCueIndex] ?? null) : null;
	const activeSecondaryCues = useMemo(
		() => findActiveCues(secondaryCues, mediaTimeMs - syncOffsetMs),
		[secondaryCues, mediaTimeMs, syncOffsetMs],
	);
	const loopCueIndex = useMemo(
		() =>
			loopCueId ? primaryCues.findIndex((cue) => cue.cue_id === loopCueId) : -1,
		[loopCueId, primaryCues],
	);
	const loopCue =
		loopCueIndex >= 0 ? (primaryCues[loopCueIndex] ?? null) : null;
	const loopWindow = useMemo(
		() =>
			loopCue
				? computeLoopWindow(loopCue, syncOffsetMs, effectiveDurationMs)
				: null,
		[loopCue, syncOffsetMs, effectiveDurationMs],
	);

	const streamUrl = plan?.status === "ready" ? plan.stream_url : null;
	const canPlayMedia = Boolean(streamUrl) && !mediaError;

	// Sync active cue immediately when syncOffsetMs changes
	useEffect(() => {
		const nextIdx = findActiveCueIndex(
			primaryCues,
			currentTimeMsRef.current - syncOffsetMs,
		);
		setActiveCueIndex(nextIdx);
	}, [primaryCues, syncOffsetMs]);

	// 8. Playback controls & rAF high-precision subtitle/loop driver
	const syncTimelineToMs = useCallback(
		(timeMs: number) => {
			currentTimeMsRef.current = timeMs;
			setMediaTimeMs(timeMs);
			setActiveCueIndex(
				findActiveCueIndex(primaryCues, timeMs - syncOffsetRef.current),
			);
			if (progressFillRef.current && effectiveDurationMs > 0) {
				const pct = Math.max(
					0,
					Math.min(100, (timeMs / effectiveDurationMs) * 100),
				);
				progressFillRef.current.style.width = `${pct}%`;
			}
		},
		[primaryCues, effectiveDurationMs],
	);

	const seekToMs = useCallback(
		(targetMs: number, options?: { keepLoop?: boolean; play?: boolean }) => {
			const clamped = Math.max(
				0,
				effectiveDurationMs > 0
					? Math.min(effectiveDurationMs, targetMs)
					: targetMs,
			);
			const video = videoRef.current;
			if (video) {
				video.currentTime = clamped / 1000;
			}
			syncTimelineToMs(clamped);
			if (
				!options?.keepLoop &&
				loopWindow &&
				shouldClearLoopOnSeek(loopWindow, clamped)
			) {
				setLoopCueId(null);
			}
			if (options?.play && video?.paused) {
				void video.play().catch(() => {});
			}
			positionQueueRef.current?.schedule({ position_ms: clamped }, true);
		},
		[effectiveDurationMs, loopWindow, syncTimelineToMs],
	);

	useEffect(() => {
		if (!playing || !host.active) return;
		let rafId = 0;
		let lastUiSecond = -1;
		const tick = () => {
			const video = videoRef.current;
			if (!video || video.paused) return;
			let currentMs = Math.round(video.currentTime * 1000);
			if (loopWindow && shouldWrapLoop(loopWindow, currentMs)) {
				currentMs = Math.round(loopWindow.startMs);
				video.currentTime = currentMs / 1000;
			}
			currentTimeMsRef.current = currentMs;
			const nextIdx = findActiveCueIndex(
				primaryCues,
				currentMs - syncOffsetRef.current,
			);
			setActiveCueIndex((prev) => (prev === nextIdx ? prev : nextIdx));
			const dur =
				mediaDurationRef.current ??
				(Number.isFinite(video.duration) ? video.duration * 1000 : 0);
			if (progressFillRef.current && dur > 0) {
				progressFillRef.current.style.width = `${Math.max(0, Math.min(100, (currentMs / dur) * 100))}%`;
			}
			const wholeSecond = Math.floor(currentMs / 1000);
			if (wholeSecond !== lastUiSecond) {
				lastUiSecond = wholeSecond;
				setMediaTimeMs(currentMs);
			}
			rafId = requestAnimationFrame(tick);
		};
		rafId = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(rafId);
	}, [playing, host.active, primaryCues, loopWindow]);

	const togglePlay = useCallback(() => {
		const video = videoRef.current;
		if (!video || !canPlayMedia) return;
		if (video.paused) {
			void video.play().catch(() => {});
		} else {
			video.pause();
		}
	}, [canPlayMedia]);

	const jumpToCue = useCallback(
		(cue: TimedTextCue, play = true) => {
			if (loopCueId) {
				setLoopCueId(cue.cue_id);
				const win = computeLoopWindow(
					cue,
					syncOffsetRef.current,
					effectiveDurationMs,
				);
				seekToMs(win.startMs, { keepLoop: true, play });
			} else {
				seekToMs(
					cueSeekMediaTimeMs(cue, syncOffsetRef.current, effectiveDurationMs),
					{ play },
				);
			}
		},
		[loopCueId, effectiveDurationMs, seekToMs],
	);

	const stepPrevCue = useCallback(() => {
		const target = previousCueIndex(
			primaryCues,
			currentTimeMsRef.current - syncOffsetRef.current,
			activeCueIndex,
			loopCueIndex >= 0 ? loopCueIndex : null,
		);
		if (target === null) return;
		const cue = primaryCues[target];
		if (cue) jumpToCue(cue, playing);
	}, [primaryCues, activeCueIndex, loopCueIndex, jumpToCue, playing]);

	const stepNextCue = useCallback(() => {
		const target = nextCueIndex(
			primaryCues,
			currentTimeMsRef.current - syncOffsetRef.current,
			activeCueIndex,
			loopCueIndex >= 0 ? loopCueIndex : null,
		);
		if (target === null) return;
		const cue = primaryCues[target];
		if (cue) jumpToCue(cue, playing);
	}, [primaryCues, activeCueIndex, loopCueIndex, jumpToCue, playing]);

	const replayCurrentCue = useCallback(() => {
		const target =
			loopCue ??
			activeCue ??
			(() => {
				const idx = resolveLoopTargetIndex(
					primaryCues,
					currentTimeMsRef.current - syncOffsetRef.current,
					activeCueIndex,
					interactionCueId,
				);
				return idx !== null ? (primaryCues[idx] ?? null) : null;
			})();
		if (!target) return;
		if (loopCueId) {
			const win = computeLoopWindow(
				target,
				syncOffsetRef.current,
				effectiveDurationMs,
			);
			seekToMs(win.startMs, { keepLoop: true, play: true });
		} else {
			seekToMs(
				cueSeekMediaTimeMs(target, syncOffsetRef.current, effectiveDurationMs),
				{ play: true },
			);
		}
	}, [
		loopCue,
		activeCue,
		primaryCues,
		activeCueIndex,
		interactionCueId,
		loopCueId,
		effectiveDurationMs,
		seekToMs,
	]);

	const toggleLoop = useCallback(() => {
		if (loopCueId) {
			setLoopCueId(null);
			return;
		}
		const idx = resolveLoopTargetIndex(
			primaryCues,
			currentTimeMsRef.current - syncOffsetRef.current,
			activeCueIndex,
			interactionCueId,
		);
		const target = idx !== null ? primaryCues[idx] : undefined;
		if (target) setLoopCueId(target.cue_id);
	}, [loopCueId, primaryCues, activeCueIndex, interactionCueId]);

	// 9. Preference updaters
	const updateDisplayPrefs = useCallback(
		(patch: Partial<VideoDisplayPreferences>) => {
			setDisplayPrefs((prev) => {
				const next = { ...prev, ...patch };
				positionQueueRef.current?.schedule({ display_prefs: next }, true);
				return next;
			});
		},
		[],
	);

	const changePlaybackRate = useCallback((rate: number) => {
		setPlaybackRate(rate);
		if (videoRef.current) videoRef.current.playbackRate = rate;
		positionQueueRef.current?.schedule({ playback_rate: rate }, true);
	}, []);

	const changeSyncOffset = useCallback((offsetMs: number) => {
		const clamped = Math.max(-600_000, Math.min(600_000, Math.round(offsetMs)));
		setSyncOffsetMs(clamped);
		void bindingQueueRef.current?.enqueue({ sync_offset_ms: clamped });
	}, []);

	const changeAudioStream = useCallback(
		async (streamIndex: number) => {
			const video = videoRef.current;
			pendingResumePositionMs.current = currentTimeMsRef.current;
			pendingResumePlay.current = Boolean(video && !video.paused);
			setSelectedAudioStream(streamIndex);
			await bindingQueueRef.current?.enqueue({
				preferred_audio_stream: streamIndex,
			});
			void runPlaybackPlan(false);
		},
		[runPlaybackPlan],
	);

	// Apply volume / muted / rate when localPrefs or playbackRate change
	useEffect(() => {
		const video = videoRef.current;
		if (!video) return;
		video.volume = localPrefs.volume;
		video.muted = localPrefs.muted;
		video.playbackRate = playbackRate;
	}, [localPrefs.volume, localPrefs.muted, playbackRate]);

	// 10. Dictionary integration & selection toolbar
	const dictionaryRef = useRef<DictionaryControl>(null);
	const [dictionaryReady, setDictionaryReady] = useState(false);
	const [dictionaryOpen, setDictionaryOpen] = useState(false);
	const {
		preferences: dictionaryPreferences,
		storageFailed: dictionaryStorageFailed,
		updatePreferences: updateDictionaryPreferences,
	} = useDictionaryPreferences();
	const [selection, setSelection] = useState<VideoSelection | null>(null);

	const handleLookup = useCallback(
		(
			cueId: string,
			cueText: string,
			passage: DictionaryPassage,
			hover: boolean,
			tokens: readonly MaterialReadingToken[] | undefined,
		) => {
			setSelection(null);
			setInteractionCueId(cueId);
			if (displayPrefs.pause_on_lookup) {
				pausePlayback();
			}
			const hints = tokenHintsForCuePassage(
				tokens,
				cueText,
				passage.text,
				passage.offset,
			);
			const unhighlight = () => CSS.highlights?.delete("folio-video-word");
			setDictionaryOpen(true);
			dictionaryRef.current?.lookup({
				input: {
					text: passage.text,
					position: passage.offset,
					...(hints ? { tokens: hints } : {}),
				},
				anchor: passage.anchor,
				passage,
				hover,
				highlight(start, end) {
					const range = passage.range(start, end);
					if (!range?.startContainer.isConnected) return;
					CSS.highlights?.set("folio-video-word", new Highlight(range));
				},
				unhighlight,
				clear: unhighlight,
			});
		},
		[displayPrefs.pause_on_lookup, pausePlayback],
	);

	useEffect(() => {
		if (!host.active) return;
		const onSelectionChange = () => {
			setSelection(readVideoSelection(rootRef.current));
		};
		const onPointerDown = (event: PointerEvent) => {
			if (!(event.target instanceof Element)) return;
			if (
				event.target.closest(
					".dict-card,.dict-config,.dict-trigger,.video-selection-toolbar",
				)
			)
				return;
			if (dictionaryRef.current?.close()) {
				setDictionaryOpen(false);
			}
		};
		document.addEventListener("selectionchange", onSelectionChange);
		document.addEventListener("pointerdown", onPointerDown);
		return () => {
			document.removeEventListener("selectionchange", onSelectionChange);
			document.removeEventListener("pointerdown", onPointerDown);
		};
	}, [host.active]);

	// 11. Container-level fullscreen & focus mode idle auto-hide
	const toggleFullscreen = useCallback(() => {
		const el = fullscreenHostRef.current;
		if (!el) return;
		if (document.fullscreenElement === el) {
			void document.exitFullscreen().catch(() => setFullscreen(false));
		} else if (typeof el.requestFullscreen === "function") {
			void el
				.requestFullscreen()
				.then(() => setFullscreen(true))
				.catch(() => setFullscreen((prev) => !prev));
		} else {
			setFullscreen((prev) => !prev);
		}
	}, []);

	useEffect(() => {
		const onFullscreenChange = () => {
			setFullscreen(
				Boolean(
					fullscreenHostRef.current &&
						document.fullscreenElement === fullscreenHostRef.current,
				),
			);
		};
		document.addEventListener("fullscreenchange", onFullscreenChange);
		return () =>
			document.removeEventListener("fullscreenchange", onFullscreenChange);
	}, []);

	const hasActiveSelection = selection !== null;
	const controlsLocked =
		!playing ||
		openMenu !== null ||
		dictionaryOpen ||
		dictionaryRef.current?.isOpen() ||
		hasActiveSelection;

	const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const idleEnabled = (fullscreen || localPrefs.focus_mode) && !controlsLocked;
	const bumpActivity = useCallback(() => {
		setIdle(false);
		if (idleTimerRef.current !== null) {
			clearTimeout(idleTimerRef.current);
			idleTimerRef.current = null;
		}
		if (idleEnabled) {
			idleTimerRef.current = setTimeout(() => {
				idleTimerRef.current = null;
				setIdle(true);
			}, 2500);
		}
	}, [idleEnabled]);

	useEffect(() => {
		if (!idleEnabled) {
			setIdle(false);
			if (idleTimerRef.current !== null) {
				clearTimeout(idleTimerRef.current);
				idleTimerRef.current = null;
			}
			return;
		}
		idleTimerRef.current = setTimeout(() => {
			idleTimerRef.current = null;
			setIdle(true);
		}, 2500);
		return () => {
			if (idleTimerRef.current !== null) {
				clearTimeout(idleTimerRef.current);
				idleTimerRef.current = null;
			}
		};
	}, [idleEnabled]);

	// 12. High-frequency keyboard shortcuts & layered Escape
	useEffect(() => {
		if (!host.active) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.isComposing) return;
			if (event.key === "Escape") {
				if (dictionaryRef.current?.back()) {
					setDictionaryOpen(dictionaryRef.current.isOpen());
					event.preventDefault();
					return;
				}
				if (openMenu !== null) {
					setOpenMenu(null);
					event.preventDefault();
					return;
				}
				if (fullscreen) {
					toggleFullscreen();
					event.preventDefault();
					return;
				}
				if (localPrefs.focus_mode) {
					updateLocalPrefs({ focus_mode: false });
					event.preventDefault();
				}
				return;
			}

			if (isEditableElement(event.target)) return;

			// Don't hijack Space/Arrows when focused on a button, link, slider, or resizer
			const focusedControl =
				event.target instanceof Element
					? event.target.closest(
							"button, a, summary, hr, [role='slider'], [role='separator']",
						)
					: null;

			if (
				event.code === "Space" &&
				!event.shiftKey &&
				!event.ctrlKey &&
				!event.metaKey &&
				!event.altKey
			) {
				if (focusedControl) return;
				event.preventDefault();
				togglePlay();
				bumpActivity();
				return;
			}

			if (
				event.key === "ArrowLeft" &&
				!event.ctrlKey &&
				!event.metaKey &&
				!event.altKey
			) {
				if (focusedControl) return;
				event.preventDefault();
				if (event.shiftKey) {
					seekToMs(Math.max(0, currentTimeMsRef.current - 5000));
				} else {
					stepPrevCue();
				}
				bumpActivity();
				return;
			}

			if (
				event.key === "ArrowRight" &&
				!event.ctrlKey &&
				!event.metaKey &&
				!event.altKey
			) {
				if (focusedControl) return;
				event.preventDefault();
				if (event.shiftKey) {
					seekToMs(currentTimeMsRef.current + 5000);
				} else {
					stepNextCue();
				}
				bumpActivity();
				return;
			}

			if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
				return;
			}

			switch (event.key.toLowerCase()) {
				case "r":
					event.preventDefault();
					replayCurrentCue();
					bumpActivity();
					break;
				case "l":
					event.preventDefault();
					toggleLoop();
					bumpActivity();
					break;
				case "c":
					event.preventDefault();
					updateDisplayPrefs({ show_primary: !displayPrefs.show_primary });
					bumpActivity();
					break;
				case "v":
					event.preventDefault();
					updateDisplayPrefs({ show_secondary: !displayPrefs.show_secondary });
					bumpActivity();
					break;
				case "f":
					event.preventDefault();
					toggleFullscreen();
					bumpActivity();
					break;
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [
		host.active,
		openMenu,
		fullscreen,
		localPrefs.focus_mode,
		toggleFullscreen,
		updateLocalPrefs,
		togglePlay,
		seekToMs,
		stepPrevCue,
		stepNextCue,
		replayCurrentCue,
		toggleLoop,
		updateDisplayPrefs,
		displayPrefs.show_primary,
		displayPrefs.show_secondary,
		bumpActivity,
	]);

	// 13. Resizable sidebar divider
	const sidebarId = `video-sidebar-${id}`;
	const dragRef = useRef<{
		pointerId: number;
		startX: number;
		startWidth: number;
		lastWidth: number;
	} | null>(null);

	const finishResize = (pointerId: number) => {
		if (dragRef.current?.pointerId !== pointerId) return;
		updateLocalPrefs({ sidebar_width: dragRef.current.lastWidth });
		dragRef.current = null;
	};

	const videoTitle = player?.title ?? initialMaterial?.title ?? "视频学习";
	const portalTarget = fullscreen ? fullscreenPortal : normalPortal;

	const dictionaryTrigger = (
		<Dictionary
			ref={dictionaryRef}
			portal={portalTarget}
			mode={dictionaryPreferences.mode}
			onMode={(mode) => updateDictionaryPreferences({ mode })}
			autoExpand={dictionaryPreferences.autoExpand}
			onAutoExpand={(autoExpand) => updateDictionaryPreferences({ autoExpand })}
			assistedRanking={dictionaryPreferences.assistedRanking}
			onAssistedRanking={(assistedRanking) =>
				updateDictionaryPreferences({ assistedRanking })
			}
			onReady={setDictionaryReady}
			onActivate={() => {
				setSelection(null);
				setDictionaryOpen(true);
			}}
			onClear={() => setDictionaryOpen(false)}
			behindPanel={false}
			opacity={92}
			restoreFocus={() => rootRef.current?.focus({ preventScroll: true })}
			manageState={settingsReturnState(location)}
			onManage={() => {
				pausePlayback();
				void positionQueueRef.current?.flush();
				dictionaryRef.current?.close();
				setDictionaryOpen(false);
			}}
			storageFailed={dictionaryStorageFailed}
			triggerClassName="dict-trigger video-topbar-icon"
		/>
	);

	const selectionToolbar = selection ? (
		<VideoSelectionToolbar
			selection={selection}
			boundsRoot={fullscreen ? fullscreenHostRef.current : rootRef.current}
			onLookup={() => {
				const text = selection.text.normalize("NFC");
				const length = Array.from(text).length;
				if (length === 0 || length > 512) return;
				if (displayPrefs.pause_on_lookup) pausePlayback();
				setInteractionCueId(selection.cueId);
				setSelection(null);
				setDictionaryOpen(true);
				dictionaryRef.current?.lookup({
					input: {
						text,
						selection_start: 0,
						selection_end: length,
					},
					anchor: selection.anchor,
				});
			}}
		/>
	) : null;

	const isUnbound =
		player?.binding === null ||
		(plan?.status === "subtitle_only" && plan.reason === "unbound");

	const rootStyle = {
		"--video-sidebar-width": `${localPrefs.sidebar_width}px`,
	} as CSSProperties;

	return (
		<div
			ref={rootRef}
			className="video-player-root"
			style={rootStyle}
			tabIndex={-1}
			data-focus={localPrefs.focus_mode || undefined}
		>
			{playerQuery.isPending && !player ? (
				<div className="video-loading-state" role="status">
					正在加载视频字幕…
				</div>
			) : playerQuery.isError && !player ? (
				<div className="video-error-state">
					<div className="state-card">
						<h1>无法打开视频</h1>
						<InlineError error={playerQuery.error} />
						<div className="actions">
							<Link
								className="button secondary"
								to={returnTo.to}
								state={returnTo.state}
							>
								← {returnTo.label}
							</Link>
							<button
								type="button"
								className="button primary"
								onClick={() => void playerQuery.refetch()}
							>
								重试
							</button>
						</div>
					</div>
				</div>
			) : isUnbound && player ? (
				<SubtitleOnlyWorkspace
					materialId={id}
					title={videoTitle}
					returnTo={returnTo}
					primaryCues={primaryCues}
					secondaryCues={secondaryCues}
					showSecondary={displayPrefs.show_secondary}
					tokensForCue={tokensForCue}
					dictionaryMode={dictionaryPreferences.mode}
					dictionaryEnabled={host.active && dictionaryReady}
					dictionaryTrigger={dictionaryTrigger}
					onLookup={handleLookup}
					picker={picker}
					bindingPending={bindingMutation.isPending}
					bindingError={
						bindingMutation.error instanceof Error
							? bindingMutation.error
							: null
					}
					onBindPath={(path) => bindingMutation.mutate(path)}
				/>
			) : (
				<>
					{!localPrefs.focus_mode && (
						<header className="video-topbar">
							<div className="video-topbar-left">
								<Link
									className="video-topbar-icon"
									to="/"
									aria-label="首页"
									title="首页"
								>
									<svg
										viewBox="0 0 24 24"
										width="18"
										height="18"
										fill="none"
										stroke="currentColor"
										strokeWidth="1.7"
										strokeLinecap="round"
										strokeLinejoin="round"
										aria-hidden="true"
									>
										<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z" />
									</svg>
								</Link>
								<span className="video-topbar-divider" aria-hidden="true" />
								<Link
									className="video-topbar-back"
									to={returnTo.to}
									state={returnTo.state}
								>
									<span aria-hidden="true">←</span>
									<span>{returnTo.label}</span>
								</Link>
							</div>
							<h1 className="video-topbar-title" title={videoTitle}>
								{videoTitle}
							</h1>
							<div className="video-topbar-right">
								{dictionaryTrigger}
								<Link
									className="video-topbar-link"
									to={`/materials/${id}/details`}
									state={{
										returnTo: {
											to: `/materials/${id}`,
											label: videoTitle,
											parent: { to: returnTo.to, label: returnTo.label },
										},
									}}
								>
									视频详情
								</Link>
								<SettingsLink
									className="video-topbar-icon"
									to="/settings"
									aria-label="全局设置"
									title="全局设置"
								>
									<svg
										viewBox="0 0 24 24"
										width="18"
										height="18"
										fill="none"
										stroke="currentColor"
										strokeWidth="1.6"
										strokeLinecap="round"
										strokeLinejoin="round"
										aria-hidden="true"
									>
										<path d="M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
									</svg>
								</SettingsLink>
								<button
									type="button"
									className="video-topbar-icon"
									aria-label="专注观看"
									title="专注观看"
									aria-pressed={localPrefs.focus_mode}
									onClick={() =>
										updateLocalPrefs({ focus_mode: !localPrefs.focus_mode })
									}
								>
									<svg
										viewBox="0 0 24 24"
										width="18"
										height="18"
										fill="none"
										stroke="currentColor"
										strokeWidth="1.7"
										strokeLinecap="round"
										strokeLinejoin="round"
										aria-hidden="true"
									>
										<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
									</svg>
								</button>
								<button
									type="button"
									className="video-topbar-icon"
									aria-label={
										displayPrefs.show_sidebar ? "收起字幕侧栏" : "展开字幕侧栏"
									}
									title={
										displayPrefs.show_sidebar ? "收起字幕侧栏" : "展开字幕侧栏"
									}
									aria-pressed={displayPrefs.show_sidebar}
									aria-controls={sidebarId}
									onClick={() =>
										updateDisplayPrefs({
											show_sidebar: !displayPrefs.show_sidebar,
										})
									}
								>
									<svg
										viewBox="0 0 24 24"
										width="18"
										height="18"
										fill="none"
										stroke="currentColor"
										strokeWidth="1.7"
										strokeLinecap="round"
										strokeLinejoin="round"
										aria-hidden="true"
									>
										<rect x="3" y="4" width="18" height="16" rx="2" />
										<path d="M15 4v16" />
									</svg>
								</button>
							</div>
						</header>
					)}

					{(positionError || bindingPrefError) && (
						<div className="video-inline-status" role="status">
							<InlineError error={positionError ?? bindingPrefError} />
						</div>
					)}

					<div
						className="video-workspace"
						data-sidebar={
							!localPrefs.focus_mode && displayPrefs.show_sidebar
								? "open"
								: "closed"
						}
					>
						<VideoStage
							videoRef={videoRef}
							fullscreenHostRef={fullscreenHostRef}
							fullscreenPortalRef={setFullscreenPortal}
							streamUrl={streamUrl}
							aspectRatio={aspectRatio}
							plan={plan}
							planPending={planPending}
							planError={planError}
							preparingJob={preparingJob}
							mediaError={mediaError}
							bindingPath={player?.binding?.media_path ?? ""}
							picker={picker}
							bindingPending={bindingMutation.isPending}
							bindingError={
								bindingMutation.error instanceof Error
									? bindingMutation.error
									: null
							}
							onBindPath={(path) => bindingMutation.mutate(path)}
							onConfirmFingerprint={() => {
								if (player?.binding?.media_path) {
									bindingMutation.mutate(player.binding.media_path);
								}
							}}
							onRetryPlan={() => void runPlaybackPlan(false)}
							onCancelJob={(jobId) => {
								void cancelPlaybackJob(id, jobId)
									.then((job) => setPreparingJob(job))
									.catch((error) =>
										setPlanError(
											error instanceof Error
												? error
												: new Error("取消准备失败。"),
										),
									);
							}}
							onFallbackTranscode={() => void runPlaybackPlan(true)}
							onClearMediaError={() => setMediaError(null)}
							onVideoMetadata={() => {
								const video = videoRef.current;
								if (!video) return;
								if (video.videoWidth > 0 && video.videoHeight > 0) {
									setAspectRatio(video.videoWidth / video.videoHeight);
								}
								if (Number.isFinite(video.duration) && video.duration > 0) {
									setMediaDurationMs(Math.round(video.duration * 1000));
								}
								video.playbackRate = playbackRate;
								video.volume = localPrefs.volume;
								video.muted = localPrefs.muted;
								if (streamUrl && mediaRestoredForStream.current !== streamUrl) {
									mediaRestoredForStream.current = streamUrl;
									const targetMs =
										pendingResumePositionMs.current ?? currentTimeMsRef.current;
									pendingResumePositionMs.current = null;
									if (targetMs > 0) {
										video.currentTime = targetMs / 1000;
									}
									if (pendingResumePlay.current) {
										pendingResumePlay.current = false;
										void video.play().catch(() => {});
									}
								}
							}}
							onVideoTimeUpdate={() => {
								const video = videoRef.current;
								if (!video || video.seeking) return;
								if (
									!initialHydrated.current ||
									(streamUrl && mediaRestoredForStream.current !== streamUrl)
								)
									return;
								const ms = Math.round(video.currentTime * 1000);
								syncTimelineToMs(ms);
								if (!video.paused) {
									positionQueueRef.current?.schedule({ position_ms: ms });
								}
							}}
							onVideoPlay={() => setPlaying(true)}
							onVideoPause={() => {
								setPlaying(false);
								const video = videoRef.current;
								if (video) {
									const ms = Math.round(video.currentTime * 1000);
									syncTimelineToMs(ms);
									positionQueueRef.current?.schedule({ position_ms: ms }, true);
								}
							}}
							onVideoSeeked={() => {
								const video = videoRef.current;
								if (!video) return;
								const ms = Math.round(video.currentTime * 1000);
								syncTimelineToMs(ms);
								positionQueueRef.current?.schedule({ position_ms: ms }, true);
							}}
							onVideoRateChange={() => {
								const video = videoRef.current;
								if (
									!video ||
									(streamUrl && mediaRestoredForStream.current !== streamUrl)
								)
									return;
								setPlaybackRate(video.playbackRate);
							}}
							onVideoError={() => {
								setPlaying(false);
								setMediaError(
									"当前浏览器无法解码该视频流，请尝试使用兼容转码重新准备。",
								);
							}}
							onVideoClick={togglePlay}
							subtitleProps={{
								placement: localPrefs.subtitle_placement,
								showPrimary: displayPrefs.show_primary,
								showSecondary: displayPrefs.show_secondary,
								subtitleScale: displayPrefs.subtitle_scale,
								belowFont: localPrefs.below_font,
								primaryCue: activeCue,
								secondaryCues: activeSecondaryCues,
								tokensForCue,
								dictionaryMode: dictionaryPreferences.mode,
								dictionaryEnabled: host.active && dictionaryReady,
								onLookup: handleLookup,
							}}
							controlsProps={{
								playing,
								canPlayMedia,
								currentTimeMs: mediaTimeMs,
								durationMs: effectiveDurationMs,
								progressFillRef,
								loopWindow,
								volume: localPrefs.volume,
								muted: localPrefs.muted,
								playbackRate,
								displayPrefs,
								subtitlePlacement: localPrefs.subtitle_placement,
								belowFont: localPrefs.below_font,
								syncOffsetMs,
								hasBinding: Boolean(player?.binding),
								audioStreams:
									plan && "audio_streams" in plan ? plan.audio_streams : [],
								selectedAudioStream,
								canFallbackTranscode:
									plan?.status === "ready"
										? plan.can_fallback_transcode
										: false,
								openMenu,
								onOpenMenuChange: setOpenMenu,
								onTogglePlay: togglePlay,
								onSeek: (timeMs) => seekToMs(timeMs),
								onPrevCue: stepPrevCue,
								onReplayCue: replayCurrentCue,
								onNextCue: stepNextCue,
								onToggleLoop: toggleLoop,
								onToggleMute: () =>
									updateLocalPrefs({ muted: !localPrefs.muted }),
								onVolumeChange: (volume) =>
									updateLocalPrefs({
										volume,
										muted: volume === 0,
									}),
								onPlaybackRateChange: changePlaybackRate,
								onDisplayPrefsChange: updateDisplayPrefs,
								onSubtitlePlacementChange: (subtitle_placement) =>
									updateLocalPrefs({ subtitle_placement }),
								onBelowFontChange: (below_font) =>
									updateLocalPrefs({ below_font }),
								onSyncOffsetChange: changeSyncOffset,
								onAudioStreamChange: (streamIndex) =>
									void changeAudioStream(streamIndex),
								onToggleFocusMode: () =>
									updateLocalPrefs({ focus_mode: !localPrefs.focus_mode }),
								onFallbackTranscode: () => void runPlaybackPlan(true),
								onToggleFullscreen: toggleFullscreen,
							}}
							fullscreen={fullscreen}
							focusMode={localPrefs.focus_mode}
							idle={idle}
							onExitFocus={() => updateLocalPrefs({ focus_mode: false })}
							onPointerActivity={bumpActivity}
							selectionToolbar={selectionToolbar}
						/>

						{!localPrefs.focus_mode && displayPrefs.show_sidebar && (
							<>
								<hr
									className="video-sidebar-resizer"
									aria-label="调整字幕侧栏宽度"
									aria-controls={sidebarId}
									aria-orientation="vertical"
									aria-valuemin={MIN_SIDEBAR_WIDTH}
									aria-valuemax={MAX_SIDEBAR_WIDTH}
									aria-valuenow={localPrefs.sidebar_width}
									tabIndex={0}
									onPointerDown={(event) => {
										if (event.button !== 0) return;
										event.preventDefault();
										event.currentTarget.focus();
										dragRef.current = {
											pointerId: event.pointerId,
											startX: event.clientX,
											startWidth: localPrefs.sidebar_width,
											lastWidth: localPrefs.sidebar_width,
										};
										event.currentTarget.setPointerCapture(event.pointerId);
									}}
									onPointerMove={(event) => {
										const start = dragRef.current;
										if (start?.pointerId !== event.pointerId) return;
										// Dragging left widens the right-hand sidebar; dragging right narrows it.
										const nextWidth = clampSidebarWidth(
											start.startWidth - (event.clientX - start.startX),
										);
										start.lastWidth = nextWidth;
										setLocalPrefs((prev) => ({
											...prev,
											sidebar_width: nextWidth,
										}));
									}}
									onPointerUp={(event) => finishResize(event.pointerId)}
									onLostPointerCapture={(event) =>
										finishResize(event.pointerId)
									}
									onPointerCancel={() => {
										if (dragRef.current) {
											const startWidth = dragRef.current.startWidth;
											setLocalPrefs((prev) => ({
												...prev,
												sidebar_width: startWidth,
											}));
											dragRef.current = null;
										}
									}}
									onKeyDown={(event) => {
										const step = event.shiftKey ? 20 : 10;
										const next =
											event.key === "ArrowLeft"
												? localPrefs.sidebar_width + step
												: event.key === "ArrowRight"
													? localPrefs.sidebar_width - step
													: event.key === "Home"
														? MIN_SIDEBAR_WIDTH
														: event.key === "End"
															? MAX_SIDEBAR_WIDTH
															: null;
										if (next === null) return;
										event.preventDefault();
										updateLocalPrefs({
											sidebar_width: clampSidebarWidth(next),
										});
									}}
								/>
								<aside id={sidebarId} className="video-sidebar">
									<SubtitleSidebar
										primaryCues={primaryCues}
										secondaryCues={secondaryCues}
										showSecondary={displayPrefs.show_secondary}
										activeCueId={activeCue?.cue_id ?? null}
										interactionCueId={interactionCueId}
										loopCueId={loopCueId}
										followPlayback={followPlayback}
										tokensForCue={tokensForCue}
										dictionaryMode={dictionaryPreferences.mode}
										dictionaryEnabled={host.active && dictionaryReady}
										onJumpToCue={(cue) => jumpToCue(cue, true)}
										onInspectCue={(cue) => setInteractionCueId(cue.cue_id)}
										onLookup={handleLookup}
										onPauseFollow={() => setFollowPlayback(false)}
										onResumeFollow={() => setFollowPlayback(true)}
									/>
								</aside>
							</>
						)}
					</div>
				</>
			)}

			<div ref={setNormalPortal} className="video-dictionary-portal" />
			{!fullscreen && selectionToolbar}
		</div>
	);
}
