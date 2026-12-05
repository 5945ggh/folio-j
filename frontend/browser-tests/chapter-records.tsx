import { Route, Routes, useLocation } from "react-router";
import type { components } from "../src/api/schema";
import { projectPart } from "../src/materials/dom";
import { ankiRouteFixture } from "./anki-route-fixture";
import type { BrowserHarness } from "./harness";
import { inlinePerformance } from "./inline-performance";
import { inlineRecords } from "./inline-records";
import {
	marginRecordFixture,
	marginRecordTargets,
} from "./margin-record-targets";
import { readerBaseResponse } from "./reader-base-fixture";
import { fakeSpeech } from "./reader-speech-fixture";
import {
	translationRemoval,
	translationRemovalFixture,
} from "./translation-removal";
import { checkTranslationResultActions } from "./translation-result-actions";

type Schema = components["schemas"];
const timestamp = "2026-10-23T00:00:00Z";
const hash = "a".repeat(64);
const previewAnalyses: Schema["AnalysisDetail"][] = ["long", "short"].map(
	(kind) => ({
		id: `preview-${kind}`,
		segment_id: "saved",
		current_revision_id: `revision-${kind}`,
		revision_id: `revision-${kind}`,
		title: kind === "long" ? "完整长讲解" : "简短讲解",
		excerpt: "讲解回归",
		source_md:
			kind === "long"
				? `${Array.from({ length: 35 }, (_, index) => `第${index + 1}段讲解。这里说明句子结构与语境，完整阅读应能看到每一段。`).join("\n\n")}\n\n完整讲解终点。`
				: "短讲解正文。",
		sections: [],
		origin: "manual",
		normalizer_version: 1,
		parent_revision_id: null,
		run_id: null,
		warnings: [],
		created_at: timestamp,
		updated_at: kind === "long" ? "2026-10-24T00:00:00Z" : timestamp,
	}),
);

const paragraphs = [
	"春の風が静かな庭を通り抜ける。",
	"猫は縁側でゆっくりと目を開けた。",
	"遠くの空には淡い光が残っている。",
	"風が木の葉を揺らし、小さな音を立てた。",
];
const text = paragraphs.join("");
const reference = (index: number): Schema["MaterialProvenance"] => {
	const exact = paragraphs[index] ?? "";
	const start = paragraphs.slice(0, index).join("").length;
	return {
		kind: "epub_ranges_v1",
		contract_version: "1",
		material_id: "chapter-records",
		version_id: "v1",
		ranges: [
			{
				resource_id: "r",
				spine_index: 0,
				start,
				end: start + exact.length,
				exact,
				text_sha256: hash,
				prefix: "",
				suffix: "",
			},
		],
	};
};
const chapter: Schema["MaterialChapterResponse"] = {
	id: "chapter",
	material_id: "chapter-records",
	version_id: "v1",
	title: "本章记录回归",
	level: 0,
	resources: [
		{
			id: "r",
			text,
			text_sha256: hash,
			href: "chapter.xhtml",
			// Keep the independent record anchors separated in both reading directions.
			css: "p{margin:0;margin-block-end:1.8em}",
			html_attributes: { lang: "ja" },
			body_attributes: {},
		},
	],
	parts: [
		{
			resource_id: "r",
			spine_index: 0,
			start: 0,
			end: text.length,
			leaf_start: 0,
			leaf_end: 5,
			html: `<p><ruby><span data-locator-leaf="0">春</span><rt>はる</rt></ruby><span data-locator-leaf="1">${paragraphs[0]?.slice(1)}</span></p>${paragraphs
				.slice(1)
				.map(
					(value, i) =>
						`<p><span data-locator-leaf="${i + 2}">${value}</span></p>`,
				)
				.join("")}`,
		},
	],
};

function OpenedSegmentRoute() {
	const location = useLocation();
	return <output data-opened-segment={location.pathname + location.search} />;
}

export async function chapterRecords(h: BrowserHarness, preview = false) {
	const check: BrowserHarness["check"] = h.check;
	const params = new URLSearchParams(location.search);
	const anki = params.get("scene") === "anki" ? ankiRouteFixture() : null;
	const previewPanel = params.get("panel")?.replace(/-speech-ended$/, "");
	const inlineSuite = params.get("suite") === "inline-records";
	const removalSuite = params.get("suite") === "translation-removal";
	const marginSuite = params.get("suite") === "margin-record-targets";
	const marginFixture = marginSuite ? marginRecordFixture(chapter) : null;
	const marginAnalyses = marginFixture
		? previewAnalyses.map((analysis) => ({
				...analysis,
				segment_id: marginFixture.segments[0]?.segment_id ?? "",
			}))
		: [];
	const performanceSuite = inlineSuite && params.has("performance");
	const inlineParagraphs = removalSuite
		? [...paragraphs, paragraphs[1] ?? ""]
		: inlineSuite
			? [
					...paragraphs,
					...Array.from(
						{ length: performanceSuite ? 553 : 20 },
						(_, index) => `追加第${index}段。春の風が静かな庭を通り抜ける。`,
					),
				]
			: paragraphs;
	const inlineText = inlineParagraphs.join("");
	let inlineChapter =
		inlineSuite || removalSuite
			? {
					...chapter,
					resources: chapter.resources.map((resource) => ({
						...resource,
						text: inlineText,
						css: performanceSuite
							? "p{margin:0;line-height:2}"
							: removalSuite
								? "p{margin:0 0 1.8em}"
								: "p{margin:0 0 10em}",
					})),
					parts: chapter.parts.map((part) => ({
						...part,
						end: inlineText.length,
						leaf_end: 25,
						html:
							part.html +
							inlineParagraphs
								.slice(4)
								.map(
									(value, index) =>
										`<p><span data-locator-leaf="${index + 5}">${value}</span></p>`,
								)
								.join(""),
					})),
				}
			: chapter;

	if (performanceSuite) {
		// Split one canonical resource into three real reading frames, with marks
		// in the first frame and unrelated ordinary paragraphs in later frames.
		let offset = 0;
		inlineChapter = {
			...inlineChapter,
			parts: [0, 550, 553].map((start, index) => {
				const values = inlineParagraphs.slice(
					start,
					index === 2 ? undefined : [550, 553][index],
				);
				const length = values.join("").length;
				const part = {
					resource_id: "r",
					spine_index: 0,
					start: offset,
					end: offset + length,
					leaf_start: start * 4 + 1,
					leaf_end: (start + values.length) * 4 + 1,
					html: values
						.map(
							(value, paragraph) =>
								`<p>${Array.from({ length: 4 }, (_, leaf) => {
									const begin = Math.floor((value.length * leaf) / 4);
									const end = Math.floor((value.length * (leaf + 1)) / 4);
									return `<span data-locator-leaf="${(start + paragraph) * 4 + leaf + 1}">${value.slice(begin, end)}</span>`;
								}).join("")}</p>`,
						)
						.join(""),
				};
				offset += length;
				return part;
			}),
		};
	}

	if (marginFixture) inlineChapter = marginFixture.chapter;
	const detached = params.has("detached");
	const evicted = params.has("evicted");
	const direction =
		params.get("direction") === "vertical-rl" ? "vertical-rl" : "horizontal-tb";
	localStorage.clear();
	localStorage.setItem(
		"folio-reader-ui-v1",
		JSON.stringify({
			focus: false,
			theme: params.get("theme") === "dark" ? "black" : "white",
		}),
	);
	const speech = fakeSpeech();
	const checkPlaybackLayout =
		!preview &&
		params.toString() === "suite=chapter-records" &&
		innerWidth >= 1000;
	if (checkPlaybackLayout)
		Object.assign(window.speechSynthesis, { pause() {}, resume() {} });
	speech.setVoicesAvailable(
		checkPlaybackLayout ||
			(preview && !!params.get("panel")?.endsWith("-speech-ended")),
	);
	const [{ MaterialReader }, { targetIdentity }] = await Promise.all([
		import("../src/materials/MaterialReader"),
		import("../src/translation/state"),
	]);
	const references =
		marginFixture?.references ?? paragraphs.map((_, index) => reference(index));
	if (removalSuite) {
		const repeated = reference(1);
		const range = repeated.ranges[0];
		check(range, "Removal fixture requires a repeated source range");
		range.start = text.length;
		range.end = text.length + range.exact.length;
		references.push(repeated);
	}
	if (inlineSuite) {
		const partial = references[1]?.ranges[0];
		const cross = references[2]?.ranges[0];
		if (partial) {
			partial.start += 3;
			partial.end -= 3;
			partial.exact = text.slice(partial.start, partial.end);
		}
		if (cross) {
			cross.end = text.length - 3;
			cross.exact = text.slice(cross.start, cross.end);
		}
	}
	const identities = await Promise.all(references.map(targetIdentity));
	const results: Schema["TranslationResultResponse"][] = references.map(
		(material_provenance, index) => ({
			id: `result-${index}`,
			kind: "epub_ranges_v1",
			task_id: `task-${index}`,
			source_id: "source",
			material_id: "chapter-records",
			material_deleted: false,
			reader_deleted: false,
			material_provenance,
			identity_sha256: identities[index] ?? "",
			text:
				inlineSuite || removalSuite || marginSuite
					? (material_provenance.ranges[0]?.exact ?? "")
					: (paragraphs[index] ?? ""),
			translation:
				[
					"春风静静穿过庭院。",
					"猫在走廊上缓缓睁开眼睛。",
					"远处的天空还留着微光。",
					"风吹动树叶，发出细小的声音。",
					"同文异址的独立译文。",
				][index] ?? "",
			context_before: "",
			context_after: "",
			target_language: "简体中文",
			scheme_name: "默认翻译",
			model_id: "fixture",
			run_id: `run-${index}`,
			created_at: timestamp,
			adopted_segment_ids: removalSuite && index === 0 ? ["saved"] : [],
			chapter_id: "chapter",
			parts: [],
			scheme_id: "default",
			scheme_revision: 1,
			provider_name: "隔离回归",
			protocol: "chat_completions",
			prompt_version: "v1",
			temperature: null,
			reasoning_effort: null,
			max_output_tokens: 1000,
		}),
	);
	const first = results[0];
	check(first, "Fixture needs first translation");
	const historical = {
		...first,
		id: "result-historical",
		translation: "旧译：春天的风吹过安静的院子。",
		created_at: "2026-10-22T00:00:00Z",
	};
	const summaries: Schema["MaterialChapterTranslation"][] = results
		.slice(0, marginSuite ? undefined : 3)
		.map((result, index) => ({
			identity_sha256: result.identity_sha256,
			result_id: result.id,
			material_provenance: result.material_provenance,
			excerpt: result.text,
			translation_excerpt: inlineSuite
				? `摘要${index}，不是完整内容。`
				: result.translation,
			result_count: index === 0 ? 2 : 1,
			target_language: result.target_language,
			created_at: result.created_at,
		}));
	const removal = removalSuite
		? translationRemovalFixture(h, results, historical, summaries)
		: undefined;
	const pages: string[] = [];
	const generated: string[] = [];
	let allowGeneration = false;
	let generatedResult = false;
	let acceptedTask = false;
	let pendingObserved = false;
	let hideFromRecent = false;
	let evictedTaskReads = 0;
	const finishTask = () => {
		if (generatedResult) return;
		generatedResult = true;
		const latest = results[3];
		check(latest, "Fixture requires a new successful translation");
		summaries.push({
			identity_sha256: latest.identity_sha256,
			result_id: latest.id,
			material_provenance: latest.material_provenance,
			excerpt: latest.text,
			translation_excerpt: latest.translation,
			result_count: 1,
			target_language: latest.target_language,
			created_at: latest.created_at,
		});
	};
	const segment: Schema["MaterialChapterSegment"] = {
		segment_id: "saved",
		excerpt: first.text,
		material_provenance: first.material_provenance,
		created_at: timestamp,
	};
	const settings: Schema["ReadingSettings"] = {
		font_size: 22,
		line_height: 2,
		writing_mode: direction,
	};
	const book: Schema["MaterialResponse"] = {
		material_type: "book",
		id: "chapter-records",
		source_id: "source",
		title: "本章记录回归",
		version_id: "v1",
		contract_version: "1",
		product_sha256: hash,
		source_sha256: hash,
		created_at: timestamp,
		warnings: [],
		chapters: [
			{
				id: "chapter",
				title: chapter.title,
				level: 0,
				part_count: performanceSuite ? 3 : 1,
			},
			{ id: "chapter-two", title: "第二章", level: 0, part_count: 1 },
		],
		reading_position: {
			chapter_id: "chapter",
			resource_id: "r",
			version_id: "v1",
			part_index: 0,
			kind: "text",
			offset: 0,
			at_chapter_end: false,
			progress: 0,
			revision: 0,
			updated_at: timestamp,
			settings,
		},
	};
	const successfulTask: Schema["TranslationTaskResponse"] = {
		id: "task-3",
		source_id: "source",
		material_id: book.id,
		material_provenance: references[3] ?? reference(3),
		text: paragraphs[3] ?? "",
		context_before: "",
		context_after: "",
		created_at: timestamp,
		status: "succeeded",
		result_id: "result-3",
		run_id: "run-3",
		error: null,
	};
	const taskSnapshot = (): Schema["TranslationTaskResponse"] =>
		generatedResult
			? successfulTask
			: { ...successfulTask, status: "queued", result_id: null, run_id: null };
	h.mock(async (request) => {
		const removedResponse = await removal?.respond(request);
		if (removedResponse) return removedResponse;
		const url = new URL(request.url);
		const path = url.pathname;
		if (anki) {
			const response = await anki.respond(request);
			if (response) return response;
			if (path === "/api/dictionary") return Response.json({ ready: false });
			if (path === `/api/materials/${book.id}/readings`)
				return Response.json({
					material_id: book.id,
					version_id: book.version_id,
					generation_id: "generation",
					resources: [
						{
							resource_id: "r",
							text_sha256: hash,
							tokens: [
								{
									start: 2,
									end: 3,
									surface: "風",
									reading: "カゼ",
									normalized_form: "風",
									dictionary_form: "風",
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
			path === "/api/materials/chapter-records/translations"
		) {
			generated.push(path);
			check(
				allowGeneration,
				"Browsing chapter records must never generate a translation",
			);
			const body: Schema["TranslationCreate"] = await request.json();
			const latest = results[3];
			check(
				latest &&
					body.material_provenance.kind === "epub_ranges_v1" &&
					body.text === latest.text &&
					(await targetIdentity(body.material_provenance)) ===
						latest.identity_sha256,
				"Explicit selection translation must preserve exact source",
			);
			acceptedTask = true;
			if (!detached) finishTask();
			return Response.json(taskSnapshot());
		}
		if (path === "/api/translation-tasks/task-3") {
			if (hideFromRecent) evictedTaskReads++;
			return Response.json(taskSnapshot());
		}
		if (
			request.method === "GET" &&
			path === `/api/materials/${book.id}/chapters/chapter/segments`
		)
			return Response.json({
				items: marginFixture?.segments ?? [segment],
				next_cursor: null,
				unavailable_count: 0,
			});
		if (
			request.method === "GET" &&
			path === `/api/materials/${book.id}/chapters/chapter/translations`
		) {
			check(
				url.searchParams.get("version_id") === "v1",
				"Chapter translations must bind immutable version",
			);
			const after = url.searchParams.get("after") ?? "";
			pages.push(after);
			check(after === "" || after === "page-two", `Unexpected cursor ${after}`);
			return Response.json({
				items: (after ? summaries.slice(2) : summaries.slice(0, 2)).filter(
					(item) => !removal?.removed.has(item.identity_sha256),
				),
				next_cursor: after ? null : "page-two",
				unavailable_count: 0,
			});
		}
		if (
			path === `/api/materials/${book.id}/reading-position` &&
			request.method === "PUT"
		) {
			const update: Schema["ReadingPositionUpdate"] = await request.json();
			return Response.json({
				...update,
				progress: 0,
				revision: update.expected_revision + 1,
				updated_at: timestamp,
			});
		}
		if (marginFixture && path.startsWith("/api/segments/")) {
			const item = marginFixture.segments.find(
				(candidate) =>
					path === `/api/segments/${candidate.segment_id}` ||
					path === `/api/segments/${candidate.segment_id}/analyses`,
			);
			if (item)
				return Response.json(
					path.endsWith("/analyses")
						? item.segment_id === marginFixture.segments[0]?.segment_id
							? marginAnalyses
							: []
						: {
								id: item.segment_id,
								source_id: "source",
								text: item.excerpt,
								translation:
									item.segment_id === "margin-second"
										? ""
										: `片段 ${item.segment_id} 的保存译文。`,
								transcription: "",
								context_before: "",
								context_after: "",
								note: "",
								source_ref: "",
								revision: 0,
								text_sha256: hash,
								text_locked_at: null,
								created_at: timestamp,
								updated_at: timestamp,
								material_provenance: item.material_provenance,
							},
				);
		}
		if (path === "/api/segments/saved")
			return Response.json({
				id: "saved",
				source_id: "source",
				text: first.text,
				translation: "保存的片段译文。",
				transcription: "",
				context_before: "",
				context_after: "",
				note: "",
				source_ref: "",
				revision: 0,
				text_sha256: hash,
				text_locked_at: null,
				created_at: timestamp,
				updated_at: timestamp,
			});
		if (path === "/api/segments/saved/analyses")
			return Response.json(previewAnalyses);
		const previewAnalysis = (
			marginFixture ? marginAnalyses : previewAnalyses
		).find((item) => path === `/api/analyses/${item.id}`);
		if (previewAnalysis) return Response.json(previewAnalysis);
		if (path === "/api/settings/translation")
			return Response.json({
				id: "default",
				adapter: "llm",
				revision: 1,
				name: "默认翻译",
				model_id: "fixture",
				target_language: "简体中文",
				before_sentences: 3,
				after_sentences: 0,
				before_characters: 200,
				after_characters: 0,
				max_context_characters: 2000,
				max_target_characters: 2000,
			});
		if (
			request.method === "GET" &&
			path === "/api/materials/chapter-records/translations"
		) {
			const identity = url.searchParams.get("identity_sha256");
			if (!identity && acceptedTask && !generatedResult) pendingObserved = true;
			const omitFromRecent = !identity && hideFromRecent;
			return Response.json({
				results: (marginSuite
					? [...results, historical]
					: inlineSuite
						? []
						: [
								...results.slice(0, generatedResult && !omitFromRecent ? 4 : 3),
								historical,
							]
				).filter((result) => !identity || result.identity_sha256 === identity),
				tasks:
					acceptedTask &&
					!omitFromRecent &&
					(!identity || identity === identities[3])
						? [taskSnapshot()]
						: [],
				next_offset: null,
			});
		}
		const result = [...results, historical].find(
			(item) => path === `/api/translation-results/${item.id}`,
		);
		if (result) return Response.json(result);
		return readerBaseResponse(
			request.method,
			path,
			book,
			[inlineChapter, { ...inlineChapter, id: "chapter-two", title: "第二章" }],
			{ segmentCount: 1 },
		);
	});
	let dispose = await h.mount(
		<Routes>
			<Route path="/materials/:id" element={<MaterialReader />} />
			<Route path="/segments/:id" element={<OpenedSegmentRoute />} />
		</Routes>,
		"*",
		"/materials/chapter-records",
	);
	const button = (label: string, scope: ParentNode = h.container) => {
		const node = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
			(candidate) =>
				(candidate.getAttribute("aria-label") ??
					candidate.textContent?.trim()) === label,
		);
		check(node && !node.disabled, `Missing enabled button ${label}`);
		return node;
	};
	try {
		await h.until(
			() =>
				pages.includes("page-two") &&
				!!h.container
					.querySelector<HTMLIFrameElement>("iframe.material-part")
					?.contentDocument?.querySelector("[data-locator-leaf]"),
			"Reader and all chapter translation pages must load",
		);
		if (anki) {
			const doc = h.container.querySelector<HTMLIFrameElement>(
				"iframe.material-part",
			)?.contentDocument;
			const glyph = doc?.querySelector('[data-locator-leaf="0"]')?.firstChild;
			check(doc && glyph, "EPUB iframe has the selectable base text");
			const range = doc.createRange();
			range.setStart(glyph, 0);
			range.setEnd(glyph, 1);
			doc.getSelection()?.removeAllRanges();
			doc.getSelection()?.addRange(range);
			doc.dispatchEvent(new Event("selectionchange"));
			await h.until(
				() => !!h.container.querySelector('[aria-label="制卡（发送到 Anki）"]'),
				"Select original EPUB ruby base",
			);
			button("制卡（发送到 Anki）").click();
			const field = (id: string) =>
				h.container.querySelector<HTMLInputElement>(`#anki-f-${id}`);
			await h.until(
				() =>
					field("selection")?.value === "春" &&
					h.container.querySelector(".anki-sentence-focus-text")
						?.textContent === "春",
				"Original glyph and specific focus",
			);
			const meaning = field("meaning");
			check(meaning, "Meaning field available for adoption");
			meaning.focus();
			button("展开参考资料").click();
			await h.until(
				() => !!h.container.querySelector(".anki-ref-tabs"),
				"Open EPUB references",
			);
			const adopt = async (value: string) => {
				const action = () =>
					[...h.container.querySelectorAll(".anki-sense-row")]
						.find((row) => row.textContent.includes(value))
						?.querySelector("button");
				await h.until(() => !!action(), `Read full reference: ${value}`);
				const entry = action();
				check(entry, `Available reference: ${value}`);
				entry.click();
				await h.until(
					() => field("meaning")?.value.includes(value) === true,
					`Adopt exact reference: ${value}`,
				);
			};
			const refTab = (label: string) => {
				const tab = [
					...h.container.querySelectorAll<HTMLButtonElement>(".anki-ref-tab"),
				].find((item) => item.textContent.startsWith(label));
				check(tab, `Available reference tab: ${label}`);
				tab.click();
			};
			refTab("学习片段");
			await h.until(
				() => !!h.container.querySelector(".anki-ref-card-head button"),
				"Matching chapter record",
			);
			const toggle = h.container.querySelector<HTMLButtonElement>(
				".anki-ref-card-head button",
			);
			check(toggle, "Expandable chapter record");
			if (toggle.getAttribute("aria-expanded") === "false") toggle.click();
			await adopt("保存的片段译文。");
			refTab("翻译");
			await adopt(historical.translation);
			button("预览").click();
			await h.until(
				() => !!h.container.querySelector(".anki-preview-card-body rt"),
				"Preview EPUB ruby",
			);
			const labels = [
				...h.container.querySelectorAll(".anki-preview-card-body rt"),
			].map((item) => item.textContent);
			check(
				labels.includes("はる") && labels.includes("かぜ"),
				"Preview retains original 春 and automatic 風 readings",
			);
			button("关闭预览").click();
			button("发送到 Anki").click();
			await h.until(() => anki.exports.length === 1, "Send EPUB card");
			const values = anki.exports[0]?.fields;
			check(values, "EPUB export captured");
			const sentence = values.find((item) => item.id === "sentence");
			check(
				sentence?.value === first.text &&
					sentence.sentence_focus?.text === "春" &&
					JSON.stringify(sentence.sentence_ruby) ===
						JSON.stringify([
							{ start: 0, end: 1, reading: "はる" },
							{ start: 2, end: 3, reading: "かぜ" },
						]) &&
					String(values.find((item) => item.id === "meaning")?.value).includes(
						historical.translation,
					),
				"Sent sentence, both readings, focus and selected history match preview",
			);
			return "EPUB route: original and automatic ruby, selection focus, chapter record and historical translation in preview/export";
		}
		if (marginFixture)
			return await marginRecordTargets(
				h,
				marginFixture.segments,
				results,
				preview,
			);
		button("本章记录").click();
		await h.until(
			() => !!h.container.querySelector('[role="tab"]'),
			"Chapter records must expose study and translation tabs",
		);
		button("译文").click();
		await h.until(
			() =>
				summaries.every((item) =>
					h.container.textContent?.includes(item.translation_excerpt),
				),
			"Both pages must populate chapter translations",
		);
		const containedPanel = () => {
			const panel = h.container.querySelector<HTMLElement>(
				".reader-chapter-records",
			);
			check(panel, "Shared chapter record panel must render");
			const bounds = panel.getBoundingClientRect();
			check(
				bounds.left >= -1 &&
					bounds.right <= innerWidth + 1 &&
					bounds.top >= -1 &&
					bounds.bottom <= innerHeight + 1 &&
					panel.scrollWidth <= panel.clientWidth + 1,
				`Record panel must fit ${innerWidth}×${innerHeight} viewport: ${JSON.stringify(bounds.toJSON())}`,
			);
			const close = panel.querySelector(".reader-study-preview-close svg");
			const title = panel.querySelector(".reader-record-title");
			check(close && title, "Record header must have a vector close icon");
			const iconBounds = close.getBoundingClientRect();
			const titleBounds = title.getBoundingClientRect();
			check(
				Math.abs(
					iconBounds.top +
						iconBounds.height / 2 -
						(titleBounds.top + titleBounds.height / 2),
				) < 1,
				"Record close icon must share the title row's vertical centre",
			);
		};
		await new Promise<void>((resolve) =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
		);
		containedPanel();
		if (checkPlaybackLayout) {
			const { getSpeechController } = await import("../src/speech/browser");
			const playback = getSpeechController();
			const observed: Element[] = [];
			const observe = ResizeObserver.prototype.observe;
			ResizeObserver.prototype.observe = function (element, options) {
				if (element.matches(".device-speech-bar")) observed.push(element);
				observe.call(this, element, options);
			};
			try {
				playback.play({
					id: "record-layout-check",
					text: "朗読",
					label: "阅读选区",
				});
				await h.until(
					() => observed.length > 0,
					"Record layout must observe the actual playback bar",
				);
				const subscriptions = observed.length;
				speech.start();
				playback.pause();
				await h.until(
					() =>
						!!h.container.querySelector(
							'.device-speech-bar button[aria-label="继续朗读"]',
						),
					"Playback must pause with the bar still mounted",
				);
				playback.resume();
				playback.setRate(0.8);
				await new Promise(requestAnimationFrame);
				check(
					observed.length === subscriptions,
					"Pause, resume, and speed changes must keep the playback bar's layout observer",
				);
			} finally {
				ResizeObserver.prototype.observe = observe;
				playback.dismiss();
				speech.setVoicesAvailable(false);
			}
		}
		if (preview && previewPanel === "translation-removal") {
			const target = results[1];
			check(target, "Removal preview requires a saved target");
			button(`删除该处译文：${target.text}`).click();
			await h.until(
				() => !!h.container.querySelector("dialog[open]"),
				"Removal confirmation must open for preview",
			);
		}
		if (
			preview &&
			![
				"segment-chapter",
				"segment-contextual",
				"translation-chapter",
				"translation-contextual",
			].includes(previewPanel ?? "")
		)
			return "chapter records preview: real MaterialReader, paginated exact references, local API and silent speech";
		const frame = h.container.querySelector<HTMLIFrameElement>(
			"iframe.material-part",
		);
		const doc = frame?.contentDocument;
		check(frame && doc, "Missing real reader frame");
		if (removal) {
			const releaseReader = () => {
				dispose();
				dispose = () => {};
			};
			return await translationRemoval(h, doc, inlineText, results, removal, {
				chapter: inlineChapter,
				releaseReader,
				async remountReader() {
					releaseReader();
					dispose = await h.mount(
						<MaterialReader />,
						"/materials/:id",
						"/materials/chapter-records",
					);
					await h.until(
						() =>
							!!h.container
								.querySelector<HTMLIFrameElement>("iframe.material-part")
								?.contentDocument?.querySelector("[data-locator-leaf]"),
						"Remounted reader must load canonical source",
					);
					const next = h.container.querySelector<HTMLIFrameElement>(
						"iframe.material-part",
					)?.contentDocument;
					check(next, "Remounted reader requires an iframe document");
					return next;
				},
			});
		}
		if (inlineSuite) {
			button("本章记录").click();
			await h.until(
				() => !h.container.querySelector('[role="tab"]'),
				"Record list must close before source test",
			);
			if (performanceSuite) return await inlinePerformance(h, results);
			return await inlineRecords(
				h,
				doc,
				inlineText,
				inlineParagraphs,
				results,
				direction,
			);
		}
		check(
			projectPart(doc, text, 0).raw === text,
			"Ruby and record marks must preserve exact raw source projection",
		);
		check(
			doc.querySelector("rt")?.textContent === "はる",
			"Original ruby must survive record marks",
		);
		const registry = (
			doc.defaultView as unknown as {
				CSS: { highlights: Map<string, Set<Range>> };
			}
		).CSS.highlights;
		const projection = projectPart(doc, text, 0);
		const intervals = (name: string) =>
			[...(registry.get(name) ?? [])].map((range) => {
				const first = projection.entries.find(
					(entry) => entry.node === range.startContainer,
				);
				const last = projection.entries.find(
					(entry) => entry.node === range.endContainer,
				);
				check(
					first && last,
					"Native marks must retain raw source text boundaries",
				);
				return {
					start: first.start + range.startOffset,
					end: last.start + range.endOffset,
				};
			});
		const finishTranslationPreview = async () => {
			if (!params.get("panel")?.endsWith("-speech-ended")) return;
			button("朗读原文").click();
			await h.until(
				() => speech.utterances.length > 0,
				"Preview must use the silent local speech adapter",
			);
			speech.start();
			speech.end();
			await h.until(
				() =>
					!![
						...h.container.querySelectorAll(
							".translation-result-actions button",
						),
					].find((node) => node.textContent?.trim() === "重播原文"),
				"Completed preview speech must offer replay below the translation",
			);
		};
		const locateOriginal = async () => {
			const selected = results[0];
			check(selected, "Location regression needs its exact saved source");
			button("定位原文").click();
			await h.until(
				() =>
					!h.container.querySelector(".reader-chapter-records") &&
					intervals("folio-search").length > 0,
				"Locating a chapter record must close its panel and highlight original source",
			);
			const highlighted = intervals("folio-search");
			const ranges = selected.material_provenance.ranges;
			check(
				highlighted.every((interval) =>
					ranges.some(
						(range) =>
							interval.start >= range.start && interval.end <= range.end,
					),
				) &&
					highlighted.reduce(
						(total, interval) => total + interval.end - interval.start,
						0,
					) ===
						ranges.reduce((total, range) => total + range.end - range.start, 0),
				"Chapter location must highlight exactly the saved offsets, including ruby base characters",
			);
		};
		const solid = intervals("folio-study");
		const dashed = intervals("folio-translation");
		check(
			solid.length > 0 && dashed.length > 0,
			"Study and translation marks must both render native CSS ranges",
		);
		for (const study of solid)
			for (const translated of dashed)
				check(
					study.start >= translated.end || translated.start >= study.end,
					"Overlapping study and translation source must never draw two underlines",
				);
		const markSheet =
			doc.querySelector<HTMLStyleElement>("#folio-study-style")?.sheet;
		check(markSheet, "Record marks need an active stylesheet");
		const markRules = [...markSheet.cssRules].filter(
			(rule): rule is CSSStyleRule => rule.type === CSSRule.STYLE_RULE,
		);
		const verticalLines =
			doc.querySelector<SVGSVGElement>("#folio-study-lines");
		if (direction === "vertical-rl") {
			check(
				verticalLines?.getAttribute("aria-hidden") === "true",
				"Japanese vertical marks must have a decorative line layer",
			);
			check(
				doc.defaultView?.getComputedStyle(verticalLines).pointerEvents ===
					"none",
				"Vertical lines must preserve native selection and taps",
			);
			const paths = [...verticalLines.querySelectorAll("path")];
			check(
				paths.some((path) => !path.hasAttribute("stroke-dasharray")) &&
					paths.some((path) => path.getAttribute("stroke-dasharray") === "3 3"),
				"Vertical saved segments and translations must both have visible line paths",
			);
			check(
				paths.every((path) => path.getBBox().height > 0),
				"Vertical lines must follow nonempty source columns",
			);
		} else
			check(
				!verticalLines,
				"Horizontal records must use native underlines without an overlay",
			);
		const view = doc.defaultView;
		check(view, "Record marks require a live frame");
		for (const name of [
			"folio-study",
			"folio-study-active",
			"folio-translation",
			"folio-translation-active",
		]) {
			const rule = markRules.find(
				(rule) => rule.selectorText === `::highlight(${name})`,
			);
			check(rule, `Missing record style for ${name}`);
			check(
				!rule.style.color &&
					!rule.style.background &&
					!rule.style.backgroundColor,
				"Record decoration must preserve source glyph and background colors",
			);
			const painted = view.getComputedStyle(doc.body, `::highlight(${name})`);
			check(
				painted.textDecorationStyle ===
					(name.startsWith("folio-translation") ? "dashed" : "solid"),
				"Record style must distinguish learning segments from translations",
			);
			check(
				painted.textDecorationLine ===
					(direction === "vertical-rl" ? "none" : "underline"),
				"Horizontal native underlines and vertical overlay marks must not double paint",
			);
		}
		const canvas = doc.createElement("canvas");
		canvas.width = canvas.height = 1;
		const context = canvas.getContext("2d", { willReadFrequently: true });
		check(context, "Record mark paint parser unavailable");
		const markColor = (name: string) => {
			context.clearRect(0, 0, 1, 1);
			context.fillStyle = view.getComputedStyle(
				doc.body,
				`::highlight(${name})`,
			).textDecorationColor;
			context.fillRect(0, 0, 1, 1);
			return context.getImageData(0, 0, 1, 1).data;
		};
		const solidColor = markColor("folio-study");
		const translationColor = markColor("folio-translation");
		check(
			[0, 1, 2].every(
				(channel) =>
					Math.abs(
						(solidColor[channel] ?? 0) - (translationColor[channel] ?? 0),
					) <= 1,
			) &&
				(solidColor[0] ?? 0) > (solidColor[1] ?? 0) &&
				(solidColor[0] ?? 0) > (solidColor[2] ?? 0) &&
				solidColor[3] === 255 &&
				(translationColor[3] ?? 0) > 0 &&
				(translationColor[3] ?? 255) < 255,
			"Translation dash must share the segment red with lower emphasis in each theme",
		);
		const tabs = [...h.container.querySelectorAll('[role="tab"]')].map(
			(node) => node.getAttribute("aria-label") ?? node.textContent?.trim(),
		);
		check(
			tabs.includes("学习片段") && tabs.includes("译文"),
			"Chapter panel must retain both record kinds",
		);
		const summaryButtons = [
			...h.container.querySelectorAll<HTMLButtonElement>("button"),
		].filter((node) =>
			summaries.some((item) =>
				node.textContent?.includes(item.translation_excerpt),
			),
		);
		check(
			summaryButtons.length === 3,
			"Same exact source history must occupy one chapter list row",
		);
		check(
			summaryButtons.every((node, index) =>
				node.textContent?.includes(
					summaries[index]?.translation_excerpt ?? "MISSING",
				),
			),
			"Chapter translations must follow source order across pagination",
		);
		check(
			summaryButtons.every((node, index) => {
				const summary = summaries[index];
				return (
					summary &&
					node.innerText.includes(summary.excerpt) &&
					node.innerText.includes(summary.translation_excerpt) &&
					node.querySelector("time")?.dateTime === summary.created_at
				);
			}),
			"Translation list rows identify the exact original, latest translation and real saved time",
		);
		button("学习片段").click();
		await h.until(
			() =>
				!!h.container.querySelector(
					".reader-study-preview-candidates button time",
				),
			"Learning segment list must load its saved date",
		);
		const candidate = h.container.querySelector<HTMLButtonElement>(
			".reader-study-preview-candidates button",
		);
		check(candidate, "Chapter list needs the saved learning segment");
		const savedDate = candidate.querySelector("time");
		check(
			candidate.innerText.includes(segment.excerpt) &&
				!candidate.textContent?.includes("saved") &&
				!h.container
					.querySelector(".reader-study-preview-list")
					?.textContent?.includes("选择"),
			"Learning list must omit selection instructions and segment ID suffixes",
		);
		check(
			savedDate?.textContent ===
				new Date(timestamp).toLocaleString(undefined, {
					year: "numeric",
					month: "2-digit",
					day: "2-digit",
					hour: "2-digit",
					minute: "2-digit",
				}),
			"Learning list date must include year, month, day, hour and minute",
		);
		check(
			!h.container.querySelector(".reader-study-preview-open") &&
				!h.container.querySelector('[aria-label="返回学习片段列表"]'),
			"Learning segment list must omit detail navigation actions",
		);
		const candidateText = candidate.textContent;
		candidate.focus();
		candidate.click();
		const markdown = () =>
			h.container.querySelector<HTMLElement>(".reader-study-preview-markdown");
		await h.until(
			() => markdown()?.textContent?.includes("完整讲解终点。") === true,
			"Chapter learning segment must load the complete explanation",
		);
		check(
			h.container.querySelector(".reader-study-preview-analysis-heading h3")
				?.textContent === "讲解" &&
				!markdown()?.hasAttribute("data-clipped") &&
				getComputedStyle(markdown() as HTMLElement).maskImage === "none" &&
				getComputedStyle(markdown() as HTMLElement).maxHeight === "none",
			"Chapter explanation must display in full without a preview heading or fade",
		);
		const chapterBody = h.container.querySelector<HTMLElement>(
			".reader-record-body",
		);
		const chapterEnding = markdown()?.querySelector(
			".analysis-markdown:last-child > :last-child",
		);
		check(
			chapterBody &&
				chapterEnding &&
				chapterBody.scrollHeight > chapterBody.clientHeight,
			"Chapter learning segment needs a scrollable body for its full explanation",
		);
		chapterBody.scrollTop = chapterBody.scrollHeight;
		await h.until(() => {
			const ending = chapterEnding.getBoundingClientRect();
			const body = chapterBody.getBoundingClientRect();
			return ending.top >= body.top && ending.bottom <= body.bottom + 1;
		}, "Chapter explanation ending must be visible after scrolling to the bottom");
		chapterBody.scrollTop = 0;
		const checkSegmentActions = (canReturn: boolean) => {
			const panel = h.container.querySelector<HTMLElement>(
				".reader-chapter-records",
			);
			const open = panel?.querySelector<HTMLElement>(
				".reader-study-preview-open",
			);
			const tabs = panel?.querySelector<HTMLElement>('[role="tablist"]');
			const back = panel?.querySelector<HTMLElement>(
				'[aria-label="返回学习片段列表"]',
			);
			const heading = panel?.querySelector<HTMLElement>(
				".reader-record-title strong",
			);
			check(
				panel && open && tabs && heading,
				"Selected segment needs its host navigation actions",
			);
			const footer = panel.querySelector(".reader-study-preview-footer");
			check(
				footer?.contains(open) &&
					!tabs.contains(open) &&
					!!footer.querySelector(".reader-study-preview-metadata"),
				"Open segment must share the footer with saved metadata, separate from expansion and type tabs",
			);
			check(
				Boolean(back) === canReturn,
				"Only listed segment details may offer return to the list",
			);
			if (back) {
				const backBounds = back.getBoundingClientRect();
				const headingBounds = heading.getBoundingClientRect();
				check(
					panel.querySelector(":scope > header")?.contains(back) &&
						backBounds.right <= headingBounds.left + 1 &&
						Math.abs(
							(backBounds.top +
								backBounds.bottom -
								headingBounds.top -
								headingBounds.bottom) /
								2,
						) <= 3 &&
						!back.textContent?.includes("学习片段列表"),
					"Segment return icon must sit before the host title without adding visible label text",
				);
			}
		};
		checkSegmentActions(true);
		check(
			button("定位原文").closest(".reader-study-preview-original"),
			"Chapter segment location belongs beside its original quotation",
		);
		if (preview && previewPanel === "segment-chapter")
			return "chapter segment details preview: title return, footer open action, complete explanation";
		if (!preview) {
			await locateOriginal();
			button("本章记录").click();
			await h.until(
				() => !!h.container.querySelector('[role="tab"]'),
				"Chapter records must reopen after locating segment",
			);
			button("学习片段").click();
			await h.until(
				() =>
					!!h.container.querySelector(
						".reader-study-preview-candidates button",
					),
				"Located segment must remain in chapter list",
			);
			h.container
				.querySelector<HTMLButtonElement>(
					".reader-study-preview-candidates button",
				)
				?.click();
			await h.until(
				() => markdown()?.textContent?.includes("完整讲解终点。") === true,
				"Located segment must reopen its saved explanation",
			);
		}
		await h.until(
			() =>
				document.activeElement?.getAttribute("aria-label") ===
				"返回学习片段列表",
			"Selecting a learning list row must focus the host return icon",
		);
		button("返回学习片段列表").click();
		await h.until(
			() =>
				document.activeElement?.matches(
					".reader-study-preview-candidates button",
				) === true && document.activeElement.textContent === candidateText,
			"Returning from segment details must restore focus to the original list row",
		);
		check(
			!h.container.querySelector(".reader-study-preview-open"),
			"Returning to list must remove the open action",
		);
		(document.activeElement as HTMLButtonElement).click();
		await h.until(
			() => markdown()?.textContent?.includes("完整讲解终点。") === true,
			"Reopening the same row must load its explanation",
		);
		button("译文").click();
		await h.until(
			() => !!h.container.querySelector(".reader-record-translation"),
			"Translation tab must show its own rows",
		);
		check(
			[
				...h.container.querySelectorAll<HTMLElement>(
					'.reader-study-preview-open, [aria-label="返回学习片段列表"]',
				),
			].every((action) => !action.getClientRects().length),
			"Translation tab must not expose inactive segment navigation actions",
		);
		button("学习片段").click();
		await h.until(
			() => markdown()?.textContent?.includes("完整讲解终点。") === true,
			"Returning to segment tab must retain the selected details",
		);
		checkSegmentActions(true);
		const picker = h.container.querySelector<HTMLSelectElement>(
			".reader-study-preview-analysis select",
		);
		check(picker, "Long and short explanations must be selectable");
		picker.value = "preview-short";
		picker.dispatchEvent(new Event("change", { bubbles: true }));
		await h.until(
			() =>
				markdown()?.textContent?.includes("短讲解正文。") === true &&
				!markdown()?.hasAttribute("data-clipped"),
			"Chapter explanation switch must retain full display",
		);
		check(
			getComputedStyle(markdown() as HTMLElement).maskImage === "none" &&
				(markdown()?.scrollHeight ?? 0) <= (markdown()?.clientHeight ?? 0) + 1,
			"Short explanation must fit completely without fading",
		);
		picker.value = "preview-long";
		picker.dispatchEvent(new Event("change", { bubbles: true }));
		await h.until(
			() =>
				markdown()?.textContent?.includes("完整讲解终点。") === true &&
				!markdown()?.hasAttribute("data-clipped"),
			"Switching back must retain the complete chapter explanation",
		);
		check(
			!h.container.querySelector(
				".reader-chapter-records > header .reader-study-preview-actions [aria-expanded]",
			),
			"Chapter record header must omit expand and collapse actions",
		);
		button("关闭阅读记录").click();
		await h.until(
			() => !h.container.querySelector(".reader-chapter-records"),
			"Chapter list must close before testing contextual preview expansion",
		);
		// Narrow horizontal reading uses the full width, leaving no physical margin
		// entrance. Source taps there exercise inline translation in its own suite.
		if (innerWidth > 600 || direction === "vertical-rl") {
			await h.until(
				() =>
					!!h.container.querySelector(
						'.reader-study-margin[aria-label="打开此处译文"]',
					),
				"Reader with margin space must expose a pure translation entrance",
			);
			const pureTranslation = [
				...h.container.querySelectorAll<HTMLButtonElement>(
					'.reader-study-margin[aria-label="打开此处译文"]',
				),
			].sort((a, b) =>
				direction === "vertical-rl"
					? b.getBoundingClientRect().left - a.getBoundingClientRect().left
					: a.getBoundingClientRect().top - b.getBoundingClientRect().top,
			)[0];
			check(
				pureTranslation,
				"Fixture needs the first pure translation margin entrance",
			);
			pureTranslation.click();
			await h.until(
				() =>
					h.container.querySelector(".translation-output")?.textContent ===
					results[1]?.translation,
				"Pure translation margin must open its exact saved result without selecting an empty segment tab",
			);
			check(
				h.container.querySelector(".reader-record-title strong")
					?.textContent === "译文" &&
					!h.container.querySelector(".reader-record-tabs-row"),
				"Single-type contextual record must use its type as title and omit the entire tab row",
			);
			button("关闭阅读记录").click();
			await h.until(
				() => !h.container.querySelector(".reader-chapter-records"),
				"Single-type record must close before opening a mixed record",
			);
		}
		const overlapLeaf = doc.querySelector('[data-locator-leaf="1"]');
		check(
			overlapLeaf?.firstChild,
			"Fixture needs overlapping segment and translation source",
		);
		const tapRange = doc.createRange();
		tapRange.setStart(overlapLeaf.firstChild, 1);
		tapRange.setEnd(overlapLeaf.firstChild, 2);
		const tapOverlap = () => {
			const tapRect = tapRange.getBoundingClientRect();
			for (const type of ["pointerdown", "pointerup"])
				overlapLeaf.dispatchEvent(
					new PointerEvent(type, {
						bubbles: true,
						cancelable: true,
						pointerId: 1,
						isPrimary: true,
						pointerType: "mouse",
						button: 0,
						clientX: tapRect.left + tapRect.width / 2,
						clientY: tapRect.top + tapRect.height / 2,
					}),
				);
		};
		tapOverlap();
		await h.until(
			() =>
				h.container.querySelector(".reader-record-title strong")
					?.textContent === "此处记录" &&
				markdown()?.dataset.clipped === "true",
			"Contextual record must open the long explanation preview",
		);
		checkSegmentActions(false);
		check(
			!h.container.querySelector(".reader-record-locate-original"),
			"Contextual segment must omit redundant source location",
		);
		if (preview && previewPanel === "segment-contextual")
			return "contextual segment preview: direct details without return action, footer open action";
		const dragHeader = h.container.querySelector<HTMLElement>(
			".reader-chapter-records > header",
		);
		if (innerWidth > 600) {
			check(dragHeader, "Wide preview needs its movable header");
			dragHeader.focus();
			dragHeader.dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "ArrowLeft",
					bubbles: true,
					cancelable: true,
				}),
			);
			await h.until(
				() =>
					h.container.querySelector<HTMLElement>(".reader-chapter-records")
						?.dataset.readerCardManual === "true",
				"Keyboard movement must set a manual preview position",
			);
		}
		const manualPosition = h.container.querySelector<HTMLElement>(
			".reader-chapter-records",
		)?.style.left;
		button("展开").click();
		await h.until(
			() => !!h.container.querySelector(".reader-chapter-records.expanded"),
			"Preview must expand for full explanation reading",
		);
		await h.until(
			() => getComputedStyle(markdown() as HTMLElement).maxHeight === "none",
			"Expanded explanation must remove the compact height limit",
		);
		const expandedPanel = h.container.querySelector<HTMLElement>(
			".reader-chapter-records.expanded",
		);
		check(
			expandedPanel &&
				expandedPanel.getBoundingClientRect().height > innerHeight * 0.6 &&
				expandedPanel.getBoundingClientRect().height > 520,
			"Expanded sidebar must use available viewport height beyond former 520px and 60% caps",
		);
		checkSegmentActions(false);
		const body = h.container.querySelector<HTMLElement>(".reader-record-body");
		check(
			body && body.scrollHeight > body.clientHeight,
			"Long explanation must produce a scrollable full-reading body",
		);
		body.scrollTop = body.scrollHeight;
		await h.until(
			() => body.scrollTop > 0,
			"Full explanation must scroll to its end",
		);
		const lastParagraph = markdown()?.querySelector(
			".analysis-markdown:last-child > :last-child",
		);
		check(
			lastParagraph?.textContent === "完整讲解终点。",
			"Expanded reading must retain the complete explanation ending",
		);
		const endingBounds = lastParagraph.getBoundingClientRect();
		const bodyBounds = body.getBoundingClientRect();
		check(
			endingBounds.top >= bodyBounds.top &&
				endingBounds.bottom <= bodyBounds.bottom + 1,
			"Explanation ending must be visible when scrolled to the bottom",
		);
		button("收起").click();
		await h.until(
			() =>
				!h.container.querySelector(".reader-chapter-records.expanded") &&
				markdown()?.dataset.clipped === "true",
			"Return must restore the compact explanation preview",
		);
		check(
			h.container.querySelector<HTMLSelectElement>(
				".reader-study-preview-analysis select",
			)?.value === "preview-long" &&
				h.container
					.querySelector('[role="tab"][aria-label="学习片段"]')
					?.getAttribute("aria-selected") === "true" &&
				(h.container
					.querySelector(".reader-study-preview-original")
					?.textContent?.includes(first.text) ??
					false) &&
				(innerWidth <= 600 ||
					h.container.querySelector<HTMLElement>(".reader-chapter-records")
						?.style.left === manualPosition),
			"Return must preserve selected segment, explanation, tab and manual position",
		);
		checkSegmentActions(false);
		button("关闭阅读记录").click();
		await h.until(
			() => !h.container.querySelector(".reader-chapter-records"),
			"Close icon must dismiss the preview",
		);
		button("本章记录").click();
		await h.until(
			() => !!h.container.querySelector('[role="tab"]'),
			"Chapter records must reopen after close",
		);
		button("译文").click();
		await h.until(
			() => !!h.container.querySelector(".reader-record-translation"),
			"Translation rows must return after preview checks",
		);
		const firstRowText = summaryButtons[0]?.textContent;
		const firstSummary = h.container.querySelector<HTMLButtonElement>(
			".reader-record-translation",
		);
		firstSummary?.focus();
		firstSummary?.click();
		await h.until(
			() =>
				h.container
					.querySelector(".translation-output")
					?.textContent?.includes(first.translation) ?? false,
			"Chapter row must open its specified latest result",
		);
		await h.until(
			() =>
				document.activeElement?.getAttribute("aria-label") === "返回译文列表" &&
				h.container
					.querySelector(".reader-chapter-records > header")
					?.contains(document.activeElement) === true,
			"Keyboard activation of a translation row must focus its outer-header return control",
		);
		await new Promise<void>((resolve) =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
		);
		containedPanel();
		const backBounds = button("返回译文列表").getBoundingClientRect();
		const heading = h.container.querySelector<HTMLElement>(
			".reader-chapter-records > header strong",
		);
		check(
			heading,
			"Record header must retain its title next to the return arrow",
		);
		const headingBounds = heading.getBoundingClientRect();
		check(
			Math.abs(
				(backBounds.top + backBounds.bottom) / 2 -
					(headingBounds.top + headingBounds.bottom) / 2,
			) <= 3,
			"Outer-header return arrow and record title must share one visual row",
		);
		check(
			!h.container.querySelector(".translation-card.embedded > header"),
			"Embedded translation details must share the record header without an extra toolbar",
		);
		checkTranslationResultActions(h);
		check(
			button("定位原文").closest(".translation-original"),
			"Chapter translation location belongs beside its original quotation",
		);
		if (preview && previewPanel === "translation-chapter") {
			await finishTranslationPreview();
			return "chapter translation detail: completed result with shared actions and lightweight original location";
		}
		if (!preview) {
			await locateOriginal();
			button("本章记录").click();
			await h.until(
				() => !!h.container.querySelector('[role="tab"]'),
				"Chapter records must reopen after locating translation",
			);
			button("译文").click();
			await h.until(
				() => !!h.container.querySelector(".reader-record-translation"),
				"Located translation must remain in its chapter list",
			);
			const row = h.container.querySelector<HTMLButtonElement>(
				".reader-record-translation",
			);
			row?.focus();
			row?.click();
			await h.until(
				() =>
					document.activeElement?.getAttribute("aria-label") === "返回译文列表",
				"Reopening located translation restores detail-header focus",
			);
		}
		document.activeElement?.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
			}),
		);
		await h.until(
			() =>
				document.activeElement?.matches(".reader-record-translation") ===
					true && document.activeElement.textContent === firstRowText,
			"Escape from listed translation details must return and restore row focus",
		);
		(document.activeElement as HTMLButtonElement).click();
		await h.until(
			() =>
				document.activeElement?.getAttribute("aria-label") === "返回译文列表",
			"Reopening the focused row must restore detail-header focus",
		);
		const history = [...h.container.querySelectorAll("details")].find((node) =>
			node.querySelector("summary")?.textContent?.includes("历史译文"),
		);
		check(
			history && !history.hidden,
			"Fixed chapter records must expose historical translation details",
		);
		if (history) history.open = true;
		await h.until(
			() =>
				[
					...h.container.querySelectorAll<HTMLButtonElement>(
						".translation-history-item",
					),
				].some((node) => node.textContent?.includes(historical.translation)),
			"Exact-source history must remain reachable",
		);
		const historicalButton = [
			...h.container.querySelectorAll<HTMLButtonElement>(
				".translation-history-item",
			),
		].find((node) => node.textContent?.includes(historical.translation));
		check(
			historicalButton && !historicalButton.querySelector('[lang="ja"]'),
			"Exact-source history rows must omit the original already shown in details",
		);
		historicalButton?.click();
		await h.until(
			() =>
				h.container
					.querySelector(".translation-output")
					?.textContent?.includes(historical.translation) ?? false,
			"History click must open the exact selected result",
		);
		check(
			generated.length === 0,
			"Reading latest or historical records must never generate",
		);
		const backToList = button("返回译文列表");
		backToList.focus();
		backToList.click();
		await h.until(
			() =>
				document.activeElement?.matches(".reader-record-translation") ===
					true && document.activeElement.textContent === firstRowText,
			"Returning from translation details must restore focus to the original list row",
		);
		button("本章记录").click();
		await h.until(
			() => !h.container.querySelector('[role="tab"]'),
			"Chapter record panel must close before selecting fresh source",
		);

		tapOverlap();
		await h.until(
			() => h.container.querySelectorAll('[role="tab"]').length === 2,
			"One overlapping source tap must open a shared study/translation record entry",
		);
		button("学习片段").click();
		await h.until(
			() => h.container.textContent?.includes("保存的片段译文。") ?? false,
			"Shared entry must expose existing learning segment",
		);
		button("学习片段").focus();
		button("学习片段").dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "End",
				bubbles: true,
				cancelable: true,
			}),
		);
		await h.until(
			() =>
				h.container
					.querySelector(".translation-output")
					?.textContent?.includes(first.translation) ?? false,
			"Shared entry translation tab must expose latest result",
		);
		check(
			!h.container.querySelector('[aria-label="返回译文列表"]'),
			"A single direct source translation must not offer a return to a list",
		);
		checkTranslationResultActions(h);
		check(
			!h.container.querySelector(".reader-record-locate-original"),
			"Contextual translation must omit redundant source location",
		);
		containedPanel();
		if (preview && previewPanel === "translation-contextual") {
			await finishTranslationPreview();
			return "contextual translation detail: completed result with shared actions and no redundant origin return";
		}
		check(
			document.activeElement === button("译文"),
			"End key on the segment tab must select and focus the translation tab",
		);
		const detailSection = (label: string) =>
			[
				...h.container.querySelectorAll<HTMLDetailsElement>(
					".translation-card.embedded details",
				),
			].find((node) =>
				node.querySelector("summary")?.textContent?.includes(label),
			);
		const contextDetails = detailSection("前后文与设置");
		const historyDetails = detailSection("历史译文");
		check(
			contextDetails?.hidden && historyDetails?.hidden,
			"Compact contextual translation must keep context and history mounted but hidden",
		);
		checkTranslationResultActions(h);
		button("展开").click();
		await h.until(
			() => !contextDetails.hidden && !historyDetails.hidden,
			"Expanded contextual translation must expose context and history",
		);
		contextDetails.open = true;
		historyDetails.open = true;
		const contextualEditor = contextDetails.querySelector("textarea");
		check(
			contextualEditor,
			"Expanded contextual translation needs its context editor",
		);
		h.inputValue(contextualEditor, "展开收起后保留的语境草稿");
		const contextualHistory = [
			...historyDetails.querySelectorAll<HTMLButtonElement>(
				".translation-history-item",
			),
		].find((node) => node.textContent?.includes(historical.translation));
		check(
			contextualHistory,
			"Expanded contextual history must include the older translation",
		);
		contextualHistory.click();
		await h.until(
			() =>
				h.container.querySelector(".translation-output")?.textContent ===
				historical.translation,
			"Expanded contextual history must select the exact older translation",
		);
		button("收起").click();
		await h.until(
			() => contextDetails.hidden && historyDetails.hidden,
			"Collapsing contextual translation must hide its detail sections again",
		);
		check(
			contextualEditor.isConnected &&
				contextualEditor.value === "展开收起后保留的语境草稿" &&
				h.container.querySelector(".translation-output")?.textContent ===
					historical.translation,
			"Collapsing must preserve the mounted context draft and selected historical result",
		);
		button("学习片段").click();
		await h.until(
			() => markdown()?.textContent?.includes("完整讲解终点。") === true,
			"Mixed record must retain its selected explanation when returning from translation",
		);
		button("译文").click();
		await h.until(
			() =>
				h.container.querySelector(".translation-output")?.textContent ===
				historical.translation,
			"Mixed record must retain its selected historical translation when switching tabs",
		);
		button("展开").click();
		await h.until(
			() =>
				!contextDetails.hidden &&
				contextDetails.querySelector("textarea") === contextualEditor &&
				contextualEditor.value === "展开收起后保留的语境草稿",
			"Re-expanding must restore the same editor and its unsaved draft",
		);
		button("收起").click();
		h.container.querySelector(".translation-card.embedded")?.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
			}),
		);
		await h.until(
			() => !h.container.querySelector('[role="tab"]'),
			"Escape from single direct details must close the record entry",
		);
		const freshLeaf = doc.querySelector('[data-locator-leaf="4"]');
		check(freshLeaf, "Fixture needs unrecorded source paragraph");
		const selection = doc.getSelection();
		check(selection, "Reader frame needs native selection");
		const range = doc.createRange();
		range.selectNodeContents(freshLeaf);
		selection.removeAllRanges();
		selection.addRange(range);
		doc.dispatchEvent(new Event("selectionchange"));
		await h.until(
			() => !!h.container.querySelector('[aria-label="选区操作"]'),
			"Native selection must offer translation toolbar",
		);
		let pageRequestsBefore = pages.length;
		allowGeneration = true;
		const toolbar = h.container.querySelector('[aria-label="选区操作"]');
		check(toolbar, "Selection toolbar missing");
		button("翻译", toolbar).click();
		if (detached) {
			await h.until(
				() =>
					acceptedTask &&
					h.container
						.querySelector(
							".translation-card:not(.embedded) .translation-progress",
						)
						?.textContent?.trim() === "等待翻译",
				"Explicit selection must create a queued translation before leaving its target",
			);
			button("关闭翻译（后台继续）").click();
			const nextLeaf = doc.querySelector('[data-locator-leaf="2"]');
			check(nextLeaf, "Fixture needs another already translated target");
			range.selectNodeContents(nextLeaf);
			selection.removeAllRanges();
			selection.addRange(range);
			doc.dispatchEvent(new Event("selectionchange"));
			await h.until(
				() => !!h.container.querySelector('[aria-label="选区操作"]'),
				"Another exact source must offer translation after closing queued card",
			);
			const nextToolbar = h.container.querySelector('[aria-label="选区操作"]');
			check(nextToolbar, "Next target toolbar missing");
			button("翻译", nextToolbar).click();
			await h.until(
				() =>
					h.container
						.querySelector(".translation-output")
						?.textContent?.includes(results[1]?.translation ?? "MISSING") ??
					false,
				"Switching selection must remount card for existing second target without generation",
			);
			button("关闭翻译").click();
			if (evicted) {
				await h.until(
					() => pendingObserved,
					"Reader activity must first observe queued task before recent-window eviction",
				);
				hideFromRecent = true;
			}
			pageRequestsBefore = pages.length;
			finishTask();
		}
		await h.until(
			() => generatedResult && pages.length > pageRequestsBefore,
			detached
				? "Background success after leaving original target must refresh chapter record query"
				: "Successful new translation must refresh chapter record query",
		);
		await h.until(
			() =>
				intervals("folio-translation").some(
					(interval) => interval.end === text.length,
				),
			"New successful translation must gain a source underline without reopening reader",
		);
		check(
			Number(generated.length) === 1,
			"Only explicit selection action may generate once",
		);
		if (evicted)
			check(
				evictedTaskReads > 0,
				"Reader must recover evicted pending task through its task detail before refreshing marks",
			);
		const generationsBeforeSharedEdit = generated.length;
		const sharedLeaf = doc.querySelector('[data-locator-leaf="2"]');
		const sharedSelection = doc.getSelection();
		check(
			sharedLeaf && sharedSelection,
			"Fixture needs an already translated selectable paragraph",
		);
		const sharedRange = doc.createRange();
		sharedRange.selectNodeContents(sharedLeaf);
		const selectSharedTarget = async () => {
			sharedSelection.removeAllRanges();
			sharedSelection.addRange(sharedRange);
			doc.dispatchEvent(new Event("selectionchange"));
			await h.until(
				() => !!h.container.querySelector('[aria-label="选区操作"]'),
				"Existing source selection must expose translation action",
			);
			const actions = h.container.querySelector('[aria-label="选区操作"]');
			check(actions, "Existing source actions must render");
			button("翻译", actions).click();
			await h.until(
				() =>
					h.container.querySelector(".translation-output")?.textContent ===
					results[1]?.translation,
				"Existing source selection must show its saved translation",
			);
		};
		await selectSharedTarget();
		const floatingEditor = h.container.querySelector<HTMLTextAreaElement>(
			".translation-card textarea",
		);
		check(floatingEditor, "Original selection card must expose context editor");
		button("关闭翻译").click();
		button("本章记录").click();
		await h.until(
			() => !!h.container.querySelector('[role="tab"]'),
			"Chapter records must reopen",
		);
		button("译文").click();
		const sharedRow = [
			...h.container.querySelectorAll<HTMLButtonElement>(
				".reader-record-translation",
			),
		].find((node) =>
			node.textContent?.includes(results[1]?.translation ?? "MISSING"),
		);
		check(sharedRow, "Chapter records must expose the same selected source");
		sharedRow.click();
		await h.until(
			() =>
				!!h.container.querySelector(
					".reader-chapter-records .translation-card textarea",
				),
			"Chapter record details must mount its own context editor",
		);
		const embeddedEditor = h.container.querySelector<HTMLTextAreaElement>(
			".reader-chapter-records .translation-card textarea",
		);
		check(
			embeddedEditor && embeddedEditor !== floatingEditor,
			"Record details must use a second real translation host",
		);
		h.inputValue(embeddedEditor, "真实阅读器共享语境");
		await h.until(
			() => embeddedEditor.value === "真实阅读器共享语境",
			"Embedded context edit must render",
		);
		button("返回译文列表").click();
		button("本章记录").click();
		await h.until(
			() => !h.container.querySelector('[role="tab"]'),
			"Record details must close before returning to selection",
		);
		await selectSharedTarget();
		const reopenedEditor = h.container.querySelector<HTMLTextAreaElement>(
			".translation-card textarea",
		);
		check(
			reopenedEditor === floatingEditor,
			"Reader must retain the original floating translation host",
		);
		check(
			reopenedEditor?.value === "真实阅读器共享语境",
			`Reader selection must restore context edited through chapter records; saw ${JSON.stringify(reopenedEditor?.value)}`,
		);
		check(
			generated.length === generationsBeforeSharedEdit,
			"Reopening the same translated source must never generate",
		);
		button("关闭翻译").click();
		sharedSelection.removeAllRanges();
		doc.dispatchEvent(new Event("selectionchange"));
		await h.until(
			() => !h.container.querySelector('[aria-label="选区操作"]'),
			"Clearing the regression selection must restore native record tapping",
		);
		if (!inlineSuite) {
			button("阅读设置").click();
			await h.until(
				() =>
					!!h.container.querySelector('fieldset[aria-label="文字方向"] button'),
				"Reader settings must finish opening",
			);
			const writing = h.container.querySelector<HTMLFieldSetElement>(
				'fieldset[aria-label="文字方向"]',
			);
			check(writing, "Reader settings must expose writing direction");
			for (const mode of [
				"horizontal-tb",
				"vertical-rl",
				"horizontal-tb",
				direction,
			]) {
				button(mode === "horizontal-tb" ? "横排" : "竖排", writing).click();
				await h.until(
					() =>
						doc.defaultView?.getComputedStyle(doc.body).writingMode === mode &&
						Boolean(doc.querySelector("#folio-study-lines path")) ===
							(mode === "vertical-rl"),
					"Direction changes must repaint existing saved records",
				);
				await new Promise<void>((resolve) =>
					requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
				);
				check(
					projectPart(doc, text, 0).raw === text &&
						doc.documentElement.lang === "ja",
					"Direction changes must preserve exact Japanese source",
				);
				const layer = doc.querySelector<SVGSVGElement>("#folio-study-lines");
				if (layer) {
					const extent = [
						doc.body.scrollWidth,
						doc.body.scrollHeight,
						doc.documentElement.scrollWidth,
						doc.documentElement.scrollHeight,
					];
					layer.style.display = "none";
					check(
						JSON.stringify(extent) ===
							JSON.stringify([
								doc.body.scrollWidth,
								doc.body.scrollHeight,
								doc.documentElement.scrollWidth,
								doc.documentElement.scrollHeight,
							]),
						"Vertical line painting must not change document scroll extent",
					);
					layer.style.removeProperty("display");
					const viewport =
						h.container.querySelector<HTMLElement>(".reader-viewport");
					check(viewport, "Vertical reader must retain its scroll viewport");
					viewport.scrollTop = 100;
					doc.defaultView?.scrollTo(0, 100);
					check(
						viewport.scrollTop === 0 &&
							(doc.scrollingElement?.scrollTop ?? 0) === 0,
						"Vertical record lines must not introduce upward or downward scrolling",
					);
				}
			}
		}
		button("关闭阅读设置").click();
		await selectSharedTarget();
		const sourceCard = h.container.querySelector(
			".translation-card:not(.embedded)",
		);
		button("下一章").click();
		await h.until(
			() =>
				!!h.container.querySelector('.reader-viewport[aria-label="第二章"]'),
			"An open standalone translation must allow moving to another chapter",
		);
		check(
			sourceCard?.isConnected &&
				sourceCard.querySelector(".translation-output")?.textContent ===
					results[1]?.translation,
			"Changing chapters must retain the exact standalone result and its original chapter snapshot",
		);
		button("定位原文", sourceCard ?? undefined).click();
		await h.until(() => {
			const current = h.container.querySelector<HTMLIFrameElement>(
				"iframe.material-part",
			)?.contentDocument;
			return (
				!!h.container.querySelector(
					`.reader-viewport[aria-label="${chapter.title}"]`,
				) && !!current?.defaultView?.CSS.highlights.has("folio-search")
			);
		}, "Locating a retained standalone result must return to its original chapter and highlight it");
		const restoredDoc = h.container.querySelector<HTMLIFrameElement>(
			"iframe.material-part",
		)?.contentDocument;
		check(
			restoredDoc,
			"Original chapter must be mounted after standalone location",
		);
		const restoredProjection = projectPart(restoredDoc, text, 0);
		const located = [
			...(restoredDoc.defaultView?.CSS.highlights.get("folio-search") ?? []),
		];
		const expected = results[1]?.material_provenance.ranges[0];
		check(
			expected && located.length > 0,
			"Retained translation must carry an exact source range",
		);
		check(
			located.every((range) => {
				const start = restoredProjection.entries.find(
					(entry) => entry.node === range.startContainer,
				);
				const end = restoredProjection.entries.find(
					(entry) => entry.node === range.endContainer,
				);
				return (
					start &&
					end &&
					start.start + range.startOffset >= expected.start &&
					end.start + range.endOffset <= expected.end
				);
			}) &&
				located.reduce((total, range) => total + range.toString().length, 0) ===
					expected.end - expected.start,
			"Standalone cross-chapter location must highlight the saved exact offsets rather than current chapter lookalike text",
		);
		const chainOrigin = h.container.querySelector<HTMLButtonElement>(
			".reader-return-origin",
		);
		check(
			chainOrigin &&
				!chainOrigin.disabled &&
				chainOrigin.getAttribute("aria-label")?.includes(chapter.title),
			"Immediate cross-chapter lookup must retain the original jump-chain return point before sustained reading",
		);
		chainOrigin.click();
		await h.until(
			() =>
				!h.container.querySelector(".reader-return-origin") &&
				!!h.container.querySelector(
					`.reader-viewport[aria-label="${chapter.title}"]`,
				),
			"Returning must consume the original chain point and leave its original chapter presented",
		);
		button("本章记录").click();
		await h.until(
			() => !!h.container.querySelector('[role="tab"][aria-label="学习片段"]'),
			"Chapter list must reopen for the segment route assertion",
		);
		button("学习片段").click();
		await h.until(
			() =>
				!!h.container.querySelector(".reader-study-preview-candidates button"),
			"Learning list must load before opening selected explanation",
		);
		(
			h.container.querySelector<HTMLButtonElement>(
				".reader-study-preview-candidates button",
			) as HTMLButtonElement
		).click();
		await h.until(
			() =>
				!!h.container.querySelector(".reader-study-preview-analysis select"),
			"Saved segment must offer its explanation selector",
		);
		const finalPicker = h.container.querySelector<HTMLSelectElement>(
			".reader-study-preview-analysis select",
		);
		check(finalPicker, "Saved segment must expose selectable explanations");
		finalPicker.value = "preview-short";
		finalPicker.dispatchEvent(new Event("change", { bubbles: true }));
		await h.until(
			() => markdown()?.textContent?.includes("短讲解正文。") === true,
			"Selecting a different explanation must finish before opening the segment",
		);
		button("打开片段 →").click();
		await h.until(
			() =>
				h.container
					.querySelector("[data-opened-segment]")
					?.getAttribute("data-opened-segment") ===
				"/segments/saved?analysis=preview-short&revision=revision-short&chat=0",
			"Open segment must navigate with the selected explanation and exact revision",
		);
		return `chapter records ${direction} ${params.get("theme") ?? "light"} ${innerWidth}px${detached ? " detached completion" : ""}${evicted ? " evicted from recent" : ""}: chapter header without expand/collapse, clean record rows, minute dates, title-row list return with restored row focus, footer segment action with exact revision and hidden on translation/list, exact selected analysis/revision route, measured long/short clipping, full-height reading reaches ending, return preserves segment/analysis/tab/manual position, close icon, selection→chapter record→selection shares edited context with floating host kept mounted, two-page completeness, source order, one identity row, exact latest/history, no generation, ruby projection, single-type title without tab row, compact details hidden, expanded history/context with draft and selected result retained, shared overlap tabs, disjoint solid/dashed marks, ${detached ? "background" : "immediate"} success refreshes source marks`;
	} finally {
		if (!preview) dispose();
	}
}
