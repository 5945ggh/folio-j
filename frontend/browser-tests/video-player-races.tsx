import type { components } from "../src/api/schema";
import { DICTIONARY_PREFERENCES_KEY } from "../src/dictionary/preferences";
import { VIDEO_LOCAL_PREFERENCES_KEY } from "../src/video/preferences";
import { type BrowserHarness, readGate } from "./harness";
import { settings } from "./workbench";

type Schema = components["schemas"];
type SceneOptions = {
	h: BrowserHarness;
	scene: string;
	respond: (request: Request) => Promise<Response>;
	mount: (entry: string, onRender?: () => void) => Promise<() => void>;
	stream: (track: number) => string;
};

const materialPath = "/api/materials/video-1";
const videoPath = "/api/videos/video-1";
const playerPath = `${videoPath}/player`;
const planPath = `${videoPath}/playback-plan`;
const positionPath = `${videoPath}/playback-position`;
const preferencesPath = `${videoPath}/binding/preferences`;
const jobsPath = `${videoPath}/playback-jobs/`;

function settingsResponse(path: string) {
	if (path === "/api/settings") return Response.json(settings);
	if (path === "/api/settings/segment-context")
		return Response.json({
			enabled: true,
			before_sentences: 3,
			after_sentences: 3,
			before_characters: 200,
			after_characters: 200,
			revision: 0,
		} satisfies Schema["SegmentContextSettingsResponse"]);
	return undefined;
}

function pathname(request: Request) {
	return new URL(request.url).pathname;
}

function afterPaint() {
	return new Promise<void>((resolve) =>
		requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
	);
}

function requireElement<T extends Element>(
	root: ParentNode,
	selector: string,
): T {
	const result = root.querySelector<T>(selector);
	if (!result) throw new Error(`Missing ${selector}`);
	return result;
}

function playerControls({ container, until }: BrowserHarness) {
	const media = () =>
		container.querySelector<HTMLVideoElement>("video.video-element");
	const findButton = (label: string) =>
		[...container.querySelectorAll("button")].find(
			(element) =>
				(element.getAttribute("aria-label") ?? element.textContent?.trim()) ===
				label,
		);
	return {
		media,
		findButton,
		async loaded(track = 1) {
			await until(() => {
				const video = media();
				return (
					!!video &&
					video.getClientRects().length > 0 &&
					!video.closest("[inert]") &&
					video.readyState >= 1 &&
					video.src.endsWith(`track=${track}`)
				);
			}, `Video track ${track} must load metadata`);
			return requireElement<HTMLVideoElement>(container, "video.video-element");
		},
		button(label: string) {
			const button = findButton(label);
			if (!button) throw new Error(`Missing button: ${label}`);
			return button;
		},
		async settings() {
			requireElement<HTMLAnchorElement>(
				container,
				'a[aria-label="全局设置"]',
			).click();
			await until(
				() => !!container.querySelector("#settings-reading-return"),
				"Settings must expose a video return link",
			);
		},
		returnToVideo() {
			requireElement<HTMLAnchorElement>(
				container,
				"#settings-reading-return",
			).click();
		},
	};
}

async function persistence({ h, respond, mount }: SceneOptions) {
	const { container, until } = h;
	const check: BrowserHarness["check"] = h.check;
	const {
		loaded,
		media,
		button,
		settings: openSettings,
		returnToVideo,
	} = playerControls(h);
	const positions: Schema["VideoPlaybackPositionUpdate"][] = [];
	const preferences: Schema["VideoBindingPreferencesUpdate"][] = [];
	const positionGate = readGate();
	const disposeGate = readGate();
	const offsetGates = [readGate(), readGate()];
	let saved: Schema["VideoPlaybackPosition"] | undefined;
	let reads = 0;
	let plans = 0;
	let settled = 0;
	let playerUnavailable = false;
	let failNextPreferences = false;
	let saveGate: ReturnType<typeof readGate> | null = null;
	localStorage.setItem(
		VIDEO_LOCAL_PREFERENCES_KEY,
		JSON.stringify({ muted: true }),
	);
	h.mock(async (request) => {
		const path = pathname(request);
		if (path === materialPath) reads++;
		if (path === planPath) plans++;
		if (path === playerPath) {
			if (playerUnavailable)
				return Response.json(
					{ detail: "视频播放器数据不可用" },
					{ status: 404 },
				);
			const response: Schema["VideoPlayerResponse"] = await (
				await respond(request)
			).json();
			saved ??= response.playback_position;
			return Response.json({ ...response, playback_position: saved });
		}
		if (path === positionPath) {
			const body: Schema["VideoPlaybackPositionUpdate"] = await request.json();
			positions.push(body);
			check(saved, "Read player position before attempting CAS");
			if (positions.length === 1)
				saved = { ...saved, revision: 5, position_ms: 3300 };
			if (body.expected_revision !== saved.revision)
				return Response.json({ detail: "播放进度版本冲突" }, { status: 409 });
			if (saveGate) await saveGate.promise;
			saved = {
				position_ms: body.position_ms,
				playback_rate: body.playback_rate,
				display_prefs: body.display_prefs,
				revision: saved.revision + 1,
				updated_at: null,
			};
			settled++;
			return Response.json(saved);
		}
		if (path === preferencesPath) {
			preferences.push(await request.clone().json());
			if (failNextPreferences) {
				failNextPreferences = false;
				return Response.json(
					{ detail: "音轨偏好暂时无法保存" },
					{ status: 500 },
				);
			}
			await offsetGates[preferences.length - 1]?.promise;
		}
		return settingsResponse(path) ?? respond(request);
	});
	const dispose = await mount("/materials/video-1");
	try {
		const initial = await loaded();
		await until(
			() => Math.abs(initial.currentTime - 1.7) < 0.2,
			"Saved playback time must be restored before seeking",
		);
		await initial.play();
		initial.currentTime = 2.2;
		await until(
			() => container.textContent?.includes("播放进度版本冲突") === true,
			"Actual 409 must be shown",
		);
		check(
			positions[0]?.expected_revision === 1,
			"The first seek must submit the original revision",
		);
		await until(
			() =>
				Math.abs(initial.currentTime - 3.3) < 0.01 &&
				!initial.seeking &&
				initial.paused,
			"The conflict must restore the authoritative media position and pause playback",
		);
		await afterPaint();
		check(positions.length === 1, "Restoration must not save another position");
		saveGate = positionGate;
		initial.currentTime = 2.7;
		await until(
			() =>
				positions.some(
					(item) =>
						item.expected_revision === 5 &&
						Math.abs(item.position_ms - 2700) < 100,
				),
			"Explicit seek after conflict must use the authoritative revision",
		);
		await openSettings();
		const readsBefore = reads;
		const plansBeforeReturn = plans;
		returnToVideo();
		await afterPaint();
		check(
			reads === readsBefore && settled === 0,
			"Return must wait for the in-flight position save before reading material again",
		);
		saveGate = null;
		positionGate.release();
		await until(
			() => reads > readsBefore && settled > 0,
			"Return must proceed after the exact in-flight save settles",
		);
		await until(
			() => plans === plansBeforeReturn + 1 && !!media() && media() !== initial,
			"The fresh return plan must replace the old media before sampling its load count",
		);
		const resumed = await loaded();
		await until(
			() => Math.abs(resumed.currentTime - 2.7) < 0.2,
			"Return after drain must keep the final saved position",
		);
		const src = resumed.src;
		const previousPlans = plans;
		let loads = 0;
		resumed.addEventListener("loadstart", () => loads++);
		button("字幕设置").click();
		await until(
			() => !!container.querySelector(".video-subtitle-menu"),
			"Open subtitle settings",
		);
		button("+100").click();
		await until(
			() =>
				preferences.length > 0 &&
				container.querySelector(".video-offset-badge")?.textContent === "+0.1s",
			"First offset edit must start its CAS request",
		);
		button("+100").click();
		await until(
			() =>
				container.querySelector(".video-offset-badge")?.textContent === "+0.2s",
			"Queue the newest offset while the first is saving",
		);
		offsetGates[0]?.release();
		await until(
			() => preferences.at(1)?.sync_offset_ms === 200,
			"The newer offset must save after the first receipt",
		);
		await afterPaint();
		check(
			container.querySelector(".video-offset-badge")?.textContent === "+0.2s",
			"The first receipt must not roll back the newer optimistic offset",
		);
		button("字幕设置").click();
		button("更多播放选项").click();
		await until(
			() => !!container.querySelector(".video-more-menu"),
			"Open audio choices while the offset is saving",
		);
		button("コメンタリー · aac · 2ch").click();
		await afterPaint();
		check(
			preferences.length === 2 &&
				plans === previousPlans &&
				resumed.src === src &&
				loads === 0,
			`Offset-only save must not load or plan, and track must wait for CAS (writes=${preferences.length}, plans=${plans}/${previousPlans}, loads=${loads})`,
		);
		offsetGates[1]?.release();
		const switched = await loaded(2);
		await until(
			() => Math.abs(switched.currentTime - 2.7) < 0.2,
			"Audio change must preserve the drained position",
		);
		check(
			preferences.at(3) === undefined &&
				preferences[1]?.expected_binding_revision === 2 &&
				preferences[2]?.expected_binding_revision === 3 &&
				preferences[2]?.sync_offset_ms === 200 &&
				preferences[2]?.preferred_audio_stream === 2 &&
				plans === previousPlans + 1 &&
				container.querySelector(".video-offset-badge")?.textContent === "+0.2s",
			"The pending track must preserve the newest subtitle offset and replan exactly once",
		);

		failNextPreferences = true;
		await switched.play();
		button("更多播放选项").click();
		await until(
			() => !!container.querySelector(".video-more-menu"),
			"Open audio choices for a retry",
		);
		button("日本語音声 · aac · 2ch").click();
		await until(
			() => container.textContent?.includes("音轨偏好暂时无法保存") === true,
			"The failed track save must be reported",
		);
		check(
			!switched.paused && plans === previousPlans + 1,
			"A failed track save must keep the current stream playing",
		);
		button("字幕设置").click();
		await until(
			() => !!container.querySelector(".video-subtitle-menu"),
			"Open offset controls to retry the queued save",
		);
		button("+100").click();
		const newMedia = await loaded();
		await until(
			() => !newMedia.paused,
			"A successful retry must resume the new track",
		);
		check(
			preferences[4]?.preferred_audio_stream === 1 &&
				preferences[4]?.sync_offset_ms === 300 &&
				plans === previousPlans + 2,
			"A later offset save must also replan the recovered audio track",
		);
		newMedia.pause();
		await afterPaint();
		await until(
			() =>
				saved?.position_ms !== undefined &&
				Math.abs(saved.position_ms - newMedia.currentTime * 1000) < 2,
			"Finish the resumed track's pause save before testing unmount",
		);

		saveGate = disposeGate;
		newMedia.currentTime = 2.3;
		await until(
			() => positions.some((item) => item.position_ms === 2300),
			"Start the write that will stay in flight on unmount",
		);
		const seek = new Promise<void>((resolve) =>
			newMedia.addEventListener("seeked", () => resolve(), { once: true }),
		);
		newMedia.currentTime = 3.5;
		await seek;
		await afterPaint();
		requireElement<HTMLAnchorElement>(container, ".video-topbar-back").click();
		await until(
			() =>
				!container.querySelector(".video-player-root") &&
				!!container.querySelector(".video-card-link"),
			"Switch to the catalogue and unmount the video entirely",
		);
		check(
			!positions.some((item) => item.position_ms === 3500),
			"The newer write must remain queued behind the in-flight revision",
		);
		saveGate = null;
		disposeGate.release();
		await until(
			() => saved?.position_ms === 3500,
			"Unmount must drain the last explicitly accepted seek after the in-flight write",
		);
		playerUnavailable = true;
		requireElement<HTMLAnchorElement>(
			container,
			'.video-card-link[href="/materials/video-1"]',
		).click();
		await until(
			() => container.textContent?.includes("视频播放器数据不可用") === true,
			"A fresh player 404 must take priority over the existing query cache",
		);
		check(
			!container.querySelector(
				".video-sidebar, .video-subtitle-overlay, video.video-element",
			),
			"A failed fresh player read cannot restore cached subtitles or media",
		);
		return "video persistence: 409 position recovery, settings and unmount drain, ordered offset/audio CAS, audio retry via offset and playback resumption, and cache rejection after a fresh player 404";
	} finally {
		positionGate.release();
		disposeGate.release();
		for (const gate of offsetGates) gate.release();
		dispose();
	}
}

async function retention({ h, respond, mount }: SceneOptions) {
	const { container, until } = h;
	const check: BrowserHarness["check"] = h.check;
	const {
		loaded,
		button,
		findButton,
		settings: openSettings,
		returnToVideo,
	} = playerControls(h);
	const patch = readGate();
	const immediateReturnPatch = readGate();
	const material = readGate();
	let patchesStarted = 0;
	let patchesSettled = 0;
	let blockMaterial = false;
	let materialStarted = false;
	let materialReads = 0;
	let plans = 0;
	let playerReads = 0;
	let captureMetadata = false;
	const sampledPositions: number[] = [];
	const pendingMetadata: { video: HTMLVideoElement | null } = { video: null };
	const stopMetadata = (event: Event) => {
		if (!captureMetadata || !(event.target instanceof HTMLVideoElement)) return;
		if (!event.target.src.endsWith("track=2")) return;
		pendingMetadata.video = event.target;
		captureMetadata = false;
		event.stopImmediatePropagation();
	};
	document.addEventListener("loadedmetadata", stopMetadata, true);
	localStorage.setItem(
		VIDEO_LOCAL_PREFERENCES_KEY,
		JSON.stringify({ muted: true }),
	);
	h.mock(async (request) => {
		const path = pathname(request);
		if (path === planPath) plans++;
		if (path === playerPath) playerReads++;
		if (path === positionPath) {
			const position: Schema["VideoPlaybackPositionUpdate"] = await request
				.clone()
				.json();
			sampledPositions.push(position.position_ms);
		}
		if (path === materialPath) {
			materialReads++;
			if (blockMaterial) {
				materialStarted = true;
				await material.promise;
				return Response.json({ detail: "素材不存在" }, { status: 404 });
			}
		}
		if (path === preferencesPath) {
			const gate = [patch, immediateReturnPatch][patchesStarted++];
			if (gate) await gate.promise;
			const response = await respond(request);
			patchesSettled++;
			return response;
		}
		return settingsResponse(path) ?? respond(request);
	});
	const dispose = await mount("/materials/video-1");
	const switchTrack = async (label: string) => {
		button("更多播放选项").click();
		await until(() => {
			const option = findButton(label);
			return Boolean(
				option?.getClientRects().length && !option.closest("[inert]"),
			);
		}, `Show the selectable audio track ${label}`);
		button(label).click();
	};
	const originalTrack = "日本語音声 · aac · 2ch";
	const alternateTrack = "コメンタリー · aac · 2ch";
	try {
		const initial = await loaded();
		button("播放 (Space)").click();
		await until(
			() => !initial.paused,
			"Video must be playing before switching audio tracks",
		);
		await switchTrack(alternateTrack);
		await until(
			() => patchesStarted === 1,
			"Track PATCH must be in flight before leaving",
		);
		await openSettings();
		const plansBeforePatch = plans;
		patch.release();
		await until(
			() => patchesSettled === 1 && initial.paused,
			"Pausing must apply while the asynchronous track PATCH completes",
		);
		await afterPaint();
		check(
			plans === plansBeforePatch,
			"A track PATCH that completes in Settings cannot start playback planning in the paused session",
		);
		returnToVideo();
		const second = await loaded(2);
		check(
			second.paused,
			"Settings return cannot replay the old intent to start the track",
		);
		let hiddenPlayAttempts = 0;
		const playSecond = second.play.bind(second);
		second.play = () => {
			hiddenPlayAttempts++;
			return playSecond();
		};
		second.click();
		await openSettings();
		await new Promise((resolve) => setTimeout(resolve, 450));
		check(
			second.paused && hiddenPlayAttempts === 0,
			"Leaving for Settings cancels a pending frame click while the video is retained",
		);
		const plansBeforeClickReturn = plans;
		returnToVideo();
		await until(
			() => plans > plansBeforeClickReturn,
			"Returning after a cancelled click must request a new playback plan",
		);
		const returnedSecond = await loaded(2);
		check(returnedSecond.paused, "The cancelled click cannot replay on return");
		await switchTrack(originalTrack);
		await until(
			() => patchesStarted === 2,
			"Hold the original track PATCH through another settings round trip",
		);
		await openSettings();
		const readsBeforeDrain = materialReads;
		const plansBeforeDrain = plans;
		returnToVideo();
		await afterPaint();
		check(
			materialReads === readsBeforeDrain && plans === plansBeforeDrain,
			"A rapid return must wait for the outstanding binding revision before reading or planning playback",
		);
		immediateReturnPatch.release();
		const restoredOriginal = await loaded();
		check(
			restoredOriginal.paused,
			"The latest persisted audio selection must load after the return, still paused",
		);

		button("播放 (Space)").click();
		await until(
			() => !restoredOriginal.paused,
			"Video must play before checking delayed metadata",
		);
		captureMetadata = true;
		await switchTrack(alternateTrack);
		await until(
			() => pendingMetadata.video !== null,
			"A real loadedmetadata event for the new source must be delayed",
		);
		const pending = pendingMetadata.video;
		check(pending, "Expected delayed media event target");
		let playAttempts = 0;
		const play = pending.play.bind(pending);
		pending.play = () => {
			playAttempts++;
			return play();
		};
		await openSettings();
		pending.dispatchEvent(new Event("loadedmetadata"));
		await afterPaint();
		check(
			pending.paused &&
				playAttempts === 0 &&
				sampledPositions.every((position) => position > 0),
			"Late loadedmetadata cannot restart retained playback or sample the unrestored zero position",
		);

		blockMaterial = true;
		const plansBeforeReturn = plans;
		const playerReadsBeforeReturn = playerReads;
		returnToVideo();
		await until(
			() => materialStarted,
			"Returning must revalidate material visibility",
		);
		const sidebar = container.querySelector<HTMLElement>(".video-sidebar");
		check(
			(!sidebar || sidebar.getClientRects().length === 0) &&
				plans === plansBeforeReturn &&
				playerReads === playerReadsBeforeReturn,
			"Cached subtitles and playback must stay inaccessible while visibility is unknown",
		);
		material.release();
		await until(
			() =>
				!container.querySelector(".video-player-root") &&
				container.textContent?.includes("素材不存在") === true,
			"A material 404 must retire the retained video and show the error",
		);
		return "video retention: delayed track PATCH and media metadata cannot start hidden playback; return waits for material visibility";
	} finally {
		patch.release();
		immediateReturnPatch.release();
		material.release();
		document.removeEventListener("loadedmetadata", stopMetadata, true);
		dispose();
	}
}

function preparing(plan: Schema["PlaybackReady"], jobId: string) {
	return Response.json({
		status: "preparing",
		job_id: jobId,
		profile: "transcode_h264_aac",
		stage: "transcoding",
		progress: 0.42,
		audio_streams: plan.audio_streams,
		selected_audio_stream: plan.selected_audio_stream,
		binding_revision: plan.binding_revision,
	} satisfies Schema["PlaybackPreparing"]);
}

function jobResult(
	jobId: string,
	status: Schema["PlaybackJobResponse"]["status"],
	progress: number,
	streamUrl: string | null = null,
) {
	return Response.json({
		job_id: jobId,
		status,
		profile: "transcode_h264_aac",
		stage: status === "preparing" ? "transcoding" : null,
		progress,
		stream_url: streamUrl,
		error: null,
	} satisfies Schema["PlaybackJobResponse"]);
}

async function forcePlan({ h, mount, respond, stream }: SceneOptions) {
	const { container, until } = h;
	const check: BrowserHarness["check"] = h.check;
	const { loaded, button } = playerControls(h);
	let ready = false;
	let polled = false;
	const requests: Schema["PlaybackPlanRequest"][] = [];
	localStorage.setItem(
		VIDEO_LOCAL_PREFERENCES_KEY,
		JSON.stringify({ muted: true }),
	);
	h.mock(async (request) => {
		const path = pathname(request);
		if (path === planPath) {
			const body: Schema["PlaybackPlanRequest"] = await request.clone().json();
			requests.push(body);
			const plan: Schema["PlaybackReady"] = await (
				await respond(request)
			).json();
			if (!body.force_transcode) return Response.json(plan);
			if (!ready) return preparing(plan, "forced-job");
			return Response.json({
				...plan,
				mode: "cached_mp4",
				stream_url: stream(3),
				profile: "transcode_h264_aac",
			} satisfies Schema["PlaybackReady"]);
		}
		if (path === `${jobsPath}forced-job`) {
			polled = true;
			return ready
				? jobResult("forced-job", "ready", 1, stream(3))
				: jobResult("forced-job", "preparing", 0.68);
		}
		return respond(request);
	});
	const dispose = await mount("/materials/video-1");
	try {
		const original = await loaded();
		await until(
			() => Math.abs(original.currentTime - 1.7) < 0.2,
			"Wait for initial saved time",
		);
		button("更多播放选项").click();
		await until(
			() => !!container.querySelector(".video-more-menu"),
			"Open playback options",
		);
		button("使用兼容转码重新准备").click();
		await until(
			() =>
				polled &&
				container.querySelector(".video-prep-pct")?.textContent === "68%",
			"Forced transcode must keep fractional job progress and display a real percentage",
		);
		check(
			requests[1]?.force_transcode,
			"The compatibility action must request forced transcode",
		);
		ready = true;
		const cached = await loaded(3);
		await until(
			() => !cached.paused && cached.currentTime >= 1.6,
			"A completed compatible job must automatically start at the prior position",
		);
		check(
			requests.slice(1).every((body) => body.force_transcode),
			"Job readiness must not replan the original direct stream",
		);
		return "video forced playback: preparing progress, retained force intent, cached stream and automatic playback";
	} finally {
		dispose();
	}
}

async function cancelSuperseded({ h, mount, respond, stream }: SceneOptions) {
	const { container, until } = h;
	const check: BrowserHarness["check"] = h.check;
	const {
		loaded,
		button,
		settings: openSettings,
		returnToVideo,
	} = playerControls(h);
	const cancellation = readGate();
	const retainedPoll = { ...readGate(), signal: null as AbortSignal | null };
	let planCount = 0;
	let stalePollSettled = false;
	let cancelStarted = false;
	let cancelSettled = false;
	let completionWon = false;
	localStorage.setItem(
		VIDEO_LOCAL_PREFERENCES_KEY,
		JSON.stringify({ muted: true }),
	);
	h.mock(async (request) => {
		const path = pathname(request);
		if (path === planPath) {
			const plan: Schema["PlaybackReady"] = await (
				await respond(request)
			).json();
			planCount++;
			if (completionWon)
				return Response.json({ ...plan, stream_url: stream(3) });
			const jobId =
				["retained-job", "old-job", "current-job"][planCount - 1] ??
				"retry-job";
			return preparing(plan, jobId);
		}
		if (path === `${jobsPath}retained-job`) {
			check(request.method === "GET", "Leaving must not cancel the server job");
			retainedPoll.signal = request.signal;
			await retainedPoll.promise;
			stalePollSettled = true;
			return jobResult("retained-job", "ready", 1, stream(3));
		}
		if (path === `${jobsPath}old-job`) {
			if (request.method === "DELETE") {
				cancelStarted = true;
				await cancellation.promise;
				cancelSettled = true;
				return jobResult("old-job", "cancelled", 0.31);
			}
			return jobResult("old-job", "preparing", 0.31);
		}
		if (path === `${jobsPath}current-job`)
			return request.method === "DELETE"
				? Response.json({ detail: "取消任务暂不可用" }, { status: 503 })
				: jobResult("current-job", "preparing", 0.82);
		if (path === `${jobsPath}retry-job`) {
			if (request.method === "DELETE") {
				completionWon = true;
				return jobResult("retry-job", "ready", 1, stream(3));
			}
			return jobResult("retry-job", "preparing", 0.72);
		}
		return settingsResponse(path) ?? respond(request);
	});
	const dispose = await mount("/materials/video-1");
	try {
		await until(
			() => retainedPoll.signal !== null,
			"The first preparation must have a poll in flight before leaving",
		);
		await openSettings();
		check(
			retainedPoll.signal?.aborted,
			"Leaving must abort the old poll while keeping its server job",
		);
		returnToVideo();
		await until(
			() => container.querySelector(".video-prep-pct")?.textContent === "31%",
			"Returning must follow the new job before the old poll responds",
		);
		retainedPoll.release();
		await until(() => stalePollSettled, "The old poll must respond as ready");
		await afterPaint();
		const plansAfterOldPoll = planCount;
		check(
			plansAfterOldPoll === 2 &&
				container.querySelector(".video-prep-pct")?.textContent === "31%" &&
				!container.querySelector("video.video-element"),
			"A ready poll from a previous activation cannot replan, replace the new job, or resume playback",
		);
		button("取消准备").click();
		await until(() => cancelStarted, "Old job cancellation must be in flight");
		await openSettings();
		returnToVideo();
		await until(
			() => container.querySelector(".video-prep-pct")?.textContent === "82%",
			"Returning must follow the new job",
		);
		cancellation.release();
		await until(
			() => cancelSettled,
			"Superseded cancellation response must arrive",
		);
		await afterPaint();
		check(
			planCount === 3 &&
				container.querySelector(".video-prep-pct")?.textContent === "82%",
			"A superseded cancellation cannot replace the current job",
		);
		button("取消准备").click();
		await until(
			() =>
				container
					.querySelector(".video-stage-recovery")
					?.textContent?.includes("取消任务暂不可用") === true,
			"A failed cancellation must expose an error and leave preparation",
		);
		button("重试").click();
		await until(
			() => container.querySelector(".video-prep-pct")?.textContent === "72%",
			"Retry must start and follow a replacement job",
		);
		button("取消准备").click();
		const video = await loaded(3);
		check(
			completionWon && video.paused,
			"A job that wins the cancellation race must expose the ready stream without resuming playback",
		);
		return "video cancellation: stale cancel and ready poll results isolated, failure retry, and completed cancellation exposes a paused stream";
	} finally {
		cancellation.release();
		retainedPoll.release();
		dispose();
	}
}

export async function videoPlayerRaces(options: SceneOptions) {
	switch (options.scene) {
		case "persistence":
			return persistence(options);
		case "retention":
			return retention(options);
		case "force-plan":
			return forcePlan(options);
		case "cancel":
			return cancelSuperseded(options);
		case "gestures":
			return gestures(options);
		case "keyboard":
			return keyboard(options);
		case "subtitle-document":
			return subtitleDocument(options);
		case "loop":
			return loopEdges(options);
		default:
			throw new Error(`Unknown video scene ${options.scene}`);
	}
}

function characterPoint(element: HTMLElement, index: number) {
	const node = element.firstChild;
	if (!(node instanceof Text)) throw new Error("Missing subtitle text node");
	const range = document.createRange();
	range.setStart(node, index);
	range.setEnd(node, index + 1);
	const bounds = range.getBoundingClientRect();
	return {
		x: bounds.left + bounds.width / 2,
		y: bounds.top + bounds.height / 2,
	};
}

async function keyboard({ h, mount, respond }: SceneOptions) {
	const { loaded } = playerControls(h);
	const check: BrowserHarness["check"] = h.check;
	let withoutPrimary = false;
	h.mock(async (request) => {
		const response = await respond(request);
		if (withoutPrimary && pathname(request) === playerPath)
			return Response.json({ ...(await response.json()), primary_cues: [] });
		return response;
	});
	const press = (
		key: string,
		options: KeyboardEventInit = {},
		target: Element = document.body,
	) => {
		const event = new KeyboardEvent("keydown", {
			key,
			bubbles: true,
			cancelable: true,
			...options,
		});
		target.dispatchEvent(event);
		return event.defaultPrevented;
	};
	let commits = 0;
	let dispose = await mount("/materials/video-1", () => {
		commits++;
	});
	try {
		let video = await loaded();
		const at = (seconds: number) =>
			!video.seeking && Math.abs(video.currentTime - seconds) < 0.02;
		await h.until(() => at(1.7), "Restore cue 2 before keyboard checks");
		press("ArrowRight");
		await h.until(() => at(6.7), "Right seeks forward five seconds");
		press("ArrowLeft", { repeat: true });
		await h.until(() => at(1.7), "Left repeats five-second seeks");
		press("ArrowRight", { shiftKey: true });
		await h.until(() => at(3), "Shift+Right seeks to cue 3");
		press("ArrowLeft", { shiftKey: true });
		await h.until(() => at(1.5), "Shift+Left seeks to cue 2");
		press("m");
		await h.until(() => video.muted, "M mutes");
		press("m", { repeat: true });
		await afterPaint();
		check(video.muted, "Holding M must not unmute");
		press("ArrowDown");
		await h.until(
			() => !video.muted && video.volume === 0.95,
			"Down unmutes and lowers volume by 5%",
		);
		check(
			JSON.parse(localStorage.getItem(VIDEO_LOCAL_PREFERENCES_KEY) ?? "{}")
				.volume === 0.95,
			"Volume change is persisted",
		);
		press("ArrowUp", { repeat: true });
		await h.until(() => video.volume === 1, "Up repeats volume steps");
		const progress = requireElement<HTMLElement>(
			h.container,
			".video-progress-track",
		);
		for (const modifier of ["ctrlKey", "altKey", "metaKey"])
			check(
				!press("ArrowRight", { [modifier]: true }, progress),
				"Modified slider arrows retain native behavior",
			);
		check(
			!press("ArrowDown", {}, progress) && at(1.5),
			"The focused progress slider does not change volume or seek on modified keys",
		);
		progress.focus();
		const moreButton = requireElement<HTMLButtonElement>(
			h.container,
			'button[aria-label="更多播放选项"]',
		);
		const pointer = (
			window as Window & {
				browserPointer?: (events: object[]) => Promise<void>;
			}
		).browserPointer;
		check(pointer, "Native pointer hover is required");
		const moreRect = moreButton.getBoundingClientRect();
		await pointer([
			{
				type: "mouseMoved",
				x: moreRect.left + moreRect.width / 2,
				y: moreRect.top + moreRect.height / 2,
			},
		]);
		await h.until(
			() => !!h.container.querySelector(".video-more-menu"),
			"Hover opens more-options menu without moving slider focus",
		);
		check(
			document.activeElement === progress &&
				!press("ArrowRight", {}, progress) &&
				at(1.5),
			"Progress slider arrows must not seek while an overlay menu is open",
		);
		await pointer([{ type: "mouseMoved", x: 10, y: 10 }]);
		press("Escape");
		await h.until(
			() => !h.container.querySelector(".video-more-menu"),
			"Escape closes hovered menu before playback tick checks",
		);
		const fill = requireElement<HTMLElement>(progress, ".video-progress-fill");
		video.muted = true;
		await video.play();
		await h.until(
			() =>
				video.currentTime > 2.05 &&
				Number(progress.getAttribute("aria-valuenow")) >= 2000,
			"Exact media clock crosses the second boundary",
		);
		const initialFill = fill.style.width;
		const beforeTicks = commits;
		for (let tick = 0; tick < 4; tick++) {
			video.dispatchEvent(new Event("timeupdate"));
			await new Promise(requestAnimationFrame);
		}
		check(
			commits === beforeTicks && fill.style.width !== initialFill,
			"Within one cue and displayed second, progress advances without a React commit for the player or its list",
		);
		video.pause();
		await h.until(
			() =>
				Math.abs(
					Number(progress.getAttribute("aria-valuenow")) -
						video.currentTime * 1000,
				) < 2,
			"Pausing publishes the exact media position",
		);
		dispose();
		withoutPrimary = true;
		dispose = await mount("/materials/video-1");
		video = await loaded();
		await h.until(
			() =>
				!video.seeking &&
				video.currentTime >= 1.5 &&
				!!h.container.querySelector(".video-sidebar-empty"),
			"Ready without primary subtitles",
		);
		const initial = video.currentTime;
		press("ArrowRight");
		await h.until(() => at(initial + 5), "Seek works without primary cues");
		press("ArrowLeft", { shiftKey: true });
		press("ArrowRight", { shiftKey: true });
		await afterPaint();
		check(at(initial + 5), "Cue navigation without primary cues is a no-op");
		return "video keyboard: time and cue navigation, repeat, persisted volume, native control isolation, empty track";
	} finally {
		dispose();
	}
}

async function gestures({ h, mount, respond }: SceneOptions) {
	const { container, until } = h;
	const check: BrowserHarness["check"] = h.check;
	const { loaded, button } = playerControls(h);
	const { browserPointer: pointer, browserKey: key } = window as Window & {
		browserPointer?: (events: object[]) => Promise<void>;
		browserKey?: (key: string, type?: "keyDown" | "keyUp") => Promise<void>;
	};
	check(
		pointer && key,
		"Gesture regression requires native Chrome pointer and key dispatch",
	);
	const clickAt = (
		point: { x: number; y: number },
		modifiers = 0,
		clickCount = 1,
	) =>
		pointer([
			{
				type: "mousePressed",
				...point,
				modifiers,
				button: "left",
				clickCount,
			},
			{
				type: "mouseReleased",
				...point,
				modifiers,
				button: "left",
				clickCount,
			},
		]);
	const lookups: Schema["DictionaryLookupRequest"][] = [];
	localStorage.setItem(
		DICTIONARY_PREFERENCES_KEY,
		JSON.stringify({ mode: "hover" }),
	);
	h.mock(async (request) => {
		if (pathname(request) === "/api/dictionary/lookup")
			lookups.push(await request.clone().json());
		return respond(request);
	});
	const dispose = await mount("/materials/video-1");
	const overlay = (cue: string) =>
		container.querySelector<HTMLElement>(
			`.video-subtitle-overlay [data-video-cue-text="${cue}"]`,
		);
	try {
		const video = await loaded();
		await until(
			() => overlay("cue-2") !== null,
			"Restore the dictionary cue in the overlay",
		);
		button("收起字幕侧栏").click();
		await until(
			() => !container.querySelector(".video-sidebar"),
			"Collapse the subtitle sidebar",
		);
		const original = overlay("cue-2");
		check(original, "Collapsing the sidebar must retain the subtitle surface");
		const hit = characterPoint(original, 0);
		check(
			document
				.elementFromPoint(hit.x, hit.y)
				?.closest('[data-video-cue-text="cue-2"]'),
			"A real pointer must be able to hit the overlay cue",
		);
		await clickAt(hit);
		await afterPaint();
		check(
			lookups.length === 0,
			"Unmodified clicks must not trigger Shift-click lookup",
		);
		await clickAt(hit, 8);
		await until(
			() => lookups.length === 1 && !!container.querySelector(".dict-card"),
			"Shift-click lookup must work with the sidebar collapsed",
		);
		check(
			lookups[0]?.tokens?.length,
			"Overlay lookup must preserve Sudachi tokens",
		);
		await key("Escape");
		await until(
			() => !container.querySelector(".dict-card"),
			"Escape closes the word card first",
		);
		check(
			!container.querySelector(".video-sidebar"),
			"Closing the word card must leave the sidebar collapsed",
		);

		const selection = document.getSelection();
		const text = original.firstChild;
		check(
			selection && text instanceof Text,
			"Subtitle must allow native selection",
		);
		const range = document.createRange();
		range.setStart(text, 0);
		range.setEnd(text, 3);
		selection.removeAllRanges();
		selection.addRange(range);
		await until(
			() => !!container.querySelector(".video-selection-toolbar"),
			"Selected subtitle must present a lookup action",
		);
		const selectedTime = video.currentTime;
		for (const [keyName, code] of [
			[" ", "Space"],
			["ArrowRight", "ArrowRight"],
			["c", "KeyC"],
			["l", "KeyL"],
		])
			document.body.dispatchEvent(
				new KeyboardEvent("keydown", { key: keyName, code, bubbles: true }),
			);
		await afterPaint();
		check(
			video.paused &&
				Math.abs(video.currentTime - selectedTime) < 0.05 &&
				overlay("cue-2") &&
				button("单句循环 (L)").getAttribute("aria-pressed") === "false",
			"Selection must block playback, seek, display and loop shortcuts",
		);
		button("查选中文字").click();
		await until(
			() =>
				lookups.some(
					(lookup) =>
						lookup.selection_start === 0 && lookup.selection_end === 3,
				),
			"Selected Japanese text must have explicit lookup bounds",
		);
		await until(
			() => !!container.querySelector(".dict-card"),
			"Selected text must open a card with the sidebar collapsed",
		);
		await key("Escape");
		selection.removeAllRanges();
		button("展开字幕侧栏").click();
		await until(
			() => !!container.querySelector(".video-sidebar"),
			"Reopen the sidebar for ordinary hover",
		);
		await pointer([{ type: "mouseMoved", x: 3, y: 3 }]);
		await key("Shift", "keyDown");
		const beforeHover = lookups.length;
		const hoverTarget = overlay("cue-2");
		check(hoverTarget, "Find cue 2 for the native hover positive control");
		const point = characterPoint(hoverTarget, 5);
		await pointer([{ type: "mouseMoved", ...point, modifiers: 8 }]);
		await until(
			() =>
				lookups.length === beforeHover + 1 &&
				!!container.querySelector(".dict-card"),
			"A real Shift-held pointer movement must produce a positive hover lookup",
		);
		video.currentTime = 3.3;
		await until(
			() => overlay("cue-3") !== null,
			"Advance cue beneath the stationary real pointer",
		);
		document.body.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "Shift",
				shiftKey: true,
				repeat: true,
				bubbles: true,
			}),
		);
		await new Promise((resolve) => setTimeout(resolve, 300));
		check(
			lookups.length === beforeHover + 1,
			"Changing cue under a stationary Shift-held pointer must not issue another lookup",
		);
		await key("Shift", "keyUp");
		await key("Escape");
		selection.removeAllRanges();
		await until(
			() => !container.querySelector(".dict-card"),
			"Clear the lookup before testing fullscreen controls",
		);
		button("即时查词").click();
		await until(
			() => !!container.querySelector(".dict-config"),
			"Open dictionary settings before fullscreen",
		);
		button("关闭查词设置").click();
		await until(
			() => !container.querySelector(".dict-config"),
			"Close dictionary settings before fullscreen",
		);
		button("静音 (M)").click();
		video.currentTime = 0.5;
		const framePoint = () => {
			const bounds = video.getBoundingClientRect();
			return {
				x: bounds.left + bounds.width / 2,
				y: bounds.top + bounds.height / 3,
			};
		};
		await clickAt(framePoint());
		await until(
			() => !video.paused,
			"A single frame click plays after click disambiguation",
		);
		await clickAt(framePoint(), 0, 2);
		await until(
			() => video.paused,
			"A second click reported as a double-click after the window still pauses as a single",
		);
		check(
			Boolean(
				!document.fullscreenElement &&
					!video
						.closest(".video-stage-column")
						?.hasAttribute("data-fullscreen"),
			),
			"A double-click reported after the window must not enter fullscreen",
		);
		const playPauseEvents: string[] = [];
		const recordPlay = () => playPauseEvents.push("play");
		const recordPause = () => playPauseEvents.push("pause");
		video.addEventListener("play", recordPlay);
		video.addEventListener("pause", recordPause);
		await clickAt(framePoint());
		await new Promise((resolve) => setTimeout(resolve, 300));
		await clickAt(framePoint(), 0, 2);
		await until(
			() =>
				document.fullscreenElement?.getAttribute("data-fullscreen") === "true",
			"A double-click on the frame enters native container fullscreen",
		);
		await new Promise((resolve) => setTimeout(resolve, 450));
		const fullscreen = document.fullscreenElement;
		check(fullscreen, "Fullscreen host must exist");
		check(
			video.paused && playPauseEvents.length === 0,
			"Double-click from paused preserves paused state without spurious play/pause events",
		);
		button("播放 (Space)").click();
		await until(
			() => !video.paused && playPauseEvents.includes("play"),
			"Start playback inside fullscreen",
		);
		playPauseEvents.length = 0;
		await clickAt(framePoint());
		await new Promise((resolve) => setTimeout(resolve, 300));
		await clickAt(framePoint(), 0, 2);
		await until(
			() => !document.fullscreenElement,
			"Double-click exits fullscreen while playing",
		);
		await new Promise((resolve) => setTimeout(resolve, 450));
		check(
			!video.paused && playPauseEvents.length === 0,
			`Double-click from playing exits fullscreen without spurious pause/play events (paused=${video.paused}, events=${playPauseEvents.join(",")})`,
		);
		video.removeEventListener("play", recordPlay);
		video.removeEventListener("pause", recordPause);
		button("暂停 (Space)").click();
		await until(
			() => video.paused,
			"Pause before re-entering fullscreen via button",
		);
		const fullscreenButton = button("全屏 (F)").getBoundingClientRect();
		await clickAt({
			x: fullscreenButton.left + fullscreenButton.width / 2,
			y: fullscreenButton.top + fullscreenButton.height / 2,
		});
		await until(
			() => document.fullscreenElement === fullscreen,
			"Fullscreen button reenters the same container",
		);
		button("播放 (Space)").click();
		await until(
			() => !video.paused && fullscreen.getAttribute("data-idle") === "true",
			"Closed dictionary settings must let fullscreen controls fade during active playback",
		);
		await pointer([{ type: "mouseMoved", x: 30, y: 70 }]);
		await until(
			() => !fullscreen.hasAttribute("data-idle"),
			"Pointer movement must reveal fullscreen controls",
		);
		video.currentTime = 0.5;
		button("字幕设置").click();
		await until(
			() => !!fullscreen.querySelector(".video-subtitle-menu"),
			"Open the fullscreen subtitle menu",
		);
		await new Promise((resolve) => setTimeout(resolve, 2700));
		check(
			!video.paused && !fullscreen.hasAttribute("data-idle"),
			"An open fullscreen menu must keep playing controls visible after the idle delay",
		);
		button("字幕设置").click();
		button("暂停 (Space)").click();
		video.currentTime = 1.7;
		await until(
			() => video.paused && overlay("cue-2") !== null,
			"Pause on the fullscreen subtitle lookup cue",
		);
		const fullscreenCue = overlay("cue-2");
		check(
			fullscreenCue,
			"Fullscreen subtitle must remain readable while paused",
		);
		await clickAt(characterPoint(fullscreenCue, 3), 8);
		await until(
			() => !!fullscreen.querySelector(".video-fullscreen-portal .dict-card"),
			"The word card must be rendered inside the native fullscreen host",
		);
		return "video dictionary: real Shift click and hover, selection shortcut isolation, stationary cue change, fullscreen cards and idle controls";
	} finally {
		await key("Shift", "keyUp");
		dispose();
	}
}

async function subtitleDocument({ h, mount, respond }: SceneOptions) {
	const { container, until } = h;
	const check: BrowserHarness["check"] = h.check;
	const writes: Schema["VideoPlaybackPositionUpdate"][] = [];
	let failPositionWrite = false;
	h.mock(async (request) => {
		const path = pathname(request);
		if (path === positionPath) {
			if (failPositionWrite) {
				return Response.json(
					{ detail: "保存偏好失败" },
					{ status: 500, statusText: "Internal Server Error" },
				);
			}
			writes.push(await request.clone().json());
		}
		if (path === playerPath) {
			const player: Schema["VideoPlayerResponse"] = await (
				await respond(request)
			).json();
			return Response.json({ ...player, binding: null });
		}
		if (path === planPath)
			return Response.json({
				status: "subtitle_only",
				reason: "unbound",
				message: "尚未绑定本机视频",
				file_exists: false,
				audio_streams: [],
				selected_audio_stream: null,
				binding_revision: null,
			} satisfies Schema["PlaybackSubtitleOnly"]);
		return respond(request);
	});
	let dispose = await mount("/materials/video-1");
	try {
		await until(
			() =>
				!!container.querySelector(
					".video-subtitle-document .video-doc-cue:last-child",
				),
			"Load full unbound subtitle document",
		);
		const last = requireElement<HTMLElement>(
			container,
			".video-subtitle-document .video-doc-cue:last-child",
		);
		check(
			last.getBoundingClientRect().bottom > innerHeight,
			"A meaningful fixture must place the last subtitle below the initial viewport",
		);
		for (const key of [
			{ key: " ", code: "Space" },
			{ key: "ArrowRight", shiftKey: true },
			{ key: "r" },
		]) {
			const event = new KeyboardEvent("keydown", {
				...key,
				bubbles: true,
				cancelable: true,
			});
			last.dispatchEvent(event);
			check(
				!event.defaultPrevented,
				"The pure subtitle workspace must preserve document keys",
			);
		}
		await afterPaint();
		check(
			writes.length === 0,
			"Document shortcuts must not save a playback position",
		);
		last.scrollIntoView({ block: "end" });
		await afterPaint();
		const bounds = last.getBoundingClientRect();
		check(
			bounds.top >= 0 && bounds.bottom <= innerHeight + 1,
			"Scrolling the unbound workspace must reveal the complete last subtitle",
		);
		check(
			document.documentElement.scrollWidth <= innerWidth + 1 &&
				!container.querySelector(".video-frame-box"),
			"The narrow unbound document must fit without a player frame or horizontal overflow",
		);
		const toggle = () =>
			requireElement<HTMLInputElement>(
				container,
				".video-document-switch input",
			);
		toggle().click();
		await until(
			() =>
				writes.at(-1)?.display_prefs.show_secondary === false &&
				!container.querySelector(".video-doc-secondary"),
			"Hiding translations persists the shared preference",
		);
		dispose();
		dispose = await mount("/materials/video-1");
		await until(
			() =>
				!!container.querySelector(
					'.video-document-switch[data-tooltip="显示副字幕"]',
				) && !toggle().checked,
			"An unbound document restores the hidden translation preference",
		);
		toggle().click();
		await until(
			() =>
				!!container.querySelector(".video-doc-secondary") &&
				writes.at(-1)?.display_prefs.show_secondary === true,
			"Translations can be re-enabled without rebinding",
		);
		check(
			writes.every((write) => write.position_ms === 1700),
			"Translation toggles do not move the saved position",
		);
		failPositionWrite = true;
		toggle().click();
		await until(
			() => !!container.querySelector(".video-inline-status"),
			"Unbound subtitle workspace must surface preference persistence errors",
		);
		return "video subtitle document: native document keys, readable last cue and persisted translation switch at 390px";
	} finally {
		dispose();
	}
}

async function loopEdges({ h, mount, respond }: SceneOptions) {
	const { container, until } = h;
	const check: BrowserHarness["check"] = h.check;
	const { loaded, button } = playerControls(h);
	localStorage.setItem(
		VIDEO_LOCAL_PREFERENCES_KEY,
		JSON.stringify({ muted: true }),
	);
	const positions: number[] = [];
	h.mock(async (request) => {
		if (pathname(request) === positionPath)
			positions.push((await request.clone().json()).position_ms);
		if (pathname(request) === playerPath) {
			const player: Schema["VideoPlayerResponse"] = await (
				await respond(request)
			).json();
			return Response.json({
				...player,
				primary_cues: [
					{
						cue_id: "middle",
						start_ms: 3200,
						end_ms: 4500,
						text: "途中の場面。",
					},
					{
						cue_id: "last-frame",
						start_ms: 7600,
						end_ms: 8000,
						text: "最後の場面。",
					},
					{
						cue_id: "past-end",
						start_ms: 8500,
						end_ms: 9100,
						text: "映像の長さを超える字幕。",
					},
				],
			});
		}
		return respond(request);
	});
	const dispose = await mount("/materials/video-1");
	try {
		const video = await loaded();
		const preview = (id: string) =>
			requireElement<HTMLButtonElement>(
				container,
				`[data-cue-id="${id}"] .video-cue-preview`,
			);
		const middle = preview("middle"),
			tail = preview("last-frame");
		await until(() => !middle.disabled, "Media ready for preview");
		const start = video.currentTime;
		check(
			preview("past-end").disabled &&
				middle.dataset.tooltip?.includes("听原声"),
			"Preview is available only for a playable interval",
		);
		middle.click();
		await until(
			() => video.currentTime > 3.25 && !video.paused,
			"Preview starts playing from a paused position",
		);
		check(
			middle.dataset.tooltip?.includes("结束试听"),
			"Active button offers early return",
		);
		tail.click();
		await until(
			() =>
				video.paused &&
				Math.abs(video.currentTime - start) < 0.02 &&
				!tail.dataset.previewing,
			"Switching cues and reaching media end restores the first position",
		);
		await video.play();
		const playingStart = video.currentTime;
		middle.click();
		await until(
			() => video.currentTime > 3.25 && !video.paused,
			"Preview during playback",
		);
		middle.click();
		await until(
			() => !video.paused && Math.abs(video.currentTime - playingStart) < 0.2,
			"Early return resumes original playback",
		);
		tail.click();
		await until(
			() => !video.paused && !tail.dataset.previewing && video.currentTime < 3,
			"Media-end return resumes playback",
		);
		video.pause();
		check(
			positions.every((ms) => ms < 3000),
			"Temporary preview positions must never be persisted",
		);
		middle.click();
		const pointer = (
			window as Window & {
				browserPointer?: (events: object[]) => Promise<void>;
			}
		).browserPointer;
		check(pointer, "Native slider input");
		const bar = requireElement<HTMLElement>(
			container,
			'[aria-label="播放进度"]',
		).getBoundingClientRect();
		const y = bar.top + bar.height / 2,
			x = bar.left + bar.width * 0.75;
		await pointer([
			{
				type: "mousePressed",
				x: bar.left + bar.width / 2,
				y,
				button: "left",
				buttons: 1,
				clickCount: 1,
			},
			{ type: "mouseMoved", x, y, button: "left", buttons: 1 },
			{
				type: "mouseReleased",
				x,
				y,
				button: "left",
				buttons: 0,
				clickCount: 1,
			},
		]);
		await until(
			() =>
				!middle.dataset.previewing &&
				video.paused &&
				Math.abs(video.currentTime - 6) < 0.1,
			"Dragging the slider takes over at the new position",
		);
		middle.click();
		await until(
			() => !!middle.dataset.previewing,
			"Start preview before manual jump",
		);
		requireElement<HTMLButtonElement>(
			container,
			'[data-cue-id="last-frame"] .video-cue-time',
		).click();
		await until(
			() =>
				!middle.dataset.previewing && !video.paused && video.currentTime >= 7.5,
			"Timestamp takes over without returning",
		);
		video.pause();
		video.currentTime = 7.7;
		await until(
			() =>
				!!container.querySelector(
					'[data-cue-id="last-frame"][data-active="true"]',
				),
			"Select the cue ending at the media duration",
		);
		button("单句循环 (L)").click();
		await until(
			() => button("单句循环 (L)").getAttribute("aria-pressed") === "true",
			"A nonempty tail cue must become the loop target",
		);
		middle.click();
		await until(
			() => video.currentTime > 3.25 && video.currentTime < 4.5,
			"Preview temporarily suspends the tail loop",
		);
		await until(
			() =>
				!middle.dataset.previewing &&
				video.paused &&
				Math.abs(video.currentTime - 7.7) < 0.02,
			"Natural return retains paused position during loop",
		);
		if (video.paused) button("播放 (Space)").click();
		let nearEnd = false;
		await until(() => {
			if (video.currentTime > 7.77) nearEnd = true;
			return nearEnd && video.currentTime < 7.68 && !video.paused;
		}, "Loop must wrap across a media-end boundary while playing");
		video.pause();
		button("单句循环 (L)").click();
		await until(
			() => button("单句循环 (L)").getAttribute("aria-pressed") === "false",
			"Turn off the tail loop",
		);
		video.currentTime = 1;
		await until(
			() =>
				!container.querySelector(
					'[data-cue-id="last-frame"][data-active="true"]',
				),
			"Clear the current tail cue",
		);
		const past = requireElement<HTMLElement>(
			container,
			'[data-cue-id="past-end"] .video-cue-body',
		);
		past.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
		await until(
			() =>
				!!container.querySelector(
					'[data-cue-id="past-end"][data-interaction="true"]',
				),
			"Inspect the subtitle beyond the duration",
		);
		button("单句循环 (L)").click();
		await afterPaint();
		check(
			button("单句循环 (L)").getAttribute("aria-pressed") === "false" &&
				video.paused &&
				video.currentTime < 2,
			"A loop whose clipped window is empty must not arm, seek or play",
		);
		return "video loop: actual media-end wrap and clipped empty window rejection";
	} finally {
		dispose();
	}
}
