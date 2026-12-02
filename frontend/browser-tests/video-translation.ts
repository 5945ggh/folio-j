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
	const planGate = readGate();
	let planRequested = false;
	const providers = [provider];
	let savedDraft: Schema["SegmentCreate"] | undefined;
	let deferTask = false,
		holdReceipt = false,
		deferDelete = false;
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
	if (scene === "drafts") {
		const index = 2;
		const cue = cues[index];
		check(cue, "History seed cue");
		const reference = timedTextReference(
			"video-1",
			"ver-1",
			cues,
			{ index, offset: 0 },
			{ index, offset: Array.from(cue.text).length },
		);
		const task: Task = {
			id: "seed",
			source_id: "src-1",
			material_id: "video-1",
			material_provenance: reference,
			text: cue.text,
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
		publish(task);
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
		if (path.endsWith("/material-provenance/matches"))
			return Response.json({ segments: [], truncated: false });
		if (path === "/api/sources/src-1/segments" && request.method === "POST") {
			const body: Schema["SegmentCreate"] = await request.json();
			savedDraft = body;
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
				.filter((item) => !identity || item.identity_sha256 === identity);
			const offset = Number(url.searchParams.get("offset"));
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
	const { browserPointer, browserKey } = window as Window & {
		browserPointer?: (events: object[]) => Promise<void>;
		browserKey?: (key: string) => Promise<void>;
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
		await until(() => {
			const { x, y } = point();
			return node.contains(document.elementFromPoint(x, y));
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
		} else await click(action);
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
		const surface = fullscreen
			? ".video-subtitle-overlay"
			: scene === "settings" || scene === "document"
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
			check(
				!!container.querySelector(
					'.video-stage-column[data-fullscreen="true"]',
				),
				"Panel Escape preserves fullscreen",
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
			await select(surface, "cue-3", "cue-3", false, "保存为学习片段");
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
				() => !!container.querySelector(".video-study-feedback"),
				"Hidden draft receives save receipt",
			);
			check(
				savedDraft?.material_provenance?.kind === "timed_text_v1" &&
					savedDraft.material_provenance.ranges[0]?.cue_id === "cue-1" &&
					!posts.length,
				"Saving over the translation limit keeps original cue and performs no translation",
			);
			await output("result-seed");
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
		latePost.release();
		lateDelete.release();
		staleRead.release();
		saveGate.release();
		planGate.release();
		dispose();
	}
}
