import type { components } from "../src/api/schema";
import { targetIdentity } from "../src/translation/state";
import { timedTextReference } from "../src/video/study-selection";
import { type BrowserHarness, readGate } from "./harness";
import { defaultContextCopySettings } from "./reader-context-copy-fixture";
import { fakeSpeech } from "./reader-speech-fixture";
import { materialSegment } from "./segment-materials";
import { resolvedVideoOrigin } from "./video-origin-fixture";
import { provider, settings } from "./workbench";

type Schema = components["schemas"];
type Result = Schema["TimedTranslationResult"];
type Task = Schema["TranslationTaskResponse"];

export async function videoTranslationRegression(
	h: BrowserHarness,
	scene: string,
	cues: Schema["PrimaryPlayerCue"][],
	respond: (request: Request) => Promise<Response>,
	mount: () => Promise<() => void>,
) {
	const check: BrowserHarness["check"] = h.check;
	const { until, container } = h;
	const speech = fakeSpeech();
	const tasks = new Map<string, Task>();
	const results = new Map<string, Result>();
	const groups = new Map<string, string>();
	const posts: Schema["TranslationCreate"][] = [];
	const deletes: string[] = [];
	const stopped: string[] = [];
	const latePost = readGate(),
		lateDelete = readGate();
	const staleRead = readGate();
	let staleReadStarted = false;
	const saveGate = readGate();
	const adoption = scene.startsWith("adoption-");
	const historyGate = readGate();
	let olderStarted = false,
		olderReturned = false;
	let failOlderPage = scene === "adoption-retry-history";
	const saveBodies: string[] = [];
	const receipts = new Map<string, Schema["SegmentResponse"]>();
	let retained: Result | undefined;
	let snapshotsRead = false;
	let observedNewer = false;
	const planGate = readGate();
	let planRequested = false;
	const providers = [provider];
	let savedDraft: Schema["SegmentCreate"] | undefined;
	let deferTask = false,
		holdReceipt = false,
		deferDelete = false,
		hideInitialHistory = false;
	let writes = 0,
		activityReads = 0;
	let config: Schema["TranslationSettingsResponse"] = {
		id: "default",
		adapter: "llm",
		model_id: scene === "settings" ? null : "model",
		revision: 1,
		name: "翻译",
		target_language: "中文",
		before_characters: 200,
		before_sentences: 3,
		after_characters: 0,
		after_sentences: 0,
		max_context_characters: 2000,
		max_target_characters: scene === "drafts" ? 2 : 2000,
	};
	if (scene === "session-races") {
		const { videoTranslationSessionRaces } = await import(
			"./video-translation-session-races"
		);
		return videoTranslationSessionRaces(h, cues, config);
	}
	function publish(task: Task, id = `result-${task.id}`) {
		const reference = task.material_provenance;
		check(
			reference.kind === "timed_text_v1",
			"Video POST needs cue coordinates",
		);
		const location = resolvedVideoOrigin("fixture", reference, cues).location;
		check(location, "Fixture must contain validated location");
		const result: Result = {
			kind: "timed_text_v1",
			id,
			task_id: task.id,
			source_id: task.source_id,
			material_id: task.material_id,
			location,
			material_provenance: reference,
			identity_sha256: groups.get(task.id) ?? "",
			text: task.text,
			translation: `译文 ${id}`,
			context_after: task.context_after,
			context_before: task.context_before,
			material_deleted: false,
			reader_deleted: false,
			adopted_segment_ids: scene === "missing" ? ["saved"] : [],
			target_language: "中文",
			scheme_id: "default",
			scheme_name: "翻译",
			scheme_revision: 1,
			prompt_version: "1",
			protocol: "responses",
			model_id: "model",
			provider_name: "offline",
			run_id: "run",
			created_at: task.created_at,
			temperature: null,
			reasoning_effort: null,
			max_output_tokens: 400,
		};
		results.set(id, result);
		task.status = "succeeded";
		task.result_id = id;
	}
	if (scene === "drafts" || adoption) {
		const index = 2;
		const cue = cues[index];
		check(cue, "History seed cue");
		const reference = timedTextReference(
			"video-1",
			"ver-1",
			cues,
			{ index, offset: scene === "adoption-late" ? 1 : 0 },
			{ index, offset: Array.from(cue.text.trimEnd()).length },
		);
		const task: Task = {
			id: "seed",
			source_id: "src-1",
			material_id: "video-1",
			material_provenance: reference,
			text: reference.ranges.map((range) => range.exact).join("\n"),
			context_before: "",
			context_after: "",
			status: "queued",
			result_id: null,
			run_id: null,
			error: null,
			created_at: "2026-12-01T00:00:00Z",
		};
		groups.set(task.id, await targetIdentity(reference));
		tasks.set(task.id, task);
		if (scene === "adoption-notify") {
			tasks.set("newer", {
				...task,
				id: "newer",
				created_at: "2026-12-02T00:00:00Z",
			});
			groups.set("newer", await targetIdentity(reference));
		} else publish(task);
	}
	h.mock(async (request) => {
		const url = new URL(request.url),
			path = url.pathname;
		if (path === "/api/settings/translation") {
			if (request.method === "PUT")
				config = {
					...config,
					...(await request.json()),
					revision: config.revision + 1,
				};
			return Response.json(config);
		}
		if (path === "/api/settings") return Response.json(settings);
		if (path === "/api/providers") {
			if (request.method === "POST") {
				const input: Schema["ProviderInput"] = await request.json();
				const added = { ...provider, ...input, id: "new-only", models: [] };
				providers.push(added);
				return Response.json(added);
			}
			return Response.json(providers);
		}
		if (
			scene === "drafts" &&
			path.endsWith("/playback-plan") &&
			!planRequested
		) {
			planRequested = true;
			const ready: Schema["PlaybackReady"] = await (
				await respond(request)
			).json();
			await planGate.promise;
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
		if (scene === "drafts" && path.endsWith("/playback-jobs/job-1"))
			return Response.json({
				...(await (await respond(request)).json()),
				status: "ready",
			});
		if (path === "/api/settings/context-copy")
			return Response.json(defaultContextCopySettings);
		if (path === "/api/settings/segment-context")
			return Response.json({
				enabled: false,
				before_sentences: 3,
				before_characters: 200,
				after_sentences: 0,
				after_characters: 0,
				revision: 1,
			});
		if (path.endsWith("/material-provenance/matches")) {
			if (scene === "anki") {
				const reference: Schema["TimedTextProvenance"] = await request.json();
				const cue = cues[1];
				const range = reference.ranges[0];
				check(
					cue &&
						range &&
						reference.ranges.length === 1 &&
						range.cue_id === cue.cue_id &&
						range.text_sha256 === cue.text_sha256 &&
						range.start === 0 &&
						range.end === Array.from(cue.text).length &&
						range.exact === cue.text,
					"The displayed translation opens the exact selected cue",
				);
			}
			return Response.json({ segments: [], truncated: false });
		}
		if (path === "/api/sources/src-1/segments" && request.method === "POST") {
			const raw = await request.text();
			const body: Schema["SegmentCreate"] = JSON.parse(raw);
			savedDraft = body;
			if (adoption) {
				saveBodies.push(raw);
				if (scene === "adoption-rejected" && saveBodies.length === 1) {
					return Response.json({ detail: "首次保存被拒绝" }, { status: 422 });
				}
				const ref = body.material_provenance;
				check(
					body.request_id && ref?.kind === "timed_text_v1",
					"Frozen UUID and timed reference required",
				);
				if (!receipts.has(body.request_id)) {
					receipts.set(body.request_id, {
						...materialSegment,
						...body,
						text: ref.ranges.map((range) => range.exact).join("\n"),
						source_id: "src-1",
						id: "saved",
						material_provenance: ref,
					});
					if (body.translation_result_id) {
						const used = results.get(body.translation_result_id);
						check(used, "Cannot adopt a deleted version");
						retained = { ...used, adopted_segment_ids: ["saved"] };
					}
				}
				await saveGate.promise;
				if (scene === "adoption-lost" && saveBodies.length === 1)
					return Response.error();
				return Response.json(receipts.get(body.request_id));
			}
			await saveGate.promise;
			return Response.json({ ...materialSegment, ...body, id: "saved" });
		}
		if (scene === "missing" && path.endsWith("/playback-plan"))
			return Response.json({
				status: "subtitle_only",
				reason: "file_missing",
				file_exists: false,
				message: "视频文件失联",
				binding_revision: 1,
				audio_streams: [],
				selected_audio_stream: null,
			});
		if (path.endsWith("/playback-position") && request.method === "PUT")
			writes++;
		if (path === "/api/materials/video-1/translations") {
			if (request.method === "POST") {
				const body: Schema["TranslationCreate"] = await request.json();
				posts.push(body);
				const { material_provenance: reference } = body;
				check(
					reference.kind === "timed_text_v1" &&
						body.text ===
							reference.ranges
								.map((range) => range.exact)
								.join("\n")
								.normalize("NFC"),
					"Server assembly differs from POST body",
				);
				const id = `task-${posts.length}`;
				const task: Task = {
					...body,
					id,
					material_id: "video-1",
					material_provenance: {
						...reference,
						ranges: reference.ranges.map((range) => ({
							...range,
							prefix: "回填",
							suffix: "回填",
						})),
					},
					status: "queued",
					result_id: null,
					error: null,
					run_id: null,
					created_at: "2026-12-01T00:00:00Z",
				};
				groups.set(id, await targetIdentity(reference));
				tasks.set(id, task);
				if (!deferTask) {
					if (scene === "document" && posts.length === 1)
						for (let index = 0; index < 15; index++)
							publish(task, `older-${index}`);
					publish(task);
				}
				if (holdReceipt && id === "task-1") await latePost.promise;
				return Response.json(task);
			}
			const identity = url.searchParams.get("identity_sha256");
			if (!identity) activityReads++;
			const list = [...results.values()]
				.reverse()
				.filter(
					(item) =>
						(!identity || item.identity_sha256 === identity) &&
						(!hideInitialHistory || item.id !== "result-task-1"),
				);
			const offset = Number(url.searchParams.get("offset"));
			if (adoption && !identity) {
				const seed = tasks.get("seed");
				if (!seed)
					return Response.json({ results: [], tasks: [], next_offset: null });
				if (!offset) {
					const head = Array.from({ length: 15 }, (_, index) => ({
						...seed,
						id: `head-${index}`,
						result_id: null,
						status: index % 2 ? "failed" : "cancelled",
					}));
					return Response.json({ tasks: head, results: [], next_offset: 15 });
				}
				if (scene === "adoption-late" && offset === 15)
					return Response.json({
						tasks: Array.from({ length: 15 }, (_, index) => ({
							...seed,
							id: `middle-${index}`,
							status: "failed",
							result_id: null,
						})),
						results: [],
						next_offset: 30,
					});
				check(
					offset === (scene === "adoption-late" ? 30 : 15),
					"Scan reaches the page containing the unique match",
				);
				if (scene === "adoption-notify")
					return Response.json({
						tasks: [...tasks.values()],
						results: list,
						next_offset: null,
					});
				olderStarted = true;
				await historyGate.promise;
				olderReturned = true;
				if (failOlderPage) {
					failOlderPage = false;
					return new Response(null, { status: 503 });
				}
				return Response.json({
					tasks: [seed],
					results: list,
					next_offset: null,
				});
			}
			const page = Response.json({
				results: list.slice(offset, offset + 15),
				tasks: [...tasks.values()]
					.reverse()
					.filter((item) => !identity || groups.get(item.id) === identity),
				next_offset: list.length > offset + 15 ? offset + 15 : null,
			});
			if (identity && identity === groups.get("task-5") && !staleReadStarted) {
				staleReadStarted = true;
				await staleRead.promise;
			}
			return page;
		}
		if (
			path.startsWith("/api/materials/video-1/translations/") &&
			request.method === "DELETE"
		) {
			const identity = path.split("/").at(-1) ?? "";
			const task_ids = [...tasks.keys()].filter(
				(id) => groups.get(id) === identity,
			);
			const cancelled_task_ids = task_ids.filter(
				(id) => tasks.get(id)?.status === "queued",
			);
			const result_ids = [...results.values()]
				.filter((item) => item.identity_sha256 === identity)
				.map((item) => item.id);
			stopped.push(...cancelled_task_ids);
			for (const id of task_ids) tasks.delete(id);
			for (const id of result_ids) results.delete(id);
			if (retained && result_ids.includes(retained.id))
				retained.reader_deleted = true;
			deletes.push(identity);
			if (deferDelete) await lateDelete.promise;
			return Response.json({
				identity_sha256: identity,
				task_ids,
				result_ids,
				cancelled_task_ids,
			});
		}
		if (path.startsWith("/api/translation-tasks/")) {
			const id = path.split("/")[3] ?? "";
			const task = tasks.get(id);
			if (!task) return Response.json({ detail: "已删除" }, { status: 404 });
			if (id === "newer" && task.status === "succeeded") observedNewer = true;
			if (path.endsWith("/stop")) {
				task.status = "cancelled";
				stopped.push(id);
			}
			return Response.json(task);
		}
		if (path.startsWith("/api/translation-results/")) {
			const result = results.get(path.split("/")[3] ?? "");
			return result
				? Response.json(result)
				: Response.json({ detail: "已删除" }, { status: 404 });
		}
		if (path === "/api/sources/src-1")
			return Response.json({
				id: "src-1",
				title: "动画合集",
				segment_count: 1,
			});
		if (adoption && path.startsWith("/api/segments/saved")) {
			const saved = receipts.values().next().value;
			check(
				saved?.material_provenance?.kind === "timed_text_v1",
				"Saved timed segment",
			);
			if (path.endsWith("/material-provenance"))
				return Response.json(
					resolvedVideoOrigin("saved", saved.material_provenance, cues),
				);
			if (path.endsWith("/translation-results")) {
				snapshotsRead = true;
				return Response.json(retained ? [retained] : []);
			}
			return Response.json(path === "/api/segments/saved" ? saved : []);
		}
		if (path === "/api/segments/saved")
			return Response.json({
				...materialSegment,
				id: "saved",
				source_id: "src-1",
				material_provenance: null,
			});
		if (path.startsWith("/api/segments/saved/")) return Response.json([]);
		return respond(request);
	});
	const card = () => container.querySelector<HTMLElement>(".translation-card");
	const byLabel = (label: string, root: ParentNode = container) =>
		[...root.querySelectorAll<HTMLElement>("button, summary, a")].find(
			(item) =>
				item.checkVisibility() &&
				(item.getAttribute("aria-label") === label ||
					item.textContent?.trim() === label),
		);
	const { browserPointer, browserKey, browserResize } = window as Window & {
		browserPointer?: (events: object[]) => Promise<void>;
		browserKey?: (key: string) => Promise<void>;
		browserResize?: (width: number, height: number) => Promise<void>;
	};
	check(browserPointer && browserKey, "Chrome input driver is available");
	const click = async (label: string, root: ParentNode = container) => {
		await until(
			() =>
				!!byLabel(label, root) && !byLabel(label, root)?.matches(":disabled"),
			`Available: ${label}`,
		);
		const node = byLabel(label, root);
		check(node, label);
		node.scrollIntoView({
			block: "nearest",
			inline: "nearest",
			behavior: "instant",
		});
		const point = () => {
			const rect = node.getBoundingClientRect();
			return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
		};
		let previous: ReturnType<typeof point> | undefined;
		await until(() => {
			const { x, y } = point();
			const stable = previous?.x === x && previous.y === y;
			previous = { x, y };
			return stable && node.contains(document.elementFromPoint(x, y));
		}, `Reachable: ${label}`);
		const position = point();
		await browserPointer([
			{
				type: "mousePressed",
				...position,
				button: "left",
				buttons: 1,
				clickCount: 1,
			},
			{
				type: "mouseReleased",
				...position,
				button: "left",
				buttons: 0,
				clickCount: 1,
			},
		]);
	};
	const select = async (
		surface: string,
		first: string,
		last = first,
		twice = false,
		action: "翻译" | "保存为学习片段" = "翻译",
	) => {
		const text = (id: string) =>
			container.querySelector(`${surface} [data-video-cue-text="${id}"]`);
		await until(
			() => !!text(first)?.checkVisibility() && !!text(last)?.checkVisibility(),
			`Visible cue ${first} in ${surface}`,
		);
		const left = text(first),
			right = text(last);
		check(left?.firstChild && right?.firstChild, "DOM cue endpoints");
		left.scrollIntoView({ block: "nearest", behavior: "instant" });
		const range = new Range();
		range.setStart(left.firstChild, 0);
		range.setEnd(right.firstChild, right.textContent.length);
		const native = document.getSelection();
		native?.removeAllRanges();
		native?.addRange(range);
		await until(
			() =>
				!!byLabel(
					"翻译",
					container.querySelector(".video-selection-toolbar") ??
						document.createDocumentFragment(),
				),
			"Translation selection toolbar",
		);
		if (twice) {
			const button = byLabel("翻译");
			button?.click();
			button?.click();
		} else
			await click(
				action,
				container.querySelector(".video-selection-toolbar") ?? container,
			);
		if (action === "翻译")
			await until(
				() => !!card()?.checkVisibility(),
				"Visible translation panel",
			);
		else
			await until(
				() =>
					!!container.querySelector(".study-target")?.checkVisibility() &&
					!card(),
				"Visible study draft only",
			);
	};
	const output = async (id: string) =>
		until(
			() =>
				card()?.querySelector(".translation-output")?.textContent ===
				`译文 ${id}`,
			`Displayed ${id}`,
		);
	const close = async () => {
		const button = card()?.querySelector<HTMLElement>(
			'[aria-label^="关闭翻译"]',
		);
		check(button, "Translation close");
		button.click();
		await until(() => !card(), "Closed card");
	};
	const confirm = async (accept: boolean) => {
		await click("更多翻译操作");
		await click("删除该处翻译记录");
		await click(accept ? "确认删除" : "取消");
	};
	if (scene === "fallback")
		Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
			value: undefined,
			configurable: true,
		});
	const dispose = await mount();
	try {
		const fullscreen = scene === "fallback" || scene === "native";
		if (scene === "anki") {
			await select(".video-sidebar-list", "cue-2");
			await output("result-task-1");
			deferTask = true;
			await click("展开");
			const actions = card()?.querySelector(".translation-result-actions");
			check(actions, "Visible result has an action toolbar");
			await click("重新翻译", actions);
			await until(
				() => tasks.get("task-2")?.status === "queued",
				"Retranslation pending",
			);
			hideInitialHistory = true;
			await click("制卡", actions);
			const explanation = () =>
				container.querySelector<HTMLTextAreaElement>("#anki-f-explanation")
					?.value;
			const history = () =>
				container.querySelector(".anki-ref-scroll")?.textContent ?? "";
			await until(
				() =>
					history().includes("译文 result-task-1") &&
					history().includes("副字幕"),
				"Old version in open reference panel from frozen snapshot",
			);
			await until(
				() => explanation() !== undefined,
				"Sentence configuration is ready",
			);
			check(
				explanation() === "" && !history().includes("译文 result-task-2"),
				"Only the displayed version is offered; adoption is explicit",
			);
			const field = container.querySelector<HTMLElement>("#anki-f-explanation");
			const oldResult = [...container.querySelectorAll(".anki-sense-row")].find(
				(row) => row.textContent.includes("译文 result-task-1"),
			);
			check(field && oldResult, "Target field and frozen result are visible");
			field.focus();
			await click("填入「说明」", oldResult);
			await until(
				() => explanation() === "译文 result-task-1",
				"Adopt frozen result",
			);
			hideInitialHistory = false;
			const pending = tasks.get("task-2");
			check(pending, "Accepted retranslation exists");
			publish(pending);
			await until(
				() => history().includes("译文 result-task-2"),
				"New result refreshes the open reference panel",
			);
			check(
				explanation() === "译文 result-task-1" &&
					history().includes("译文 result-task-1"),
				"Published retranslation leaves draft untouched",
			);
			return "Video Anki: freeze displayed result during retranslation; live history without draft replacement";
		}
		const surface = fullscreen
			? ".video-subtitle-overlay"
			: scene === "settings" || scene === "document" || adoption
				? ".video-subtitle-document"
				: ".video-sidebar-list";
		if (fullscreen) {
			await click("全屏 (F)");
			await until(
				() =>
					!!container.querySelector(
						'.video-stage-column[data-fullscreen="true"]',
					),
				"Entered fullscreen",
			);
			check(
				Boolean(document.fullscreenElement) === (scene === "native"),
				"Expected native/fallback mode",
			);
			const text = container.querySelector(`${surface} [data-video-cue-text]`);
			const id = text?.getAttribute("data-video-cue-text");
			check(id, "Fullscreen cue");
			await select(surface, id);
			await output("result-task-1");
			check(
				!!card()?.closest(".video-stage-column"),
				"Panel in active fullscreen tree",
			);
			const slider = container.querySelector<HTMLElement>(
				".video-progress-track",
			);
			const media = container.querySelector("video");
			check(slider && media, "Fullscreen timeline and player");
			const seekKey = (isComposing: boolean) =>
				slider.dispatchEvent(
					new KeyboardEvent("keydown", {
						key: "ArrowRight",
						isComposing,
						bubbles: true,
						cancelable: true,
					}),
				);
			document.getSelection()?.removeAllRanges();
			slider.focus();
			const position = media.currentTime;
			check(
				seekKey(false) && media.currentTime === position,
				"Open translation blocks focused timeline seeking",
			);
			await click("更多翻译操作");
			await click("删除该处翻译记录");
			await browserKey("Escape");
			await until(
				() => !container.querySelector("dialog[open]"),
				"Escape closes confirmation",
			);
			await click("更多翻译操作");
			await browserKey("Escape");
			check(
				!!card() && !card()?.querySelector(".translation-more[open]"),
				"Escape closes menu only",
			);
			await browserKey("Escape");
			await until(() => !card(), "Escape closes translation");
			slider.focus();
			check(
				seekKey(true) && media.currentTime === position,
				"IME arrow does not seek on the focused timeline",
			);
			check(
				!seekKey(false),
				"Closing the translation restores timeline keyboard seeking",
			);
			check(
				!!container.querySelector(
					'.video-stage-column[data-fullscreen="true"]',
				),
				"Panel Escape preserves fullscreen",
			);
		} else if (adoption) {
			const openDraft = () =>
				select(surface, "cue-3", "cue-3", false, "保存为学习片段");
			const clearGroup = async () => {
				await select(surface, "cue-3");
				await output("result-seed");
				await confirm(true);
				await until(
					() => deletes.length === 1 && !card(),
					"Deleted subtitle history",
				);
			};
			await openDraft();
			const field = container.querySelector<HTMLTextAreaElement>(
				".study-translation-field textarea",
			);
			const secondary = "第3句参考译文",
				ai = "译文 result-seed";
			check(field, "Visible translation field");
			await until(
				() => field.value === secondary,
				"Secondary subtitle immediately visible",
			);
			if (scene === "adoption-notify") {
				await until(
					() => !!container.textContent?.includes("没有匹配的已存译文"),
					"Initial scan exhausted without result",
				);
				const seed = tasks.get("seed");
				check(seed, "Pending background task");
				publish(seed);
			} else {
				await until(
					() =>
						olderStarted && !!container.textContent?.includes("正在核对更早"),
					"Second material page pending",
				);
			}
			let expected = ai;
			const saveFirst =
				scene === "adoption-save-first" || scene === "adoption-rejected";
			const independent =
				scene === "adoption-edit-first" ||
				saveFirst ||
				scene === "adoption-remove-first";
			if (scene === "adoption-edit-first") {
				h.inputValue(field, "手动修改");
				expected = innerWidth < 500 ? "" : secondary;
				h.inputValue(field, expected);
			} else if (saveFirst) {
				expected = secondary;
				await click("保存片段");
				await until(
					() => saveBodies.length === 1,
					"Frozen request before history arrives",
				);
				if (scene === "adoption-rejected")
					await until(
						() =>
							!field.disabled &&
							!!container.textContent?.includes("首次保存被拒绝"),
						"Definite failure unlocks the original text",
					);
			}
			historyGate.release();
			if (scene !== "adoption-notify")
				await until(() => olderReturned, "Delivered older page");
			if (scene === "adoption-retry-history") {
				await until(
					() => !!byLabel("重新核对译文"),
					"Failed history offers retry",
				);
				check(
					!container.textContent?.includes("没有匹配的已存译文") &&
						field.value === secondary,
					"Failure does not imply no match",
				);
				await click("重新核对译文");
			}
			await until(
				() =>
					field.value === expected &&
					!container.textContent?.includes("正在核对"),
				"Late history respects visible draft",
			);
			if (scene === "adoption-notify") {
				const newer = tasks.get("newer");
				check(newer, "Second background task");
				publish(newer);
				await until(
					() => observedNewer,
					"Newer success reaches material activity",
				);
				check(field.value === ai, "Already adopted version stays in place");
			}
			if (
				scene === "adoption-edit-after" ||
				scene === "adoption-remove-after"
			) {
				expected =
					scene === "adoption-edit-after" && innerWidth < 500
						? ""
						: "我保存的译文";
				h.inputValue(field, expected);
			}
			if (scene === "adoption-remove-first") {
				await clearGroup();
				await openDraft();
				await until(
					() =>
						!!container.textContent?.includes("原译文已删除") &&
						field.value === ai,
					"Removed source detached, draft text kept",
				);
			}
			if (scene !== "adoption-save-first") await click("保存片段");
			await until(
				() => saveBodies.length === (scene === "adoption-rejected" ? 2 : 1),
				"Captured Segment POST",
			);
			const body = savedDraft;
			check(
				body &&
					body.translation === expected &&
					body.material_provenance?.ranges[0]?.exact === cues[2]?.text,
				"POST keeps visible text and original untrimmed selection",
			);
			check(
				independent
					? !("translation_result_id" in body)
					: body.translation_result_id === "result-seed",
				"Adoption ID must match timing",
			);
			saveGate.release();
			if (scene === "adoption-lost") {
				await click("重试保存");
				await until(() => saveBodies.length === 2, "Verify original request");
				check(
					saveBodies[0] === saveBodies[1],
					"Same UUID and byte-identical retry body",
				);
			}
			const receiptLabel = "打开片段 →";
			await until(() => !!byLabel(receiptLabel), "Saved segment receipt");
			if (scene === "adoption-remove-after") await clearGroup();
			await click(receiptLabel);
			await until(
				() => !!container.querySelector(".segment-tools"),
				"Segment detail",
			);
			await until(
				() =>
					(container.querySelector(".segment-current-translation")
						?.textContent ?? "") === expected,
				"Actual Segment current translation",
			);
			await click("查看完整原文与资料");
			await until(() => snapshotsRead, "Read Segment translation snapshots");
			if (independent) {
				await until(
					() => !container.querySelector('[aria-label="关联翻译记录"]'),
					"No retained translation association",
				);
			} else {
				await click("关联的翻译记录（1）");
				const detail = container.querySelector<HTMLElement>(
					".segment-translations details summary",
				);
				check(detail, "Retained version details");
				detail.click();
				await until(
					() =>
						[...container.querySelectorAll(".segment-translations p")].some(
							(item) => item.checkVisibility() && item.textContent === ai,
						),
					"Read-only snapshot keeps AI text",
				);
				if (scene === "adoption-remove-after")
					check(
						container.textContent?.includes(
							"该处字幕翻译已删除，此条译文记录已保留",
						),
						"Retained after reader deletion",
					);
			}
			check(
				receipts.size === 1 &&
					saveBodies.length ===
						(scene === "adoption-lost" || scene === "adoption-rejected"
							? 2
							: 1) &&
					posts.length === 0,
				"One Segment, no translation POST or follow-up adoption",
			);
		} else if (scene === "settings") {
			await select(surface, "cue-2");
			await click("展开");
			await click("前后文与设置");
			const before = card()?.querySelector("textarea");
			check(before, "Context editor");
			h.inputValue(before, "编辑语境");
			const settingsLink = () =>
				card()?.querySelector<HTMLAnchorElement>(
					'a[href="/settings?section=translation"]',
				);
			const goBack = async () => {
				await until(
					() => !!container.querySelector("#settings-reading-return"),
					"Settings return link",
				);
				const link = container.querySelector<HTMLAnchorElement>(
					"#settings-reading-return",
				);
				check(link, "Video settings return link");
				check(
					link.ariaLabel?.includes("继续观看") &&
						link.getAttribute("href")?.includes("shelf=one"),
					"Video settings trail",
				);
				link.click();
				await until(
					() =>
						!!card()?.checkVisibility() &&
						!container.querySelector("#settings-reading-return"),
					"Restored video panel",
				);
			};
			settingsLink()?.click();
			await goBack();
			check(
				before.value === "编辑语境" && posts.length === 0,
				"Cancel settings preserves draft without POST",
			);
			settingsLink()?.click();
			await click("模型与服务");
			await until(
				() =>
					!!container.querySelector('a[href="/settings?section=providers"]'),
				"Provider navigation",
			);
			container
				.querySelector<HTMLAnchorElement>(
					'a[href="/settings?section=providers"]',
				)
				?.click();
			await click("添加服务");
			const name = container.querySelector<HTMLInputElement>(
				".provider-form-fields input:not([type])",
			);
			const url = container.querySelector<HTMLInputElement>(
				'.provider-form-fields input[type="url"]',
			);
			check(name && url, "Provider creation fields");
			h.inputValue(name, "仅新增服务");
			h.inputValue(url, "https://offline.invalid/v1");
			await click("保存服务");
			await click("关闭服务详情");
			await goBack();
			check(
				!config.model_id && !posts.length && providers.length === 2,
				"Provider-only return does not select a model or submit",
			);
			settingsLink()?.click();
			await until(
				() =>
					!!container.querySelector('#translation-model option[value="model"]'),
				"Model loaded",
			);
			const model =
				container.querySelector<HTMLSelectElement>("#translation-model");
			check(model, "Settings model");
			model.value = "model";
			model.dispatchEvent(new Event("change", { bubbles: true }));
			await until(() => !!config.model_id, "Model saved");
			await goBack();
			await until(
				() =>
					!byLabel("开始翻译")?.matches(":disabled") && !!byLabel("开始翻译"),
				"Explicit start enabled",
			);
			check(!posts.length, "Configured return never submits");
			await click("开始翻译");
			await output("result-task-1");
			check(
				posts[0]?.context_before === "编辑语境",
				"Frozen context survives real settings return",
			);
		} else if (scene === "drafts") {
			const source = () =>
				container.querySelector(".study-target")?.textContent;
			const translationField = () =>
				container.querySelector<HTMLTextAreaElement>(
					".study-translation-field textarea",
				);
			await select(surface, "cue-3");
			await output("result-seed");
			await until(() => planRequested, "Playback preparation pending");
			planGate.release();
			await until(
				() => (container.querySelector("video")?.readyState ?? 0) >= 2,
				"Late proxy becomes playable",
			);
			check(
				container.querySelector("video")?.paused,
				"Translation never resumes a late proxy",
			);
			check(
				byLabel("重新翻译")?.matches(":disabled") &&
					card()?.textContent?.includes("最多 2 个字符"),
				"Limit blocks retranslation but not historical text",
			);
			await click("用当前译文保存学习片段", card() ?? container);
			await until(
				() => !!translationField()?.checkVisibility(),
				"Save from the displayed translation",
			);
			check(
				source() === cues[2]?.text &&
					translationField()?.value === "译文 result-seed",
				"Original cue and shown result replace subtitle prefill immediately",
			);
			await click("取消");
			await until(() => !translationField(), "Close unedited draft");
			await select(surface, "cue-3");
			await output("result-seed");
			await select(surface, "cue-1", "cue-1", false, "保存为学习片段");
			check(
				source() === cues[0]?.text,
				"New study draft takes the selected cue, not the translation's cue",
			);
			const field = translationField();
			check(field, "Visible editable study draft");
			h.inputValue(field, "编辑过的草稿");
			await select(surface, "cue-3");
			await output("result-seed");
			check(
				!translationField()?.checkVisibility() &&
					!translationField()?.contains(document.activeElement),
				"Hidden draft never steals focus",
			);
			await click("用当前译文保存学习片段", card() ?? container);
			await until(
				() => !!translationField()?.checkVisibility(),
				"Restore existing draft from translation",
			);
			check(
				source() === cues[0]?.text &&
					translationField()?.value === "编辑过的草稿",
				"Save on another selection restores the first draft",
			);
			await click("保存片段");
			await until(() => !!savedDraft, "Pending study POST");
			await select(surface, "cue-3");
			await output("result-seed");
			saveGate.release();
			await until(
				() => !!container.querySelector(".study-notice"),
				"Hidden draft receives save receipt",
			);
			check(
				savedDraft?.material_provenance?.kind === "timed_text_v1" &&
					savedDraft.material_provenance.ranges[0]?.cue_id === "cue-1" &&
					!posts.length,
				"Saving over the translation limit keeps original cue and performs no translation",
			);
			await output("result-seed");
			const notice = container.querySelector<HTMLElement>(".study-notice");
			check(
				notice && browserResize,
				"Saved notice and browser resize are available",
			);
			await browserResize(650, 400);
			check(
				notice.isConnected && !notice.checkVisibility(),
				"Saved notice stays hidden while the translation panel is open",
			);
			const translationCard = card();
			const closeLabel = translationCard
				?.querySelector<HTMLElement>('[aria-label^="关闭翻译"]')
				?.getAttribute("aria-label");
			check(
				translationCard && closeLabel,
				"Translation close action remains available",
			);
			await click(closeLabel, translationCard);
			await until(
				() => !card() && notice.checkVisibility(),
				"Closing translation restores the saved notice",
			);
			check(
				notice.querySelector(".study-notice-open")?.checkVisibility(),
				"Restored notice still offers opening the saved segment",
			);
		} else if (scene === "sidebar") {
			deferTask = true;
			holdReceipt = true;
			await select(surface, "cue-1", "cue-1", true);
			await until(() => tasks.has("task-1"), "A POST accepted on server");
			deferTask = false;
			await select(surface, "cue-2");
			await output("result-task-2");
			latePost.release();
			const first = tasks.get("task-1");
			check(first, "Queued A");
			await close();
			publish(first);
			const reads = activityReads;
			await until(
				() => activityReads > reads,
				"Background polling after close",
			);
			await select(surface, "cue-1");
			await output("result-task-1");
			check(posts.length === 2, "A/B/A and double click do not duplicate POST");
			await click("重新翻译");
			await output("result-task-3");
			deferTask = true;
			await click("重新翻译");
			await click("停止翻译");
			await until(() => stopped.includes("task-4"), "Explicit stop");
			await select(surface, "cue-1");
			await output("result-task-3");
			await click("重新翻译");
			await until(
				() => tasks.has("task-5"),
				"Active retranslation before deletion",
			);
			await until(() => staleReadStarted, "An old A history read is in flight");
			deferDelete = true;
			await confirm(true);
			await until(() => deletes.length === 1, "Clear exact A");
			await select(surface, "cue-2");
			await output("result-task-2");
			const beforeReceipt = activityReads;
			lateDelete.release();
			await until(
				() => activityReads > beforeReceipt,
				"Delete receipt invalidates material activity",
			);
			staleRead.release();
			await output("result-task-2");
			check(stopped.includes("task-5"), "Group clear cancels A's active task");
			deferTask = false;
			await select(surface, "cue-1");
			await output("result-task-6");
			await select(surface, "cue-2");
			await output("result-task-2");
			check(
				Number(posts.length) === 6,
				"Same text at B survived; only explicit A regenerated",
			);
			await click("定位原文");
			await until(() => {
				const media = container.querySelector("video");
				return (
					!!media?.paused &&
					Math.abs(media.currentTime - 0.2) < 0.02 &&
					!!CSS.highlights.get("folio-video-origin")?.size
				);
			}, "Located overlapping cue at offset-adjusted 200ms, paused");
		} else {
			const documentMode = scene === "document";
			await select(surface, "cue-2", documentMode ? "cue-3" : "cue-2");
			await output("result-task-1");
			if (documentMode) {
				check(posts[0]?.text.includes("\n"), "Cross-cue POST retains LF");
				await click("展开");
				await click("下一页");
				await output("older-0");
				await click("上一页");
				await output("result-task-1");
				await confirm(false);
				check(!deletes.length, "Cancel leaves group intact");
			}
			await click("朗读原文");
			await until(() => speech.utterances.length === 1, "Device speech");
			check(
				speech.utterances[0]?.text === posts[0]?.text,
				"Speech reads the frozen text",
			);
			speech.start();
			await close();
			await click("关闭并停止朗读");
			await until(
				() => !container.querySelector(".device-speech-bar"),
				"Speech can stop after closing panel",
			);
			await select(surface, "cue-2", documentMode ? "cue-3" : "cue-2");
			await output("result-task-1");
			const count = writes;
			await click("定位原文");
			await until(
				() => !!CSS.highlights.get("folio-video-origin")?.size,
				"Precise highlight without a Segment",
			);
			const highlighted = Array.from(
				CSS.highlights.get("folio-video-origin") ?? [],
				(range) =>
					(range as Range).startContainer.parentElement?.dataset.videoCueText,
			);
			check(
				highlighted.join(",") === (documentMode ? "cue-2,cue-3" : "cue-2") &&
					writes === count,
				"Exact overlap occurrence, no media write",
			);
			await select(surface, "cue-2", documentMode ? "cue-3" : "cue-2");
			await output("result-task-1");
			if (documentMode) {
				await confirm(true);
				await until(() => !card(), "Narrow group clear");
			} else {
				await click("朗读原文");
				speech.start();
				const cancels = speech.cancellations;
				await click("打开片段 →");
				await until(
					() =>
						!!container.querySelector(
							'.segment-tools a[href="/materials/video-1?shelf=one"]',
						),
					"Segment keeps video URL",
				);
				await until(
					() => speech.cancellations > cancels,
					"Leaving stops speech",
				);
				container
					.querySelector<HTMLAnchorElement>(
						'.segment-tools a[href="/materials/video-1?shelf=one"]',
					)
					?.click();
				await until(
					() =>
						container
							.querySelector(".video-topbar-back")
							?.getAttribute("href") === "/materials?type=video&q=summer",
					"Returning from the Segment preserves the original filtered catalog",
				);
			}
		}
		return `Video translation ${scene}: real workspace, exact cue requests, ${posts.length} POST, ${deletes.length} clears`;
	} finally {
		historyGate.release();
		latePost.release();
		lateDelete.release();
		staleRead.release();
		saveGate.release();
		planGate.release();
		dispose();
	}
}
