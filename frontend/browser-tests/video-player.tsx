import type { components } from "../src/api/schema";
import { VIDEO_LOCAL_PREFERENCES_KEY } from "../src/video/preferences";
import type { BrowserHarness } from "./harness";
import { nativePickerStub } from "./native-picker-stub";
import fixtureMp4Url from "./video-player-fixture.mp4?url";
import { videoPlayerRaces } from "./video-player-races";

type Schema = components["schemas"];

function trackStreamUrl(track: number): string {
	return `${fixtureMp4Url}${fixtureMp4Url.includes("?") ? "&" : "?"}track=${track}`;
}

const CUES: Schema["TimedTextCue"][] = Array.from({ length: 20 }, (_, i) => {
	const start = i < 3 ? i * 1500 : 4400 + (i - 3) * 180;
	const end = i < 3 ? start + 1300 : start + 160;
	const text =
		i === 1
			? "日本語の勉強を始めましょう"
			: i === 2
				? "今日はいい天気ですね"
				: `第${i + 1}文の台詞です`;
	return {
		cue_id: `cue-${i + 1}`,
		start_ms: start,
		end_ms: end,
		text,
	};
});

const SECONDARY_CUES: Schema["TimedTextCue"][] = CUES.map((c, i) => ({
	cue_id: `sec-${i + 1}`,
	start_ms: c.start_ms,
	end_ms: c.end_ms,
	text: `第${i + 1}句参考译文`,
}));

const AUDIO_STREAMS: Schema["PlaybackAudioStream"][] = [
	{
		index: 1,
		codec_name: "aac",
		channels: 2,
		language: "jpn",
		title: "日本語音声",
		is_default: true,
	},
	{
		index: 2,
		codec_name: "aac",
		channels: 2,
		language: "jpn",
		title: "コメンタリー",
		is_default: false,
	},
];

export async function videoPlayerRegression(
	h: BrowserHarness,
): Promise<string> {
	const { App, appRoutes } = await import("../src/App");
	const { startAppTheme } = await import("../src/theme/browser");
	const { container, until } = h;
	const check: BrowserHarness["check"] = h.check;
	const params = new URLSearchParams(location.search);
	const theme = params.get("theme") === "dark" ? "dark" : "light";
	const picker = nativePickerStub();

	localStorage.clear();
	sessionStorage.clear();
	localStorage.setItem("folio-appearance-v1", theme);
	startAppTheme();

	let currentId = "video-1";
	let openedCount = 0;
	let bindingRevision = 1;
	let positionRevision = 1;
	let syncOffsetMs = 0;
	let preferredAudioStream: number | null = 1;
	let savedPositionMs = 1700;
	let savedPlaybackRate = 1.25;
	let displayPrefs: Schema["VideoDisplayPreferences"] = {
		show_primary: true,
		show_secondary: true,
		show_sidebar: true,
		pause_on_lookup: true,
		subtitle_scale: 1,
	};
	let currentBinding: Schema["VideoPlayerBinding"] | null = {
		media_path: "/movies/episode-01.mp4",
		media_fingerprint: "fp-1",
		binding_revision: bindingRevision,
		preferred_audio_stream: preferredAudioStream,
		sync_offset_ms: syncOffsetMs,
		probe: {
			status: "available",
			duration_ms: 8000,
			format_name: "mov,mp4",
			streams: [],
		},
	};
	let planMode:
		| "direct"
		| "preparing"
		| "unbound"
		| "fingerprint_mismatch"
		| "ffmpeg_unavailable" = "direct";
	let ffmpegConfigured = false;
	let jobCancelled = false;
	const lookupRequests: Schema["DictionaryLookupRequest"][] = [];
	const positionUpdates: Schema["VideoPlaybackPositionUpdate"][] = [];
	const bindingPrefUpdates: Schema["VideoBindingPreferencesUpdate"][] = [];
	const playbackPlanCalls: Schema["PlaybackPlanRequest"][] = [];

	function makeMaterial(id: string): Schema["MaterialResponse"] {
		return {
			id,
			title: id === "video-unbound" ? "未绑定视频练习" : "夏の日本語アニメ",
			source_id: "src-1",
			material_type: "video",
			version_id: "ver-1",
			contract_version: "timed-text-v1",
			product_sha256: "a".repeat(64),
			source_sha256: "b".repeat(64),
			created_at: "2026-11-29T00:00:00Z",
			warnings: [],
			chapters: [],
			reading_position: null,
		};
	}

	function makeCatalogItem(id: string): Schema["MaterialCatalogItem"] {
		return {
			id,
			title: "夏の日本語アニメ",
			source_id: "src-1",
			source_title: "动画合集",
			type: "video",
			material_type: "video",
			version_id: "ver-1",
			contract_version: "timed-text-v1",
			product_sha256: "a".repeat(64),
			source_sha256: "b".repeat(64),
			created_at: "2026-11-29T00:00:00Z",
			last_opened_at: null,
			status: "not_started",
			usage_revision: 0,
			warnings: [],
			cover_url: null,
		};
	}

	const respond = async (request: Request) => {
		const url = new URL(request.url);
		const { pathname } = url;
		if (request.method === "POST" && pathname === "/api/local-fs/pick") {
			return picker.request(request);
		}
		if (request.method === "GET" && pathname === "/api/sources") {
			return Response.json([
				{
					id: "src-1",
					title: "动画合集",
					description: "",
					note: "",
					segment_count: 0,
					created_at: "2026-11-29T00:00:00Z",
					updated_at: "2026-11-29T00:00:00Z",
				},
			]);
		}
		if (request.method === "GET" && pathname === "/api/materials") {
			return Response.json({
				items: [makeCatalogItem("video-1")],
				page: 1,
				page_size: 50,
				total: 1,
			});
		}
		const materialMatch = pathname.match(/^\/api\/materials\/([^/]+)$/);
		if (request.method === "GET" && materialMatch) {
			return Response.json(makeMaterial(materialMatch[1] ?? currentId));
		}
		const detailsMatch = pathname.match(/^\/api\/materials\/([^/]+)\/details$/);
		if (request.method === "GET" && detailsMatch) {
			const mat = makeMaterial(detailsMatch[1] ?? currentId);
			return Response.json({
				...mat,
				source_title: "动画合集",
				original_title: null,
				cover_url: null,
				custom_cover: false,
				metadata_revision: 0,
				last_opened_at: null,
				status: "not_started",
				usage_revision: 0,
				chapter_count: 0,
				duration_ms: 24000,
				primary_cue_count: CUES.length,
				secondary_cue_count: SECONDARY_CUES.length,
				binding: planMode === "unbound" ? null : currentBinding,
			});
		}
		if (
			request.method === "POST" &&
			/^\/api\/materials\/[^/]+\/opened$/.test(pathname)
		) {
			openedCount++;
			const matId = pathname.split("/")[3] ?? currentId;
			return Response.json({
				material_id: matId,
				status: "in_progress",
				revision: 1,
				last_opened_at: "2026-11-29T01:00:00Z",
				updated_at: "2026-11-29T01:00:00Z",
			} satisfies Schema["MaterialUsageResponse"]);
		}
		if (
			request.method === "GET" &&
			/^\/api\/videos\/[^/]+\/player$/.test(pathname)
		) {
			const matId = pathname.split("/")[3] ?? currentId;
			return Response.json({
				material_id: matId,
				title: makeMaterial(matId).title,
				source_id: "src-1",
				source_title: "动画合集",
				version_id: "ver-1",
				duration_ms: 24000,
				warnings: [],
				usage: {
					material_id: matId,
					status: openedCount > 0 ? "in_progress" : "not_started",
					revision: openedCount > 0 ? 1 : 0,
					last_opened_at: openedCount > 0 ? "2026-11-29T01:00:00Z" : null,
					updated_at: "2026-11-29T01:00:00Z",
				},
				binding: planMode === "unbound" ? null : currentBinding,
				playback_position: {
					position_ms: savedPositionMs,
					playback_rate: savedPlaybackRate,
					display_prefs: displayPrefs,
					revision: positionRevision,
					updated_at: null,
				},
				readings_generation_id: "gen-1",
				primary_cues: CUES,
				secondary_cues: SECONDARY_CUES,
			} satisfies Schema["VideoPlayerResponse"]);
		}
		if (
			request.method === "GET" &&
			/^\/api\/videos\/[^/]+\/readings$/.test(pathname)
		) {
			return Response.json({
				material_id: currentId,
				version_id: "ver-1",
				generation_id: "gen-1",
				resources: [
					{
						resource_id: "cue-2",
						text_sha256: "c".repeat(64),
						tokens: [
							{
								start: 0,
								end: 3,
								surface: "日本語",
								reading: "ニホンゴ",
								dictionary_form: "日本語",
								normalized_form: "日本語",
								pos: ["名詞"],
								is_oov: false,
							},
						],
					},
				],
			} satisfies Schema["MaterialReadingsResponse"]);
		}
		if (
			request.method === "POST" &&
			/^\/api\/videos\/[^/]+\/playback-plan$/.test(pathname)
		) {
			const body: Schema["PlaybackPlanRequest"] = await request.json();
			playbackPlanCalls.push(body);
			if (planMode === "unbound") {
				return Response.json({
					status: "subtitle_only",
					reason: "unbound",
					message:
						"尚未绑定本机视频，可以继续学习字幕；请在素材详情中绑定视频。",
					file_exists: false,
					audio_streams: [],
					selected_audio_stream: null,
					binding_revision: null,
				} satisfies Schema["PlaybackSubtitleOnly"]);
			}
			if (planMode === "fingerprint_mismatch") {
				return Response.json({
					status: "subtitle_only",
					reason: "fingerprint_mismatch",
					message: "本机视频已变化，请确认并重新绑定。",
					file_exists: true,
					audio_streams: [],
					selected_audio_stream: null,
					binding_revision: bindingRevision,
				} satisfies Schema["PlaybackSubtitleOnly"]);
			}
			if (planMode === "ffmpeg_unavailable" && !ffmpegConfigured) {
				return Response.json({
					status: "subtitle_only",
					reason: "ffmpeg_unavailable",
					message: "请在媒体工具设置中配置可用的 FFmpeg。",
					file_exists: true,
					audio_streams: [],
					selected_audio_stream: null,
					binding_revision: bindingRevision,
				} satisfies Schema["PlaybackSubtitleOnly"]);
			}
			if (planMode === "preparing") {
				return Response.json({
					status: "preparing",
					job_id: "job-1",
					profile: "transcode_h264_aac",
					stage: "transcoding",
					progress: 0.42,
					audio_streams: AUDIO_STREAMS,
					selected_audio_stream: preferredAudioStream,
					binding_revision: bindingRevision,
				} satisfies Schema["PlaybackPreparing"]);
			}
			return Response.json({
				status: "ready",
				mode: "direct",
				stream_url: trackStreamUrl(preferredAudioStream ?? 1),
				content_type: "video/mp4",
				profile: null,
				audio_streams: AUDIO_STREAMS,
				selected_audio_stream: preferredAudioStream,
				binding_revision: bindingRevision,
				can_fallback_transcode: true,
			} satisfies Schema["PlaybackReady"]);
		}
		if (
			request.method === "GET" &&
			/^\/api\/videos\/[^/]+\/playback-jobs\/job-1$/.test(pathname)
		) {
			return Response.json({
				job_id: "job-1",
				status: jobCancelled ? "cancelled" : "preparing",
				profile: "transcode_h264_aac",
				stage: "transcoding",
				progress: 0.68,
				stream_url: null,
				error: null,
			} satisfies Schema["PlaybackJobResponse"]);
		}
		if (
			request.method === "DELETE" &&
			/^\/api\/videos\/[^/]+\/playback-jobs\/job-1$/.test(pathname)
		) {
			jobCancelled = true;
			return Response.json({
				job_id: "job-1",
				status: "cancelled",
				profile: "transcode_h264_aac",
				stage: "transcoding",
				progress: 0.68,
				stream_url: null,
				error: null,
			} satisfies Schema["PlaybackJobResponse"]);
		}
		if (
			request.method === "PUT" &&
			/^\/api\/videos\/[^/]+\/playback-position$/.test(pathname)
		) {
			const body: Schema["VideoPlaybackPositionUpdate"] = await request.json();
			positionUpdates.push(body);
			positionRevision++;
			savedPositionMs = body.position_ms;
			savedPlaybackRate = body.playback_rate;
			displayPrefs = body.display_prefs;
			return Response.json({
				position_ms: savedPositionMs,
				playback_rate: savedPlaybackRate,
				display_prefs: displayPrefs,
				revision: positionRevision,
				updated_at: "2026-11-29T01:00:00Z",
			} satisfies Schema["VideoPlaybackPosition"]);
		}
		if (
			request.method === "PATCH" &&
			/^\/api\/videos\/[^/]+\/binding\/preferences$/.test(pathname)
		) {
			const body: Schema["VideoBindingPreferencesUpdate"] =
				await request.json();
			bindingPrefUpdates.push(body);
			bindingRevision++;
			syncOffsetMs = body.sync_offset_ms;
			if (body.preferred_audio_stream !== undefined) {
				preferredAudioStream = body.preferred_audio_stream;
			}
			currentBinding = currentBinding
				? {
						...currentBinding,
						binding_revision: bindingRevision,
						sync_offset_ms: syncOffsetMs,
						preferred_audio_stream: preferredAudioStream,
					}
				: null;
			return Response.json(currentBinding);
		}
		if (
			request.method === "PUT" &&
			/^\/api\/videos\/[^/]+\/binding$/.test(pathname)
		) {
			const body: Schema["VideoBindingInput"] = await request.json();
			bindingRevision++;
			planMode = "direct";
			currentBinding = body.media_path
				? {
						media_path: body.media_path,
						media_fingerprint: "fp-updated",
						binding_revision: bindingRevision,
						sync_offset_ms: syncOffsetMs,
						preferred_audio_stream: preferredAudioStream,
						probe: {
							status: "available",
							duration_ms: 8000,
							format_name: "mov,mp4",
							streams: [],
						},
					}
				: null;
			return new Response(null, { status: 204 });
		}
		if (request.method === "GET" && pathname === "/api/dictionary") {
			return Response.json({
				ready: true,
				dictionary_id: "dict-1",
				title: "大辞泉",
				revision: "1",
				entry_count: 1000,
			} satisfies Schema["DictionaryStatus"]);
		}
		if (request.method === "POST" && pathname === "/api/dictionary/lookup") {
			const body: Schema["DictionaryLookupRequest"] = await request.json();
			lookupRequests.push(body);
			return Response.json({
				analyses: [
					{
						start: 0,
						end: 3,
						surface: "日本語",
						reading: "にほんご",
						inflection: [],
						components: [
							{
								start: 0,
								end: 3,
								surface: "日本語",
								reading: "にほんご",
								dictionary_form: "日本語",
								pos: ["名詞"],
								is_oov: false,
							},
						],
					},
				],
				matches: [
					{
						id: "m1",
						dictionary_id: "dict-1",
						term: "日本語",
						reading: "にほんご",
						surface: "日本語",
						start: 0,
						end: 3,
						definitions: [{ tag: "span", text: "日本国の公用語。" }],
					},
				],
			} satisfies Schema["DictionaryLookupResponse"]);
		}
		if (request.method === "GET" && pathname === "/api/settings/media-tools") {
			return Response.json({
				ffmpeg_path: ffmpegConfigured ? "/usr/bin/ffmpeg" : null,
				ffprobe_path: "/usr/bin/ffprobe",
				revision: 1,
				updated_at: null,
			} satisfies Schema["MediaToolSettings"]);
		}
		if (
			request.method === "POST" &&
			pathname === "/api/settings/media-tools/probe"
		) {
			return Response.json({
				ffmpeg: {
					path: ffmpegConfigured ? "/usr/bin/ffmpeg" : null,
					source: ffmpegConfigured ? "custom" : "path",
					status: ffmpegConfigured ? "available" : "missing",
					version: ffmpegConfigured ? "7.0" : null,
					message: ffmpegConfigured ? null : "找不到 ffmpeg。",
				},
				ffprobe: {
					path: "/usr/bin/ffprobe",
					source: "path",
					status: "available",
					version: "7.0",
					message: null,
				},
				encoders: ffmpegConfigured ? ["libx264", "aac"] : null,
				encoder_status: ffmpegConfigured ? "available" : "unavailable",
				encoder_message: null,
				mkv_remux_ready: ffmpegConfigured,
				video_transcode_ready: ffmpegConfigured,
				audio_clip_ready: ffmpegConfigured,
				frame_capture_ready: ffmpegConfigured,
			} satisfies Schema["MediaToolProbeResult"]);
		}
		throw new Error(`Unexpected ${request.method} ${pathname}`);
	};
	const scene = params.get("scene");
	if (scene)
		return videoPlayerRaces({
			h,
			scene,
			respond,
			mount: (entry) => h.mount(<App />, "/", entry, appRoutes),
			stream: trackStreamUrl,
		});
	h.mock(respond);

	function btn(label: string, root: ParentNode = container): HTMLButtonElement {
		const found = [...root.querySelectorAll("button")].find(
			(b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label,
		);
		check(found, `Missing button: ${label}`);
		return found;
	}

	function checkNoHorizontalOverflow(label: string) {
		check(
			document.documentElement.scrollWidth <= window.innerWidth + 1,
			`Horizontal overflow in ${label}: scrollWidth=${document.documentElement.scrollWidth}, innerWidth=${window.innerWidth}`,
		);
	}

	async function checkMoreMenuHover() {
		const { browserKey: key, browserPointer: pointer } = window as Window & {
			browserKey?: (key: string) => Promise<void>;
			browserPointer?: (
				events: {
					type: string;
					x: number;
					y: number;
					button?: string;
					clickCount?: number;
				}[],
			) => Promise<void>;
		};
		check(pointer && key, "The browser must provide mouse and keyboard input");
		const trigger = btn("更多播放选项");
		const focusTarget = btn("字幕设置");
		trigger.scrollIntoView({ block: "center", behavior: "instant" });
		focusTarget.focus({ preventScroll: true });
		const rect = trigger.getBoundingClientRect();
		const triggerPoint = {
			x: rect.left + rect.width / 2,
			y: rect.top + rect.height / 2,
		};
		const leave = () => pointer([{ type: "mouseMoved", x: 1, y: 1 }]);
		const hoverTrigger = () =>
			pointer([{ type: "mouseMoved", ...triggerPoint }]);
		const clickTrigger = () =>
			pointer(
				["mousePressed", "mouseReleased"].map((type) => ({
					type,
					...triggerPoint,
					button: "left",
					clickCount: 1,
				})),
			);
		const menu = () => container.querySelector(".video-more-menu");
		const waitPastDelay = () =>
			new Promise((resolve) => setTimeout(resolve, 250));

		await hoverTrigger();
		check(!menu(), "The more menu should wait before opening on mouse hover");
		await leave();
		await waitPastDelay();
		check(!menu(), "Passing over the more button should leave its menu closed");

		await hoverTrigger();
		await until(() => !!menu(), "Mouse hover must open the more menu");
		check(document.activeElement === focusTarget, "Hover must preserve focus");
		const panel = menu()?.getBoundingClientRect();
		check(panel, "The open menu must have a measurable panel");
		await pointer([
			{
				type: "mouseMoved",
				x: (panel.left + Math.min(panel.right, innerWidth)) / 2,
				y: (Math.max(panel.top, 0) + panel.bottom) / 2,
			},
		]);
		await waitPastDelay();
		check(menu(), "Entering the panel should keep the more menu open");
		await leave();
		await until(() => !menu(), "Leaving the panel should close the more menu");
		await hoverTrigger();
		await until(
			() => !!menu(),
			"Hover should reopen before using another control",
		);
		const muteButton = btn("静音");
		await leave();
		muteButton.dispatchEvent(
			new PointerEvent("pointerdown", {
				bubbles: true,
				pointerType: "mouse",
			}),
		);
		muteButton.click();
		await until(
			() => !menu(),
			"Using another control must preserve delayed hover dismissal",
		);
		btn("取消静音").click();
		await leave();

		await hoverTrigger();
		await until(() => !!menu(), "Hover should reopen the more menu");
		await clickTrigger();
		await leave();
		await waitPastDelay();
		check(menu(), "Clicking a hover-open menu trigger should keep it open");
		await hoverTrigger();
		await clickTrigger();
		await until(
			() => !menu(),
			"Clicking the pinned trigger again should close it",
		);
		await leave();

		await hoverTrigger();
		await until(
			() => !!menu(),
			"Hover should open the more menu before Escape",
		);
		await key("Escape");
		await until(() => !menu(), "Escape should close the hover-open more menu");
		await leave();

		trigger.dispatchEvent(
			new PointerEvent("pointerover", { bubbles: true, pointerType: "touch" }),
		);
		await waitPastDelay();
		check(!menu(), "Touch pointer entry should leave the more menu closed");
		trigger.click();
		await until(
			() => !!menu(),
			"Click activation should still open the more menu",
		);
		await key("Escape");
		await until(() => !menu(), "Escape should close the click-open more menu");
		trigger.blur();
	}

	let dispose = () => {};
	let preserveMounted = false;
	try {
		// 1. Direct playback from catalog card -> /materials/video-1
		dispose = await h.mount(<App />, "/", "/materials?type=video", appRoutes);
		await until(
			() =>
				!!container.querySelector(
					'.video-card-link[href="/materials/video-1"]',
				),
			"Video catalog card must link directly to /materials/video-1",
		);
		container
			.querySelector<HTMLAnchorElement>(
				'.video-card-link[href="/materials/video-1"]',
			)
			?.click();

		await until(
			() => !!container.querySelector("video.video-element"),
			"Video player must render <video> for direct playback",
		);
		const initialVideo = container.querySelector<HTMLVideoElement>(
			"video.video-element",
		);
		check(initialVideo, "Missing <video>");
		let videoEl = initialVideo;
		await until(
			() => videoEl.readyState >= 1 && openedCount === 1,
			"Video metadata and usage recording must settle",
		);
		check(
			Math.abs(videoEl.currentTime - 1.7) < 0.4,
			`Saved playback position must restore (got ${videoEl.currentTime})`,
		);
		check(
			Math.abs(videoEl.playbackRate - 1.25) < 0.01,
			`Saved playback rate must restore (got ${videoEl.playbackRate})`,
		);
		checkNoHorizontalOverflow("direct playback");

		// Verify minimal right-hand controls (exactly 4 buttons)
		const rightControls = container.querySelectorAll(
			".video-controls-right > button, .video-controls-right > .video-ctrl-anchor > button",
		);
		check(
			rightControls.length === 4,
			`Right control bar must have exactly 4 items, got ${rightControls.length}`,
		);
		await checkMoreMenuHover();

		// Verify overlay subtitle renders and control hover doesn't move it
		await until(
			() =>
				container
					.querySelector(".video-subtitle-overlay")
					?.textContent?.includes("日本語の勉強を始めましょう") ?? false,
			"Overlay subtitle must display active cue",
		);
		const overlayBefore = container
			.querySelector(".video-subtitle-overlay")
			?.getBoundingClientRect().top;
		const originalSrc = videoEl.src;
		const plansBeforeOffset = playbackPlanCalls.length;
		let mediaLoads = 0;
		videoEl.addEventListener("loadstart", () => mediaLoads++);

		// Open subtitle menu -> adjust sync_offset_ms (+100ms) -> verify <video> never reloads
		btn("字幕设置").click();
		await until(
			() => !!container.querySelector(".video-subtitle-menu"),
			"Subtitle menu must open",
		);
		const overlayAfterMenu = container
			.querySelector(".video-subtitle-overlay")
			?.getBoundingClientRect().top;
		check(
			overlayBefore !== undefined &&
				overlayAfterMenu !== undefined &&
				Math.abs(overlayBefore - overlayAfterMenu) < 1,
			"Opening subtitle menu must not shift overlay subtitle position",
		);

		btn(
			"+100",
			container.querySelector(".video-subtitle-menu") ?? container,
		).click();
		await until(
			() =>
				bindingPrefUpdates.some((u) => u.sync_offset_ms === 100) &&
				container.querySelector(".video-offset-badge")?.textContent === "+0.1s",
			"sync_offset_ms +100ms must persist via CAS and display +0.1s badge",
		);
		check(
			container.querySelector("video.video-element") === videoEl &&
				videoEl.src === originalSrc &&
				mediaLoads === 0 &&
				playbackPlanCalls.length === plansBeforeOffset,
			"Adjusting sync_offset_ms must never reload or remount <video>",
		);

		// Switch placement to 画面外 (below) and back to 画面内 (overlay)
		btn("画面外").click();
		await until(
			() => !!container.querySelector(".video-subtitle-below"),
			"Below subtitle surface must render outside video frame",
		);
		check(
			!container.querySelector(".video-subtitle-overlay"),
			"Overlay subtitle must unmount when placement is below",
		);
		btn("画面内").click();
		await until(
			() => !!container.querySelector(".video-subtitle-overlay"),
			"Overlay subtitle must return",
		);
		btn("字幕设置").click(); // close menu

		// Desktop sidebar resizer & collapse
		if (window.innerWidth >= 960) {
			const resizer = container.querySelector<HTMLElement>(
				".video-sidebar-resizer",
			);
			check(resizer, "Desktop workspace must render sidebar resizer");
			const initialSidebarWidth =
				JSON.parse(localStorage.getItem(VIDEO_LOCAL_PREFERENCES_KEY) ?? "{}")
					.sidebar_width ?? 360;
			resizer.dispatchEvent(
				new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
			);
			await until(
				() =>
					JSON.parse(localStorage.getItem(VIDEO_LOCAL_PREFERENCES_KEY) ?? "{}")
						.sidebar_width ===
					initialSidebarWidth + 10,
				"Resizer ArrowLeft must widen sidebar and persist to localStorage",
			);
			btn("收起字幕侧栏").click();
			await until(
				() => !container.querySelector(".video-sidebar"),
				"Sidebar must collapse",
			);
			btn("展开字幕侧栏").click();
			await until(
				() => !!container.querySelector(".video-sidebar"),
				"Sidebar must expand",
			);
		}

		// Audio stream switch preserves position
		btn("更多播放选项").click();
		await until(
			() => !!container.querySelector(".video-more-menu"),
			"More menu must open",
		);
		const planCountBeforeAudio = playbackPlanCalls.length;
		btn("コメンタリー · aac · 2ch").click();
		await until(() => {
			const switched = container.querySelector<HTMLVideoElement>(
				"video.video-element",
			);
			if (!switched) return false;
			videoEl = switched;
			return (
				preferredAudioStream === 2 &&
				playbackPlanCalls.length > planCountBeforeAudio &&
				videoEl.src.endsWith("track=2") &&
				videoEl.readyState >= 1 &&
				Math.abs(videoEl.currentTime - 1.7) < 0.4
			);
		}, "Switching audio stream must save preference, re-plan playback, and preserve position");

		// Focus mode & Escape
		btn("更多播放选项").click();
		await until(
			() => !!container.querySelector(".video-more-menu"),
			"More menu reopens",
		);
		const focusLabel = [
			...container.querySelectorAll(".video-menu-switch"),
		].find((l) => l.textContent?.includes("专注观看"));
		focusLabel?.querySelector("input")?.click();
		await until(
			() => !!container.querySelector(".video-focus-topbar"),
			"Focus mode must activate and hide topbar",
		);
		window.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
		);
		await until(
			() => !container.querySelector(".video-focus-topbar"),
			"Escape must exit focus mode",
		);

		// Click cue body does NOT jump playback; dictionary lookup pauses playback & stays paused on close
		const timeBeforeBodyClick = videoEl.currentTime;
		const cue2Text = container.querySelector<HTMLElement>(
			'[data-video-cue-text="cue-2"]',
		);
		check(cue2Text, "Missing cue-2 text in sidebar");
		cue2Text.click();
		await new Promise((r) => setTimeout(r, 50));
		check(
			Math.abs(videoEl.currentTime - timeBeforeBodyClick) < 0.2,
			"Clicking Japanese cue text must never jump video playback",
		);

		// Open dictionary menu and switch to 点击查词
		btn("即时查词").click();
		await until(
			() => !!container.querySelector(".dict-config"),
			"Dictionary config popover must open",
		);
		btn("点击查词").click();
		btn("关闭查词设置").click();

		// Start playback first (mute for headless autoplay policy), then click word in cue-2 to trigger lookup -> must pause and pass Sudachi tokens
		btn("静音").click();
		await until(() => videoEl.muted, "Mute must apply before play");
		btn("播放").click();
		await until(() => !videoEl.paused, "Video must start playing");

		const textNode = cue2Text.firstChild;
		check(textNode instanceof Text, "Expected text node inside cue-2");
		const range = document.createRange();
		range.setStart(textNode, 0);
		range.setEnd(textNode, 1);
		const rect = range.getBoundingClientRect();
		cue2Text.dispatchEvent(
			new PointerEvent("pointerdown", {
				bubbles: true,
				pointerType: "mouse",
				button: 0,
				clientX: rect.left + 4,
				clientY: rect.top + rect.height / 2,
			}),
		);
		cue2Text.dispatchEvent(
			new PointerEvent("pointerup", {
				bubbles: true,
				pointerType: "mouse",
				button: 0,
				clientX: rect.left + 4,
				clientY: rect.top + rect.height / 2,
			}),
		);
		cue2Text.dispatchEvent(
			new MouseEvent("click", {
				bubbles: true,
				button: 0,
				detail: 1,
				clientX: rect.left + 4,
				clientY: rect.top + rect.height / 2,
			}),
		);
		await until(
			() =>
				lookupRequests.length > 0 && !!container.querySelector(".dict-card"),
			"Dictionary lookup must open word card",
		);
		check(
			Boolean(lookupRequests.at(-1)?.tokens?.length),
			"Dictionary lookup from video cue must include Sudachi tokens",
		);
		check(videoEl.paused, "Lookup with pause_on_lookup must pause playback");

		// Close word card -> must stay paused
		btn("关闭当前词卡").click();
		await until(
			() => !container.querySelector(".dict-card"),
			"Word card must close",
		);
		check(videoEl.paused, "Closing word card must NOT auto-resume playback");

		// Interaction cue vs active cue & "回到当前句"
		const sidebarList = container.querySelector<HTMLElement>(
			".video-sidebar-list",
		);
		if (sidebarList) {
			// Jump to cue 18 so active cue is near bottom
			const cue18Btn = container.querySelector<HTMLButtonElement>(
				'.video-cue-row[data-cue-id="cue-18"] .video-cue-time',
			);
			check(cue18Btn, "Missing cue-18 timestamp button");
			cue18Btn.click();
			await until(
				() =>
					container
						.querySelector('.video-cue-row[data-cue-id="cue-18"]')
						?.getAttribute("data-active") === "true",
				"Cue 18 becomes activeCue",
			);
			// Inspect cue 1 and trigger user scroll intent
			const cue1Row = container.querySelector<HTMLElement>(
				'.video-cue-row[data-cue-id="cue-1"]',
			);
			cue1Row
				?.querySelector(".video-cue-body")
				?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
			sidebarList.dispatchEvent(
				new WheelEvent("wheel", { deltaY: -120, bubbles: true }),
			);
			await until(
				() =>
					cue1Row?.getAttribute("data-interaction") === "true" &&
					!!container.querySelector(".video-follow-button"),
				"Manual scroll must pause follow and separate interactionCue from activeCue",
			);
			check(
				container
					.querySelector('.video-cue-row[data-cue-id="cue-18"]')
					?.getAttribute("data-active") === "true",
				"activeCue highlight must remain on cue-18",
			);
			btn("↓ 回到当前句").click();
			await until(
				() => !container.querySelector(".video-follow-button"),
				"Clicking 回到当前句 must resume follow",
			);
		}

		dispose();

		// 2. Preparing job progress & cancel
		planMode = "preparing";
		jobCancelled = false;
		currentId = "video-prep";
		dispose = await h.mount(<App />, "/", "/materials/video-prep", appRoutes);
		await until(
			() =>
				(container.querySelector(".video-prep-pct")?.textContent === "68%" ||
					container.querySelector(".video-prep-pct")?.textContent === "42%") &&
				!!container.querySelector(".video-sidebar"),
			"Preparing state must show real percentage while sidebar remains usable",
		);
		btn("取消准备").click();
		await until(
			() => jobCancelled && container.textContent?.includes("已取消准备"),
			"Cancelling preparation must update job state",
		);
		dispose();

		// 3. Unbound first-class subtitle-only workspace & in-place binding
		planMode = "unbound";
		currentBinding = null;
		currentId = "video-unbound";
		dispose = await h.mount(
			<App />,
			"/",
			"/materials/video-unbound",
			appRoutes,
		);
		await until(
			() =>
				!!container.querySelector(".video-unbound-banner") &&
				!!container.querySelector(".video-subtitle-document"),
			"Unbound video must render first-class subtitle-only workspace",
		);
		check(
			!container.querySelector(".video-frame-box"),
			"Unbound workspace must not render empty dark video box",
		);
		checkNoHorizontalOverflow("unbound subtitle-only workspace");
		const manual =
			container.querySelector<HTMLDetailsElement>(".manual-local-path");
		check(manual, "Missing ManualPath in unbound workspace");
		manual.querySelector("summary")?.click();
		const pathInput = manual.querySelector<HTMLInputElement>("input");
		check(pathInput, "Missing ManualPath input");
		h.inputValue(pathInput, "/movies/bound-now.mp4");
		btn("应用路径", manual).click();
		await until(
			() => !!container.querySelector("video.video-element"),
			"Binding video in unbound workspace must transition into playback",
		);
		dispose();

		// 4. Fingerprint mismatch one-click confirm + ffmpeg_unavailable -> /settings?section=media-tools -> 继续观看
		planMode = "fingerprint_mismatch";
		currentId = "video-mismatch";
		dispose = await h.mount(
			<App />,
			"/",
			"/materials/video-mismatch",
			appRoutes,
		);
		await until(
			() => !!container.querySelector(".video-stage-recovery"),
			"Fingerprint mismatch must render recovery UI",
		);
		btn("确认使用当前文件更新绑定").click();
		await until(
			() => !!container.querySelector("video.video-element"),
			"Confirming current file binding must transition to ready playback",
		);
		dispose();

		planMode = "ffmpeg_unavailable";
		ffmpegConfigured = false;
		currentId = "video-noffmpeg";
		dispose = await h.mount(
			<App />,
			"/",
			"/materials/video-noffmpeg",
			appRoutes,
		);
		await until(
			() => container.textContent?.includes("前往媒体工具设置") ?? false,
			"ffmpeg_unavailable must offer link to media-tools settings",
		);
		container
			.querySelector<HTMLAnchorElement>(
				'a[href="/settings?section=media-tools"]',
			)
			?.click();
		await until(
			() =>
				(container
					.querySelector("#settings-reading-return")
					?.textContent?.includes("继续观看") ??
					false) &&
				(container
					.querySelector(".settings-reading-notice-context")
					?.textContent?.includes("刚才在看") ??
					false),
			"Settings return notice for video must say 刚才在看 / 继续观看",
		);
		ffmpegConfigured = true;
		container
			.querySelector<HTMLAnchorElement>("#settings-reading-return")
			?.click();
		await until(
			() => !!container.querySelector("video.video-element"),
			"Returning from media-tools settings via 继续观看 must re-plan and start playback",
		);
		check(
			container.querySelector(".video-topbar-back")?.getAttribute("href") ===
				"/materials?type=video",
			"A direct video URL must return to the video catalog after visiting settings",
		);
		dispose();

		// 5. The player and details both preserve the filtered catalog as their parent.
		planMode = "direct";
		currentId = "video-1";
		const filteredCatalog =
			"/materials?type=video&q=summer&sort=created_at&order=desc";
		dispose = await h.mount(<App />, "/", filteredCatalog, appRoutes);
		const cardSelector = '.video-card-link[href="/materials/video-1"]';
		await until(
			() => !!container.querySelector(cardSelector),
			"Load the filtered video catalog",
		);
		container.querySelector<HTMLAnchorElement>(cardSelector)?.click();
		const detailsSelector =
			'.video-topbar-link[href="/materials/video-1/details"]';
		await until(
			() => !!container.querySelector(detailsSelector),
			"Player must offer video details",
		);
		container.querySelector<HTMLAnchorElement>(detailsSelector)?.click();
		await until(
			() =>
				!!container.querySelector(
					'.book-details-action.primary[href="/materials/video-1"]',
				),
			"Video details page must render 观看 primary action",
		);
		const watchBtn = container.querySelector<HTMLAnchorElement>(
			'.book-details-action.primary[href="/materials/video-1"]',
		);
		check(
			watchBtn?.textContent?.trim() === "观看",
			"Primary button text must be 观看",
		);
		watchBtn.click();
		await until(
			() =>
				!!container.querySelector("video.video-element") &&
				(container
					.querySelector(".video-topbar-back")
					?.textContent?.includes("视频详情") ??
					false),
			"Clicking 观看 from details must open video player with return link to 视频详情",
		);
		container.querySelector<HTMLAnchorElement>(".video-topbar-back")?.click();
		await until(
			() =>
				container.querySelector(".book-details-back")?.getAttribute("href") ===
				filteredCatalog,
			"Returning through video details must preserve the exact catalog filter and sort",
		);
		if (params.has("capture")) {
			savedPositionMs = 1700;
			syncOffsetMs = 0;
			container
				.querySelector<HTMLAnchorElement>(
					'.book-details-action.primary[href="/materials/video-1"]',
				)
				?.click();
			await until(() => {
				const media = container.querySelector<HTMLVideoElement>(
					"video.video-element",
				);
				return (
					!!media &&
					media.readyState >= 2 &&
					!!container.querySelector(
						".video-subtitle-overlay .video-subtitle-primary",
					)
				);
			}, "Ready video and subtitle must remain visible for browser capture");
			await document.fonts.ready;
			await new Promise<void>((resolve) => {
				requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
			});
			preserveMounted = true;
		}

		return `video player ${window.innerWidth}px ${theme}: direct restore, 4-item controls, more menu hover, overlay/below, resizer, sync_offset_ms non-reload, audio switch, focus mode, preparing/cancel, unbound workspace, fingerprint/ffmpeg recovery & lookup verified`;
	} finally {
		if (!preserveMounted) dispose();
	}
}
