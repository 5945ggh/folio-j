import {
	queryOptions,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	type ComponentProps,
	type CSSProperties,
	useCallback,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { Link, type Location, useNavigate } from "react-router";
import { AnkiComposer } from "../anki/AnkiComposer";
import { AnkiHeaderStatus } from "../anki/AnkiHeaderStatus";
import type { VideoMediaSource } from "../anki/use-video-media";
import {
	checkedBinding,
	matchesPlaybackStream,
	resolveReadyStreamBinding,
	verifyVideoBinding,
} from "../anki/video-media";
import { bookDetailsKey, catalogKeys } from "../catalog/api";
import { videoExtensions } from "../catalog/video-files";
import { RequestError } from "../content";
import { Dictionary, type DictionaryControl } from "../dictionary/Dictionary";
import type { DictionaryAnkiSelection } from "../dictionary/DictionaryCards";
import type { DictionaryPassage } from "../dictionary/dictionary-passage";
import { useDictionaryPreferences } from "../dictionary/use-dictionary-preferences";
import { useNativePicker } from "../local-fs/native-picker";
import { type Material, recordOpened, usageKey } from "../materials/api";
import { useMaterialTranslationActivity } from "../materials/chapter-translations-query";
import { registerPositionWriter } from "../materials/persistence";
import type { ScreenAnchor } from "../materials/reader-study";
import { SavedSegmentNotice } from "../materials/SavedSegmentNotice";
import { StudySegmentPanel } from "../materials/StudySegmentPanel";
import type { VideoStudyTarget } from "../materials/study-api";
import { freshestUsage, OpenAction } from "../materials/usage";
import {
	type ReturnDestination,
	returnState,
	settingsReturnState,
} from "../navigation";
import { ReadingNavigationIcon } from "../navigation/ReadingNavigationIcon";
import { useViewActivity } from "../navigation/view-activity";
import { InlineError } from "../Shared";
import { useContextCopySettings } from "../settings/context-copy-query";
import { SettingsLink } from "../settings/SettingsNavigation";
import { SpeechPlaybackBar, useStopSpeechOnLeave } from "../speech";
import type { TranslationResult } from "../translation/api";
import { TranslationPreferences } from "../translation/preference";
import { useTranslationSessions } from "../translation/session-react";
import { translationTargetKey } from "../translation/state";
import { TranslationPanel } from "../translation/TranslationPanel";
import {
	freezeVideoContext,
	lookupPageReference,
	pointerLookupWindow,
	type VideoAnkiSeed,
	videoSentenceRuby,
} from "./anki-context";
import {
	getVideoPlayer,
	getVideoPlayerForResync,
	getVideoReadings,
	type MaterialReadingToken,
	type PrimaryPlayerCue,
	saveVideoPlaybackPosition,
	setVideoBinding,
	type TimedTextCue,
	updateVideoBindingPreferences,
	type VideoDisplayPreferences,
	type VideoPlaybackPosition,
	type VideoPlayerResponse,
	videoKeys,
} from "./api";
import { BindingPreferencesQueue } from "./binding-preferences-queue";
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
	projectVideoTextOrigin,
	type VideoOrigin,
	type VideoOriginSeek,
	type VideoTextOrigin,
} from "./segment-origin";
import { playbackShortcut } from "./shortcuts";
import { cueBoundary, secondaryTranslation } from "./study-selection";
import {
	computeLoopWindow,
	cuePreviewWindow,
	cueSeekMediaTimeMs,
	findActiveCueIndex,
	findActiveCues,
	followCueIndex,
	nextCueBoundaryMs,
	nextCueIndex,
	previousCueIndex,
	resolveLoopTargetIndex,
	shouldClearLoopOnSeek,
	shouldWrapLoop,
	tokenHintsForCuePassage,
} from "./timeline";
import { useVideoAnkiReferences } from "./use-anki-references";
import { usePlaybackPreparation } from "./usePlaybackPreparation";
import { useVideoOriginHighlight } from "./useVideoOriginHighlight";
import { useVideoSelection } from "./useVideoSelection";
import { ListRubySwitch, VideoSelectionToolbar } from "./VideoLookupText";
import { VideoStage } from "./VideoStage";
import "./video-player.css";

const DEFAULT_DISPLAY_PREFS: VideoDisplayPreferences = {
	show_primary: true,
	show_secondary: true,
	show_sidebar: true,
	pause_on_lookup: true,
	subtitle_scale: 1,
};

const EMPTY_CUES: readonly PrimaryPlayerCue[] = [];

function videoReadingsOptions(
	materialId: string,
	versionId: string,
	generationId: string | null,
) {
	return queryOptions({
		queryKey: videoKeys.readings(materialId, versionId, generationId),
		queryFn: ({ signal }) =>
			getVideoReadings(materialId, versionId, generationId, signal),
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
}

function isEditableElement(target: EventTarget | null): boolean {
	if (!(target instanceof Element)) return false;
	if (target.closest(".dict-config, dialog")) return true;
	return Boolean(
		target.closest(
			"input, textarea, select, [contenteditable], [role='slider'], [role='separator'], hr",
		),
	);
}

export function VideoPlayerSession({
	id,
	initialMaterial,
	returnTo,
	location,
	origin = null,
	originSeek,
	freshPlayer = false,
	checkingOrigin = false,
}: {
	id: string;
	initialMaterial?: Material;
	returnTo: ReturnDestination;
	location: Location;
	origin?: VideoOrigin | null;
	originSeek: VideoOriginSeek;
	freshPlayer?: boolean;
	checkingOrigin?: boolean;
}) {
	const host = useViewActivity();
	const navigate = useNavigate();
	const sessions = useTranslationSessions();
	const [preferences] = useState(() => new TranslationPreferences());
	const rememberTranslation = useCallback(
		(result: TranslationResult) => preferences.remember(result),
		[preferences],
	);
	useStopSpeechOnLeave(id, host.active);
	const client = useQueryClient();
	const activeRef = useRef(host.active);
	const mountedRef = useRef(false);
	useLayoutEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	const rootRef = useRef<HTMLDivElement>(null);
	const fullscreenHostRef = useRef<HTMLDivElement>(null);
	const [dictionaryTriggerPortal, setDictionaryTriggerPortal] =
		useState<HTMLDivElement | null>(null);
	const [normalPortal, setNormalPortal] = useState<HTMLDivElement | null>(null);
	const [fullscreenPortal, setFullscreenPortal] =
		useState<HTMLDivElement | null>(null);
	const videoRef = useRef<HTMLVideoElement | null>(null);
	const [ankiDraft, setAnkiDraft] = useState<{
		source: VideoMediaSource;
		anchor: ScreenAnchor;
		cues: readonly PrimaryPlayerCue[];
		generationId: string | null;
	} | null>(null);
	const ankiKey = useRef<string | null>(null);
	const ankiCard = useRef<HTMLElement>(null);
	const [ankiStatus, setAnkiStatus] = useState<
		ComponentProps<typeof AnkiHeaderStatus>["externalStatus"]
	>({ state: "idle" });
	const [ankiNotice, setAnkiNotice] = useState("");
	useEffect(() => {
		if (!ankiNotice || !host.active) return;
		const timer = setTimeout(() => setAnkiNotice(""), 4500);
		return () => clearTimeout(timer);
	}, [ankiNotice, host.active]);
	const ankiReferences = useVideoAnkiReferences(
		ankiDraft?.source.context,
		host.active,
	);
	const checkingOriginRef = useRef(checkingOrigin);
	const shouldStayPaused = useCallback(
		() =>
			!!ankiKey.current || checkingOriginRef.current || originSeek.keepPaused,
		[originSeek],
	);
	const progressFillRef = useRef<HTMLDivElement | null>(null);

	const [localPrefs, setLocalPrefs] = useState<VideoLocalPreferences>(
		readVideoLocalPreferences,
	);
	const lastAudibleVolume = useRef(localPrefs.volume || 0.5);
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
	const toggleMute = useCallback(() => {
		if (localPrefs.volume === 0)
			updateLocalPrefs({ volume: lastAudibleVolume.current, muted: false });
		else updateLocalPrefs({ muted: !localPrefs.muted });
	}, [localPrefs.volume, localPrefs.muted, updateLocalPrefs]);
	const changeVolume = useCallback(
		(volume: number) => {
			if (volume > 0) lastAudibleVolume.current = volume;
			updateLocalPrefs({ volume, muted: volume === 0 });
		},
		[updateLocalPrefs],
	);

	// 1. Parallel initial loading: GET /player + GET /readings + POST /playback-plan
	const playerQuery = useQuery({
		queryKey: videoKeys.player(id),
		queryFn: ({ signal }) => getVideoPlayer(id, signal),
		staleTime: freshPlayer ? Infinity : 0,
		retry: false,
		enabled: host.active,
		refetchOnWindowFocus: false,
	});
	const fetchedPlayer =
		(freshPlayer || playerQuery.isFetchedAfterMount) && playerQuery.isSuccess
			? playerQuery.data
			: undefined;
	const originMismatch = Boolean(
		origin &&
			fetchedPlayer &&
			(origin.materialId !== fetchedPlayer.material_id ||
				origin.versionId !== fetchedPlayer.version_id),
	);
	const player = originMismatch ? undefined : fetchedPlayer;
	activeRef.current = host.active && !originMismatch;
	checkingOriginRef.current =
		checkingOrigin ||
		originMismatch ||
		(origin !== null && !originSeek.isCurrent(origin));
	const knownVersionId = player?.version_id ?? initialMaterial?.version_id;
	const knownGenerationId = player?.readings_generation_id ?? null;

	// A deferred translation belongs to this video version's workspace.
	// biome-ignore lint/correctness/useExhaustiveDependencies: Retire the old version's target on version change.
	useLayoutEffect(
		() => () => originSeek.cancelDeferredText(),
		[originSeek, knownVersionId],
	);

	const readingsQuery = useQuery({
		...videoReadingsOptions(id, knownVersionId ?? "", knownGenerationId),
		enabled: host.active && Boolean(knownVersionId),
	});

	// Keep the draft's readings attached to its original subtitle snapshot.
	const ankiReadings = useQuery({
		...videoReadingsOptions(
			id,
			ankiDraft?.source.context.reference.version_id ?? "",
			ankiDraft?.generationId ?? null,
		),
		enabled: host.active && Boolean(ankiDraft?.generationId),
	});
	const ankiReadingsPending = ankiReadings.isPending && ankiReadings.isFetching;
	const sentenceAnnotations = useMemo(() => {
		if (!ankiDraft?.generationId) return undefined;
		return {
			sentenceRuby: videoSentenceRuby(
				ankiDraft.source.context.reference,
				ankiDraft.cues,
				ankiDraft.generationId,
				ankiReadings.data,
			),
			sentenceRubyPending: ankiReadingsPending,
		};
	}, [ankiDraft, ankiReadings.data, ankiReadingsPending]);

	// 2. Record opened once when player data is ready
	const [openAction] = useState(() => new OpenAction(crypto.randomUUID()));
	useEffect(() => {
		if (!host.active || !player) return;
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
	}, [host.active, player, openAction, id, client]);

	// 3. Playback state & queues
	const [displayPrefs, setDisplayPrefs] = useState<VideoDisplayPreferences>(
		DEFAULT_DISPLAY_PREFS,
	);
	const [playbackRate, setPlaybackRate] = useState(1);
	const [syncOffsetMs, setSyncOffsetMs] = useState(0);
	const [mediaTimeMs, setMediaTimeMs] = useState(0);
	const [mediaDurationMs, setMediaDurationMs] = useState<number | null>(null);
	const [aspectRatio, setAspectRatio] = useState(16 / 9);
	const [playing, setPlaying] = useState(false);
	const [studyTarget, setStudyTarget] = useState<
		| (VideoStudyTarget &
				Pick<VideoPlayerResponse, "source_id" | "source_title">)
		| null
	>(null);
	const [translation, setTranslation] = useState<{
		reference: VideoStudyTarget["reference"];
		anchor: DOMRect;
	} | null>(null);
	const [located, setLocated] = useState<VideoTextOrigin | null>(null);
	const [locateError, setLocateError] = useState<Error | null>(null);
	const visibleOrigin = located ?? origin;
	useMaterialTranslationActivity(id, host.active && !!player, host.activation);
	const [studyHost] = useState(() => document.createElement("div"));
	const [reopenToken, setReopenToken] = useState(0);
	const [saved, setSaved] = useState<{ id: string; created: boolean } | null>(
		null,
	);
	const [interactionCueId, setInteractionCueId] = useState<string | null>(null);
	const inspectCue = useCallback(
		(cueId: string) => {
			const target = originSeek.pending ?? origin;
			if (target && !target.ranges.has(cueId)) originSeek.takeOver();
			setInteractionCueId(cueId);
		},
		[origin, originSeek],
	);
	const [loopCueId, setLoopCueId] = useState<string | null>(null);
	const [followPlayback, setFollowPlayback] = useState(true);
	const sidebarScrollTop = useRef(0);
	const [openMenu, setOpenMenu] = useState<
		"subtitles" | "rate" | "more" | null
	>(null);
	const [fullscreen, setFullscreen] = useState(false);
	const [nativeFullscreen, setNativeFullscreen] = useState(false);
	const fallbackFullscreen = fullscreen && !nativeFullscreen;
	const fallbackReturnFocusRef = useRef<HTMLElement | null>(null);
	const prevFallbackFullscreenRef = useRef(false);
	const [idle, setIdle] = useState(false);
	const [positionError, setPositionError] = useState<Error | null>(null);
	const [bindingPrefError, setBindingPrefError] = useState<Error | null>(null);
	const [mediaError, setMediaError] = useState<string | null>(null);

	const initialHydrated = useRef(false);
	const hydratedOrigin = useRef<VideoOrigin | null>(null);
	const mediaRestoredForStream = useRef<string | null>(null);
	const pendingResumePlay = useRef(false);
	const currentTimeMsRef = useRef(0);
	const syncOffsetRef = useRef(syncOffsetMs);
	syncOffsetRef.current = syncOffsetMs;

	const positionQueueRef = useRef<VideoPositionQueue | null>(null);
	const bindingQueueRef = useRef<BindingPreferencesQueue | null>(null);
	const pendingAudioPlan = useRef<(() => boolean) | null>(null);
	const initialPlayerPositionRef = useRef<
		VideoPlayerResponse["playback_position"] | null
	>(null);
	if (player) {
		initialPlayerPositionRef.current = player.playback_position;
	}

	useEffect(() => {
		if (!player) return;
		if (
			!initialHydrated.current ||
			(origin && hydratedOrigin.current !== origin)
		) {
			hydratedOrigin.current = origin;
			initialHydrated.current = true;
			const saved = player.playback_position;
			setDisplayPrefs({ ...saved.display_prefs });
			setPlaybackRate(saved.playback_rate);
			setMediaTimeMs(saved.position_ms);
			currentTimeMsRef.current = saved.position_ms;
			setSyncOffsetMs(player.binding?.sync_offset_ms ?? 0);
		}
	}, [player, origin]);

	// Setup serial CAS position queue & register flush barrier
	const playerVersionId = player?.version_id;
	useEffect(() => {
		const initialPos = initialPlayerPositionRef.current;
		if (!playerVersionId || !initialPos) return;
		const queue = new VideoPositionQueue({
			versionId: origin?.versionId ?? playerVersionId,
			initialRevision: initialPos.revision,
			initialValue: {
				position_ms: initialPos.position_ms,
				playback_rate: initialPos.playback_rate,
				display_prefs: initialPos.display_prefs,
			},
			save: async (body) => {
				const saved = await saveVideoPlaybackPosition(id, body);
				// The final write can finish after the user has returned to the catalog.
				void client.invalidateQueries({
					queryKey: catalogKeys.books({ type: "video" }),
				});
				return saved;
			},
			resync: async () => {
				const fresh = await getVideoPlayerForResync(id);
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
			onConflict: (position) => restoreConflictingPosition(position),
			onSynced(saved) {
				client.setQueryData<VideoPlayerResponse>(
					videoKeys.player(id),
					(prev) => (prev ? { ...prev, playback_position: saved } : prev),
				);
			},
		});
		positionQueueRef.current = queue;
		const unregister = registerPositionWriter(id, {
			async flush() {
				// Reopening must observe both the final position and the selected audio stream.
				await Promise.all([queue.flush(), bindingQueueRef.current?.flush()]);
			},
		});
		return () => {
			void queue.dispose();
			unregister();
			if (positionQueueRef.current === queue) positionQueueRef.current = null;
		};
	}, [id, playerVersionId, client, origin]);

	// A queue belongs to a concrete binding. Its own receipts never reset pending edits.
	const bindingIdentity = player?.binding
		? `${id}:${player.binding.media_path}:${player.binding.media_fingerprint}`
		: null;
	const knownBindings = useRef<{
		id: string;
		byRevision: Map<number, NonNullable<VideoPlayerResponse["binding"]>>;
	}>({ id, byRevision: new Map() });
	const readyBinding = useRef<{
		instance: number;
		binding: NonNullable<VideoPlayerResponse["binding"]>;
	} | null>(null);
	if (knownBindings.current.id !== id) {
		knownBindings.current = { id, byRevision: new Map() };
		readyBinding.current = null;
	}
	if (player?.binding) {
		knownBindings.current.byRevision.set(
			player.binding.binding_revision,
			player.binding,
		);
	}
	const latestBindingRef = useRef(player?.binding);
	latestBindingRef.current = player?.binding;
	useEffect(() => {
		const binding = latestBindingRef.current;
		if (!bindingIdentity || !binding) return;
		const syncBinding = (
			next: VideoPlayerResponse["binding"],
			audioChanged: boolean,
		) => {
			if (next) {
				knownBindings.current.byRevision.set(next.binding_revision, next);
			}
			client.setQueryData<VideoPlayerResponse>(videoKeys.player(id), (prev) =>
				prev ? { ...prev, binding: next } : prev,
			);
			if (audioChanged) refreshAudioPlan();
		};
		const queue = new BindingPreferencesQueue({
			initialRevision: binding.binding_revision,
			initialValue: {
				sync_offset_ms: binding.sync_offset_ms,
				preferred_audio_stream: binding.preferred_audio_stream,
			},
			save: (body) => updateVideoBindingPreferences(id, body),
			resync: () => getVideoPlayerForResync(id).then((fresh) => fresh.binding),
			onConflict(binding, audioChanged) {
				setSyncOffsetMs(binding?.sync_offset_ms ?? 0);
				syncBinding(binding, audioChanged);
			},
			onSynced(saved, audioChanged) {
				setBindingPrefError(null);
				syncBinding(saved, audioChanged);
			},
			onError(error) {
				setBindingPrefError(
					error instanceof Error ? error : new Error("保存字幕同步偏好失败。"),
				);
			},
		});
		bindingQueueRef.current = queue;
		setSyncOffsetMs(binding.sync_offset_ms);
		return () => {
			void queue.dispose();
			if (bindingQueueRef.current === queue) bindingQueueRef.current = null;
		};
	}, [id, bindingIdentity, client]);
	useEffect(() => {
		const binding = player?.binding;
		if (binding && bindingQueueRef.current?.acceptBinding(binding)) {
			setSyncOffsetMs(binding.sync_offset_ms);
		}
	}, [player?.binding]);

	// 4. Prepare streams and pause before replacing the current video.
	const [previewCueId, setPreviewCueId] = useState<string | null>(null);
	// Media events can arrive before React renders the next row state.
	const preview = useRef<{
		cueId: string;
		endMs: number;
		returnTime: number;
		resume: boolean;
	} | null>(null);
	const clearPreview = useCallback(() => {
		preview.current = null;
		setPreviewCueId(null);
	}, []);
	const finishPreview = useCallback(
		(allowResume = true) => {
			const current = preview.current;
			if (!current) return;
			clearPreview();
			const ms = Math.round(current.returnTime * 1000);
			currentTimeMsRef.current = ms;
			setMediaTimeMs(ms);
			const video = videoRef.current;
			if (
				!video ||
				video.readyState < 1 ||
				video.error ||
				mediaRestoredForStream.current !== video.getAttribute("src")
			)
				return;
			const resume =
				allowResume &&
				current.resume &&
				activeRef.current &&
				!shouldStayPaused();
			if (!resume) video.pause();
			video.currentTime = current.returnTime;
			if (resume && video.paused) void video.play().catch(() => {});
		},
		[clearPreview, shouldStayPaused],
	);
	const capturePosition = useCallback(() => {
		const video = videoRef.current;
		if (
			preview.current ||
			checkingOriginRef.current ||
			originSeek.pending ||
			!video ||
			!initialHydrated.current ||
			video.readyState < 1 ||
			mediaRestoredForStream.current !== video.getAttribute("src")
		)
			return;
		const ms = Math.round(video.currentTime * 1000);
		currentTimeMsRef.current = ms;
		setMediaTimeMs(ms);
		positionQueueRef.current?.schedule({ position_ms: ms }, true);
	}, [originSeek]);

	const isViewActive = useCallback(
		() => activeRef.current && mountedRef.current,
		[],
	);
	const flushBindingPreferences = useCallback(
		() => bindingQueueRef.current?.flush(),
		[],
	);
	const pauseForReplacement = useCallback(() => {
		finishPreview(false);
		capturePosition();
		videoRef.current?.pause();
	}, [capturePosition, finishPreview]);
	const resetStream = useCallback(() => {
		mediaRestoredForStream.current = null;
		setMediaDurationMs(null);
		setPlaying(false);
	}, []);
	const clearMediaError = useCallback(() => setMediaError(null), []);
	const {
		preparation,
		prepare,
		cancelJob,
		cancelResume,
		beginBindingChange,
		isCurrentStream,
	} = usePlaybackPreparation({
		id,
		active: host.active && !originMismatch,
		activation: host.activation,
		isViewActive,
		flushBindingPreferences,
		refetchPlayer: playerQuery.refetch,
		freshPlayer,
		shouldStayPaused,
		resumeIntent: pendingResumePlay,
		pauseForReplacement,
		resetStream,
		clearMediaError,
	});
	useLayoutEffect(() => {
		if (!originSeek.enter(origin) || !origin) return;
		clearPreview();
		checkingOriginRef.current = false;
		setLocated(null);
		cancelResume();
		mediaRestoredForStream.current = null;
		videoRef.current?.pause();
		setPlaying(false);
		setLoopCueId(null);
		setInteractionCueId(null);
		setOpenMenu(null);
		setFullscreen(false);
		if (
			document.fullscreenElement &&
			document.fullscreenElement === fullscreenHostRef.current
		)
			void document.exitFullscreen().catch(() => {});
		setFollowPlayback(false);
	}, [originSeek, origin, cancelResume, clearPreview]);

	// 5. Pause video & flush position when ViewActivity pauses or page hides
	const pausePlayback = useCallback(() => {
		cancelResume();
		pauseForReplacement();
		setPlaying(false);
	}, [pauseForReplacement, cancelResume]);

	useEffect(() => {
		if (!host.active) {
			pausePlayback();
			setFullscreen(false);
			if (
				document.fullscreenElement &&
				document.fullscreenElement === fullscreenHostRef.current
			)
				void document.exitFullscreen().catch(() => {});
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
		mutationFn: async (mediaPath: string | null) => {
			const current = beginBindingChange();
			await flushBindingPreferences();
			if (!current()) return null;
			await setVideoBinding(id, mediaPath);
			return current;
		},
		onSuccess: async (current) => {
			if (!current) return;
			await Promise.all([
				client.invalidateQueries({ queryKey: videoKeys.player(id) }),
				client.invalidateQueries({ queryKey: bookDetailsKey(id) }),
				client.invalidateQueries({ queryKey: catalogKeys.all }),
			]);
			if (current()) void prepare({ mode: "automatic" });
		},
	});
	function prepareWithCurrentPlayIntent() {
		const video = videoRef.current;
		const resume =
			preview.current?.resume ??
			(pendingResumePlay.current || Boolean(video && !video.paused));
		void prepare({ play: resume ? "resume" : "paused" });
	}
	const refreshAudioPlan = useEffectEvent(() => {
		// The binding mutation requests its own plan after its pending preferences drain.
		if (bindingMutation.isPending || pendingAudioPlan.current?.()) return;
		prepareWithCurrentPlayIntent();
	});

	const picker = useNativePicker<"video">(
		`video-player:${id}:${player?.binding?.binding_revision ?? 0}`,
		(_target, selected) => {
			bindingMutation.mutate(selected);
		},
	);

	// 7. Derived timeline values
	const primaryCues = player?.primary_cues ?? EMPTY_CUES;
	const copySettings = useContextCopySettings(primaryCues.length > 0);
	const secondaryCues = player?.secondary_cues ?? EMPTY_CUES;
	const effectiveDurationMs =
		mediaDurationMs ??
		player?.binding?.probe.duration_ms ??
		player?.duration_ms ??
		0;

	const subtitleTimeMs = mediaTimeMs - syncOffsetMs;
	const activeCueIndex = findActiveCueIndex(primaryCues, subtitleTimeMs);
	const activeCue =
		activeCueIndex !== null ? (primaryCues[activeCueIndex] ?? null) : null;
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

	useEffect(() => {
		if (loopCueId && !loopWindow) setLoopCueId(null);
	}, [loopCueId, loopWindow]);

	const isUnbound =
		player?.binding === null ||
		(preparation.status === "subtitle_only" &&
			preparation.reason === "unbound");
	const streamUrl =
		!isUnbound &&
		player &&
		initialHydrated.current &&
		preparation.status === "ready"
			? preparation.stream_url
			: null;
	const canPlayMedia = Boolean(streamUrl) && !mediaError;
	const originVisible = useVideoOriginHighlight(
		rootRef,
		visibleOrigin,
		host.active,
		isUnbound,
		Boolean(player),
	);

	// 8. Playback controls & rAF high-precision subtitle/loop driver
	const publishedRange = useRef({ start: 0, end: 0 });
	const syncTimelineToMs = useCallback(
		(timeMs: number, force = true) => {
			currentTimeMsRef.current = timeMs;
			if (
				force ||
				timeMs < publishedRange.current.start ||
				timeMs >= publishedRange.current.end
			) {
				const subtitleMs = timeMs - syncOffsetMs;
				publishedRange.current = {
					start: timeMs,
					end: Math.min(
						(Math.floor(timeMs / 1000) + 1) * 1000,
						nextCueBoundaryMs(primaryCues, subtitleMs, true) + syncOffsetMs,
						nextCueBoundaryMs(secondaryCues, subtitleMs) + syncOffsetMs,
					),
				};
				setMediaTimeMs(timeMs);
			}
			if (progressFillRef.current && effectiveDurationMs > 0) {
				const pct = Math.max(
					0,
					Math.min(100, (timeMs / effectiveDurationMs) * 100),
				);
				progressFillRef.current.style.width = `${pct}%`;
			}
		},
		[primaryCues, secondaryCues, syncOffsetMs, effectiveDurationMs],
	);
	useLayoutEffect(() => {
		syncTimelineToMs(currentTimeMsRef.current);
	}, [syncTimelineToMs]);
	const restoreConflictingPosition = useEffectEvent(
		(position: VideoPlaybackPosition) => {
			clearPreview();
			originSeek.takeOver();
			cancelResume();
			setLoopCueId(null);
			setDisplayPrefs({ ...position.display_prefs });
			setPlaybackRate(position.playback_rate);
			pendingResumePlay.current = false;
			syncTimelineToMs(position.position_ms);
			const video = videoRef.current;
			if (video) {
				if (mediaRestoredForStream.current === video.getAttribute("src"))
					video.currentTime = position.position_ms / 1000;
				video.pause();
			}
			setPlaying(false);
		},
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
			if (
				!canPlayMedia ||
				!streamUrl ||
				!isCurrentStream(streamUrl) ||
				!video ||
				!initialHydrated.current ||
				video.readyState < 1 ||
				video.error ||
				video.getAttribute("src") !== streamUrl
			)
				return false;
			if (mediaRestoredForStream.current !== streamUrl) {
				mediaRestoredForStream.current = streamUrl;
				video.playbackRate = playbackRate;
				video.volume = localPrefs.volume;
				video.muted = localPrefs.muted;
			}
			if (preview.current) {
				if (!options?.play && !preview.current.resume) video.pause();
				clearPreview();
			}
			video.currentTime = clamped / 1000;
			originSeek.takeOver();
			syncTimelineToMs(clamped);
			if (
				!options?.keepLoop &&
				loopWindow &&
				shouldClearLoopOnSeek(loopWindow, clamped)
			) {
				setLoopCueId(null);
			}
			if (options?.play) {
				originSeek.authorizePlayback();
				void video.play().catch(() => {});
			}
			return true;
		},
		[
			effectiveDurationMs,
			clearPreview,
			loopWindow,
			syncTimelineToMs,
			originSeek,
			canPlayMedia,
			streamUrl,
			isCurrentStream,
			playbackRate,
			localPrefs.volume,
			localPrefs.muted,
		],
	);

	const togglePreview = useCallback(
		(cue: TimedTextCue) => {
			const previous = preview.current;
			if (previous?.cueId === cue.cue_id) {
				finishPreview();
				return;
			}
			const video = videoRef.current;
			const interval = cuePreviewWindow(
				cue,
				syncOffsetRef.current,
				effectiveDurationMs,
			);
			if (
				!interval ||
				!video ||
				!canPlayMedia ||
				!streamUrl ||
				!isCurrentStream(streamUrl) ||
				mediaRestoredForStream.current !== streamUrl ||
				video.readyState < 1 ||
				video.error ||
				ankiKey.current ||
				checkingOriginRef.current ||
				originSeek.pending
			)
				return;
			if (!previous) capturePosition();
			const current = {
				cueId: cue.cue_id,
				endMs: interval.endMs,
				returnTime: previous?.returnTime ?? video.currentTime,
				resume: previous?.resume ?? !video.paused,
			};
			preview.current = current;
			setPreviewCueId(current.cueId);
			originSeek.authorizePlayback();
			video.currentTime = interval.startMs / 1000;
			syncTimelineToMs(interval.startMs);
			void video.play().catch(() => {
				if (preview.current === current) finishPreview();
			});
		},
		[
			finishPreview,
			effectiveDurationMs,
			canPlayMedia,
			streamUrl,
			isCurrentStream,
			originSeek,
			capturePosition,
			syncTimelineToMs,
		],
	);

	useEffect(() => {
		if (!playing || !host.active) return;
		let rafId = 0;
		const tick = () => {
			const video = videoRef.current;
			if (
				!activeRef.current ||
				!video ||
				video.paused ||
				!initialHydrated.current ||
				mediaRestoredForStream.current !== video.getAttribute("src")
			)
				return;
			let currentMs = Math.round(video.currentTime * 1000);
			if (preview.current && currentMs >= preview.current.endMs) {
				finishPreview();
				currentMs = currentTimeMsRef.current;
			} else if (
				!preview.current &&
				loopWindow &&
				shouldWrapLoop(loopWindow, currentMs)
			) {
				currentMs = Math.round(loopWindow.startMs);
				video.currentTime = currentMs / 1000;
			}
			syncTimelineToMs(currentMs, false);
			rafId = requestAnimationFrame(tick);
		};
		rafId = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(rafId);
	}, [playing, host.active, syncTimelineToMs, loopWindow, finishPreview]);

	const togglePlay = useCallback(() => {
		const video = videoRef.current;
		if (!video || !canPlayMedia) return;
		originSeek.authorizePlayback();
		if (
			!initialHydrated.current ||
			mediaRestoredForStream.current !== video.getAttribute("src")
		) {
			pendingResumePlay.current = true;
			return;
		}
		if (video.paused) {
			void video.play().catch(() => {});
		} else {
			video.pause();
		}
	}, [canPlayMedia, originSeek]);

	const jumpToCue = useCallback(
		(cue: TimedTextCue, play = true) => {
			if (loopCueId) {
				setLoopCueId(cue.cue_id);
				const win = computeLoopWindow(
					cue,
					syncOffsetRef.current,
					effectiveDurationMs,
				);
				if (win) seekToMs(win.startMs, { keepLoop: true, play });
				else {
					setLoopCueId(null);
					seekToMs(
						cueSeekMediaTimeMs(cue, syncOffsetRef.current, effectiveDurationMs),
						{ play },
					);
				}
			} else {
				seekToMs(
					cueSeekMediaTimeMs(cue, syncOffsetRef.current, effectiveDurationMs),
					{ play },
				);
			}
		},
		[loopCueId, effectiveDurationMs, seekToMs],
	);
	const seekByMs = useCallback(
		(delta: number) => {
			seekToMs(currentTimeMsRef.current + delta);
		},
		[seekToMs],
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
			if (win) seekToMs(win.startMs, { keepLoop: true, play: true });
			else setLoopCueId(null);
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
		originSeek.takeOver();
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
		if (
			target &&
			computeLoopWindow(target, syncOffsetRef.current, effectiveDurationMs)
		) {
			setLoopCueId(target.cue_id);
		}
	}, [
		originSeek,
		loopCueId,
		primaryCues,
		activeCueIndex,
		interactionCueId,
		effectiveDurationMs,
	]);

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
		syncOffsetRef.current = clamped;
		setSyncOffsetMs(clamped);
		void bindingQueueRef.current?.enqueue({ sync_offset_ms: clamped });
	}, []);

	const selectedAudioStream =
		"selected_audio_stream" in preparation
			? preparation.selected_audio_stream
			: null;
	async function changeAudioStream(streamIndex: number) {
		const queue = bindingQueueRef.current;
		if (!queue || !isViewActive()) return;
		const patch = { preferred_audio_stream: streamIndex };
		if (!originSeek.pending || streamIndex === selectedAudioStream) {
			await queue.enqueue(patch);
			return;
		}
		const current = beginBindingChange();
		pendingAudioPlan.current = current;
		await queue.enqueue(patch);
		if (pendingAudioPlan.current !== current) return;
		pendingAudioPlan.current = null;
		if (current()) prepareWithCurrentPlayIntent();
	}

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
	const {
		selection,
		error: selectionError,
		frozenTime,
		clear: clearSelection,
	} = useVideoSelection(
		rootRef,
		host.active,
		[
			fullscreen,
			isUnbound,
			displayPrefs.show_primary,
			displayPrefs.show_secondary,
			displayPrefs.show_sidebar,
			localPrefs.subtitle_placement,
		].join(":"),
		primaryCues,
		id,
		player?.version_id,
		subtitleTimeMs,
	);
	const readingsByCue = useMemo(() => {
		const map = new Map<string, readonly MaterialReadingToken[]>();
		const data = readingsQuery.data;
		if (
			!data ||
			data.material_id !== id ||
			data.version_id !== knownVersionId ||
			data.generation_id !== knownGenerationId
		)
			return map;
		const hashes = new Map(
			primaryCues.map((cue) => [cue.cue_id, cue.text_sha256]),
		);
		for (const item of data.resources)
			if (hashes.get(item.resource_id) === item.text_sha256)
				map.set(item.resource_id, item.tokens);
		return map;
	}, [readingsQuery.data, id, knownVersionId, knownGenerationId, primaryCues]);
	// Keep text nodes and line breaks stable until the native selection or dictionary closes.
	const presentation = {
		cues: primaryCues,
		readingsByCue,
		primary: localPrefs.primary_ruby,
		list: localPrefs.list_ruby,
	};
	const previousPresentation = useRef(presentation);
	const shown =
		(frozenTime !== null || dictionaryOpen) &&
		previousPresentation.current.cues === primaryCues
			? previousPresentation.current
			: presentation;
	useLayoutEffect(() => {
		previousPresentation.current = shown;
	}, [shown]);
	const tokensForCue = useCallback(
		(cueId: string) => shown.readingsByCue.get(cueId),
		[shown.readingsByCue],
	);
	const togglePrimaryRuby = useCallback(
		() => updateLocalPrefs({ primary_ruby: !localPrefs.primary_ruby }),
		[localPrefs.primary_ruby, updateLocalPrefs],
	);
	const listAnchor = useRef<{
		list: HTMLElement;
		row: Element;
		top: number;
	} | null>(null);
	const toggleListRuby = useCallback(() => {
		const list = rootRef.current?.querySelector<HTMLElement>(
			'[data-video-surface="list"]',
		);
		if (list) {
			const viewport = list.getBoundingClientRect();
			const active = list.querySelector('[data-active="true"]');
			const rect = active?.getBoundingClientRect();
			const row =
				rect && rect.top >= viewport.top && rect.bottom <= viewport.bottom
					? active
					: document
							.elementFromPoint(
								viewport.left + viewport.width / 2,
								viewport.top + viewport.height / 2,
							)
							?.closest("article");
			if (row && list.contains(row))
				listAnchor.current = {
					list,
					row,
					top: row.getBoundingClientRect().top,
				};
		}
		updateLocalPrefs({ list_ruby: !localPrefs.list_ruby });
	}, [localPrefs.list_ruby, updateLocalPrefs]);
	useLayoutEffect(() => {
		const anchor = listAnchor.current;
		if (!anchor || shown.list !== localPrefs.list_ruby) return;
		listAnchor.current = null;
		if (!anchor.row.isConnected) return;
		anchor.list.scrollTop +=
			anchor.row.getBoundingClientRect().top - anchor.top;
		if (anchor.list.classList.contains("video-sidebar-list"))
			sidebarScrollTop.current = anchor.list.scrollTop;
	}, [shown.list, localPrefs.list_ruby]);
	const displayTime = frozenTime ?? subtitleTimeMs;
	const sidebarGesture = useRef<VideoTextOrigin | null>(null);
	const sidebarVisible =
		displayPrefs.show_sidebar ||
		originVisible ||
		(visibleOrigin !== null &&
			sidebarGesture.current === visibleOrigin &&
			frozenTime !== null);
	const displayIndex =
		frozenTime === null
			? activeCueIndex
			: findActiveCueIndex(primaryCues, displayTime);
	const displayCue =
		displayIndex === null ? null : (primaryCues[displayIndex] ?? null);
	const followIndex = followCueIndex(primaryCues, displayTime, displayIndex);
	const activeSecondaryCues = useMemo(
		() => findActiveCues(secondaryCues, displayTime),
		[secondaryCues, displayTime],
	);

	const ankiRuntime = useRef({ preparation, picker });
	ankiRuntime.current = { preparation, picker };
	useLayoutEffect(() => {
		if (player?.binding) {
			knownBindings.current.byRevision.set(
				player.binding.binding_revision,
				player.binding,
			);
		}
		readyBinding.current = resolveReadyStreamBinding(
			knownBindings.current.byRevision,
			preparation,
			readyBinding.current,
		);
	}, [player?.binding, preparation]);
	const openAnki = useCallback(
		(
			reference: VideoStudyTarget["reference"],
			anchor: ScreenAnchor,
			seed: VideoAnkiSeed,
		) => {
			if (!isViewActive()) return;
			pausePlayback();
			clearSelection();
			dictionaryRef.current?.close();
			setOpenMenu(null);
			setTranslation(null);
			if (ankiKey.current) {
				ankiCard.current?.focus({ preventScroll: true });
				return;
			}
			const latest = () =>
				client.getQueryData<VideoPlayerResponse>(videoKeys.player(id));
			const data = latest();
			if (!data) return;
			try {
				const { context, cues } = freezeVideoContext(data, reference, seed);
				const current = () => {
					const snapshot = latest();
					return snapshot?.version_id === reference.version_id
						? checkedBinding(snapshot.binding, ankiRuntime.current.preparation)
						: null;
				};
				const settle = () =>
					verifyVideoBinding(flushBindingPreferences, current);
				const verify = () =>
					verifyVideoBinding(flushBindingPreferences, async () => {
						if (!isViewActive()) throw new Error();
						const data = await client.fetchQuery({
							queryKey: videoKeys.player(id),
							queryFn: ({ signal }) => getVideoPlayer(id, signal),
							staleTime: 0,
							retry: false,
						});
						if (data.version_id !== reference.version_id) throw new Error();
						return current();
					});
				const source: VideoMediaSource = {
					context,
					initial: settle(),
					verify,
					settle,
					previewSource(binding) {
						const plan = ankiRuntime.current.preparation;
						const video = videoRef.current;
						if (
							!video ||
							video.readyState < 2 ||
							plan.status !== "ready" ||
							readyBinding.current?.instance !== plan.streamInstance ||
							!matchesPlaybackStream(
								readyBinding.current.binding,
								plan.selected_audio_stream,
								binding,
							) ||
							!matchesPlaybackStream(
								readyBinding.current.binding,
								plan.selected_audio_stream,
								current(),
							) ||
							video.getAttribute("src") !== plan.stream_url ||
							!isCurrentStream(plan.stream_url) ||
							!Number.isFinite(video.currentTime)
						)
							return null;
						return {
							url: video.currentSrc,
							ms: Math.round(video.currentTime * 1000),
						};
					},
					associate: () =>
						void ankiRuntime.current.picker.pick("video", {
							mode: "file",
							title: "关联本机视频",
							extensions: videoExtensions,
						}),
				};
				ankiKey.current = context.key;
				setAnkiNotice("");
				setLocateError(null);
				setAnkiDraft({
					source,
					anchor,
					cues,
					generationId: data.readings_generation_id,
				});
			} catch (cause) {
				setLocateError(
					cause instanceof Error ? cause : new Error("无法核验主字幕出处。"),
				);
			}
		},
		[
			id,
			client,
			pausePlayback,
			clearSelection,
			isViewActive,
			flushBindingPreferences,
			isCurrentStream,
		],
	);
	const dictionaryAnki = useCallback(
		(window: VideoStudyTarget["reference"], anchor: ScreenAnchor) =>
			(seed: DictionaryAnkiSelection) => {
				const reference = lookupPageReference(
					window,
					seed.start,
					seed.end,
					seed.surface,
				);
				if (!reference) {
					setLocateError(
						new Error("无法核验词条的字幕范围，请重新选中主字幕制卡。"),
					);
					return;
				}
				openAnki(reference, anchor, {
					origin: "dictionary",
					dictionarySeed: seed,
				});
			},
		[openAnki],
	);
	const handleLookup = useCallback(
		(
			cueId: string,
			cueText: string,
			passage: DictionaryPassage,
			hover: boolean,
			tokens: readonly MaterialReadingToken[] | undefined,
		) => {
			if (ankiKey.current) {
				ankiCard.current?.focus();
				return;
			}
			clearSelection();
			setInteractionCueId(cueId);
			if (displayPrefs.pause_on_lookup) {
				pausePlayback();
			}
			let window: VideoStudyTarget["reference"] | null = null;
			const range = passage.range(0, Array.from(passage.text).length);
			const root = range?.startContainer.parentElement?.closest<HTMLElement>(
				"[data-video-cue-text]",
			);
			if (
				player &&
				range &&
				root &&
				root.dataset.videoCueText === cueId &&
				root.contains(range.endContainer)
			) {
				try {
					const offset = cueBoundary(
						root,
						range.startContainer,
						range.startOffset,
						cueText,
					);
					window = pointerLookupWindow(
						id,
						player.version_id,
						primaryCues,
						cueId,
						offset,
						passage.text,
					);
				} catch {
					window = null;
				}
			}
			const hints = tokenHintsForCuePassage(
				tokens,
				cueText,
				passage.text,
				passage.offset,
				window?.ranges[0]?.start,
			);
			const unhighlight = () => CSS.highlights?.delete("folio-video-word");
			dictionaryRef.current?.lookup({
				input: {
					text: passage.text,
					position: passage.offset,
					...(hints ? { tokens: hints } : {}),
				},
				anchor: passage.anchor,
				anki: window ? dictionaryAnki(window, passage.anchor) : undefined,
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
		[
			displayPrefs.pause_on_lookup,
			pausePlayback,
			clearSelection,
			id,
			primaryCues,
			player,
			dictionaryAnki,
		],
	);

	useEffect(() => {
		if (!host.active) return;
		const onPointerDown = (event: PointerEvent) => {
			if (!(event.target instanceof Element)) return;
			if (
				event.target.closest(
					".dict-card,.dict-config,.dict-trigger,.video-selection-toolbar",
				)
			)
				return;
			dictionaryRef.current?.close();
		};
		document.addEventListener("pointerdown", onPointerDown, true);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown, true);
		};
	}, [host.active]);

	// 11. Container-level fullscreen idle auto-hide
	const toggleFullscreen = useCallback(() => {
		const el = fullscreenHostRef.current;
		if (!el) return;
		if (document.fullscreenElement === el) {
			void document.exitFullscreen().catch(() => {
				setNativeFullscreen(false);
				setFullscreen(false);
			});
		} else if (fullscreen) {
			setNativeFullscreen(false);
			setFullscreen(false);
		} else if (typeof el.requestFullscreen === "function") {
			void el
				.requestFullscreen()
				.then(() => {
					setNativeFullscreen(true);
					setFullscreen(true);
				})
				.catch(() => {
					setNativeFullscreen(false);
					setFullscreen((prev) => !prev);
				});
		} else {
			setNativeFullscreen(false);
			setFullscreen((prev) => !prev);
		}
	}, [fullscreen]);

	useEffect(() => {
		const onFullscreenChange = () => {
			const isNative = Boolean(
				fullscreenHostRef.current &&
					document.fullscreenElement === fullscreenHostRef.current,
			);
			setNativeFullscreen(isNative);
			setFullscreen(isNative);
		};
		document.addEventListener("fullscreenchange", onFullscreenChange);
		return () =>
			document.removeEventListener("fullscreenchange", onFullscreenChange);
	}, []);

	useEffect(() => {
		const wasFallback = prevFallbackFullscreenRef.current;
		prevFallbackFullscreenRef.current = fallbackFullscreen;
		if (fallbackFullscreen && !wasFallback) {
			const active =
				document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
			const hostEl = fullscreenHostRef.current;
			if (hostEl && (!active || !hostEl.contains(active))) {
				fallbackReturnFocusRef.current = active;
				hostEl.focus({ preventScroll: true });
			} else {
				fallbackReturnFocusRef.current = null;
			}
		} else if (!fallbackFullscreen && wasFallback) {
			const target = fallbackReturnFocusRef.current;
			fallbackReturnFocusRef.current = null;
			if (target?.isConnected) {
				target.focus({ preventScroll: true });
			}
		}
	}, [fallbackFullscreen]);

	const hasActiveSelection = frozenTime !== null || selection !== null;
	const captureEscape = host.active && nativeFullscreen && selection !== null;
	useEffect(() => {
		if (!captureEscape) return;
		// Native fullscreen normally handles Escape before the page receives it.
		const { keyboard } = navigator as Navigator & {
			keyboard?: {
				lock?: (keys: string[]) => Promise<void>;
				unlock: () => void;
			};
		};
		if (!keyboard?.lock) return;
		void keyboard.lock(["Escape"]).catch(() => {
			// If unavailable or denied, the browser retains its fullscreen exit gesture.
		});
		return () => keyboard.unlock();
	}, [captureEscape]);
	const controlsLocked =
		!playing ||
		openMenu !== null ||
		dictionaryOpen ||
		dictionaryRef.current?.isOpen() ||
		hasActiveSelection;

	const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const idleEnabled = fullscreen && !controlsLocked;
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
	const isPlaybackShortcutBlocked = useCallback(
		() =>
			!!ankiKey.current ||
			translation !== null ||
			Boolean(
				studyHost.querySelector(
					".study-collapse[aria-expanded=true], dialog[open]",
				),
			) ||
			openMenu !== null ||
			Boolean(dictionaryRef.current?.isOpen()) ||
			!document.getSelection()?.isCollapsed,
		[openMenu, studyHost, translation],
	);
	useEffect(() => {
		if (!host.active || !ankiDraft || (!openMenu && !dictionaryOpen)) return;
		const closePlayerMenu = (event: KeyboardEvent) => {
			if (
				event.key !== "Escape" ||
				event.isComposing ||
				event.keyCode === 229 ||
				event.defaultPrevented ||
				document.querySelector("dialog[open], .anki-topbar-popover")
			)
				return;
			event.preventDefault();
			event.stopPropagation();
			if (event.repeat) return;
			if (openMenu) setOpenMenu(null);
			else dictionaryRef.current?.back();
		};
		window.addEventListener("keydown", closePlayerMenu, true);
		return () => window.removeEventListener("keydown", closePlayerMenu, true);
	}, [host.active, ankiDraft, openMenu, dictionaryOpen]);

	useEffect(() => {
		if (!host.active) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (ankiKey.current || event.defaultPrevented || event.isComposing)
				return;
			if (studyHost.querySelector("dialog[open]")) return;
			if (translation && event.key === "Escape") {
				event.preventDefault();
				if (!event.repeat) {
					const menu = studyHost.querySelector<HTMLDetailsElement>(
						".translation-more[open]",
					);
					if (menu) {
						menu.open = false;
						menu.querySelector("summary")?.focus();
					} else setTranslation(null);
				}
				return;
			}
			if (studyTarget && event.key === "Escape") {
				const collapse = studyHost.querySelector<HTMLButtonElement>(
					".study-collapse[aria-expanded=true]",
				);
				if (collapse) {
					event.preventDefault();
					if (!event.repeat) collapse.click();
					return;
				}
			}
			if (event.key === "Escape") {
				const hasClosableLayer =
					hasActiveSelection ||
					Boolean(dictionaryRef.current?.isOpen()) ||
					openMenu !== null ||
					fullscreen;
				if (event.repeat) {
					if (hasClosableLayer) event.preventDefault();
					return;
				}
				if (dictionaryRef.current?.back()) {
					event.preventDefault();
					return;
				}
				if (openMenu !== null) {
					setOpenMenu(null);
					event.preventDefault();
					return;
				}
				if (hasActiveSelection) {
					event.preventDefault();
					clearSelection();
					return;
				}
				if (fullscreen) {
					toggleFullscreen();
					event.preventDefault();
					return;
				}
				return;
			}

			if (
				(event.target instanceof Node && studyHost.contains(event.target)) ||
				isEditableElement(event.target) ||
				isPlaybackShortcutBlocked()
			)
				return;

			const focusedControl =
				event.target instanceof Element &&
				!!event.target.closest("button, a, summary");
			const command = playbackShortcut(event, focusedControl);
			if (!command || (!canPlayMedia && command !== "listRuby")) return;
			event.preventDefault();
			switch (command) {
				case "ignore":
					return;
				case "play":
					togglePlay();
					break;
				case "previous":
					stepPrevCue();
					break;
				case "next":
					stepNextCue();
					break;
				case "rewind":
					seekByMs(-5000);
					break;
				case "forward":
					seekByMs(5000);
					break;
				case "louder":
				case "quieter": {
					const delta = command === "louder" ? 5 : -5;
					changeVolume(
						Math.max(
							0,
							Math.min(100, Math.round(localPrefs.volume * 100) + delta),
						) / 100,
					);
					break;
				}
				case "mute":
					toggleMute();
					break;
				case "replay":
					replayCurrentCue();
					break;
				case "loop":
					toggleLoop();
					break;
				case "primaryRuby":
					togglePrimaryRuby();
					return;
				case "listRuby":
					toggleListRuby();
					return;
				case "primary":
					updateDisplayPrefs({ show_primary: !displayPrefs.show_primary });
					break;
				case "secondary":
					updateDisplayPrefs({ show_secondary: !displayPrefs.show_secondary });
					break;
				case "fullscreen":
					toggleFullscreen();
					break;
			}
			bumpActivity();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [
		host.active,
		canPlayMedia,
		togglePrimaryRuby,
		toggleListRuby,
		openMenu,
		hasActiveSelection,
		clearSelection,
		isPlaybackShortcutBlocked,
		studyHost,
		studyTarget,
		translation,
		fullscreen,
		toggleFullscreen,
		togglePlay,
		seekByMs,
		toggleMute,
		changeVolume,
		localPrefs.volume,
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
	useLayoutEffect(() => {
		if (!portalTarget) return;
		const focused = document.activeElement;
		const restore =
			focused instanceof HTMLElement && studyHost.contains(focused);
		if (
			studyHost.isConnected &&
			portalTarget.isConnected &&
			studyHost.getRootNode() === portalTarget.getRootNode() &&
			"moveBefore" in portalTarget &&
			typeof portalTarget.moveBefore === "function"
		)
			portalTarget.moveBefore(studyHost, null);
		else portalTarget.append(studyHost);
		if (restore) focused.focus({ preventScroll: true });
	}, [portalTarget, studyHost]);
	useLayoutEffect(() => () => studyHost.remove(), [studyHost]);

	const dictionary = (
		<Dictionary
			ref={dictionaryRef}
			portal={portalTarget}
			triggerPortal={dictionaryTriggerPortal}
			onOpenChange={setDictionaryOpen}
			mode={dictionaryPreferences.mode}
			onMode={(mode) => updateDictionaryPreferences({ mode })}
			autoExpand={dictionaryPreferences.autoExpand}
			onAutoExpand={(autoExpand) => updateDictionaryPreferences({ autoExpand })}
			assistedRanking={dictionaryPreferences.assistedRanking}
			onAssistedRanking={(assistedRanking) =>
				updateDictionaryPreferences({ assistedRanking })
			}
			onReady={setDictionaryReady}
			onActivate={clearSelection}
			behindPanel={false}
			opacity={92}
			restoreFocus={() => rootRef.current?.focus({ preventScroll: true })}
			manageState={settingsReturnState(location, "video")}
			onManage={() => {
				pausePlayback();
				void positionQueueRef.current?.flush();
				dictionaryRef.current?.close();
			}}
			storageFailed={dictionaryStorageFailed}
			triggerClassName="dict-trigger video-topbar-icon"
			triggerTooltip="即时查词设置"
		/>
	);

	const dictionaryTrigger = <div ref={setDictionaryTriggerPortal} />;
	useEffect(() => {
		if (!host.active) {
			dictionaryRef.current?.close();
		}
	}, [host.active]);
	const detailsState = returnState(
		{ to: `/materials/${id}${location.search}${location.hash}`, label: "观看" },
		returnTo,
		`/materials/${id}/details`,
	);

	const locateTranslation = (result: TranslationResult) => {
		if (!player || result.kind !== "timed_text_v1") return;
		try {
			const projected = projectVideoTextOrigin(
				id,
				player.version_id,
				result.material_provenance,
				result.location,
				player,
			);
			pausePlayback();
			originSeek.takeOver();
			setLoopCueId(null);
			setFollowPlayback(false);
			setInteractionCueId(projected.firstCue);
			const sought = seekToMs(
				cueSeekMediaTimeMs(
					projected,
					syncOffsetRef.current,
					effectiveDurationMs,
				),
			);
			if (!sought && player.binding) originSeek.deferText(projected);
			if (fullscreen) toggleFullscreen();
			setLocated(projected);
			setLocateError(null);
			setTranslation(null);
		} catch (error) {
			setLocateError(error instanceof Error ? error : new Error(String(error)));
		}
	};
	const openStudyDraft = (
		reference: VideoStudyTarget["reference"],
		initialTranslation?: TranslationResult,
	) => {
		if (ankiKey.current) {
			ankiCard.current?.focus();
			return;
		}
		if (!player) return;
		setTranslation(null);
		pausePlayback();
		dictionaryRef.current?.close();
		clearSelection();
		setSaved(null);
		if (studyTarget) {
			setReopenToken((value) => value + 1);
			return;
		}
		setReopenToken(0);
		setStudyTarget({
			source_id: player.source_id,
			source_title: player.source_title,
			reference,
			initialTranslation,
			primaryCues,
			secondaryTranslation: secondaryTranslation(
				reference,
				primaryCues,
				secondaryCues,
			),
		});
	};
	const selectionToolbar = selection ? (
		<VideoSelectionToolbar
			key={JSON.stringify(
				selection.reference.ranges.map(({ cue_id, start, end }) => [
					cue_id,
					start,
					end,
				]),
			)}
			settings={copySettings}
			primaryCues={primaryCues}
			title={videoTitle}
			selection={selection}
			onAnki={() =>
				openAnki(selection.reference, selection.range.getBoundingClientRect(), {
					origin: "selection",
				})
			}
			boundsRoot={fullscreen ? fullscreenHostRef.current : rootRef.current}
			onLookup={
				!dictionaryReady || Array.from(selection.text).length > 512
					? undefined
					: () => {
							if (ankiKey.current) {
								ankiCard.current?.focus();
								return;
							}
							const anchor = selection.range.getBoundingClientRect();
							const text = selection.text;
							const length = Array.from(text).length;
							if (length === 0 || length > 512) return;
							if (displayPrefs.pause_on_lookup) pausePlayback();
							setInteractionCueId(
								selection.reference.ranges[0]?.cue_id ?? null,
							);
							clearSelection();
							dictionaryRef.current?.lookup({
								input: {
									text,
									selection_start: 0,
									selection_end: length,
								},
								anchor,
								anki: dictionaryAnki(selection.reference, anchor),
							});
						}
			}
			onTranslate={() => {
				if (ankiKey.current) {
					ankiCard.current?.focus();
					return;
				}
				if (!player) return;
				pausePlayback();
				dictionaryRef.current?.close();
				setOpenMenu(null);
				clearSelection();
				setLocateError(null);
				setTranslation({
					reference: selection.reference,
					anchor: selection.range.getBoundingClientRect(),
				});
				void sessions
					.forTarget(player.source_id, {
						reference: selection.reference,
						primaryCues,
					})
					.open({ kind: "selection", newSelection: true });
			}}
			onSave={() => openStudyDraft(selection.reference)}
		/>
	) : null;

	const rootStyle = {
		"--video-sidebar-width": `${localPrefs.sidebar_width}px`,
	} as CSSProperties;
	const inlineStatusError =
		positionError ?? (!isUnbound ? bindingPrefError : null);
	const segmentReturn = new URLSearchParams(location.search);
	if (saved) segmentReturn.set("segment", saved.id);

	return (
		<div
			ref={rootRef}
			className="video-player-root"
			onPointerDownCapture={(event) => {
				sidebarGesture.current =
					event.target instanceof Element &&
					event.target.closest(".video-sidebar-list [data-video-cue-text]")
						? visibleOrigin
						: null;
			}}
			style={rootStyle}
			tabIndex={-1}
			data-subtitle-only={isUnbound || undefined}
			data-selecting-subtitle={frozenTime !== null || undefined}
			data-inline-status-error={
				(!fullscreen && !!inlineStatusError) || undefined
			}
		>
			{dictionary}
			{createPortal(
				<>
					{ankiDraft && (
						<AnkiComposer
							key={ankiDraft.source.context.key}
							source={ankiDraft.source}
							sentenceAnnotations={sentenceAnnotations}
							anchor={ankiDraft.anchor}
							records={ankiReferences.records}
							recordsStatus={ankiReferences.status}
							cardRef={ankiCard}
							materialId={id}
							settingsState={settingsReturnState(location, "video")}
							night={
								fullscreen ||
								getComputedStyle(rootRef.current ?? document.documentElement)
									.colorScheme === "dark"
							}
							onConnectionStatus={setAnkiStatus}
							onClose={() => {
								ankiKey.current = null;
								setAnkiDraft(null);
								if (studyTarget) setReopenToken((token) => token + 1);
								else rootRef.current?.focus({ preventScroll: true });
							}}
							onExported={(message) => {
								ankiKey.current = null;
								setAnkiDraft(null);
								if (studyTarget) setReopenToken((token) => token + 1);
								setAnkiNotice(message);
							}}
						/>
					)}
					{ankiNotice && (
						<p role="status" className="video-study-feedback">
							{ankiNotice}
						</p>
					)}
					{locateError && (
						<p role="alert" className="video-study-feedback">
							{locateError.message}
						</p>
					)}
					{selectionError && (
						<p role="alert" className="video-study-feedback">
							{selectionError}
						</p>
					)}
					{saved && (
						<div
							hidden={
								openMenu !== null ||
								!!ankiDraft ||
								translation !== null ||
								dictionaryOpen ||
								!!locateError ||
								!!selectionError
							}
						>
							<SavedSegmentNotice
								id={saved.id}
								kind={saved.created ? "created" : "existing"}
								openAction={{
									to: `/segments/${saved.id}`,
									state: returnState(
										{
											to: `/materials/${id}?${segmentReturn}${location.hash}`,
											label: videoTitle,
										},
										returnTo,
										`/segments/${saved.id}`,
									),
								}}
								onClose={() => setSaved(null)}
							/>
						</div>
					)}
					{translation && player && (
						<TranslationPanel
							key={translationTargetKey(translation.reference)}
							materialId={id}
							sourceId={player.source_id}
							target={{ reference: translation.reference, primaryCues }}
							anchor={translation.anchor}
							translationSessions={sessions}
							onResultSelected={rememberTranslation}
							onSave={(result) => {
								if (result.kind === "timed_text_v1")
									openStudyDraft(translation.reference, result);
							}}
							onAnki={(result) => {
								if (result.kind === "timed_text_v1")
									openAnki(result.material_provenance, translation.anchor, {
										origin: "translation",
										initialTranslation: result,
									});
							}}
							onClose={() => setTranslation(null)}
							onRemoved={(removed, reference) => {
								preferences.forget(removed.identity_sha256);
								setTranslation((current) =>
									current &&
									translationTargetKey(current.reference) ===
										translationTargetKey(reference)
										? null
										: current,
								);
							}}
							onBackToOrigin={locateTranslation}
							onOpenSegment={(segmentId) => {
								const path = `/segments/${segmentId}`;
								void navigate(path, {
									state: returnState(
										{
											to: location.pathname + location.search + location.hash,
											label: videoTitle,
										},
										returnTo,
										path,
									),
								});
							}}
						/>
					)}
					<SpeechPlaybackBar />
					{studyTarget && (
						<StudySegmentPanel
							suspended={!!translation || !!ankiDraft}
							target={studyTarget}
							preferredResultId={preferences.matching(studyTarget.reference)}
							sourceId={studyTarget.source_id}
							sourceTitle={studyTarget.source_title}
							reopenToken={reopenToken}
							onCancel={() => setStudyTarget(null)}
							onSaved={(segment, kind) => {
								void client.invalidateQueries({
									queryKey: ["material-segment-matches", studyTarget.source_id],
								});
								setStudyTarget(null);
								setSaved({ id: segment.id, created: kind === "created" });
							}}
						/>
					)}
				</>,
				studyHost,
			)}
			{player && (
				<header
					className="video-topbar"
					inert={fallbackFullscreen || undefined}
				>
					<div className="video-topbar-left">
						<Link
							className="video-topbar-icon"
							to="/"
							aria-label="首页"
							data-tooltip="首页"
							data-tooltip-pos="bottom"
							data-tooltip-align="start"
						>
							<ReadingNavigationIcon name="home" />
						</Link>
						<span className="video-topbar-divider" aria-hidden="true" />
						<Link
							className="video-topbar-back"
							aria-label={`返回${returnTo.label}`}
							data-tooltip={`返回${returnTo.label}`}
							data-tooltip-pos="bottom"
							data-tooltip-align="start"
							to={returnTo.to}
							state={returnTo.state}
						>
							<ReadingNavigationIcon name="back" />
							<span>{returnTo.label}</span>
						</Link>
					</div>
					<h1 className="video-topbar-title" title={videoTitle}>
						{videoTitle}
					</h1>
					<div className="video-topbar-right">
						{dictionaryTrigger}
						<AnkiHeaderStatus
							active={host.active}
							activation={host.activation}
							settingsState={settingsReturnState(location, "video")}
							externalStatus={ankiStatus}
							onStatusChange={setAnkiStatus}
						/>
						<Link
							className="video-topbar-link"
							aria-label="视频详情"
							data-tooltip="查看视频详情"
							data-tooltip-pos="bottom"
							to={`/materials/${id}/details`}
							state={detailsState}
						>
							视频详情
						</Link>
						<SettingsLink
							materialType="video"
							className="video-topbar-icon"
							to="/settings?section=learning&focus=copy"
							aria-label="全局设置"
							data-tooltip="全局设置 · 带前后文复制、保存学习片段等"
							aria-description="带前后文复制、保存学习片段等学习偏好"
							data-tooltip-pos="bottom"
							data-tooltip-align="end"
						>
							<ReadingNavigationIcon name="settings" />
						</SettingsLink>

						{!isUnbound && (
							<button
								type="button"
								className="video-topbar-icon"
								aria-label={sidebarVisible ? "收起字幕侧栏" : "展开字幕侧栏"}
								data-tooltip-pos="bottom"
								data-tooltip-align="end"
								data-tooltip={sidebarVisible ? "收起字幕侧栏" : "展开字幕侧栏"}
								aria-pressed={sidebarVisible}
								aria-controls={sidebarId}
								onClick={() =>
									updateDisplayPrefs({
										show_sidebar: !sidebarVisible,
									})
								}
							>
								<svg
									viewBox="0 0 24 24"
									fill="none"
									stroke="currentColor"
									strokeWidth="1.6"
									aria-hidden="true"
								>
									<rect x="3" y="4" width="18" height="16" rx="2" />
									<path d="M15 4v16" />
								</svg>
							</button>
						)}
					</div>
				</header>
			)}
			{player && inlineStatusError && (
				<div
					className="video-inline-status"
					role="status"
					inert={fallbackFullscreen || undefined}
				>
					<InlineError error={inlineStatusError} />
				</div>
			)}
			{!player && !playerQuery.isError && !originMismatch ? (
				<div className="video-loading-state" role="status">
					正在加载视频字幕…
				</div>
			) : !player ? (
				<div className="video-error-state">
					<div className="state-card">
						<h1>无法打开视频</h1>
						<InlineError
							error={
								originMismatch
									? new Error(
											"视频或字幕版本已变更，无法定位。请重新打开出处。",
										)
									: playerQuery.error
							}
						/>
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
					showRuby={shown.list}
					onToggleRuby={toggleListRuby}
					onInspectCue={inspectCue}
					primaryCues={primaryCues}
					secondaryCues={secondaryCues}
					showSecondary={displayPrefs.show_secondary}
					onSecondaryChange={(show_secondary) =>
						updateDisplayPrefs({ show_secondary })
					}
					tokensForCue={tokensForCue}
					dictionaryMode={dictionaryPreferences.mode}
					dictionaryEnabled={host.active && dictionaryReady}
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
				<div
					className="video-workspace"
					data-sidebar={sidebarVisible ? "open" : "closed"}
				>
					<VideoStage
						videoRef={videoRef}
						fullscreenHostRef={fullscreenHostRef}
						fullscreenPortalRef={setFullscreenPortal}
						streamUrl={streamUrl}
						aspectRatio={aspectRatio}
						preparation={preparation}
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
						onRetryPlan={() => void prepare()}
						onCancelJob={() => void cancelJob()}
						onFallbackTranscode={() => void prepare({ mode: "compatible" })}
						onVideoMetadata={(video) => {
							if (
								!streamUrl ||
								!isCurrentStream(streamUrl) ||
								video.getAttribute("src") !== streamUrl ||
								video.readyState < 1 ||
								!activeRef.current ||
								!mountedRef.current ||
								video !== videoRef.current ||
								!initialHydrated.current
							)
								return;
							if (video.videoWidth > 0 && video.videoHeight > 0)
								setAspectRatio(video.videoWidth / video.videoHeight);
							const duration =
								Number.isFinite(video.duration) && video.duration > 0
									? Math.round(video.duration * 1000)
									: null;
							setMediaDurationMs(duration);
							video.playbackRate = playbackRate;
							video.volume = localPrefs.volume;
							video.muted = localPrefs.muted;
							if (streamUrl && mediaRestoredForStream.current !== streamUrl) {
								mediaRestoredForStream.current = streamUrl;
								const pending = originSeek.pending;
								const targetMs = pending
									? cueSeekMediaTimeMs(
											pending,
											syncOffsetRef.current,
											duration ?? player?.binding?.probe.duration_ms,
										)
									: Math.max(
											0,
											Math.min(duration ?? Infinity, currentTimeMsRef.current),
										);
								video.currentTime = targetMs / 1000;
								syncTimelineToMs(targetMs);
								if (pending && originSeek.consume(pending)) {
									cancelResume();
									positionQueueRef.current?.schedule(
										{ position_ms: targetMs },
										true,
									);
								} else if (pendingResumePlay.current && !shouldStayPaused()) {
									pendingResumePlay.current = false;
									void video.play().catch(() => {});
								}
							}
						}}
						onVideoTimeUpdate={(video) => {
							if (
								checkingOriginRef.current ||
								originSeek.pending ||
								!activeRef.current ||
								video !== videoRef.current ||
								video.seeking ||
								!initialHydrated.current ||
								!streamUrl ||
								mediaRestoredForStream.current !== streamUrl
							)
								return;
							const ms = Math.round(video.currentTime * 1000);
							if (preview.current) {
								if (ms >= preview.current.endMs) finishPreview();
								else syncTimelineToMs(ms, video.paused);
								return;
							}
							syncTimelineToMs(ms, video.paused);
							if (!video.paused)
								positionQueueRef.current?.schedule({ position_ms: ms });
						}}
						onVideoPlay={(video) => {
							if (
								shouldStayPaused() ||
								!activeRef.current ||
								!mountedRef.current ||
								video !== videoRef.current
							) {
								video.pause();
								return;
							}
							if (
								!initialHydrated.current ||
								mediaRestoredForStream.current !== video.getAttribute("src")
							) {
								pendingResumePlay.current = true;
								video.pause();
								return;
							}
							setPlaying(true);
						}}
						onVideoPause={(video) => {
							if (video !== videoRef.current) return;
							setPlaying(false);
							if (activeRef.current) capturePosition();
						}}
						onVideoSeeked={(video) => {
							if (
								checkingOriginRef.current ||
								originSeek.pending ||
								!activeRef.current ||
								video !== videoRef.current ||
								!initialHydrated.current ||
								!streamUrl ||
								mediaRestoredForStream.current !== streamUrl
							)
								return;
							const ms = Math.round(video.currentTime * 1000);
							syncTimelineToMs(ms);
							if (preview.current) return;
							positionQueueRef.current?.schedule({ position_ms: ms }, true);
						}}
						onVideoEnded={(video) => {
							if (video !== videoRef.current || !video.ended) return;
							if (preview.current) {
								finishPreview();
								return;
							}
							if (
								shouldStayPaused() ||
								!streamUrl ||
								!isCurrentStream(streamUrl) ||
								!activeRef.current ||
								!mountedRef.current ||
								video !== videoRef.current ||
								!loopWindow
							)
								return;
							seekToMs(loopWindow.startMs, { keepLoop: true, play: true });
						}}
						onVideoRateChange={(video) => {
							if (
								!activeRef.current ||
								video !== videoRef.current ||
								!streamUrl ||
								mediaRestoredForStream.current !== streamUrl
							)
								return;
							setPlaybackRate(video.playbackRate);
						}}
						onVideoError={(video) => {
							if (
								!activeRef.current ||
								!mountedRef.current ||
								video !== videoRef.current
							)
								return;
							finishPreview(false);
							setPlaying(false);
							setMediaError(
								"当前浏览器无法解码该视频流，请尝试使用兼容转码重新准备。",
							);
						}}
						onVideoClick={togglePlay}
						subtitleProps={{
							showRuby: shown.primary,
							placement: localPrefs.subtitle_placement,
							showPrimary: displayPrefs.show_primary,
							showSecondary: displayPrefs.show_secondary,
							subtitleScale: displayPrefs.subtitle_scale,
							belowFont: localPrefs.below_font,
							primaryCue: displayCue,
							secondaryCues: activeSecondaryCues,
							tokensForCue,
							dictionaryMode: dictionaryPreferences.mode,
							dictionaryEnabled: host.active && dictionaryReady,
							onLookup: handleLookup,
						}}
						controlsProps={{
							showRuby: localPrefs.primary_ruby,
							onToggleRuby: togglePrimaryRuby,
							playing,
							canPlayMedia,
							hasPrimaryCues: primaryCues.length > 0,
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
								"audio_streams" in preparation ? preparation.audio_streams : [],
							selectedAudioStream,
							canFallbackTranscode:
								preparation.status === "ready" &&
								preparation.can_fallback_transcode,
							openMenu,
							onOpenMenuChange: setOpenMenu,
							onTogglePlay: togglePlay,
							onSeek: (timeMs) => seekToMs(timeMs),
							onSeekBy: seekByMs,
							onPrevCue: stepPrevCue,
							onReplayCue: replayCurrentCue,
							onNextCue: stepNextCue,
							onToggleLoop: toggleLoop,
							onToggleMute: toggleMute,
							onVolumeChange: changeVolume,
							onPlaybackRateChange: changePlaybackRate,
							onDisplayPrefsChange: updateDisplayPrefs,
							onSubtitlePlacementChange: (subtitle_placement) =>
								updateLocalPrefs({ subtitle_placement }),
							onBelowFontChange: (below_font) =>
								updateLocalPrefs({ below_font }),
							onSyncOffsetChange: changeSyncOffset,
							onAudioStreamChange: (streamIndex) =>
								void changeAudioStream(streamIndex),
							onFallbackTranscode: () => void prepare({ mode: "compatible" }),
							onToggleFullscreen: toggleFullscreen,
							isShortcutBlocked: isPlaybackShortcutBlocked,
						}}
						fullscreen={fullscreen}
						idle={idle}
						onPointerActivity={bumpActivity}
						selectionToolbar={selectionToolbar}
						studyOpen={
							!!ankiDraft || studyTarget !== null || translation !== null
						}
					/>

					{sidebarVisible && (
						<>
							<hr
								className="video-sidebar-resizer"
								inert={fallbackFullscreen || undefined}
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
								onLostPointerCapture={(event) => finishResize(event.pointerId)}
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
							<aside
								id={sidebarId}
								className="video-sidebar"
								inert={fallbackFullscreen || undefined}
							>
								<header className="video-sidebar-header">
									<h2>字幕</h2>
									<span>{primaryCues.length} 句</span>
									<ListRubySwitch
										enabled={localPrefs.list_ruby}
										onToggle={toggleListRuby}
									/>
								</header>
								<SubtitleSidebar
									showRuby={shown.list}
									primaryCues={primaryCues}
									secondaryCues={secondaryCues}
									showSecondary={displayPrefs.show_secondary}
									activeCueId={displayCue?.cue_id ?? null}
									followCueId={
										followIndex === null
											? null
											: (primaryCues[followIndex]?.cue_id ?? null)
									}
									interactionCueId={interactionCueId}
									loopCueId={loopCueId}
									followPlayback={followPlayback}
									originAnchored={originVisible}
									savedScrollTop={sidebarScrollTop}
									tokensForCue={tokensForCue}
									dictionaryMode={dictionaryPreferences.mode}
									dictionaryEnabled={host.active && dictionaryReady}
									onJumpToCue={jumpToCue}
									onPreviewCue={togglePreview}
									previewCueId={previewCueId}
									previewDurationMs={
										canPlayMedia && !ankiDraft ? (mediaDurationMs ?? 0) : 0
									}
									syncOffsetMs={syncOffsetMs}
									onInspectCue={inspectCue}
									onLookup={handleLookup}
									onFollowChange={setFollowPlayback}
								/>
							</aside>
						</>
					)}
				</div>
			)}

			<div
				ref={setNormalPortal}
				className="video-dictionary-portal"
				inert={fallbackFullscreen || undefined}
			/>
			{!fullscreen && selectionToolbar}
		</div>
	);
}
