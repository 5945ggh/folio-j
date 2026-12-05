import type { components } from "../src/api/schema";
import { sha256 } from "../src/translation/state";
import { VIDEO_LOCAL_PREFERENCES_KEY } from "../src/video/preferences";
import { readVideoSelection } from "../src/video/study-selection";
import { builtins } from "./anki-builtins";
import { type BrowserHarness, readGate } from "./harness";
import { materialSegment } from "./segment-materials";
import { resolvedVideoOrigin } from "./video-origin-fixture";
import { settings } from "./workbench";

type Schema = components["schemas"];
type Cue = Schema["PrimaryPlayerCue"];

function element<T extends Element>(
	selector: string,
	root: ParentNode = document,
): T {
	const found = root.querySelector<T>(selector);
	if (!found) throw new Error(`Missing ${selector}`);
	return found;
}

function pointAt(element: Element, offset: number) {
	const text = element.firstChild;
	if (!(text instanceof Text)) throw new Error("Missing subtitle text");
	const range = document.createRange();
	const index = Math.min(offset, text.length - 1);
	range.setStart(text, index);
	range.setEnd(text, index + 1);
	const rect = range.getBoundingClientRect();
	return {
		x: offset === text.length ? rect.right - 0.25 : rect.left + 0.25,
		y: (rect.top + rect.bottom) / 2,
	};
}

export async function videoStudyRegression(
	h: BrowserHarness,
	scene: string,
	primary: Cue[],
	respond: (request: Request) => Promise<Response>,
	mount: () => Promise<() => void>,
) {
	const { until, inputValue, container } = h;
	const check: BrowserHarness["check"] = h.check;
	const {
		browserPointer: pointer,
		browserKey: key,
		browserResize: resize,
	} = window as Window & {
		browserPointer?: (events: object[]) => Promise<void>;
		browserKey?: (key: string) => Promise<void>;
		browserResize?: (width: number, height: number) => Promise<void>;
	};
	check(pointer && key, "Native Chrome pointer and keyboard required");
	const fullscreen = scene === "native" || scene === "fallback";
	const gated = scene === "document";
	const defaults = readGate();
	const saving = readGate();
	const pendingPlan = scene === "sidebar" ? readGate() : null;
	let firstPlanRequested = false;
	if (!gated) {
		defaults.release();
		saving.release();
	}
	const requests: string[] = [];
	const originalTimeout = window.setTimeout;
	const receipts = new Map<string, Schema["SegmentResponse"]>();
	let segment: Schema["SegmentResponse"] | null = null;
	let selected = 0;
	let selectFails = true;
	let matches = 0;
	let pickerRequests = 0;
	let failBindingPreferences = false;
	let savedOffset: number | undefined;
	const selectedReferences: Schema["TimedTextProvenance"][] = [];
	let refreshedPlayer = false;
	const longText = "語".repeat(513);
	const longCue = {
		cue_id: "long",
		text: longText,
		text_sha256: await sha256(longText),
		start_ms: 9000,
		end_ms: 9500,
	};
	const button = (label: string) => {
		const found = [...container.querySelectorAll("button")].find(
			(item) =>
				(item.getAttribute("aria-label") ?? item.textContent?.trim()) === label,
		);
		if (!found || found.disabled)
			throw new Error(`Missing or disabled: ${label}`);
		return found;
	};
	const panel = () =>
		container.querySelector<HTMLElement>(".study-segment-panel");
	const translation = () =>
		element<HTMLTextAreaElement>(".study-translation-field textarea");
	const contextBefore = () =>
		element<HTMLTextAreaElement>(".study-context-side textarea");
	const cue = (surface: string, index: number) =>
		element<HTMLElement>(`${surface} [data-video-cue-text="cue-${index}"]`);
	const mouse = (
		type: string,
		point: { x: number; y: number },
		pressed: boolean,
	) => ({
		type,
		...point,
		button: "left",
		buttons: pressed ? 1 : 0,
		clickCount: type === "mouseMoved" ? 0 : 1,
	});
	const drag = async (
		from: HTMLElement,
		start: number,
		to: HTMLElement,
		end: number,
		hold?: () => Promise<void>,
	) => {
		const left = pointAt(from, start),
			right = pointAt(to, end);
		check(
			from.contains(document.elementFromPoint(left.x, left.y)),
			`Start not visible: ${from.outerHTML}`,
		);
		check(
			to.contains(document.elementFromPoint(right.x, right.y)),
			`End not visible: ${to.outerHTML}`,
		);
		await pointer([
			{ type: "mouseMoved", ...left },
			mouse("mousePressed", left, true),
		]);
		if (hold) await hold();
		await pointer([
			mouse("mouseMoved", right, true),
			mouse("mouseReleased", right, false),
		]);
		await until(
			() => !!container.querySelector(".video-selection-toolbar"),
			`Toolbar after pointer drag: ${document.getSelection()}`,
		);
		if (from !== to && from.closest('[data-video-surface="list"]')) {
			const scroller =
				from.closest(".video-sidebar-list") ?? document.scrollingElement;
			check(scroller, "Scrollable subtitle list");
			const tool = element<HTMLElement>(".video-selection-toolbar");
			const initial = scroller.scrollTop;
			const y = tool.offsetTop;
			scroller.scrollTop += 60;
			await until(
				() => Math.abs(tool.offsetTop - y + 60) < 2,
				"Toolbar follows selected rows",
			);
			scroller.scrollTop = scroller.scrollHeight;
			await until(
				() => getComputedStyle(tool).visibility === "hidden",
				"Offscreen selection hides toolbar",
			);
			scroller.scrollTop = initial;
			await until(
				() =>
					getComputedStyle(tool).visibility === "visible" &&
					tool.offsetTop === y,
				"Return to the same selected rows",
			);
		}
		if (hold || (gated && from !== to)) {
			const previous = navigator.clipboard.writeText;
			let copied = "";
			navigator.clipboard.writeText = async (text) => {
				copied = text;
			};
			try {
				const action = button("带前后文复制");
				const bounds = action.getBoundingClientRect();
				check(
					bounds.left >= 0 &&
						bounds.right <= innerWidth &&
						bounds.top >= 0 &&
						bounds.bottom <= innerHeight,
					"Copy action fits the viewport",
				);
				action.click();
				check(
					copied.startsWith("出处：《") &&
						copied.includes("前文：") &&
						copied.includes("后文：") &&
						copied.includes(
							gated
								? "原文：\n1文の台詞です\n日本語の勉強を始めましょう\n今日"
								: "原文：\n本語",
						),
					copied,
				);
				await until(
					() => !!container.querySelector(".reader-copy-feedback"),
					"Copy receipt",
				);
				button("关闭复制提示").click();
				if (gated) {
					navigator.clipboard.writeText = async () => {
						throw new Error("Denied");
					};
					action.click();
					await until(
						() => !!container.querySelector(".reader-copy-fallback"),
						"Manual copy",
					);
					button("全选").click();
					await new Promise((resolve) => requestAnimationFrame(resolve));
					const box = container.querySelector<HTMLTextAreaElement>(
						".reader-copy-fallback textarea",
					);
					check(
						box?.value === copied &&
							box.selectionEnd === copied.length &&
							box.selectionStart === 0,
						"Manual copy retains selected text",
					);
					button("关闭复制提示").click();
				}
			} finally {
				navigator.clipboard.writeText = previous;
			}
		}
		check(button("翻译"), "Translations and study share the selection toolbar");
		button("保存为学习片段").click();
		await until(() => !!panel(), "Open frozen study target");
	};
	if (scene === "sidebar")
		localStorage.setItem(
			VIDEO_LOCAL_PREFERENCES_KEY,
			JSON.stringify({ subtitle_placement: "below" }),
		);
	if (scene === "fallback")
		Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
			configurable: true,
			value: undefined,
		});
	h.mock(async (request) => {
		const path = new URL(request.url).pathname;
		if (path === "/api/anki/builtins") return Response.json(builtins);
		if (path === "/api/settings/anki/configurations") return Response.json([]);
		if (path === "/api/settings/anki/connection")
			return Response.json({
				url: "http://127.0.0.1:8765",
				has_api_key: false,
				revision: 1,
			});
		if (path === "/api/anki/catalog")
			return Response.json({ detail: "未连接 Anki" }, { status: 502 });
		if (gated && path === "/api/local-fs/pick" && request.method === "POST") {
			pickerRequests++;
			return Response.json({ status: "cancelled", path: null });
		}
		if (
			failBindingPreferences &&
			path === "/api/videos/video-1/binding/preferences" &&
			request.method === "PATCH"
		) {
			return Response.json({ detail: "字幕同步保存失败" }, { status: 503 });
		}
		if (
			scene === "sidebar" &&
			path.endsWith("/binding/preferences") &&
			request.method === "PATCH"
		) {
			const response = await respond(request);
			savedOffset = (await response.clone().json()).sync_offset_ms;
			return response;
		}
		if (pendingPlan && !firstPlanRequested && path.endsWith("/playback-plan")) {
			firstPlanRequested = true;
			const ready: Schema["PlaybackReady"] = await (
				await respond(request)
			).json();
			await pendingPlan.promise;
			return Response.json({
				status: "preparing",
				job_id: "job-1",
				profile: "transcode_h264_aac",
				stage: "transcoding",
				progress: 0.5,
				audio_streams: ready.audio_streams,
				selected_audio_stream: ready.selected_audio_stream,
				binding_revision: ready.binding_revision,
			} satisfies Schema["PlaybackPreparing"]);
		}
		if (pendingPlan && path.endsWith("/playback-jobs/job-1")) {
			const job: Schema["PlaybackJobResponse"] = await (
				await respond(request)
			).json();
			return Response.json({ ...job, status: "ready" });
		}
		if (gated && path === "/api/videos/video-1/player") {
			const data: Schema["VideoPlayerResponse"] = await (
				await respond(request)
			).json();
			data.primary_cues.push(longCue);
			if (refreshedPlayer) {
				data.title = "刷新后的标题";
				data.secondary_cues = data.secondary_cues.map((cue) => ({
					...cue,
					text: "迟到的副字幕",
				}));
			}
			return Response.json(data);
		}
		if (path === "/api/settings/segment-context") {
			await defaults.promise;
			return Response.json({
				enabled: true,
				before_sentences: 1,
				after_sentences: 2,
				before_characters: 11,
				after_characters: 32,
				revision: 1,
			});
		}
		if (path.endsWith("/material-provenance/matches")) {
			matches++;
			const ref = await request.json();
			return Response.json({
				segments:
					segment &&
					JSON.stringify(ref) === JSON.stringify(segment.material_provenance)
						? [segment]
						: [],
				truncated: false,
			});
		}
		if (path === "/api/sources/src-1/segments" && request.method === "POST") {
			const raw = await request.text();
			requests.push(raw);
			const body: Schema["SegmentCreate"] = JSON.parse(raw);
			const ref = body.material_provenance;
			check(
				body.request_id && ref?.kind === "timed_text_v1",
				"Video creation has an idempotency key and timed text reference",
			);
			let saved = receipts.get(body.request_id);
			if (!saved) {
				saved = {
					...materialSegment,
					id: "saved",
					source_id: "src-1",
					text: ref.ranges.map((range) => range.exact).join("\n"),
					translation: body.translation ?? "",
					context_before: body.context_before ?? "",
					context_after: body.context_after ?? "",
					material_provenance: ref,
				};
				receipts.set(body.request_id, saved);
			}
			segment = saved;
			await saving.promise;
			if (gated && requests.length === 1)
				return new Response(null, { status: 504 });
			return Response.json(saved);
		}
		if (path.endsWith("/material-provenance/select")) {
			selected++;
			selectedReferences.push(await request.json());
			return selectFails
				? Response.json(
						{ detail: { message: "原候选片段已失效" } },
						{ status: 409 },
					)
				: Response.json(segment);
		}
		if (path === "/api/segments/saved") return Response.json(segment);
		if (path === "/api/sources/src-1")
			return Response.json({
				id: "src-1",
				title: "动画合集",
				segment_count: 1,
			});
		if (
			path === "/api/segments/saved/analyses" ||
			path === "/api/segments/saved/translation-results"
		)
			return Response.json([]);
		if (
			path === "/api/segments/saved/material-provenance" &&
			segment?.material_provenance?.kind === "timed_text_v1"
		)
			return Response.json(
				resolvedVideoOrigin("saved", segment.material_provenance, [
					...primary,
					longCue,
				]),
			);
		if (path === "/api/settings") return Response.json(settings);
		return respond(request);
	});
	const dispose = await mount();
	try {
		const surface = gated
			? ".video-subtitle-document"
			: scene === "sidebar"
				? ".video-subtitle-below"
				: ".video-subtitle-overlay";
		await until(
			() =>
				!!container.querySelector(`${surface} [data-video-cue-text="cue-2"]`),
			"Ready subtitle target",
		);
		const video = container.querySelector<HTMLVideoElement>("video");
		const statusButton = element<HTMLButtonElement>(
			".video-topbar .anki-topbar-btn",
		);
		check(
			statusButton.getBoundingClientRect().height >= 44 &&
				Number.parseFloat(getComputedStyle(statusButton).paddingInlineStart) >=
					6,
			"Video Anki status has a padded tap target",
		);
		const openComposer = async () => {
			const range = document.createRange();
			range.selectNodeContents(cue(surface, 2));
			const native = document.getSelection();
			check(native, "Subtitle selection is available");
			native.removeAllRanges();
			native.addRange(range);
			document.dispatchEvent(new Event("selectionchange"));
			await until(
				() => !!container.querySelector(".video-selection-toolbar"),
				"Select subtitle for Anki",
			);
			button("制卡（发送到 Anki）").click();
			await until(
				() =>
					!!container.querySelector('.anki-composer a[href^="/settings"]') &&
					!!panel()?.hidden,
				"Composer suspends the mounted segment draft",
			);
		};
		const checkSettingsGuard = async (inFlight: boolean) => {
			check(
				!window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
				"Suspended segment guards refresh and tab close",
			);
			element<HTMLAnchorElement>('.anki-composer a[href^="/settings"]').click();
			await until(
				() => !!container.querySelector("dialog[open]"),
				"Composer settings cannot bypass the segment guard",
			);
			check(
				element<HTMLButtonElement>("dialog[open] button:last-child")
					.disabled === inFlight,
				"Only a settled submission can be explicitly discarded",
			);
			button("继续编辑").click();
			await until(
				() => !container.querySelector("dialog[open]"),
				"Staying keeps the segment and card",
			);
		};
		if (fullscreen) {
			const rect = button("全屏 (F)").getBoundingClientRect();
			const point = {
				x: rect.left + rect.width / 2,
				y: rect.top + rect.height / 2,
			};
			await pointer([
				mouse("mousePressed", point, true),
				mouse("mouseReleased", point, false),
			]);
			await until(
				() => !!container.querySelector(".video-stage-column[data-fullscreen]"),
				"Enter player fullscreen",
			);
			check(
				Boolean(document.fullscreenElement) === (scene === "native"),
				"Correct fullscreen mechanism",
			);
		}
		if (!gated) {
			const stage = element<HTMLElement>(".video-stage-column");
			const native = document.getSelection();
			check(native, "Subtitle selection available");
			const initialTime = video?.currentTime ?? 0;
			if (scene === "native" && video) {
				video.muted = true;
				await video.play();
			}
			native.selectAllChildren(cue(surface, 2));
			await until(
				() => !!container.querySelector(".video-selection-toolbar"),
				"Select single subtitle",
			);
			const tool = element(".video-selection-toolbar").getBoundingClientRect();
			check(
				tool.bottom <=
					element(".video-subtitle-stack").getBoundingClientRect().top &&
					tool.bottom <= element(".video-controls").getBoundingClientRect().top,
				"Single subtitle toolbar clears both subtitles and playback controls",
			);
			const paused = video?.paused;
			await key("Escape");
			await until(
				() =>
					native.isCollapsed &&
					!container.querySelector(
						".video-selection-toolbar, [data-selecting-subtitle]",
					),
				"First Escape releases subtitle and playback shortcuts",
			);
			check(
				stage.hasAttribute("data-fullscreen") === fullscreen &&
					video?.paused === paused,
				"Selection Escape retains fullscreen and playback state",
			);
			if (scene === "native" && video) {
				video.pause();
				video.currentTime = initialTime;
			}
			if (fullscreen) {
				await key("Escape");
				await until(
					() => !stage.hasAttribute("data-fullscreen"),
					"Second Escape exits fullscreen",
				);
				stage.focus();
				await key("f");
				await until(
					() => stage.hasAttribute("data-fullscreen"),
					"Re-enter fullscreen",
				);
			}
		}
		const original = cue(surface, 2);
		if (gated) {
			const range = document.createRange();
			range.selectNodeContents(element('[data-video-cue-text="long"]'));
			const native = document.getSelection();
			check(native, "Native selection is available");
			native.removeAllRanges();
			native.addRange(range);
			await until(
				() => !!container.querySelector(".video-selection-toolbar"),
				"513 codepoints can still be saved",
			);
			check(
				!container.querySelector(
					'.video-selection-toolbar [aria-label="查选中文字"]',
				),
				"Overlong lookup is not offered",
			);
			button("保存为学习片段").click();
			await until(
				() =>
					container.querySelector(".study-target")?.textContent === longText,
				"Long draft is uncut",
			);
			button("取消").click();
			await until(
				() => !panel(),
				"Clean long draft closes without confirmation",
			);
		}
		const first = gated ? cue(surface, 1) : original;
		const last = gated ? cue(surface, 3) : original;
		const expected = gated
			? "1文の台詞です\n日本語の勉強を始めましょう\n今日"
			: "本語";
		if (scene === "native" && video) {
			video.muted = true;
			await video.play();
		}
		await drag(
			first,
			1,
			last,
			gated ? 2 : 3,
			scene === "native" && video
				? async () => {
						await until(
							() => video.currentTime >= 3.1,
							"Cross cue boundary while pointer held",
						);
						check(
							original.isConnected && cue(surface, 2) === original,
							"Held selection keeps original cue DOM",
						);
					}
				: undefined,
		);
		check(
			element(".study-target").textContent === expected,
			`Exact preview: ${element(".study-target").textContent}`,
		);
		check(
			translation().value ===
				(gated
					? "第1句参考译文\n第2句参考译文\n第3句参考译文"
					: "第2句参考译文"),
			"Ordered secondary translation (even when hidden)",
		);
		check(!video || video.paused, "Opening the draft pauses playback");
		if (pendingPlan) {
			await until(
				() => firstPlanRequested,
				"Playback plan pending during selection",
			);
			pendingPlan.release();
			await until(
				() => (container.querySelector("video")?.readyState ?? 0) >= 2,
				"Late preparation produces playable media",
			);
			check(
				element<HTMLVideoElement>("video").paused,
				"Late preparation cannot restart playback",
			);
		}
		const fits = (node: Element) => {
			const rect = node.getBoundingClientRect();
			return (
				rect.left >= 0 &&
				rect.top >= 0 &&
				rect.right <= innerWidth + 1 &&
				rect.bottom <= innerHeight + 1
			);
		};
		check(fits(element(".study-segment-panel")), "Draft fits viewport");
		if (fullscreen && video) {
			const stage = element(".video-stage-column[data-fullscreen]");
			check(
				stage.contains(panel()) &&
					getComputedStyle(element(".study-segment-panel")).colorScheme ===
						"dark",
				"Draft in visible dark fullscreen host",
			);
			const pausedAt = video.currentTime;
			for (const target of [
				element<HTMLElement>(".study-segment-panel h2"),
				button("收起"),
			]) {
				target.focus();
				for (const [key, code] of [
					[" ", "Space"],
					["r", "KeyR"],
					["l", "KeyL"],
					["f", "KeyF"],
				])
					target.dispatchEvent(
						new KeyboardEvent("keydown", {
							key,
							code,
							bubbles: true,
							cancelable: true,
						}),
					);
			}
			check(
				video.paused &&
					video.currentTime === pausedAt &&
					button("单句循环 (L)").getAttribute("aria-pressed") === "false" &&
					stage.hasAttribute("data-fullscreen"),
				"Draft keys do not reach playback",
			);
			inputValue(translation(), "参考");
			button("取消").click();
			await until(
				() => !!stage.querySelector("dialog[open]"),
				"Fullscreen discard dialog",
			);
			check(fits(element("dialog[open]")), "Confirmation fits viewport");
			await key("Escape");
			await until(
				() => !stage.querySelector("dialog[open]"),
				"Escape dismisses just confirmation",
			);
			check(
				stage.hasAttribute("data-fullscreen") &&
					!panel()?.classList.contains("collapsed") &&
					video.paused,
				"Fullscreen and draft survive Escape",
			);
			element<HTMLElement>(".study-segment-panel h2").focus();
			await key("Escape");
			await until(
				() => !!panel()?.classList.contains("collapsed"),
				"Second Escape collapses the draft",
			);
			check(
				stage.hasAttribute("data-fullscreen"),
				"Collapsing draft leaves fullscreen intact",
			);
			await key("Escape");
			await until(
				() => !stage.hasAttribute("data-fullscreen"),
				"Third Escape exits fullscreen",
			);
			const focusStage = element<HTMLElement>(".video-stage-column");
			focusStage.focus();
			await key("Space");
			await until(() => !video.paused, "Space plays with a collapsed draft");
			await key("Space");
			await until(() => video.paused, "Space pauses with a collapsed draft");
			const nextTime = Math.min(video.duration, video.currentTime + 5);
			await key("ArrowRight");
			await until(
				() => !video.seeking && Math.abs(video.currentTime - nextTime) < 0.02,
				"Arrow seeks with a collapsed draft",
			);
			await key("f");
			await until(
				() => stage.hasAttribute("data-fullscreen"),
				"F restores fullscreen with a collapsed draft",
			);
			await key("Escape");
			await until(
				() => !stage.hasAttribute("data-fullscreen"),
				"Return to draft outside fullscreen",
			);
			button("展开草稿").click();
			await until(
				() => !panel()?.classList.contains("collapsed"),
				"Same draft reopens outside fullscreen",
			);
			check(
				translation().value === "参考" && video.paused,
				"Leaving fullscreen retains the paused draft",
			);
		}
		if (gated) {
			inputValue(translation(), "");
			inputValue(contextBefore(), "前");
			inputValue(contextBefore(), "");
			refreshedPlayer = true;
			window.dispatchEvent(new Event("offline"));
			window.dispatchEvent(new Event("online"));
			await until(
				() =>
					!!container
						.querySelector(".video-topbar")
						?.textContent?.includes("刷新后的标题"),
				"A refreshed player supplies late secondary text",
			);
			defaults.release();
			await until(
				() =>
					!!container.querySelectorAll<HTMLTextAreaElement>(
						".study-context-side textarea",
					)[1]?.value,
				"Late context defaults applied to untouched side",
			);
			check(
				!translation().value && !contextBefore().value,
				"Cleared fields survive late settings",
			);
			button("收起").click();
			await until(
				() => !!panel()?.classList.contains("collapsed"),
				"Retain collapsed draft",
			);
			await drag(cue(surface, 4), 0, cue(surface, 4), 2);
			await until(
				() => !!panel()?.textContent?.includes("已保留原选区"),
				"Reselection reopens rather than replacing a dirty draft",
			);
			check(
				element(".study-target").textContent === expected &&
					!translation().value,
				"Original draft remains bound",
			);
			element<HTMLAnchorElement>('.video-topbar a[aria-label="首页"]').click();
			await until(
				() => !!container.querySelector("dialog[open]"),
				"Route exit guarded",
			);
			button("继续编辑").click();
			await openComposer();
			await checkSettingsGuard(false);
			await key("Escape");
			await until(
				() => !panel()?.hidden && !container.querySelector(".anki-composer"),
				"Return to the edited segment",
			);
		}
		if (scene === "sidebar") {
			const readyVideo = element<HTMLVideoElement>(".video-player-root video");
			const originalStream = readyVideo.currentSrc;
			button("字幕设置").click();
			await until(
				() => !!container.querySelector(".video-offset-section"),
				"Open subtitle offset controls",
			);
			button("+100").click();
			await until(() => savedOffset === 100, "Offset-only revision was saved");
			await key("Escape");
			await openComposer();
			await until(
				() => !!container.querySelector(".anki-image-open:not(:disabled)"),
				"Image is ready after offset change",
			);
			button("换画面").click();
			await until(
				() => !!document.querySelector(".anki-frame-picker[open]"),
				"Independent picker opens",
			);
			button("播放器当前位置").click();
			await until(
				() =>
					document.querySelector<HTMLInputElement>(".anki-frame-track input")
						?.value === String(Math.round(readyVideo.currentTime * 1000)) &&
					document.querySelector<HTMLButtonElement>(
						".anki-frame-picker .anki-btn-primary",
					)?.disabled === false,
				"Frame uses current media time after an offset-only revision",
			);
			button("用这张画面").click();
			await until(
				() => !!container.querySelector(".anki-image-open:not(:disabled)"),
				"Frame replacement completes",
			);
			check(
				readyVideo.currentSrc === originalStream,
				"Capture needs no replacement playback plan",
			);
			for (const [label, menu] of [
				["播放倍速", ".video-rate-menu"],
				["字幕设置", ".video-subtitle-menu"],
			] as const) {
				button(label).click();
				await until(
					() => !!container.querySelector(menu),
					"Open player menu above Anki",
				);
				if (menu === ".video-subtitle-menu")
					element<HTMLElement>(".anki-composer").focus();
				await key("Escape");
				await until(
					() => !container.querySelector(menu),
					"First Escape closes only the player menu",
				);
				check(
					container.querySelector(".anki-composer") &&
						!container.querySelector("dialog[open]"),
					"Player menu Escape cannot discard the underlying card",
				);
			}
			await key("Escape");
			await until(
				() => !!container.querySelector("dialog[open]"),
				"Only the next Escape asks to discard the edited frame",
			);
			button("放弃修改").click();
			await until(
				() => !container.querySelector(".anki-composer"),
				"Explicit discard closes the card",
			);
			window.setTimeout = ((
				handler: TimerHandler,
				delay?: number,
				...args: unknown[]
			) =>
				originalTimeout(
					handler,
					delay === 12000 ? 300 : delay,
					...args,
				)) as typeof window.setTimeout;
		}
		button("保存片段").click();
		if (gated) {
			await until(
				() => requests.length === 1 && translation().disabled,
				"Request in flight",
			);
			element<HTMLAnchorElement>('.video-topbar a[aria-label="首页"]').click();
			await until(
				() => !!container.querySelector("dialog[open]"),
				"Pending request blocks leave",
			);
			check(
				element<HTMLButtonElement>("dialog[open] button:last-child").disabled,
				"Cannot abandon in flight",
			);
			button("继续编辑").click();
			await openComposer();
			await checkSettingsGuard(true);
			saving.release();
			await until(
				() => !!panel()?.textContent?.includes("重试保存"),
				"Uncertain save freezes request",
			);
			await checkSettingsGuard(false);
			await key("Escape");
			await until(
				() => !panel()?.hidden && !container.querySelector(".anki-composer"),
				"Return to the same uncertain submission",
			);
			button("取消").click();
			await until(
				() => !!container.querySelector("dialog[open]"),
				"Uncertain save requires confirmation",
			);
			button("继续编辑").click();
			button("重试保存").click();
		}
		await until(
			() => !!container.querySelector(".study-notice a"),
			"Saved feedback remains on video",
		);
		const notice = element<HTMLElement>(".study-notice");
		check(
			notice.getAttribute("role") === "status" &&
				notice.textContent?.includes("已保存为学习片段") &&
				notice.querySelector(".study-notice-open")?.textContent ===
					"打开片段 →" &&
				fits(notice),
			"Saved notice uses the shared compact presentation within the viewport",
		);
		if (gated) {
			window.scrollTo({ top: 0, behavior: "instant" });
			const bind = button("关联视频…");
			bind.scrollIntoView({ block: "nearest", behavior: "instant" });
			const bounds = bind.getBoundingClientRect();
			const point = {
				x: (bounds.left + bounds.right) / 2,
				y: (bounds.top + bounds.bottom) / 2,
			};
			check(
				notice.getBoundingClientRect().top > bounds.bottom &&
					bind.contains(document.elementFromPoint(point.x, point.y)),
				"Subtitle-only saved notice does not cover the video binding entry",
			);
			await pointer([
				{ type: "mouseMoved", ...point },
				mouse("mousePressed", point, true),
				mouse("mouseReleased", point, false),
			]);
			await until(
				() => pickerRequests === 1,
				"Video binding entry remains operable",
			);
			check(
				notice.isConnected,
				"Video picker cancellation retains the saved notice",
			);
			await until(() => !bind.disabled, "Video picker has closed");
			const target = cue(".video-subtitle-document", 2);
			const content = target.firstChild;
			const native = document.getSelection();
			check(content instanceof Text && native, "Subtitle selection fixture");
			const originalText = content.data;
			content.data += "x";
			const range = document.createRange();
			range.selectNodeContents(target);
			native.removeAllRanges();
			native.addRange(range);
			document.dispatchEvent(new Event("selectionchange"));
			await until(
				() =>
					!!container.querySelector(".video-study-feedback") &&
					!notice.checkVisibility(),
				"Selection error takes precedence over the retained saved notice",
			);
			content.data = originalText;
			native.removeAllRanges();
			document.dispatchEvent(new Event("selectionchange"));
			await until(
				() =>
					!container.querySelector(".video-study-feedback") &&
					notice.checkVisibility(),
				"Clearing the selection error restores the saved notice",
			);
		}
		if (scene === "sidebar") {
			await new Promise((resolve) => originalTimeout(resolve, 400));
			check(notice.isConnected, "Video saved notice remains until dismissed");
			window.setTimeout = originalTimeout;
			button("即时查词").click();
			await until(
				() =>
					!!container.querySelector(".dict-config") &&
					!notice.checkVisibility(),
				"Opening dictionary settings hides the retained notice",
			);
			button("关闭查词设置").click();
			await until(
				() => notice.checkVisibility(),
				"Closing dictionary settings restores the saved notice",
			);
		}
		const checkMenuWithNotice = async () => {
			button("字幕设置").click();
			await until(
				() => !!container.querySelector(".video-subtitle-menu"),
				"Open subtitle settings with a saved notice",
			);
			check(
				notice.isConnected && !notice.checkVisibility(),
				"Saved notice is retained but does not cover the open menu",
			);
			const menu = element<HTMLElement>(".video-subtitle-menu");
			const toggle = element<HTMLInputElement>('input[role="switch"]', menu);
			const rect = toggle.getBoundingClientRect();
			const point = {
				x: (rect.left + rect.right) / 2,
				y: (rect.top + rect.bottom) / 2,
			};
			check(
				toggle.checkVisibility() &&
					menu.contains(document.elementFromPoint(point.x, point.y)),
				"The subtitle switch is visible and not covered by the saved notice",
			);
			const initial = toggle.checked;
			const clickToggle = () =>
				pointer([
					{ type: "mouseMoved", ...point },
					mouse("mousePressed", point, true),
					mouse("mouseReleased", point, false),
				]);
			await clickToggle();
			await until(
				() => toggle.checked !== initial,
				"Subtitle switch remains operable",
			);
			await clickToggle();
			await until(() => toggle.checked === initial, "Restore subtitle switch");
			button("字幕设置").click();
			await until(
				() =>
					!container.querySelector(".video-subtitle-menu") &&
					notice.checkVisibility(),
				"Closing the menu restores the saved notice",
			);
		};
		if (scene === "fallback") {
			check(resize, "Native Chrome resize required for narrow-menu regression");
			const stage = element<HTMLElement>(".video-stage-column");
			if (stage.hasAttribute("data-fullscreen")) {
				stage.focus();
				await key("Escape");
				await until(
					() => !stage.hasAttribute("data-fullscreen"),
					"Leave fallback fullscreen before testing narrow workspace",
				);
			}
			const previousWidth = innerWidth;
			const previousHeight = innerHeight;
			await resize(634, 808);
			await checkMenuWithNotice();
			failBindingPreferences = true;
			button("字幕设置").click();
			await until(
				() => !!container.querySelector(".video-subtitle-menu"),
				"Open subtitle settings to exercise a failed sync write",
			);
			button("+100").click();
			await until(
				() => !!container.querySelector(".video-inline-status .inline-error"),
				"Failed subtitle sync displays its persistent inline error",
			);
			button("字幕设置").click();
			await until(
				() => notice.checkVisibility(),
				"Saved notice returns below the error",
			);
			const error = element<HTMLElement>(".video-inline-status");
			const action = element<HTMLElement>(".study-notice-open", notice);
			const bounds = action.getBoundingClientRect();
			const point = {
				x: (bounds.left + bounds.right) / 2,
				y: (bounds.top + bounds.bottom) / 2,
			};
			const hit = document.elementFromPoint(point.x, point.y);
			check(
				notice.getBoundingClientRect().top >
					error.getBoundingClientRect().bottom && action.contains(hit),
				"Persistent inline error and saved action remain accessible",
			);
			await resize(previousWidth, previousHeight);
		}
		if (fullscreen) {
			const stage = element<HTMLElement>(".video-stage-column");
			if (!stage.hasAttribute("data-fullscreen")) {
				stage.focus();
				await key("f");
			}
			await until(
				() => stage.hasAttribute("data-fullscreen"),
				"Restore fullscreen while saved notice is visible",
			);
			check(
				stage.contains(notice) &&
					notice.checkVisibility() &&
					getComputedStyle(notice).colorScheme === "dark" &&
					fits(notice),
				"Saved notice remains visible and themed inside fullscreen",
			);
			if (scene === "fallback") await checkMenuWithNotice();
			await key("Escape");
			await until(
				() => !stage.hasAttribute("data-fullscreen"),
				"Leave fullscreen with the saved notice intact",
			);
			check(notice.isConnected, "Saved notice survives leaving fullscreen");
		}
		check(
			!gated ||
				(requests.length === 2 &&
					requests[0] === requests[1] &&
					receipts.size === 1),
			"Byte-identical idempotent retry",
		);
		function verify(
			body: Schema["SegmentCreate"],
			first: number,
			last: number,
			start: number,
			end: number,
		) {
			const ref = body.material_provenance;
			check(
				!("translation_result_id" in body) &&
					ref?.kind === "timed_text_v1" &&
					ref.material_id === "video-1" &&
					ref.version_id === "ver-1" &&
					ref.ranges.length === last - first + 1,
				"Timed provenance without AI adoption",
			);
			for (const [index, range] of ref.ranges.entries()) {
				const expectedCue = primary[first - 1 + index];
				check(expectedCue, "Fixture cue exists");
				const left = index === 0 ? start : 0,
					right =
						index === last - first ? end : Array.from(expectedCue.text).length;
				check(
					range.cue_id === expectedCue.cue_id &&
						range.text_sha256 === expectedCue.text_sha256 &&
						range.start === left &&
						range.end === right &&
						range.exact ===
							Array.from(expectedCue.text).slice(left, right).join(""),
					`Incorrect request range: ${JSON.stringify(range)}`,
				);
			}
		}
		const body: Schema["SegmentCreate"] = JSON.parse(requests[0] ?? "null");
		verify(body, gated ? 1 : 2, gated ? 3 : 2, 1, gated ? 2 : 3);
		if (gated)
			check(
				!body.translation && !body.context_before && body.context_after,
				"Edited request fields are independent",
			);
		if (scene === "sidebar") {
			const sidebar = ".video-sidebar-list";
			const start = cue(sidebar, 1),
				end = cue(sidebar, 3);
			const snapshot = () =>
				readVideoSelection(container, primary, "video-1", "ver-1");
			const native = document.getSelection();
			check(
				native && start.firstChild && end.firstChild,
				"Native DOM endpoints",
			);
			for (const invalid of [
				element(".video-cue-secondary p"),
				element(".video-cue-time-text"),
				cue(surface, 2),
			]) {
				check(invalid.firstChild, "Invalid endpoint exists");
				native.setBaseAndExtent(start.firstChild, 0, invalid.firstChild, 1);
				check(
					snapshot() === null,
					"Reject non-primary and cross-surface endpoints",
				);
				native.setBaseAndExtent(invalid.firstChild, 1, start.firstChild, 0);
				check(snapshot() === null, "Reject invalid reverse endpoints too");
			}
			native.setBaseAndExtent(start, 0, end, 0);
			check(
				snapshot()?.reference.ranges.length === 2,
				"Element boundary at next cue start excludes empty tail",
			);
			check(
				readVideoSelection(
					container,
					primary.filter((cue) => cue.cue_id !== "cue-2"),
					"video-1",
					"ver-1",
				) === null,
				"DOM order must represent every consecutive immutable cue",
			);
			native.removeAllRanges();
			await drag(start, 1, end, 2);
			button("保存片段").click();
			await until(
				() => requests.length === 2 && !panel(),
				"Save forward sidebar drag",
			);
			verify(JSON.parse(requests[1] ?? ""), 1, 3, 1, 2);
			await drag(end, 2, start, 1);
			await until(
				() => !!panel()?.querySelector(".study-matches button"),
				"Reverse drag finds identical existing target",
			);
			element<HTMLButtonElement>(".study-matches button").click();
			await until(
				() => !!panel()?.textContent?.includes("原候选片段已失效"),
				"Failed candidate reported",
			);
			check(
				requests.length === 2 && selected === 1,
				"A failed candidate cannot fall back to create",
			);
			inputValue(translation(), "不要覆盖已有译文");
			selectFails = false;
			element<HTMLButtonElement>(".study-matches button").click();
			await until(
				() => !!container.querySelector("dialog[open]"),
				"Confirm dropping edits before reuse",
			);
			button("选用片段").click();
			await until(
				() =>
					!!container
						.querySelector(".study-notice")
						?.textContent?.includes("已关联已有片段"),
				"Explicit open after selecting existing",
			);
			check(
				JSON.stringify(selectedReferences.at(-1)) ===
					JSON.stringify(JSON.parse(requests[1] ?? "").material_provenance) &&
					matches >= 3 &&
					requests.length === 2,
				"Both drag directions select same provenance without write",
			);
		}
		if (scene === "sidebar" || gated || scene === "fallback") {
			element<HTMLAnchorElement>(".study-notice a").click();
			await until(
				() =>
					!!container.querySelector(
						'.segment-tools a[href="/materials/video-1?segment=saved"]',
					),
				"Segment opens with explicit video return",
			);
			element<HTMLAnchorElement>(
				'.segment-tools a[href="/materials/video-1?segment=saved"]',
			).click();
			await until(
				() => !!container.querySelector(".video-topbar")?.checkVisibility(),
				"Hidden video does not block segment navigation",
			);
		}
		if (gated) {
			await drag(cue(surface, 2), 0, cue(surface, 2), 2);
			inputValue(contextBefore(), "明确放弃的修改");
			await openComposer();
			element<HTMLAnchorElement>('.anki-composer a[href^="/settings"]').click();
			await until(
				() => !!container.querySelector("dialog[open]"),
				"Guard settings before retention",
			);
			button("放弃修改").click();
			await until(
				() => !!container.querySelector("#settings-reading-return"),
				"Explicit discard releases settings navigation",
			);
			check(
				window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
				"No abandoned segment guards settings",
			);
			element<HTMLAnchorElement>("#settings-reading-return").click();
			await until(
				() => !!container.querySelector(".anki-composer")?.checkVisibility(),
				"Same card resumes after the settings visit",
			);
			check(!panel(), "Discarded segment does not return with the card");
		}
		return `Video study: ${scene}, precise request and protected draft`;
	} finally {
		window.setTimeout = originalTimeout;
		pendingPlan?.release();
		defaults.release();
		saving.release();
		dispose();
	}
}
