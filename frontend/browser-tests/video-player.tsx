import { Profiler } from "react";
import type { components } from "../src/api/schema";
import { returnState } from "../src/navigation";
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
				: i === 18
					? "大変\nだ"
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
	text: i === 18 ? "unbroken".repeat(24) : `第${i + 1}句参考译文`,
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
	const { sha256 } = await import("../src/translation/state");
	const primaryCues = await Promise.all(
		CUES.map(async (cue) => ({ ...cue, text_sha256: await sha256(cue.text) })),
	);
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
		if (request.method === "POST" && pathname === "/api/anki/probe")
			return Response.json({ detail: "未连接 Anki" }, { status: 502 });
		if (
			request.method === "GET" &&
			/^\/api\/materials\/[^/]+\/translations$/.test(pathname)
		)
			return Response.json({ results: [], tasks: [], next_offset: null });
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
				primary_cues: matId === "video-noffmpeg" ? [] : primaryCues,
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
						text_sha256: primaryCues[1]?.text_sha256 ?? "",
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
	if (params.get("suite") === "video-anki") {
		ffmpegConfigured = scene !== "tools";
		if (scene === "unbound") planMode = "unbound";
		const { ankiRouteFixture, sliceFixture } = await import(
			"./anki-route-fixture"
		);
		const anki = ankiRouteFixture(),
			slices = sliceFixture();
		const base = async (request: Request) =>
			(await anki.respond(request)) ??
			(await slices.respond(request)) ??
			respond(request);
		if (scene === "translation") {
			const { videoTranslationRegression } = await import(
				"./video-translation"
			);
			return videoTranslationRegression(h, "anki", primaryCues, base, () =>
				h.mount(<App />, "/", "/materials/video-1", appRoutes),
			);
		}
		if (scene === "segment-settings") {
			const { videoOriginRegression } = await import("./video-origin");
			return videoOriginRegression(h, scene, base, primaryCues);
		}
		const { videoAnki } = await import("./video-anki");
		return videoAnki(
			h,
			scene ?? "",
			primaryCues,
			base,
			anki,
			slices,
			() => {
				ffmpegConfigured = true;
			},
			() => h.mount(<App />, "/", "/materials/video-1", appRoutes),
		);
	}
	if (params.get("suite") === "video-origin") {
		if (scene === "document") planMode = "unbound";
		if (scene === "cold") {
			syncOffsetMs = -7001;
			if (currentBinding) currentBinding.sync_offset_ms = syncOffsetMs;
		}
		if (scene !== "return") {
			displayPrefs.show_primary = false;
			displayPrefs.show_sidebar = scene === "missing-timestamp";
		}
		const { videoOriginRegression } = await import("./video-origin");
		return videoOriginRegression(h, scene ?? "", respond, primaryCues);
	}
	if (params.get("suite") === "video-translation") {
		if (
			scene === "document" ||
			scene === "settings" ||
			scene?.startsWith("adoption-")
		)
			planMode = "unbound";
		if (scene === "adoption-late") {
			const cue = primaryCues[2];
			if (!cue) throw new Error("Missing cue");
			cue.text = `　${cue.text}　`;
			cue.text_sha256 = await sha256(cue.text);
		}
		syncOffsetMs = 200;
		if (currentBinding) currentBinding.sync_offset_ms = syncOffsetMs;
		const first = primaryCues[0];
		if (!first) throw new Error("Missing fixture cue");
		primaryCues[1] = { ...first, cue_id: "cue-2" };
		savedPositionMs = 500;
		const { videoTranslationRegression } = await import("./video-translation");
		return videoTranslationRegression(
			h,
			scene ?? "",
			primaryCues,
			respond,
			() =>
				h.mount(
					<App />,
					"/",
					{
						pathname: "/materials/video-1",
						search: "?shelf=one",
						state: returnState({
							to: "/materials?type=video&q=summer",
							label: "视频目录",
						}),
					},
					appRoutes,
				),
		);
	}
	if (params.get("suite") === "video-study") {
		if (scene === "document") {
			planMode = "unbound";
			displayPrefs.show_secondary = false;
		}
		const { videoStudyRegression } = await import("./video-study");
		const { sliceFixture } = await import("./anki-route-fixture");
		const slices = sliceFixture();
		const studyResponse = async (request: Request) => {
			if (scene === "sidebar" && syncOffsetMs === 100) {
				ffmpegConfigured = true;
				if (new URL(request.url).pathname.includes("/anki-media/"))
					return (await slices.respond(request)) ?? respond(request);
			}
			return respond(request);
		};
		return videoStudyRegression(
			h,
			scene ?? "",
			primaryCues,
			studyResponse,
			() => h.mount(<App />, "/", "/materials/video-1", appRoutes),
		);
	}
	if (scene)
		return videoPlayerRaces({
			h,
			scene,
			respond,
			mount: (entry, onRender) =>
				h.mount(
					onRender ? (
						<Profiler id="video" onRender={onRender}>
							<App />
						</Profiler>
					) : (
						<App />
					),
					"/",
					entry,
					appRoutes,
				),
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
		const dictionary = btn("即时查词");
		const dictionaryBounds = dictionary.getBoundingClientRect();
		await pointer([
			{
				type: "mouseMoved",
				x: dictionaryBounds.left + dictionaryBounds.width / 2,
				y: dictionaryBounds.top + dictionaryBounds.height / 2,
			},
		]);
		await until(
			() =>
				getComputedStyle(dictionary, "::after").opacity === "1" &&
				getComputedStyle(dictionary, "::after").content.includes("即时查词"),
			"Hovering the dictionary trigger must reveal the lookup tooltip",
		);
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
		const muteButton = btn("静音 (M)");
		muteButton.dispatchEvent(
			new PointerEvent("pointerdown", {
				bubbles: true,
				pointerType: "mouse",
			}),
		);
		muteButton.click();
		await until(
			() => !menu(),
			"Using another control must dismiss the menu without waiting for pointer leave",
		);
		btn("取消静音 (M)").click();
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
	const layoutErrors: string[] = [];
	const recordLayoutError = (event: ErrorEvent) => {
		if (event.message.includes("ResizeObserver"))
			layoutErrors.push(event.message);
	};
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
		const menuBounds = container
			.querySelector(".video-subtitle-menu")
			?.getBoundingClientRect();
		check(
			menuBounds &&
				menuBounds.left >= 0 &&
				menuBounds.right <= innerWidth &&
				menuBounds.top >= 0 &&
				menuBounds.bottom <= innerHeight,
			"Subtitle controls must fit inside the viewport",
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
		window.addEventListener("error", recordLayoutError);
		const checkMenuLayout = async () => {
			await new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
			);
			const rect = container
				.querySelector(".video-subtitle-menu")
				?.getBoundingClientRect();
			check(
				rect && rect.top >= 0 && rect.bottom <= innerHeight,
				"Subtitle menu stays in view after changing placement",
			);
			check(!layoutErrors.length, layoutErrors.join("\n"));
		};
		btn("画面外").click();
		await until(
			() => !!container.querySelector(".video-subtitle-below"),
			"Below subtitle surface must render outside video frame",
		);
		check(
			!container.querySelector(".video-subtitle-overlay"),
			"Overlay subtitle must unmount when placement is below",
		);
		await checkMenuLayout();
		btn("画面内").click();
		await until(
			() => !!container.querySelector(".video-subtitle-overlay"),
			"Overlay subtitle must return",
		);
		await checkMenuLayout();
		window.removeEventListener("error", recordLayoutError);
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

		const { browserKey: key } = window as Window & {
			browserKey?: (key: string) => Promise<void>;
		};
		check(key, "Playback controls require native keyboard input");
		const rateTrigger = btn("播放倍速");
		rateTrigger.click();
		await until(
			() => document.activeElement?.getAttribute("aria-checked") === "true",
			"Opening playback rates must focus the checked item",
		);
		await key("Home");
		await key("ArrowUp");
		check(
			document.activeElement?.textContent?.startsWith("2×"),
			"Rates must wrap from the first to the last option",
		);
		await key("ArrowDown");
		await key("End");
		await key("Enter");
		await until(
			() =>
				videoEl.playbackRate === 2 && document.activeElement === rateTrigger,
			"Choosing a rate must apply it and return focus",
		);
		rateTrigger.click();
		await key("Escape");
		await until(
			() =>
				!container.querySelector(".video-rate-menu") &&
				document.activeElement === rateTrigger,
			"Escape must close rates and return focus",
		);

		btn("静音 (M)").focus();
		const slider = container.querySelector<HTMLInputElement>(
			".video-volume-slider",
		);
		check(slider, "Missing volume slider");
		slider.focus();
		h.inputValue(slider, "0.95");
		await until(
			() => Math.abs(videoEl.volume - 0.95) < 0.001,
			"Changing the volume slider must update the media element",
		);
		h.inputValue(slider, "0");
		await until(
			() => videoEl.volume === 0 && videoEl.muted,
			"Zero volume must mute the media element",
		);
		btn("取消静音 (M)").click();
		await until(
			() => !videoEl.muted && Math.abs(videoEl.volume - 0.95) < 0.001,
			"Unmuting zero volume must restore the last audible volume",
		);
		slider.blur();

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
		btn("静音 (M)").click();
		await until(() => videoEl.muted, "Mute must apply before play");
		btn("播放 (Space)").click();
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
		const sidebarList = () => {
			const list = container.querySelector<HTMLElement>(".video-sidebar-list");
			check(list, "Subtitle list must exist on desktop and narrow screens");
			return list;
		};
		const row = (number: number) => {
			const item = sidebarList().querySelector<HTMLElement>(
				`[data-cue-id="cue-${number}"]`,
			);
			check(item, `Missing subtitle ${number}`);
			return item;
		};
		const visible = (number: number) => {
			const item = row(number).getBoundingClientRect();
			const viewport = sidebarList().getBoundingClientRect();
			return (
				item.height > 0 &&
				item.top >= viewport.top - 1 &&
				item.bottom <= viewport.bottom + 1
			);
		};
		const recovery = () =>
			container.querySelector<HTMLButtonElement>(
				".video-follow-button[data-visible]",
			);
		const phrase = row(19).querySelector("[data-video-cue-text]");
		const translation = row(19).querySelector<HTMLElement>(
			".video-cue-secondary p",
		);
		check(phrase && translation, "Bilingual wrapping fixture must exist");
		const phraseRange = document.createRange();
		phraseRange.selectNodeContents(phrase);
		const lines = new Set(
			Array.from(phraseRange.getClientRects(), (rect) => rect.top),
		);
		check(
			lines.size === 1,
			"An embedded line break must not strand だ on a separate line in the sidebar",
		);
		check(
			translation.scrollWidth <= translation.clientWidth + 1 &&
				translation.clientHeight >
					2 * Number.parseFloat(getComputedStyle(translation).lineHeight),
			"Long unbroken translations grow the row rather than overflowing",
		);
		const wheel = async (deltaY: number) => {
			const pointer = (
				window as Window & {
					browserPointer?: (events: object[]) => Promise<void>;
				}
			).browserPointer;
			check(pointer, "Native wheel input is required");
			sidebarList().scrollIntoView({ block: "center", behavior: "instant" });
			const viewport = sidebarList().getBoundingClientRect();
			await pointer([
				{
					type: "mouseWheel",
					x: viewport.left + viewport.width / 2,
					y: viewport.top + viewport.height / 2,
					deltaX: 0,
					deltaY,
				},
			]);
		};
		const timestamp =
			row(18).querySelector<HTMLButtonElement>(".video-cue-time");
		check(timestamp, "Missing cue timestamp");
		timestamp.click();
		videoEl.pause();
		await until(
			() =>
				row(18).dataset.active === "true" &&
				row(18).getAttribute("aria-current") === "time" &&
				!row(1).hasAttribute("aria-current") &&
				row(18).querySelectorAll("button").length === 2 &&
				visible(18) &&
				!recovery(),
			"Automatic scrolling reveals cue 18 with aria-current and separate jump and preview buttons without detaching follow",
		);
		sidebarList().dispatchEvent(
			new WheelEvent("wheel", { deltaY: 0, bubbles: true }),
		);
		const stationaryTouch = new Touch({
			identifier: 1,
			target: sidebarList(),
			clientY: 60,
		});
		for (const type of ["touchstart", "touchmove"])
			sidebarList().dispatchEvent(
				new TouchEvent(type, { bubbles: true, touches: [stationaryTouch] }),
			);
		await new Promise(requestAnimationFrame);
		check(!recovery(), "Stationary input must not detach follow");
		row(1)
			.querySelector(".video-cue-body")
			?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
		await wheel(-2400);
		await until(
			() => !visible(18) && recovery()?.textContent === "↓ 回到当前句",
			"Scrolling away from a later cue offers downward recovery",
		);
		check(
			row(1).dataset.interaction === "true" &&
				row(18).dataset.active === "true",
			"Inspecting text never moves playback",
		);
		const cue18 = CUES[17];
		check(cue18, "Cue 18 must have a following gap");
		videoEl.currentTime = (cue18.end_ms + syncOffsetMs + 2) / 1000;
		await until(
			() => !sidebarList().querySelector("[data-active]"),
			"Seek into the subtitle gap",
		);
		check(
			recovery()?.textContent === "↓ 回到当前句",
			"Recovery remains available during a subtitle gap",
		);
		btn("↓ 回到当前句").click();
		await until(
			() => !recovery() && visible(18),
			"Recovery actually reveals the nearest cue during the gap",
		);
		btn("收起字幕侧栏").click();
		await until(
			() => !container.querySelector(".video-sidebar"),
			"Hide the following list",
		);
		videoEl.currentTime = 5.5;
		await until(() => !videoEl.seeking, "Seek while sidebar is hidden");
		btn("展开字幕侧栏").click();
		await until(
			() =>
				!!container.querySelector(".video-sidebar") &&
				visible(9) &&
				!recovery(),
			"Reopening a following sidebar reveals the new current cue",
		);
		videoEl.currentTime = 0.5;
		await until(
			() => visible(1) && row(1).dataset.active === "true",
			"Follow cue 1",
		);
		await wheel(2400);
		await until(
			() => !visible(1) && recovery()?.textContent === "↑ 回到当前句",
			"Scrolling past the current cue offers upward recovery",
		);
		const manualTop = sidebarList().scrollTop;
		btn("收起字幕侧栏").click();
		await until(
			() => !container.querySelector(".video-sidebar"),
			"Hide the manually scrolled list",
		);
		btn("展开字幕侧栏").click();
		await until(
			() =>
				recovery()?.textContent === "↑ 回到当前句" &&
				Math.abs(sidebarList().scrollTop - manualTop) < 1,
			"Reopen preserves manual reading position and follow state",
		);
		btn("↑ 回到当前句").click();
		await until(
			() => !recovery() && visible(1),
			"Upward recovery places cue 1 inside the viewport",
		);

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
		check(
			container.querySelector("#settings-reading-return")?.checkVisibility() &&
				container
					.querySelector(".settings-reading-notice")
					?.checkVisibility() ===
					innerWidth > 720,
			"Video settings keep only the header return on narrow screens",
		);
		ffmpegConfigured = true;
		container
			.querySelector<HTMLAnchorElement>("#settings-reading-return")
			?.click();
		await until(
			() => !!container.querySelector("video.video-element"),
			"Returning from media-tools settings via 继续观看 must re-plan and start playback",
		);
		for (const label of [
			"上一句 (Shift+←)",
			"重播当前句 (R)",
			"下一句 (Shift+→)",
			"单句循环 (L)",
		]) {
			check(
				btn(label).disabled,
				`${label} must be disabled without primary subtitles`,
			);
		}
		const stage = container.querySelector<HTMLElement>(".video-stage-column");
		check(stage, "Missing fullscreen host");
		Object.defineProperty(stage, "requestFullscreen", { value: undefined });
		const topbar = container.querySelector<HTMLElement>(".video-topbar");
		const detailsLink =
			container.querySelector<HTMLAnchorElement>(".video-topbar-link");
		check(
			topbar && detailsLink,
			"Missing topbar controls before fallback fullscreen",
		);
		detailsLink.focus();
		await key("f");
		await until(
			() =>
				stage.dataset.fullscreen === "true" &&
				getComputedStyle(stage).colorScheme === "dark" &&
				stage.contains(document.activeElement) &&
				topbar.inert,
			"CSS fullscreen must enforce dark palette, isolate background with inert, and move focus into stage",
		);
		await key("Tab");
		check(
			stage.contains(document.activeElement),
			"Tab inside CSS fallback fullscreen must stay inside the fullscreen stage",
		);
		btn("字幕设置").click();
		await until(
			() => !!stage.querySelector(".video-subtitle-menu"),
			"Subtitle settings must open in fallback fullscreen",
		);
		check(
			stage.querySelectorAll(".video-menu-switch[data-tooltip]").length === 0 &&
				(stage
					.querySelector(".video-subtitle-menu")
					?.textContent?.includes("播放时 C") ??
					false),
			"Subtitle menu switches should show inline shortcut hints without clipped tooltips",
		);
		await until(
			() => getComputedStyle(btn("字幕设置")).color === "rgb(236, 236, 236)",
			"Fullscreen controls must use the neutral dark-theme foreground",
		);
		await key("Escape");
		await until(
			() =>
				stage.dataset.fullscreen === "true" &&
				document.activeElement === btn("字幕设置"),
			"Escape must return focus to the subtitle trigger before leaving fullscreen",
		);
		const repeatEscape = new KeyboardEvent("keydown", {
			key: "Escape",
			repeat: true,
			bubbles: true,
			cancelable: true,
		});
		window.dispatchEvent(repeatEscape);
		check(
			repeatEscape.defaultPrevented && stage.dataset.fullscreen === "true",
			"Holding Escape must not cascade-close fullscreen on repeated keydown",
		);
		await key("Escape");
		await until(
			() => !stage.dataset.fullscreen && !topbar.inert,
			"Second distinct Escape must leave fallback fullscreen and restore background interactivity",
		);
		check(
			document.activeElement === detailsLink,
			"Leaving CSS fallback fullscreen must restore prior focus outside the stage",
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

		return `video player ${window.innerWidth}px ${theme}: direct restore, menus and keyboard focus, mute recovery, subtitle layout, resizer, offset and audio switching, fallback fullscreen, unbound workspace and playback recovery verified`;
	} finally {
		window.removeEventListener("error", recordLayoutError);
		if (!preserveMounted) dispose();
	}
}
