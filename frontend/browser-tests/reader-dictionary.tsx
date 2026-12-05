import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { Outlet } from "react-router";
import type { components } from "../src/api/schema";
import { FOCUS_TIMING } from "../src/materials/focus";
import { ankiRouteFixture } from "./anki-route-fixture";
import type { BrowserHarness } from "./harness";
import { readerBaseResponse } from "./reader-base-fixture";
import { defaultContextCopySettings } from "./reader-context-copy-fixture";

type Schema = components["schemas"];
const hash = "a".repeat(64);
const stamp = "2026-10-31T00:00:00Z";

/** Exercise the actual Reader, iframe glyph projection and nested dictionary cards without a network. */
export async function readerDictionary(h: BrowserHarness) {
	const params = new URLSearchParams(location.search);
	const optionsScene = params.get("scene") === "options";
	const backgroundDismissal = params.get("scene") === "background-dismissal";
	const basicsScene = params.get("scene") === "basics";
	const anki = basicsScene ? ankiRouteFixture() : null;
	const selectionLifecycle = params.get("scene") === "selection-lifecycle";
	const selectionScene =
		params.get("scene") === "selection" || selectionLifecycle;
	const ankiScene = selectionScene && !selectionLifecycle;
	const { MaterialReader } = await import("../src/materials/MaterialReader");
	const { readingsKey } = await import("../src/materials/api");
	const { SettingsPage } = await import("../src/settings/SettingsPage");
	const { updateDictionaryLibrary } = await import(
		"../src/dictionary/dictionary-api"
	);
	let readerClient: QueryClient | undefined;
	function ReaderUnderTest() {
		readerClient = useQueryClient();
		return <MaterialReader />;
	}
	const check: BrowserHarness["check"] = h.check;
	const image =
		"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aot0AAAAASUVORK5CYII=";
	const walkingSurface = basicsScene ? "歩け" : "歩く";
	const walkingReading = basicsScene ? "アルケ" : "アルク";
	const walkingSentence = `静かな道を${walkingSurface}。`;
	const paragraphs = [
		"猫が歩く。",
		...Array.from({ length: 36 }, (_, i) =>
			i === 17 ? "猫が歩く。" : walkingSentence,
		),
	];
	const text = paragraphs.join("");
	const chapter: Schema["MaterialChapterResponse"] = {
		id: "chapter",
		material_id: "dictionary",
		version_id: "v1",
		title: "第一章",
		level: 0,
		resources: [
			{
				id: "r",
				text,
				text_sha256: hash,
				href: "chapter.xhtml",
				css: "p{margin:0 0 1.5em}",
				html_attributes: {},
				body_attributes: {},
			},
		],
		parts: [
			{
				resource_id: "r",
				spine_index: 0,
				start: 0,
				end: Array.from(text).length,
				leaf_start: 0,
				leaf_end: paragraphs.length,
				html: `<img data-epub-image="45" width="44" height="44" style="position:absolute;right:12px;top:100px" src="${image}" alt="原文插图">${paragraphs
					.map(
						(value, i) =>
							`<p><span data-locator-leaf="${i}">${value}</span></p>`,
					)
					.join("")}`,
			},
		],
	};
	const book: Schema["MaterialResponse"] = {
		material_type: "book",
		id: "dictionary",
		source_id: "source",
		title: "查词试读",
		version_id: "v1",
		contract_version: "1",
		product_sha256: hash,
		source_sha256: hash,
		created_at: stamp,
		warnings: [],
		chapters: [{ id: "chapter", title: "第一章", level: 0, part_count: 1 }],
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
			updated_at: stamp,
			settings: {
				font_size: 22,
				line_height: 2,
				writing_mode: "horizontal-tb",
			},
		},
	};
	const saved: Schema["MaterialChapterSegment"][] = [
		{
			segment_id: "saved-cat",
			excerpt: "猫",
			created_at: stamp,
			material_provenance: {
				kind: "epub_ranges_v1",
				contract_version: "1",
				material_id: book.id,
				version_id: "v1",
				ranges: [
					{
						resource_id: "r",
						spine_index: 0,
						start: 0,
						end: 1,
						exact: "猫",
						text_sha256: hash,
						prefix: "",
						suffix: "",
					},
				],
			},
		},
		{
			segment_id: "other-record",
			excerpt: "静",
			created_at: stamp,
			material_provenance: {
				kind: "epub_ranges_v1",
				contract_version: "1",
				material_id: book.id,
				version_id: "v1",
				ranges: [
					{
						resource_id: "r",
						spine_index: 0,
						start: 5,
						end: 6,
						exact: "静",
						text_sha256: hash,
						prefix: "",
						suffix: "",
					},
				],
			},
		},
	];
	const segmentReads: string[] = [];
	const catReadings: Schema["MaterialReadingsResponse"] = {
		material_id: book.id,
		version_id: book.version_id,
		generation_id: "g1",
		resources: [
			{
				resource_id: "r",
				text_sha256: hash,
				tokens: [
					{
						start: 0,
						end: 1,
						surface: "猫",
						reading: "ネコ",
						normalized_form: "猫",
						dictionary_form: "猫",
						pos: ["名詞"],
						is_oov: false,
					},
				],
			},
		],
	};
	const requests: Schema["DictionaryLookupRequest"][] = [];
	let statusReads = 0;
	let statusResponses = 0;
	let lookupResponses = 0;
	let reimportedWithStyles = false;
	let activeDictionaryId: string | null = basicsScene ? null : "synthetic";
	let activeDictionaryTitle: string | null = basicsScene
		? null
		: "合成测试词典";
	let hold = false;
	const deferred: { release?: () => void } = {};
	let releaseStatus: (() => void) | undefined;
	let releaseReadings: (() => void) | undefined;
	h.mock(async (request) => {
		const path = new URL(request.url).pathname;
		const response = await anki?.respond(request);
		if (response) return response;
		if (ankiScene && path === "/api/anki/builtins") {
			const note = { id: "folio-j.vocabulary-recall", version: 2 };
			return Response.json({
				shared_css: "",
				note_types: [
					{
						...note,
						name: "Folio-J 词汇 v2",
						fields: ["Sentence", "PartOfSpeech"],
						card_templates: [],
					},
				],
				export_presets: [
					{
						id: "export.vocabulary",
						name: "词义回忆",
						note_type_ref: note,
						fields: [
							{
								id: "sentence",
								label: "原句",
								type: "text",
								source: "sentence",
								presentation: "common",
								target_field: "Sentence",
								multiline: true,
								required: false,
							},
							{
								id: "partOfSpeech",
								label: "词性",
								type: "text",
								source: "manual",
								presentation: "common",
								target_field: "PartOfSpeech",
								multiline: false,
								required: false,
							},
						],
					},
				],
			} satisfies Schema["AnkiBuiltins"]);
		}
		if (ankiScene && path === "/api/settings/anki/configurations")
			return Response.json([]);
		if (ankiScene && path === "/api/anki/catalog")
			return Response.json({
				endpoint: "http://localhost:8765",
				profile: "A",
				protocol: "v1",
				decks: [],
				note_types: [],
			});
		if (path === "/api/dictionary" && request.method === "GET") {
			statusReads++;
			if (selectionLifecycle && statusReads === 1)
				await new Promise<void>((resolve) => {
					releaseStatus = resolve;
				});
			statusResponses++;
			return Response.json({
				ready: activeDictionaryId !== null,
				dictionary_id: activeDictionaryId,
				title: activeDictionaryTitle,
				revision: activeDictionaryId ? "1" : null,
				entry_count: activeDictionaryId ? 3 : 0,
			});
		}
		if (path === "/api/dictionary/library" && request.method === "GET")
			return Response.json({
				dictionaries: activeDictionaryId
					? [
							{
								dictionary_id: activeDictionaryId,
								title: activeDictionaryTitle,
								revision: "1",
								entry_count: 3,
							},
						]
					: [],
				active_dictionary_id: activeDictionaryId,
			});
		if (path === "/api/dictionary/lookup" && request.method === "POST") {
			const input: Schema["DictionaryLookupRequest"] = await request.json();
			check(
				"expected_dictionary_id" in input &&
					input.expected_dictionary_id === activeDictionaryId,
				"Every lookup must freeze the active dictionary identity",
			);
			check(
				typeof input.auto_expand === "boolean" &&
					typeof input.assisted_ranking === "boolean",
				"Every body, selection and nested lookup must freeze both lookup options",
			);
			requests.push(input);
			if (hold)
				await new Promise<void>((resolve) => {
					deferred.release = resolve;
				});
			const identity = input.expected_dictionary_id;
			const root = input.text.startsWith("猫");
			const selected =
				selectionScene && input.selection_start != null
					? Array.from(input.text)
							.slice(input.selection_start, input.selection_end ?? undefined)
							.join("")
					: undefined;
			const withinWord =
				input.position === 4 && input.text.startsWith("静かな道を歩く");
			const term =
				selected ??
				(withinWord
					? input.auto_expand
						? "道を"
						: "を"
					: root
						? "猫"
						: input.text.includes("散歩")
							? "散歩"
							: "道");
			const reading =
				term === "猫"
					? "ネコ"
					: term === "散歩"
						? "サンポ"
						: term === "歩く"
							? "アルク"
							: "ミチ";
			const start = Array.from(
				input.text.slice(0, input.text.indexOf(term)),
			).length;
			check(
				start >= 0 && input.text.includes(term),
				"Mock lookup must find exact Japanese surface",
			);
			const end = start + Array.from(term).length;
			const analysis: Schema["DictionarySourceAnalysis"] = {
				start,
				end,
				surface: term,
				reading,
				components: [
					{
						start,
						end,
						surface: term,
						reading,
						dictionary_form: term,
						pos: ["名詞", "普通名詞", "一般", "*", "*", "*"],
						is_oov: false,
					},
				],
				inflection: [],
			};
			const walking =
				input.position === 5 && input.text.startsWith(walkingSentence);
			if (identity === null || walking) {
				lookupResponses++;
				if (walking)
					return Response.json({
						matches: [],
						analyses: [
							{
								start: 5,
								end: 7,
								surface: walkingSurface,
								reading: walkingReading,
								components: [
									{
										start: 5,
										end: 7,
										surface: walkingSurface,
										reading: walkingReading,
										dictionary_form: "歩く",
										pos: [
											"動詞",
											"一般",
											"*",
											"*",
											"五段-カ行",
											basicsScene ? "命令形" : "終止形-一般",
										],
										is_oov: false,
									},
								],
								inflection: [],
							},
						],
					} satisfies Schema["DictionaryLookupResponse"]);
				return Response.json({
					matches: [],
					analyses: [analysis],
				} satisfies Schema["DictionaryLookupResponse"]);
			}
			const match: Schema["DictionaryMatch"] = {
				id: term,
				dictionary_id: identity,
				term,
				surface: term,
				reading:
					term === "猫"
						? "ねこ"
						: term === "散歩"
							? "さんぽ"
							: term === "歩く"
								? "あるく"
								: "みち",
				start,
				end,
				definitions: [
					{
						tag: "p",
						lang: "ja",
						role: "def2",
						text: root ? "散歩をする動物。" : "道を歩くこと。",
					},
					{
						tag: "p",
						lang: "zh",
						role: "dfcn",
						style: reimportedWithStyles ? { fontWeight: "bold" } : null,
						text:
							withinWord && !input.assisted_ranking
								? "按原始顺序显示的释义。"
								: input.expected_dictionary_id === "synthetic"
									? "合成中文释义，用于检查排版。"
									: "第二本词典的独立释义。",
					},
					...Array.from({ length: 12 }, (): Schema["DictionaryNode"] => ({
						tag: "p",
						lang: "ja",
						role: "exam",
						text: "静かな道を歩く。",
					})),
				],
			};
			lookupResponses++;
			return Response.json({
				analyses: [analysis],
				matches:
					root && selected === undefined
						? [
								match,
								{
									...match,
									id: "cat-alternate-reading",
									reading: "マオ",
									definitions: [
										{
											tag: "p",
											lang: "ja",
											role: "def2",
											text: "別の読みの説明。",
										},
									],
								},
								{
									...match,
									id: "cat-particle",
									term: "猫が",
									surface: "猫が",
									end: start + 2,
									definitions: [
										{
											tag: "p",
											lang: "ja",
											role: "def2",
											text: "散歩の短い説明。",
										},
									],
								},
								{
									...match,
									id: "cat-walk",
									term: "猫が歩く",
									surface: "猫が歩く",
									end: start + 4,
								},
							]
						: [match],
			} satisfies Schema["DictionaryLookupResponse"]);
		}
		if (request.method === "GET" && path.startsWith("/api/segments/")) {
			const item = saved.find(
				(candidate) =>
					path === `/api/segments/${candidate.segment_id}` ||
					path === `/api/segments/${candidate.segment_id}/analyses`,
			);
			check(item, `Unknown saved record ${path}`);
			if (path.endsWith("/analyses")) return Response.json([]);
			segmentReads.push(item.segment_id);
			return Response.json({
				id: item.segment_id,
				source_id: "source",
				text: item.excerpt,
				translation:
					item.segment_id === "saved-cat"
						? "猫的已存记录译文"
						: "其他位置的记录",
				transcription: "",
				context_before: "",
				context_after: "",
				note: "",
				source_ref: "",
				revision: 0,
				text_sha256: hash,
				text_locked_at: null,
				created_at: stamp,
				updated_at: stamp,
			});
		}
		if (
			request.method === "GET" &&
			path === `/api/materials/${book.id}/chapters/chapter/segments`
		)
			return Response.json({
				items: saved,
				next_cursor: null,
				unavailable_count: 0,
			});
		if (request.method === "GET" && path === "/api/settings/context-copy")
			return Response.json(defaultContextCopySettings);
		if (
			request.method === "GET" &&
			path === `/api/materials/${book.id}/illustrations/locate`
		)
			return Response.json({
				material_id: book.id,
				version_id: "v1",
				total: 1,
				offset: 0,
				limit: 1,
				items: [
					{
						ordinal: 0,
						chapter_id: "chapter",
						chapter_title: "第一章",
						part_index: 0,
						spine_index: 0,
						resource_id: "r",
						image_id: 45,
						alt: "原文插图",
						content_url: "/browser-tests/dictionary-image-fixture.png",
					},
				],
			});
		if (
			request.method === "GET" &&
			path === `/api/materials/${book.id}/illustrations`
		)
			return Response.json({
				material_id: book.id,
				version_id: "v1",
				total: 0,
				offset: 0,
				limit: 40,
				items: [],
			});
		if (
			basicsScene &&
			request.method === "GET" &&
			path === `/api/materials/${book.id}/readings`
		) {
			await new Promise<void>((resolve) => {
				releaseReadings = resolve;
			});
			return Response.json(catReadings);
		}
		if (
			request.method === "PUT" &&
			path === `/api/materials/${book.id}/reading-position`
		) {
			const input: Schema["ReadingPositionUpdate"] = await request.json();
			return Response.json({
				...input,
				progress: 0,
				revision: input.expected_revision + 1,
				updated_at: stamp,
			});
		}
		return readerBaseResponse(request.method, path, book, [chapter], {
			sourceTitle: "离线来源",
			generationId: catReadings.generation_id,
			tokenCount: basicsScene ? 1 : 0,
		});
	});
	localStorage.clear();
	localStorage.setItem(
		"folio-reader-ui-v1",
		JSON.stringify({
			focus: backgroundDismissal,
			theme:
				optionsScene || selectionScene
					? params.get("theme") === "dark"
						? "black"
						: "white"
					: "system",
			dictionaryOpacity: selectionScene ? 72 : 20,
			marks: { studySegmentUnderlines: true, studySegmentMargins: false },
		}),
	);
	let dispose = await h.mount(
		<ReaderUnderTest />,
		"/materials/:id",
		"/materials/dictionary",
	);
	const button = (label: string, scope: ParentNode = h.container) => {
		const found = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
			(item) =>
				(item.getAttribute("aria-label") ?? item.textContent?.trim()) === label,
		);
		check(found && !found.disabled, `Missing enabled ${label}`);
		return found;
	};
	const pointer = (
		window as Window & { browserPointer?: (events: unknown[]) => Promise<void> }
	).browserPointer;
	check(pointer, "Browser runner must supply trusted pointer dispatch");
	const browserKey = (
		window as Window & {
			browserKey?: (
				key: "Tab" | "Escape" | "Shift",
				type?: "keyDown" | "keyUp",
			) => Promise<void>;
		}
	).browserKey;
	check(browserKey, "Dictionary focus needs native keyboard dispatch");
	const clickAt = async (x: number, y: number) => {
		await pointer([
			{ type: "mouseMoved", x, y },
			{ type: "mousePressed", x, y, button: "left", clickCount: 1 },
			{ type: "mouseReleased", x, y, button: "left", clickCount: 1 },
		]);
	};
	const glyphPoint = (
		element: Element,
		offset = 0,
		frame?: HTMLIFrameElement,
	) => {
		const node = element.firstChild;
		check(node?.nodeType === Node.TEXT_NODE, "Expected Japanese text node");
		const range = element.ownerDocument.createRange();
		range.setStart(node, offset);
		range.setEnd(node, offset + 1);
		const rect = range.getBoundingClientRect(),
			outer = frame?.getBoundingClientRect();
		return {
			x: (outer?.left ?? 0) + rect.left + rect.width / 2,
			y: (outer?.top ?? 0) + rect.top + rect.height / 2,
		};
	};
	const glyphClick = async (
		element: Element,
		offset = 0,
		frame?: HTMLIFrameElement,
	) => {
		const point = glyphPoint(element, offset, frame);
		await clickAt(point.x, point.y);
		return point;
	};
	const settle = () => new Promise((resolve) => setTimeout(resolve, 160));
	const key = (
		target: EventTarget,
		value: string,
		options: KeyboardEventInit = {},
	) =>
		target.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: value,
				bubbles: true,
				cancelable: true,
				...options,
			}),
		);
	const dragCard = async (card: HTMLElement, dx: number, dy: number) => {
		const header = card.querySelector<HTMLElement>(".dict-card-head");
		check(header, "Card must expose its title header");
		const box = header.getBoundingClientRect();
		const x = box.left + 28,
			y = box.top + 19;
		check(
			header.contains(document.elementFromPoint(x, y)) &&
				!document.elementFromPoint(x, y)?.closest("button"),
			"Drag must begin on a visible non-button part of the card header",
		);
		await pointer([
			{ type: "mouseMoved", x, y },
			{ type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 },
			{ type: "mouseMoved", x: x + dx, y: y + dy, button: "left", buttons: 1 },
			{
				type: "mouseReleased",
				x: x + dx,
				y: y + dy,
				button: "left",
				buttons: 0,
				clickCount: 1,
			},
		]);
		await settle();
	};
	const checkCardInViewport = (card: HTMLElement) => {
		const rect = card.getBoundingClientRect();
		check(
			rect.width > 0 &&
				rect.height > 0 &&
				rect.left >= 0 &&
				rect.top >= 0 &&
				rect.right <= window.innerWidth + 1 &&
				rect.bottom <= window.innerHeight + 1,
			`Active card must fit viewport: ${JSON.stringify(rect.toJSON())}`,
		);
	};
	const checkPager = async (card: HTMLElement) => {
		await settle();
		const next = button("下一个候选", card);
		check(
			/1\s*\/\s*3/.test(card.querySelector(".dict-pager")?.textContent ?? ""),
			"Candidate pages must count original ranges rather than dictionary entries",
		);
		check(
			card.textContent?.includes("別の読みの説明。") &&
				card.textContent.includes("マオ"),
			"Different entries and readings for one range must appear together on its page",
		);
		check(
			card.querySelectorAll(".dict-source").length === 1 &&
				card.querySelector(".dict-source")?.textContent?.includes("neko"),
			"A range with several headwords must show its own reading and romanization once",
		);
		const highlightedOriginal = () => {
			const frame = h.container.querySelector<HTMLIFrameElement>(
				"iframe.material-part",
			);
			const highlights = (
				frame?.contentWindow as (Window & { CSS: typeof CSS }) | null
			)?.CSS.highlights.get("folio-dictionary");
			return highlights
				? [...highlights].map((range) => range.toString()).join("")
				: "";
		};
		check(
			highlightedOriginal() === "猫",
			"First page must highlight its original range",
		);
		check(
			next.closest("header"),
			"Candidate paging must be in the card header",
		);
		const before = next.getBoundingClientRect();
		next.click();
		await h.until(
			() => card.getAttribute("aria-label") === "词卡 · 猫が",
			"Short candidate must replace long definition",
		);
		await settle();
		check(
			highlightedOriginal() === "猫が",
			"Paging must update actual iframe range to the short candidate",
		);
		check(
			!card.textContent?.includes("別の読みの説明。"),
			"Other-range page must replace all entries from the previous range",
		);
		const short = next.getBoundingClientRect();
		check(
			Math.abs(short.x - before.x) <= 1 && Math.abs(short.y - before.y) <= 1,
			`Header paging coordinates must remain stable on a short candidate: ${JSON.stringify({ before: before.toJSON(), after: short.toJSON(), card: card.getBoundingClientRect().toJSON() })}`,
		);
		next.click();
		await h.until(
			() => card.getAttribute("aria-label") === "词卡 · 猫が歩く",
			"Long candidate must replace short definition",
		);
		await settle();
		check(
			highlightedOriginal() === "猫が歩く",
			"Paging must update actual iframe range to the longer candidate",
		);
		const long = next.getBoundingClientRect();
		check(
			Math.abs(long.x - before.x) <= 1 && Math.abs(long.y - before.y) <= 1,
			"Header paging coordinates must remain stable after returning to a long candidate",
		);
		button("上一个候选", card).click();
		await h.until(
			() => card.getAttribute("aria-label") === "词卡 · 猫が",
			"Previous candidate must restore short definition",
		);
		button("上一个候选", card).click();
		await h.until(
			() => card.getAttribute("aria-label") === "词卡 · 猫",
			"Pager must return to initial candidate",
		);
		await settle();
	};

	try {
		await h.until(
			() =>
				!!h.container
					.querySelector<HTMLIFrameElement>("iframe.material-part")
					?.contentDocument?.querySelector("[data-locator-leaf]"),
			"Reader iframe must load",
		);
		await new Promise((resolve) => setTimeout(resolve, 200));
		check(statusReads === 0, "Dictionary status is fetched only on demand");
		if (selectionScene) {
			const frame = h.container.querySelector<HTMLIFrameElement>(
				"iframe.material-part",
			);
			const doc = frame?.contentDocument;
			const first = doc?.querySelector('[data-locator-leaf="0"]');
			const second = doc?.querySelector('[data-locator-leaf="1"]');
			const selection = doc?.getSelection();
			check(
				frame && doc && first && second && selection,
				"Selection fixture needs both original lines",
			);
			const toolbar = () =>
				h.container.querySelector<HTMLElement>('[aria-label="选区操作"]');
			const selectText = async (line: Element, start: number, end: number) => {
				const node = line.firstChild;
				check(
					node?.nodeType === Node.TEXT_NODE,
					"Selection needs original text",
				);
				const range = doc.createRange();
				range.setStart(node, start);
				range.setEnd(node, end);
				selection.removeAllRanges();
				selection.addRange(range);
				doc.dispatchEvent(new Event("selectionchange"));
				await h.until(
					() => !!toolbar(),
					"Native selection must open the toolbar",
				);
			};
			const lookup = () => {
				const tool = toolbar();
				check(tool, "Selection toolbar must be open");
				return button("查词", tool);
			};
			const card = (word: string) =>
				h.container.querySelector(
					`.dict-card[aria-label="词卡 · ${word}"] .dict-source`,
				);
			const checkRequest = (word: string) => {
				const input = requests.at(-1);
				check(
					input?.text === word &&
						input.selection_start === 0 &&
						input.selection_end === Array.from(word).length &&
						input.position == null,
					"Manual lookup must submit exactly the selected text and range",
				);
			};
			await selectText(first, 2, 4);
			if (selectionLifecycle) {
				lookup().click();
				await h.until(
					() => !!releaseStatus,
					"First manual lookup must load dictionary status on demand",
				);
				await selectText(second, 3, 4);
				check(
					releaseStatus,
					"Deferred dictionary status must be ready to release",
				);
				releaseStatus();
				await h.until(
					() => statusResponses === 1,
					"Old status request must complete",
				);
				await settle();
				check(
					!requests.length && !h.container.querySelector(".dict-card"),
					"Changing selection during status loading must retire the old lookup",
				);
				hold = true;
				lookup().click();
				await h.until(
					() => !!deferred.release,
					"New selection must reach the dictionary request",
				);
				checkRequest("道");
				button("关闭当前词卡").click();
				check(
					deferred.release,
					"Pending dictionary response must be ready to release",
				);
				deferred.release();
				await h.until(
					() => lookupResponses === 1,
					"Closed card's response must complete",
				);
				await settle();
				check(
					!h.container.querySelector(".dict-deck"),
					"A closed lookup must ignore its delayed response",
				);
				return "reader selection: changing selection discards pending status; closing card discards late lookup";
			}
			const tool = toolbar();
			check(
				tool,
				"Manual lookup must be available before loading dictionary status",
			);
			const actions = [...tool.querySelectorAll("button")].map(
				(item) => item.getAttribute("aria-label") ?? item.textContent?.trim(),
			);
			check(
				actions.join("|") ===
					"翻译|朗读|查词|带前后文复制|保存为学习片段|制卡（发送到 Anki）",
				"Selection actions must have the requested reading, copy, save and Anki order",
			);
			const copy = button("带前后文复制", tool);
			const save = button("保存为学习片段", tool);
			check(
				[copy, save].every((item) => {
					const divider = item.previousElementSibling;
					return (
						divider?.getAttribute("aria-hidden") === "true" &&
						divider.getBoundingClientRect().width > 0
					);
				}),
				"Visible dividers must separate the copy and save actions",
			);
			const lookupButton = lookup();
			const neutral = getComputedStyle(button("翻译", tool)).backgroundColor;
			check(
				!lookupButton.querySelector("svg") &&
					getComputedStyle(lookupButton).backgroundColor === neutral &&
					getComputedStyle(save).backgroundColor !== neutral,
				"Lookup must remain text-only and secondary while save stays emphasized",
			);
			const rect = lookupButton.getBoundingClientRect();
			await clickAt(rect.left + rect.width / 2, rect.top + rect.height / 2);
			await h.until(
				() => !!card("歩く"),
				"First manual lookup must open a card without opening dictionary settings",
			);
			check(
				card("歩く")?.closest(".dict-card")?.contains(document.activeElement),
				"Explicit reader selection lookup must focus the word card",
			);
			checkRequest("歩く");
			check(
				statusReads > 0 &&
					button("即时查词").getAttribute("aria-pressed") === "false" &&
					!h.container.querySelector(".dict-config"),
				"Manual lookup must leave automatic lookup off",
			);
			button("关闭当前词卡").click();
			selection.removeAllRanges();
			await glyphClick(first, 2, frame);
			const point = glyphPoint(second, 3, frame);
			await browserKey("Shift", "keyDown");
			await pointer([{ type: "mouseMoved", ...point, modifiers: 8 }]);
			await settle();
			await browserKey("Shift", "keyUp");
			check(
				requests.length === 1 && !h.container.querySelector(".dict-card"),
				"While mode is off, ordinary click and Shift hover must keep reading behavior",
			);
			button("即时查词").click();
			await h.until(
				() => !!h.container.querySelector(".dict-modes"),
				"Lookup settings must open",
			);
			button("点击查词").click();
			await selectText(second, 3, 4);
			lookup().click();
			await h.until(
				() => !!card("道"),
				"Manual lookup must still work in click mode",
			);
			checkRequest("道");
			button("关闭当前词卡").click();
			selection.removeAllRanges();
			check(
				readerClient && activeDictionaryId && activeDictionaryTitle,
				"词典状态已就绪",
			);
			reimportedWithStyles = true;
			await updateDictionaryLibrary(
				readerClient,
				{
					dictionaries: [
						{
							dictionary_id: activeDictionaryId,
							title: activeDictionaryTitle,
							revision: "1",
							entry_count: 3,
						},
					],
					active_dictionary_id: activeDictionaryId,
				},
				activeDictionaryId,
			);
			await selectText(second, 3, 4);
			lookup().click();
			await h.until(() => {
				const meaning = h.container.querySelector(
					'.dict-card [data-dict-role="dfcn"]',
				);
				return !!meaning && getComputedStyle(meaning).fontWeight === "700";
			}, "重新导入同一 ZIP 后，查同一词立即显示更新的词典样式");
			button("关闭当前词卡").click();
			await selectText(first, 2, 4);
			const cardAction = toolbar();
			check(cardAction, "Selection actions must be ready for Anki");
			button("制卡（发送到 Anki）", cardAction).click();
			await h.until(
				() =>
					h.container.querySelector(".anki-quote-inline")?.textContent ===
					"猫が歩く。",
				"Direct selection must expand to the verified original sentence",
			);
			check(
				h.container.querySelector(".anki-sentence-focus-text")?.textContent ===
					"歩く" &&
					h.container.querySelector<HTMLInputElement>("#anki-f-partOfSpeech")
						?.value === "",
				"Direct selection supplies a precise source range and leaves part of speech empty",
			);
			button("关闭制卡浮窗").click();
			if (params.has("capture")) {
				await selectText(first, 2, 4);
				await pointer([{ type: "mouseMoved", x: 1, y: 1 }]);
				await settle();
			}
			return "reader selection: first exact manual lookup while off; unchanged click/Shift mode, enabled-mode lookup and ordered toolbar";
		}
		button("即时查词").click();
		await h.until(
			() => !!h.container.querySelector(".dict-installed"),
			"Settings must read installed dictionary",
		);
		if (backgroundDismissal) {
			const x = 8;
			const y = innerHeight / 2;
			const reader = document.elementFromPoint(x, y);
			check(
				reader instanceof HTMLElement && reader.matches(".reader-r1"),
				"The tap must hit the reader gutter",
			);
			const toolsVisible = () => reader.dataset.toolsVisible === "true";
			check(toolsVisible(), "Reading tools must start visible");
			await clickAt(x, y);
			await h.until(
				() => !h.container.querySelector(".dict-config"),
				"Tapping the reader gutter must close dictionary settings",
			);
			await new Promise((resolve) =>
				setTimeout(resolve, FOCUS_TIMING.clickDelay + 16),
			);
			check(toolsVisible(), "The first tap must leave reading tools visible");
			await clickAt(x, y);
			await h.until(
				() => !toolsVisible(),
				"A second tap can hide reading tools after settings have closed",
			);
			return "reader gutter: the first tap dismisses dictionary settings, the next hides the toolbar";
		}
		const option = (label: string) => {
			const control = h.container.querySelector<HTMLInputElement>(
				`.dict-config input[aria-label="${label}"]`,
			);
			check(
				control && control.getAttribute("role") === "switch",
				`Missing accessible ${label} switch`,
			);
			return control;
		};
		check(
			option("自动扩展查词").checked && option("辅助排序").checked,
			"Old browser preferences must default both lookup options on",
		);
		for (const label of ["自动扩展查词", "辅助排序"]) {
			const help = button(`${label}说明`);
			const description = document.getElementById(
				help.getAttribute("aria-describedby") ?? "",
			);
			check(
				description?.classList.contains("sr-only") &&
					help.dataset.tooltip === description.textContent?.trim(),
				"Option descriptions must be available through help markers rather than visible paragraphs",
			);
		}
		if (optionsScene) {
			const menu = h.container.querySelector<HTMLElement>(".dict-config");
			check(menu, "Options preview needs an open menu");
			const box = menu.getBoundingClientRect();
			check(
				box.top >= 0 && box.bottom <= innerHeight,
				"The compact settings menu must stay within the viewport",
			);
			option("自动扩展查词").click();
			await h.until(
				() => !option("自动扩展查词").checked,
				"Short menu switch must remain usable",
			);
			const manage = menu.querySelector<HTMLAnchorElement>("a.dict-import");
			check(manage, "Menu must retain dictionary management");
			manage.scrollIntoView({ block: "nearest" });
			check(
				manage.getBoundingClientRect().bottom <= box.bottom,
				"Scrolling must reach the last menu action",
			);
			menu.scrollTop = 0;
			const context = document.createElement("canvas").getContext("2d");
			check(context, "Tooltip text measurement needs a canvas");
			const checkTooltip = async (help: HTMLButtonElement) => {
				await h.until(() => {
					const style = getComputedStyle(help, "::after");
					return style.visibility === "visible" && style.opacity === "1";
				}, "Help must display a fully visible tooltip");
				const style = getComputedStyle(help, "::after");
				const description = document
					.getElementById(help.getAttribute("aria-describedby") ?? "")
					?.textContent?.trim();
				check(
					description && style.content === JSON.stringify(description),
					"Tooltip must show the full accessible description",
				);
				context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
				const width = parseFloat(style.width);
				const height = parseFloat(style.height);
				const textWidth =
					width -
					parseFloat(style.paddingLeft) -
					parseFloat(style.paddingRight);
				const textHeight =
					height -
					parseFloat(style.paddingTop) -
					parseFloat(style.paddingBottom);
				const lineHeight = parseFloat(style.lineHeight);
				const neededLines = Math.ceil(
					context.measureText(description).width / (textWidth + 1),
				);
				check(
					textWidth > 0 && textHeight + 1 >= neededLines * lineHeight,
					`The ${width}×${height} tooltip background must fit the complete description`,
				);
			};
			for (const [label, beforeHelp] of [
				["自动扩展查词", button("Shift 悬停", menu)],
				["辅助排序", option("自动扩展查词")],
			] as const) {
				const help = button(`${label}说明`, menu);
				menu.scrollTop = 0;
				const marker = help.getBoundingClientRect();
				await pointer([
					{
						type: "mouseMoved",
						x: marker.left + marker.width / 2,
						y: marker.top + marker.height / 2,
					},
				]);
				check(help.matches(":hover"), "Pointer must activate the help marker");
				await checkTooltip(help);
				await pointer([{ type: "mouseMoved", x: 1, y: 1 }]);
				beforeHelp.focus({ preventScroll: true });
				await browserKey("Tab");
				check(
					help.matches(":focus-visible") && !help.matches(":hover"),
					"Tab must activate the help marker without pointer hover",
				);
				await checkTooltip(help);
			}
			if (params.has("capture")) await settle();
			return "dictionary options: complete help descriptions on hover/Tab, viewport scroll and independent switches";
		}
		check(
			!h.container.querySelector('.dict-config input[type="range"]'),
			"Dictionary settings must leave shared opacity in reading settings",
		);
		button("点击查词").click();
		await settle();
		check(
			!!h.container.querySelector(".dict-config") &&
				button("点击查词").getAttribute("aria-pressed") === "true",
			"Choosing lookup mode must keep dictionary settings open",
		);
		await browserKey("Escape");
		await h.until(
			() => !h.container.querySelector(".dict-config"),
			"Escape must close dictionary settings",
		);
		check(
			document.activeElement === button("即时查词"),
			"Closing dictionary settings with Escape must restore focus to its trigger",
		);
		const frame = h.container.querySelector<HTMLIFrameElement>(
			"iframe.material-part",
		);
		const leaf = frame?.contentDocument?.querySelector(
			'[data-locator-leaf="0"]',
		);
		check(frame && leaf, "Loaded reader original must remain mounted");
		if (basicsScene) {
			check(readerClient, "Reader must expose its real chapter cache");
			readerClient.setQueryData(
				readingsKey(book.id, book.version_id, "other-chapter", "g1"),
				catReadings,
			);
		}
		await glyphClick(leaf, 0, frame);
		if (basicsScene) {
			await h.until(
				() =>
					h.container
						.querySelector(".dict-source")
						?.textContent?.includes("neko") === true,
				"A first-time reader can enable lookup and see surface reading and romanization without a dictionary",
			);
			const card = h.container.querySelector<HTMLElement>(".dict-card");
			check(
				card?.getAttribute("aria-label") === "词卡 · 猫" &&
					card.textContent?.includes("读音与词形") &&
					card.querySelector(".dict-source")?.textContent?.includes("名詞") &&
					!card.querySelector(".dict-entry") &&
					requests[0]?.expected_dictionary_id === null,
				"An empty library must show a real source-analysis page with no dictionary entries",
			);
			checkCardInViewport(card);
			check(
				requests[0]?.tokens?.length === 0 && releaseReadings,
				"First lookup must work without borrowing the other chapter's tokens",
			);
			button("关闭当前词卡", card).click();
			releaseReadings();
			await h.until(
				() =>
					readerClient?.getQueryState(
						readingsKey(book.id, book.version_id, chapter.id, "g1"),
					)?.status === "success",
				"Late chapter readings must reach the cache",
			);
			check(
				frame.isConnected && frame.contentDocument === leaf.ownerDocument,
				"Receiving tokens must preserve the mounted reader document",
			);
			await glyphClick(leaf, 0, frame);
			await h.until(
				() => requests[1]?.tokens?.[0]?.surface === "猫",
				"Clicking the same glyph must send the newly arrived chapter token",
			);
			await h.until(
				() => Boolean(h.container.querySelector(".dict-card .dict-source")),
				"The new lookup must render its source details",
			);
			button("关闭当前词卡").click();
			const nextLeaf = frame.contentDocument?.querySelector(
				'[data-locator-leaf="1"]',
			);
			check(nextLeaf, "The next paragraph must be available for lookup");
			await glyphClick(nextLeaf, 5, frame);
			await h.until(
				() =>
					h.container
						.querySelector(".dict-card .dict-source")
						?.textContent?.includes("五段・カ行") === true,
				"The original verb must have known source morphology",
			);
			button("制卡").click();
			await h.until(
				() =>
					h.container.querySelector<HTMLInputElement>("#anki-f-partOfSpeech")
						?.value === "動詞・五段",
				"The dictionary card must pass the original verb's part of speech to the composer",
			);
			check(
				h.container.querySelector(".anki-quote-inline")?.textContent ===
					"静かな道を歩け。" &&
					h.container.querySelector(".anki-sentence-focus-text")
						?.textContent === "歩け",
				"The composer must focus the looked-up word in its verified enclosing sentence",
			);
			const meaning =
				h.container.querySelector<HTMLTextAreaElement>("#anki-f-meaning");
			check(anki && meaning, "Connected EPUB card");
			h.inputValue(meaning, "步行");
			button("发送到 Anki").click();
			await h.until(
				() => anki.exports.length === 1,
				"Send the root dictionary card",
			);
			const fields = anki.exports[0]?.fields;
			check(fields, "Root dictionary export captured");
			const sentence = fields.find((field) => field.id === "sentence");
			check(
				sentence?.sentence_focus?.start === 5 &&
					sentence.sentence_focus.end === 7 &&
					sentence.sentence_focus.text === "歩け" &&
					fields.find((field) => field.id === "selection")?.value === "歩け" &&
					fields.find((field) => field.id === "partOfSpeech")?.value ===
						"動詞・五段",
				"Word, exact focus and morphology survive export",
			);
			return "reader basics: late chapter tokens and dictionary-to-Anki export with original morphology and focus";
		}
		await h.until(
			() =>
				!!h.container.querySelector(
					'.dict-card[aria-label="词卡 · 猫"] .dict-definitions',
				),
			"Body click must open root card",
		);
		check(
			requests[0]?.position === 0 &&
				requests[0]?.text.startsWith("猫が歩く。") &&
				requests[0]?.auto_expand === true &&
				requests[0]?.assisted_ranking === true,
			"Actual iframe coordinates must reach dictionary input",
		);
		check(
			(
				frame.contentWindow as (Window & { CSS: typeof CSS }) | null
			)?.CSS.highlights.has("folio-dictionary"),
			"Root match must highlight actual original range",
		);
		const root = h.container.querySelector<HTMLElement>(
			'.dict-card[data-depth="0"]',
		);
		check(root, "Root card must render");
		check(
			root.contains(document.activeElement),
			"A new root card must receive keyboard focus",
		);
		await browserKey("Tab");
		await h.until(
			() =>
				root.contains(document.activeElement) &&
				document.activeElement instanceof HTMLButtonElement,
			"Tab from a new card must reach its first enabled action without leaving the card",
		);
		await checkPager(root);
		if (window.innerWidth >= 740) {
			const headerTitle = root.querySelector<HTMLElement>("h2");
			check(headerTitle, "Word title must provide card focus");
			headerTitle.focus();
			key(headerTitle, "ArrowLeft");
			await settle();
			check(
				root.getAttribute("aria-label") === "词卡 · 猫",
				"Left boundary must not wrap",
			);
			for (const options of [
				{ shiftKey: true },
				{ ctrlKey: true },
				{ altKey: true },
				{ metaKey: true },
				{ isComposing: true },
			])
				key(headerTitle, "ArrowRight", options);
			key(document.body, "ArrowRight");
			const selectedProse = root.querySelector('[data-dict-role="def2"]');
			check(selectedProse, "Selection guard needs Japanese prose");
			const range = document.createRange();
			range.selectNodeContents(selectedProse);
			document.getSelection()?.addRange(range);
			key(headerTitle, "ArrowRight");
			await settle();
			check(
				root.getAttribute("aria-label") === "词卡 · 猫",
				"Selection, composition, modifiers and outside UI must retain the candidate",
			);
			document.getSelection()?.removeAllRanges();
			const beforeKeys = root.getBoundingClientRect();
			key(headerTitle, "ArrowRight");
			await h.until(
				() => root.getAttribute("aria-label") === "词卡 · 猫が",
				"Focused right arrow must choose the next original range",
			);
			key(headerTitle, "ArrowRight");
			await h.until(
				() => root.getAttribute("aria-label") === "词卡 · 猫が歩く",
				"Repeated right arrow must reach the last range",
			);
			key(headerTitle, "ArrowRight");
			await settle();
			check(
				root.getAttribute("aria-label") === "词卡 · 猫が歩く",
				"Right boundary must not wrap",
			);
			check(
				Math.abs(root.getBoundingClientRect().left - beforeKeys.left) <= 1 &&
					Math.abs(root.getBoundingClientRect().top - beforeKeys.top) <= 1,
				"Arrow paging must keep the card position",
			);
			key(headerTitle, "ArrowLeft");
			await h.until(
				() => root.getAttribute("aria-label") === "词卡 · 猫が",
				"Left arrow must return one range",
			);
			key(headerTitle, "ArrowLeft");
			await h.until(
				() => root.getAttribute("aria-label") === "词卡 · 猫",
				"Left arrow must restore the initial range",
			);
			const beforeDrag = root.getBoundingClientRect();
			const beforeRequests = requests.length;
			await dragCard(root, 64, 38);
			const moved = root.getBoundingClientRect();
			check(
				Math.abs(moved.left - beforeDrag.left) > 20 &&
					Math.abs(moved.top - beforeDrag.top) > 20,
				"Dragging the desktop card header must move the word card",
			);
			check(
				requests.length === beforeRequests &&
					root.getAttribute("aria-label") === "词卡 · 猫" &&
					h.container.querySelectorAll(".dict-card").length === 1,
				"Header dragging must neither open a word nor page candidates",
			);
			checkCardInViewport(root);
			await checkPager(root);
			check(
				Math.abs(root.getBoundingClientRect().left - moved.left) <= 1 &&
					Math.abs(root.getBoundingClientRect().top - moved.top) <= 1,
				"Candidate paging must preserve the manually dragged position",
			);
			await dragCard(root, -2000, -2000);
			checkCardInViewport(root);
			const clamped = root.getBoundingClientRect();
			await dragCard(
				root,
				beforeDrag.left - clamped.left,
				beforeDrag.top - clamped.top,
			);
		}
		const originalBackground = getComputedStyle(root).backgroundColor;
		button("即时查词").click();
		await h.until(
			() => !!h.container.querySelector(".dict-config"),
			"Open word card must allow dictionary settings",
		);
		check(
			h.container
				.querySelector(".dict-config")
				?.contains(document.activeElement),
			"Opening dictionary settings must place keyboard focus inside the menu",
		);
		const syncOpacity = (value: number) => {
			const stored = JSON.parse(
				localStorage.getItem("folio-reader-ui-v1") ?? "{}",
			);
			localStorage.setItem(
				"folio-reader-ui-v1",
				JSON.stringify({ ...stored, dictionaryOpacity: value }),
			);
			window.dispatchEvent(
				new StorageEvent("storage", {
					key: "folio-reader-ui-v1",
					storageArea: localStorage,
				}),
			);
		};
		syncOpacity(84);
		await h.until(
			() => getComputedStyle(root).backgroundColor !== originalBackground,
			"Shared opacity changes must update existing cards immediately",
		);
		check(
			getComputedStyle(root).opacity === "1",
			"Background opacity must preserve opaque dictionary text",
		);
		syncOpacity(20);
		await h.until(
			() => getComputedStyle(root).backgroundColor === originalBackground,
			"Shared opacity must restore the chosen preference",
		);
		button("关闭查词设置").click();
		await h.until(
			() => !h.container.querySelector(".dict-config"),
			"Dictionary settings must close",
		);
		check(
			h.container.querySelector('.dict-card[data-depth="0"]') === root,
			"Closing dictionary settings must retain the opened word card",
		);
		const prose = root.querySelector<HTMLElement>('[data-dict-role="def2"]');
		check(prose, "Japanese definition must render");

		const childOrigin = await glyphClick(prose, 1);
		await h.until(
			() => h.container.querySelectorAll(".dict-card").length === 2,
			"Japanese definition click must open child card",
		);
		check(
			requests[1]?.text === "散歩をする動物。" &&
				requests[1]?.position === 1 &&
				requests[1]?.auto_expand === true &&
				requests[1]?.assisted_ranking === true,
			"Nested click must use Japanese definition and middle glyph offset",
		);
		const child = h.container.querySelector<HTMLElement>(
			'.dict-card[data-depth="1"]',
		);
		check(child, "Child card must exist");
		await settle();
		const a = root.getBoundingClientRect(),
			b = child.getBoundingClientRect();
		if (window.innerWidth < 740)
			check(
				b.top > a.top + 30 && b.left < a.right,
				"Narrow screen child must step down with parent exposed",
			);
		checkCardInViewport(child);
		if (window.innerWidth === 390) {
			const parentBefore = root.getBoundingClientRect(),
				childBefore = child.getBoundingClientRect();
			await dragCard(child, 0, parentBefore.top > 45 ? -28 : 28);
			const parentAfter = root.getBoundingClientRect(),
				childAfter = child.getBoundingClientRect();
			check(
				Math.abs(childAfter.top - childBefore.top) > 5 &&
					Math.abs(
						childAfter.top -
							childBefore.top -
							(parentAfter.top - parentBefore.top),
					) <= 1,
				"Dragging a compact foreground header must move parent and child together",
			);
			check(
				Math.abs(
					childAfter.top -
						parentAfter.top -
						(childBefore.top - parentBefore.top),
				) <= 1,
				"Compact dragging must preserve the exposed parent step",
			);
			checkCardInViewport(root);
			checkCardInViewport(child);
		}
		if (window.innerWidth >= 740) {
			check(
				!(
					childOrigin.x >= b.left &&
					childOrigin.x <= b.right &&
					childOrigin.y >= b.top &&
					childOrigin.y <= b.bottom
				),
				"Desktop child must leave its clicked Japanese glyph exposed when surrounding space is available",
			);
			for (let depth = 2; depth <= 3; depth++) {
				const parent = h.container.querySelector<HTMLElement>(
					`.dict-card[data-depth="${depth - 1}"]`,
				);
				const text = parent?.querySelector<HTMLElement>(
					'[data-dict-role="def2"]',
				);
				check(
					parent && text,
					`Depth ${depth} parent definition must remain available`,
				);
				const origin = await glyphClick(text);
				await h.until(
					() => h.container.querySelectorAll(".dict-card").length === depth + 1,
					`Desktop Japanese prose must open depth ${depth + 1}`,
				);
				await settle();
				const active = h.container.querySelector<HTMLElement>(
					`.dict-card[data-depth="${depth}"]`,
				);
				check(active, "Nested active card must exist");
				checkCardInViewport(active);
				const box = active.getBoundingClientRect();
				check(
					!(
						origin.x >= box.left &&
						origin.x <= box.right &&
						origin.y >= box.top &&
						origin.y <= box.bottom
					),
					`Deep desktop card must leave its actual clicked Japanese glyph exposed when space is available: ${JSON.stringify({ depth, origin, box: box.toJSON(), parents: [...h.container.querySelectorAll<HTMLElement>(".dict-card")].map((card) => card.getBoundingClientRect().toJSON()) })}`,
				);
				check(
					h.container.querySelector('.dict-card[data-depth="0"]') === root &&
						root.getBoundingClientRect().width > 0,
					"Deep desktop lookup must retain the earliest visible card and its DOM identity",
				);
			}
			const middle = h.container.querySelector<HTMLElement>(
				'.dict-card[data-depth="2"]',
			);
			const deepest = h.container.querySelector('.dict-card[data-depth="3"]');
			check(middle && deepest, "Middle card must have a descendant to close");
			check(
				middle.querySelectorAll(".dict-actions > button").length === 1,
				"Each card must expose only one close action beside its pager",
			);
			button("关闭当前词卡", middle).click();
			await h.until(
				() => h.container.querySelectorAll(".dict-card").length === 2,
				"Closing a middle card must dismiss that card and all descendants",
			);
			check(
				!middle.isConnected && !deepest.isConnected,
				"Closing a middle card must remove its entire branch",
			);
			check(
				h.container.querySelector('.dict-card[data-depth="1"]') === child,
				"Returning from deep lookup must preserve the second card DOM",
			);
		}
		const scroll = child.querySelector<HTMLElement>(".dict-scroll");
		check(scroll, "Child must own scroll container");
		scroll.scrollTop = 80;
		scroll.dispatchEvent(new Event("scroll"));
		check(
			h.container.querySelectorAll(".dict-card").length === 2,
			"Card scrolling must retain parent and child",
		);
		const trustedClick = async (label: string) => {
			const target = button(label);
			const box = target.getBoundingClientRect();
			await clickAt(box.left + box.width / 2, box.top + box.height / 2);
			await settle();
		};
		const settings = () =>
			h.container.querySelector('[role="dialog"][aria-label="阅读设置"]');
		const gallery = () =>
			h.container.querySelector(".reader-gallery-grid") ??
			[...h.container.querySelectorAll(".reader-query-dialog")].find((panel) =>
				panel.textContent?.includes("本书暂无可查看插图"),
			);
		const childScroll = scroll.scrollTop;
		const checkStack = (message: string) =>
			check(
				root.isConnected &&
					child.isConnected &&
					h.container.querySelectorAll(".dict-card").length === 2 &&
					scroll.scrollTop === childScroll,
				message,
			);
		await trustedClick("阅读设置");
		await h.until(
			() => !!settings(),
			"Reading settings must open beside cards",
		);
		checkStack(
			"Opening reading settings must preserve nested cards and scroll",
		);
		await trustedClick("插图库");
		await h.until(
			() => !!gallery() && !settings(),
			"Gallery must replace reading settings through the actual toolbar",
		);
		checkStack("Switching right panels must preserve nested cards and scroll");
		await browserKey("Escape");
		await h.until(
			() => !gallery(),
			"Escape must close the newer right panel first",
		);
		checkStack("Panel-first Escape must retain the nested dictionary stack");
		await trustedClick("阅读设置");
		await h.until(
			() => !!settings(),
			"Reading settings must reopen with cards",
		);
		await trustedClick("关闭阅读设置");
		await h.until(
			() => !settings(),
			"Close button must dismiss reading settings",
		);
		checkStack("Explicit panel close must preserve nested cards and scroll");
		await trustedClick("插图库");
		await h.until(
			() => !!gallery(),
			"Gallery must reopen before card activation",
		);
		let restoredChild = child;
		if (window.innerWidth >= 1280) {
			const childTitle = child.querySelector<HTMLElement>("h2");
			const rootTitle = root.querySelector<HTMLElement>("h2");
			check(childTitle && rootTitle, "Cards must expose titles for activation");
			const titleBox = childTitle.getBoundingClientRect();
			const parentBox = rootTitle.getBoundingClientRect();
			check(
				document
					.elementFromPoint(titleBox.left + 8, titleBox.top + 8)
					?.closest(".reader-query-dialog"),
				"Newer gallery must receive pointer input where it overlaps the child card",
			);
			check(
				root.contains(
					document.elementFromPoint(parentBox.left + 8, parentBox.top + 8),
				),
				"Card activation must use the visibly exposed parent title",
			);
			await clickAt(parentBox.left + 8, parentBox.top + 8);
			await settle();
			check(
				child.contains(
					document.elementFromPoint(titleBox.left + 8, titleBox.top + 8),
				),
				"Activating the exposed parent must bring cards above the overlapping gallery",
			);
			await clickAt(titleBox.left + 8, titleBox.top + 8);
			await browserKey("Escape");
			await h.until(
				() => !child.isConnected && root.isConnected,
				"Activating a card must let Escape unwind only the child",
			);
			check(gallery(), "Card-first Escape must preserve the right panel");
			await glyphClick(prose, 1);
			await h.until(
				() => h.container.querySelectorAll(".dict-card").length === 2,
				"Nested lookup must remain available while the right panel is open",
			);
			const opened = h.container.querySelector<HTMLElement>(
				'.dict-card[data-depth="1"]',
			);
			check(opened, "Nested lookup must restore its child");
			restoredChild = opened;
			check(
				gallery(),
				"Opening a nested word card must retain the right panel",
			);
		}
		await trustedClick("插图库");
		await h.until(
			() => !gallery(),
			"Toolbar toggle must close the retained gallery",
		);
		check(
			root.isConnected && restoredChild.isConnected,
			"Toggling the gallery must preserve both dictionary cards",
		);
		button("关闭当前词卡", restoredChild).click();
		await h.until(
			() => h.container.querySelectorAll(".dict-card").length === 1,
			"Back must restore parent card",
		);
		check(
			h.container.querySelector('.dict-card[aria-label="词卡 · 猫"]') === root,
			"Back must preserve parent DOM identity",
		);
		if (window.innerWidth >= 740) {
			button("下一个候选", root).click();
			await h.until(
				() => root.getAttribute("aria-label") === "词卡 · 猫が",
				"Parent must reach the second candidate",
			);
			button("下一个候选", root).click();
			await h.until(
				() => root.getAttribute("aria-label") === "词卡 · 猫が歩く",
				"Parent preservation regression needs a noninitial long candidate",
			);
			const parentProse = root.querySelector('[data-dict-role="def2"]');
			const parentScroll = root.querySelector<HTMLElement>(".dict-scroll");
			check(parentProse && parentScroll, "Parent must retain Japanese content");
			await glyphClick(parentProse, 1);
			await h.until(
				() => h.container.querySelectorAll(".dict-card").length === 2,
				"Noninitial candidate must support nested lookup",
			);
			parentScroll.scrollTop = 80;
			const savedScroll = parentScroll.scrollTop;
			check(
				savedScroll > 0,
				"Parent preservation regression needs scrolled text",
			);
			const active = h.container.querySelector<HTMLElement>(
				'.dict-card[data-depth="1"]',
			);
			check(active, "Child must provide its own close action");
			button("关闭当前词卡", active).click();
			await h.until(
				() => h.container.querySelectorAll(".dict-card").length === 1,
				"Closing a child must retain its parent",
			);
			await settle();
			check(
				h.container.querySelector('.dict-card[data-depth="0"]') === root &&
					root.getAttribute("aria-label") === "词卡 · 猫が歩く" &&
					/3\s*\/\s*3/.test(
						root.querySelector(".dict-pager")?.textContent ?? "",
					) &&
					parentScroll.scrollTop === savedScroll,
				"Closing a child must preserve parent DOM, candidate page and scroll position",
			);
		}
		if (window.innerWidth === 390) {
			button("下一个候选", root).click();
			await h.until(
				() => root.getAttribute("aria-label") === "词卡 · 猫が",
				"Bottom-edge regression needs a short parent candidate",
			);
			await settle();
			const shortBox = root.getBoundingClientRect();
			await dragCard(root, 0, window.innerHeight - 10 - shortBox.bottom);
			const shortPosition = root.getBoundingClientRect();
			check(
				shortPosition.bottom >= window.innerHeight - 15,
				"A short single card must remain draggable to the bottom edge",
			);
			const shortProse = root.querySelector<HTMLElement>(
				'[data-dict-role="def2"]',
			);
			check(shortProse, "Short parent must expose Japanese text for lookup");
			await glyphClick(shortProse, 1);
			await h.until(
				() => h.container.querySelectorAll(".dict-card").length === 2,
				"Bottom-edge parent must open its long child",
			);
			await settle();
			const bottomChild = h.container.querySelector<HTMLElement>(
				'.dict-card[data-depth="1"]',
			);
			const childScroll =
				bottomChild?.querySelector<HTMLElement>(".dict-scroll");
			check(
				bottomChild && childScroll,
				"Bottom-edge child must own its content",
			);
			check(
				childScroll.clientHeight >= 60 &&
					childScroll.scrollHeight > childScroll.clientHeight,
				"Opening a child after dragging a short card down must retain a readable scroll viewport",
			);
			childScroll.scrollTop = 80;
			check(
				childScroll.scrollTop > 0,
				"Bottom-edge child definitions must scroll",
			);
			check(
				bottomChild.getBoundingClientRect().top >
					root.getBoundingClientRect().top + 30,
				"Bottom-edge expansion must keep the parent step exposed",
			);
			checkCardInViewport(root);
			checkCardInViewport(bottomChild);
			const stackedTop = root.getBoundingClientRect().top;
			check(
				stackedTop < shortPosition.top - 5,
				"The taller stack must move upward from the manually dragged bottom position",
			);
			button("即时查词").click();
			await h.until(
				() => !!h.container.querySelector(".dict-config"),
				"Compact stack must allow lookup settings",
			);
			const previousRelease = deferred.release;
			hold = true;
			option("辅助排序").click();
			await h.until(
				() =>
					!!deferred.release &&
					deferred.release !== previousRelease &&
					!bottomChild.isConnected,
				"In-place refresh must drop the child while querying new options",
			);
			const retainsStackPosition = () =>
				root.isConnected &&
				Math.abs(root.getBoundingClientRect().top - stackedTop) <= 1;
			check(
				retainsStackPosition(),
				"Compact root must keep its visible top while refreshing",
			);
			deferred.release?.();
			hold = false;
			await h.until(
				() => root.getAttribute("aria-label") === "词卡 · 猫",
				"Compact root must resolve to the first page of the refreshed results",
			);
			check(
				retainsStackPosition(),
				"Compact root must keep its visible top after refresh",
			);
			option("辅助排序").click();
			await h.until(
				() => option("辅助排序").checked,
				"Restore assisted ranking after the compact refresh test",
			);
			button("关闭查词设置").click();
		}
		button("关闭当前词卡", root).click();
		await h.until(
			() => !h.container.querySelector(".dict-deck"),
			"Close must dismiss all cards",
		);
		check(
			!(
				frame.contentWindow as (Window & { CSS: typeof CSS }) | null
			)?.CSS.highlights.has("folio-dictionary"),
			"Close must clear root highlight",
		);
		const viewport = h.container.querySelector<HTMLElement>(".reader-viewport");
		const bottomLeaf = frame.contentDocument?.querySelector(
			'[data-locator-leaf="18"]',
		);
		check(
			viewport && bottomLeaf,
			"Bottom-anchor regression needs a later original paragraph",
		);
		viewport.scrollTop +=
			frame.getBoundingClientRect().top +
			bottomLeaf.getBoundingClientRect().top -
			window.innerHeight * 0.75;
		await settle();
		await glyphClick(bottomLeaf, 0, frame);
		await h.until(
			() =>
				!!h.container.querySelector(
					'.dict-card[aria-label="词卡 · 猫"] .dict-definitions',
				),
			"Near-bottom original must open a card above its anchor",
		);
		const above = h.container.querySelector<HTMLElement>(
			'.dict-card[data-depth="0"]',
		);
		check(above, "Near-bottom card must exist");
		await settle();
		check(
			above.getBoundingClientRect().bottom <=
				frame.getBoundingClientRect().top +
					bottomLeaf.getBoundingClientRect().top,
			"Near-bottom lookup must place the card above the clicked original",
		);
		await checkPager(above);
		button("关闭当前词卡", above).click();
		if (innerWidth === 1280) {
			const openOptions = async () => {
				button("即时查词").click();
				await h.until(
					() => !!h.container.querySelector(".dict-config"),
					"Bottom-anchor lookup must allow settings",
				);
			};
			await openOptions();
			option("自动扩展查词").click();
			await h.until(
				() => !option("自动扩展查词").checked,
				"Use an uncached option combination",
			);
			button("关闭查词设置").click();
			await h.until(
				() => !h.container.querySelector(".dict-config"),
				"Settings must close before the bottom lookup",
			);
			hold = true;
			const previousRelease = deferred.release;
			await glyphClick(bottomLeaf, 0, frame);
			await h.until(
				() => !!deferred.release && deferred.release !== previousRelease,
				"First result below the viewport midpoint must remain pending",
			);
			const pending = h.container.querySelector<HTMLElement>(
				'.dict-card[data-depth="0"]',
			);
			const releaseFirst = deferred.release;
			check(
				pending && releaseFirst,
				"Bottom lookup must expose its pending card",
			);
			await settle();
			const waitingTop = pending.getBoundingClientRect().top;
			await openOptions();
			option("辅助排序").click();
			await h.until(
				() => !!deferred.release && deferred.release !== releaseFirst,
				"Pending card must query under the new ranking option",
			);
			check(deferred.release, "Refreshed response must be releasable");
			deferred.release();
			hold = false;
			await h.until(
				() => !!pending.querySelector(".dict-definitions"),
				"Refreshed bottom lookup must render results in the same card",
			);
			check(
				Math.abs(pending.getBoundingClientRect().top - waitingTop) <= 1,
				"The first results of a refreshed lookup must keep the waiting card above its original glyph at the same position",
			);
			releaseFirst();
			button("关闭当前词卡", pending).click();
			await h.until(
				() => !h.container.querySelector(".dict-config"),
				"Closing the card must finish dismissing settings",
			);
			await openOptions();
			option("自动扩展查词").click();
			option("辅助排序").click();
			await h.until(
				() => option("自动扩展查词").checked && option("辅助排序").checked,
				"Restore both lookup options",
			);
			button("关闭查词设置").click();
		}
		viewport.scrollTop = 0;
		await settle();
		// There are no margin entrances: dictionary mode must still retain access to this exact saved mark.
		check(
			!h.container.querySelector(".reader-study-margin"),
			"Record lookup must work with margin entrances disabled",
		);
		await glyphClick(leaf, 0, frame);
		await h.until(
			() => !!h.container.querySelector(".dict-definitions"),
			"Saved mark must open dictionary in click mode",
		);
		button("查看记录 ↗").click();
		await h.until(
			() =>
				!!h.container
					.querySelector(".reader-chapter-records")
					?.textContent?.includes("猫的已存记录译文"),
			"Dictionary record action must open the exact saved cat record",
		);
		check(
			segmentReads.includes("saved-cat") &&
				!segmentReads.includes("other-record"),
			"Record action must not load the unrelated chapter record",
		);
		check(
			!h.container.querySelector(".dict-deck"),
			"Record action must dismiss dictionary cards",
		);
		button("关闭阅读记录").click();
		button("即时查词").click();
		await h.until(
			() => !!h.container.querySelector(".dict-modes"),
			"Dictionary mode controls must open",
		);
		button("Shift 悬停").click();
		if (window.innerWidth >= 740) {
			await glyphClick(leaf, 2, frame);
			check(
				document.activeElement === frame,
				"The original iframe must own focus before pressing Shift",
			);
			await browserKey("Shift", "keyDown");
			await pointer([
				{ type: "mouseMoved", ...glyphPoint(leaf, 0, frame), modifiers: 8 },
			]);
			await h.until(
				() =>
					!!h.container.querySelector(
						'.dict-card[aria-label="词卡 · 猫"] .dict-definitions',
					),
				"Shift hover must open the original word before testing nested hover",
			);
			const hoverRoot = h.container.querySelector<HTMLElement>(
				'.dict-card[data-depth="0"]',
			);
			const hoverProse = hoverRoot?.querySelector<HTMLElement>(
				'[data-dict-role="def2"]',
			);
			check(hoverRoot && hoverProse, "Shift hover needs Japanese root prose");
			check(
				document.activeElement === frame &&
					getComputedStyle(hoverRoot).animationName === "none",
				"Hover lookup must keep iframe focus and skip the card entrance animation",
			);
			const beforeRelease = requests.length;
			await pointer([
				{ type: "mouseMoved", ...glyphPoint(leaf, 2, frame), modifiers: 8 },
			]);
			await browserKey("Shift", "keyUp");
			await new Promise((resolve) => setTimeout(resolve, 400));
			check(
				requests.length === beforeRelease && hoverRoot.isConnected,
				"Releasing Shift in the focused iframe must cancel the pending hover and retain the card",
			);
			hoverRoot.focus({ preventScroll: true });
			await pointer([{ type: "mouseMoved", ...glyphPoint(leaf, 0, frame) }]);
			await browserKey("Shift", "keyDown");
			let releasedOutsideFrame = false;
			const released = (event: KeyboardEvent) => {
				if (event.key === "Shift" && event.isTrusted)
					releasedOutsideFrame = true;
			};
			document.addEventListener("keyup", released, { once: true });
			await pointer([
				{ type: "mouseMoved", ...glyphPoint(leaf, 2, frame), modifiers: 8 },
			]);
			await browserKey("Shift", "keyUp");
			await new Promise((resolve) => setTimeout(resolve, 400));
			document.removeEventListener("keyup", released);
			check(
				releasedOutsideFrame &&
					requests.length === beforeRelease &&
					hoverRoot.isConnected,
				"Releasing Shift in the focused outer card must cancel pending iframe hover and preserve the opened card",
			);
			const chinese = hoverRoot.querySelector<HTMLElement>(
				'[lang="zh"][data-dict-role="dfcn"]',
			);
			check(chinese, "Hover cancellation needs a Chinese definition");
			const hoverPoint = glyphPoint(hoverProse, 1);
			await pointer([
				{ type: "mouseMoved", ...hoverPoint, modifiers: 8 },
				{ type: "mouseMoved", ...glyphPoint(chinese), modifiers: 8 },
			]);
			await new Promise((resolve) => setTimeout(resolve, 400));
			check(
				h.container.querySelectorAll(".dict-card").length === 1,
				"Moving into Chinese prose must cancel a pending Japanese hover and keep Chinese selectable",
			);
			await pointer([
				{ type: "mouseMoved", ...hoverPoint, modifiers: 8 },
				{ type: "mouseMoved", x: 1, y: 1, modifiers: 8 },
			]);
			await new Promise((resolve) => setTimeout(resolve, 400));
			check(
				h.container.querySelectorAll(".dict-card").length === 1,
				"Leaving the card must cancel a pending nested hover",
			);
			await pointer([{ type: "mouseMoved", ...hoverPoint, modifiers: 8 }]);
			document.dispatchEvent(
				new KeyboardEvent("keyup", { key: "Shift", bubbles: true }),
			);
			await new Promise((resolve) => setTimeout(resolve, 400));
			check(
				h.container.querySelectorAll(".dict-card").length === 1,
				"Releasing Shift must cancel pending nested hover",
			);
			await pointer([
				{ type: "mouseMoved", ...glyphPoint(hoverProse, 1), modifiers: 8 },
			]);
			await h.until(
				() => h.container.querySelectorAll(".dict-card").length === 2,
				"Shift hover on Japanese card prose must open a child without clicking",
			);
			const hoverChild = h.container.querySelector<HTMLElement>(
				'.dict-card[data-depth="1"]',
			);
			check(hoverChild, "Nested Shift card must exist");
			await pointer([{ type: "mouseMoved", ...hoverPoint, modifiers: 0 }]);
			await settle();
			check(
				hoverChild.isConnected,
				"Releasing Shift must preserve an already opened child",
			);
			check(
				document.activeElement === hoverRoot &&
					getComputedStyle(hoverChild).animationName === "none",
				"Nested hover must keep the parent focus and skip the child entrance animation",
			);
			hoverChild.focus({ preventScroll: true });
			key(document.activeElement ?? document.body, "ArrowRight");
			await settle();
			check(
				hoverRoot.getAttribute("aria-label") === "词卡 · 猫" &&
					hoverChild.isConnected,
				"A child at its candidate boundary must not page its parent",
			);
			const parentTitle = hoverRoot.querySelector<HTMLElement>("h2");
			check(parentTitle, "Parent title must remain accessible");
			const parentTitleBox = parentTitle.getBoundingClientRect();
			await clickAt(parentTitleBox.left + 8, parentTitleBox.top + 8);
			check(
				hoverRoot.contains(document.activeElement),
				"Clicking the parent header must focus the parent card",
			);
			key(document.activeElement ?? document.body, "ArrowRight");
			await h.until(
				() =>
					hoverRoot.getAttribute("aria-label") === "词卡 · 猫が" &&
					!hoverChild.isConnected,
				"Focused parent paging must update its range and remove descendants of the old range",
			);
			key(document.activeElement ?? document.body, "ArrowLeft");
			await h.until(
				() => hoverRoot.getAttribute("aria-label") === "词卡 · 猫",
				"Parent keyboard focus must survive paging",
			);
			const clickProse = hoverRoot.querySelector<HTMLElement>(
				'[data-dict-role="def2"]',
			);
			check(clickProse, "Parent Japanese prose must survive paging");
			await glyphClick(clickProse, 1);
			await h.until(
				() => h.container.querySelectorAll(".dict-card").length === 2,
				"Ordinary Japanese prose click must still open a child after releasing Shift",
			);
			check(
				h.container
					.querySelector('.dict-card[data-depth="1"]')
					?.contains(document.activeElement),
				"Clicking Japanese prose must focus its child card in Shift mode",
			);
			button("关闭当前词卡").click();
		}

		const countBeforeOrdinaryClick = requests.length;
		await glyphClick(leaf, 0, frame);
		await h.until(
			() =>
				!!h.container
					.querySelector(".reader-chapter-records")
					?.textContent?.includes("猫的已存记录译文"),
			"Ordinary marked mouse click in Shift mode must retain original record behavior",
		);
		check(
			!h.container.querySelector(".dict-deck") &&
				requests.length === countBeforeOrdinaryClick,
			"Ordinary marked click must not start dictionary lookup in Shift mode",
		);
		button("关闭阅读记录").click();
		const touchPoint = glyphPoint(leaf, 0);
		const frameWindow = frame.contentWindow as
			| (Window & typeof globalThis)
			| null;
		check(frameWindow, "Touch lookup needs a live iframe");
		for (const type of ["pointerdown", "pointerup"])
			leaf.dispatchEvent(
				new frameWindow.PointerEvent(type, {
					bubbles: true,
					cancelable: true,
					pointerType: "touch",
					pointerId: 7,
					isPrimary: true,
					clientX: touchPoint.x,
					clientY: touchPoint.y,
				}),
			);
		await h.until(
			() =>
				!!h.container.querySelector(
					'.dict-card[data-depth="0"] .dict-definitions',
				),
			"A touch tap in Shift mode must still open an original word card",
		);
		check(
			h.container
				.querySelector('.dict-card[data-depth="0"]')
				?.contains(document.activeElement),
			"A touch tap must focus its word card",
		);
		button("关闭当前词卡").click();
		// Return to click mode before the pending-result regression below.
		button("即时查词").click();
		await h.until(
			() => !!h.container.querySelector(".dict-modes"),
			"Dictionary mode controls must reopen",
		);
		button("点击查词").click();
		// A fresh body coordinate avoids the query cache; closing while it is pending must win.
		hold = true;
		const previousRelease = deferred.release;
		const nextLeaf = frame.contentDocument?.querySelector(
			'[data-locator-leaf="1"]',
		);
		check(nextLeaf, "Second original paragraph must be visible");
		await glyphClick(nextLeaf, 3, frame);
		await h.until(
			() =>
				!!deferred.release &&
				deferred.release !== previousRelease &&
				!!h.container.querySelector(".dict-deck"),
			"Pending lookup must expose a closable card",
		);
		button("关闭当前词卡").click();
		check(deferred.release, "Pending mock response must have a release");
		deferred.release();
		await new Promise((resolve) => setTimeout(resolve, 150));
		check(
			!h.container.querySelector(".dict-deck"),
			"Late lookup result must not reopen a closed deck",
		);
		if (window.innerWidth === 1280) {
			hold = false;
			await glyphClick(nextLeaf, 3, frame);
			await h.until(
				() => !!h.container.querySelector(".dict-definitions"),
				"Modal focus regression needs a resolved parent card",
			);
			const parentProse = h.container.querySelector(
				'.dict-card[data-depth="0"] [data-dict-role="def2"]',
			);
			const originalImage = frame.contentDocument?.querySelector(
				"img[data-epub-image]",
			);
			check(
				parentProse && originalImage,
				"Parent prose and original image must remain visible",
			);
			hold = true;
			const previousRelease = deferred.release;
			// Offset one has not been queried in this definition, so this child cannot use cached data.
			await glyphClick(parentProse, 1);
			await h.until(
				() => !!deferred.release && deferred.release !== previousRelease,
				"Nested lookup must wait before opening the image viewer",
			);
			const imageBox = originalImage.getBoundingClientRect();
			const frameBox = frame.getBoundingClientRect();
			await clickAt(
				frameBox.left + imageBox.left + imageBox.width / 2,
				frameBox.top + imageBox.top + imageBox.height / 2,
			);
			const viewer = () =>
				h.container.querySelector(
					'[aria-modal="true"].reader-query-image-viewer',
				);
			await h.until(
				() => !!viewer()?.contains(document.activeElement),
				"Clicking the original image must focus its modal viewer",
			);
			const viewerFocus = document.activeElement;
			check(deferred.release, "Pending child response must have a release");
			deferred.release();
			hold = false;
			await h.until(
				() => h.container.querySelectorAll(".dict-card").length === 2,
				"The delayed child must resolve while the image viewer remains open",
			);
			check(
				viewer()?.contains(document.activeElement) &&
					document.activeElement === viewerFocus,
				"A delayed word card must not steal keyboard focus from the modal image viewer",
			);
			await browserKey("Tab");
			check(
				viewer()?.contains(document.activeElement),
				"Tab must remain within the image viewer after the child lookup resolves",
			);
			await browserKey("Escape");
			await h.until(
				() => !viewer(),
				"Escape must close the image viewer before the word card stack",
			);
			check(
				h.container.querySelectorAll(".dict-card").length === 2,
				"Closing the image viewer must preserve the resolved dictionary stack",
			);
			button("关闭当前词卡").click();
		}
		if (innerWidth === 1280) {
			hold = false;
			await glyphClick(nextLeaf, 4, frame);
			const expandedRoot = () =>
				h.container.querySelector<HTMLElement>('.dict-card[data-depth="0"]');
			const highlightedWord = () =>
				[...(frameWindow.CSS.highlights.get("folio-dictionary") ?? [])]
					.filter((range) => nextLeaf.contains(range.startContainer))
					.map((range) => range.toString())
					.join("");
			await h.until(
				() =>
					expandedRoot()?.getAttribute("aria-label") === "词卡 · 道を" &&
					highlightedWord() === "道を",
				"Options regression needs a resolved match extending before the tapped glyph",
			);
			const liveRoot = expandedRoot();
			const originalRequest = requests.at(-1);
			check(
				liveRoot && originalRequest?.position === 4,
				"Lookup must target を",
			);
			await settle();
			await dragCard(liveRoot, 64, 38);
			const dragged = liveRoot.getBoundingClientRect();
			const keptPosition = () => {
				const rect = liveRoot.getBoundingClientRect();
				return (
					Math.abs(rect.left - dragged.left) <= 1 &&
					Math.abs(rect.top - dragged.top) <= 1
				);
			};
			const rootProse = () => {
				const prose = liveRoot.querySelector('[data-dict-role="def2"]');
				check(prose, "Options regression needs nested Japanese prose");
				return prose;
			};
			await glyphClick(rootProse());
			await h.until(
				() => h.container.querySelectorAll(".dict-card").length === 2,
				"Options regression needs an open descendant",
			);
			button("即时查词").click();
			await h.until(
				() => !!h.container.querySelector(".dict-config"),
				"Options must open above a live card",
			);
			const expansion = option("自动扩展查词");
			expansion.focus();
			const beforeExpansion = requests.length;
			const previousRelease = deferred.release;
			hold = true;
			expansion.click();
			await h.until(
				() => !!deferred.release && deferred.release !== previousRelease,
				"Turning off expansion must requery the current EPUB glyph",
			);
			const refreshedRequest = requests.at(-1);
			check(
				requests.length === beforeExpansion + 1 &&
					refreshedRequest?.text === originalRequest.text &&
					refreshedRequest?.position === originalRequest.position &&
					refreshedRequest?.auto_expand === false &&
					refreshedRequest?.assisted_ranking === true,
				"Expansion refresh must keep the original text and glyph and freeze both options",
			);
			check(
				expandedRoot() === liveRoot &&
					keptPosition() &&
					h.container.querySelectorAll(".dict-card").length === 1 &&
					highlightedWord() === "" &&
					document.activeElement === expansion,
				"Expansion refresh must drop descendants and old highlighting while keeping the dragged root and focused setting",
			);
			deferred.release?.();
			hold = false;
			await h.until(
				() =>
					liveRoot.getAttribute("aria-label") === "词卡 · を" &&
					highlightedWord() === "を",
				"Refresh must replace the card and reapply highlighting at the original EPUB glyph",
			);
			check(
				keptPosition() && document.activeElement === expansion,
				"Resolved refresh must preserve card position and settings focus",
			);
			button("关闭查词设置").click();
			hold = true;
			const expansionRelease = deferred.release;
			await glyphClick(rootProse(), 2);
			await h.until(
				() => !!deferred.release && deferred.release !== expansionRelease,
				"Nested lookup must remain pending before cross-tab option changes",
			);
			check(
				requests.at(-1)?.auto_expand === false &&
					requests.at(-1)?.assisted_ranking === true,
				"Nested lookup must inherit the active options",
			);
			const releaseChild = deferred.release;
			check(releaseChild, "Nested lookup must have a delayed response");
			button("即时查词").click();
			await h.until(
				() => !!h.container.querySelector(".dict-config"),
				"Pending lookups must leave the option menu usable",
			);
			const ranking = option("辅助排序");
			ranking.focus();
			hold = false;
			const beforeRanking = requests.length;
			const stored = JSON.parse(
				localStorage.getItem("folio-dictionary-preferences-v1") ?? "{}",
			);
			localStorage.setItem(
				"folio-dictionary-preferences-v1",
				JSON.stringify({ ...stored, assistedRanking: false }),
			);
			window.dispatchEvent(
				new StorageEvent("storage", {
					key: "folio-dictionary-preferences-v1",
					storageArea: localStorage,
				}),
			);
			const rankedResult = () =>
				liveRoot.textContent?.includes("按原始顺序显示的释义。");
			await h.until(
				() => rankedResult() === true && !ranking.checked,
				"Cross-tab preferences must synchronize switches and refresh the current card",
			);
			const rankedRequest = requests.at(-1);
			check(
				requests.length === beforeRanking + 1 &&
					rankedRequest?.text === originalRequest.text &&
					rankedRequest?.position === originalRequest.position &&
					rankedRequest?.auto_expand === false &&
					rankedRequest?.assisted_ranking === false,
				"Assisted ranking must independently refresh the same target with a separate cache key",
			);
			const beforeResponse = lookupResponses;
			releaseChild();
			await h.until(
				() => lookupResponses === beforeResponse + 1,
				"Old nested request must finish after the refreshed root",
			);
			await settle();
			check(
				expandedRoot() === liveRoot &&
					keptPosition() &&
					rankedResult() &&
					h.container.querySelectorAll(".dict-card").length === 1 &&
					highlightedWord() === "を" &&
					document.activeElement === ranking,
				"A late nested response must preserve the refreshed root, highlight and focused settings",
			);
			button("关闭查词设置").click();
			const selectionProse = h.container.querySelector(
				'[data-dict-role="def2"]',
			);
			check(selectionProse, "Selection lookup needs Japanese prose");
			const selectedRange = document.createRange();
			selectedRange.selectNodeContents(selectionProse);
			document.getSelection()?.removeAllRanges();
			document.getSelection()?.addRange(selectedRange);
			document.dispatchEvent(new Event("selectionchange"));
			await h.until(
				() =>
					!![...h.container.querySelectorAll(".dict-foot button")].find(
						(item) => item.textContent === "查选中文字",
					),
				"Native Japanese selection must expose lookup",
			);
			button("查选中文字").click();
			await h.until(
				() => h.container.querySelectorAll(".dict-card").length === 2,
				"Selected Japanese text must open a nested card",
			);
			check(
				requests.at(-1)?.selection_start === 0 &&
					requests.at(-1)?.selection_end ===
						Array.from(selectionProse.textContent ?? "").length &&
					requests.at(-1)?.auto_expand === false &&
					requests.at(-1)?.assisted_ranking === false,
				"Explicit selection must carry the same option snapshot",
			);
			document.getSelection()?.removeAllRanges();
			button("即时查词").click();
			await h.until(
				() => !!h.container.querySelector(".dict-config"),
				"Restore defaults menu",
			);
			option("自动扩展查词").click();
			await h.until(
				() => option("自动扩展查词").checked,
				"Restore expansion independently",
			);
			option("辅助排序").click();
			await h.until(
				() => option("辅助排序").checked,
				"Restore ranking independently",
			);
			button("关闭查词设置").click();
			button("关闭当前词卡", liveRoot).click();
		}
		if (innerWidth === 1280) {
			hold = false;
			await glyphClick(nextLeaf, 3, frame);
			await h.until(
				() =>
					h.container
						.querySelector(".dict-card")
						?.textContent?.includes("合成中文释义，用于检查排版。") === true,
				"A dictionary card must open before cross-tab library changes",
			);
			const previousCard = h.container.querySelector(".dict-card");
			const broadcast = () =>
				window.dispatchEvent(
					new StorageEvent("storage", {
						key: "folio-j:dictionary-library-changed",
						newValue: String(Date.now()),
						storageArea: localStorage,
					}),
				);
			const beforeImport = statusReads;
			broadcast();
			await h.until(
				() => statusReads > beforeImport,
				"Importing an unselected dictionary in another tab must recheck the active identity",
			);
			await settle();
			check(
				previousCard?.isConnected &&
					previousCard === h.container.querySelector(".dict-card") &&
					previousCard.textContent?.includes("合成测试词典") &&
					previousCard.textContent.includes("合成中文释义，用于检查排版。"),
				"A library change retaining the same active dictionary must preserve the current word card",
			);
			const previousProse = previousCard.querySelector(
				'[data-dict-role="def2"]',
			);
			check(
				previousProse && readerClient,
				"Deletion must start with a live reader and word card",
			);
			hold = true;
			const previousRelease = deferred.release;
			await glyphClick(previousProse, 3);
			await h.until(
				() => !!deferred.release && deferred.release !== previousRelease,
				"A nested lookup must remain in flight when its dictionary is deleted",
			);
			activeDictionaryId = "synthetic-next";
			activeDictionaryTitle = "第二本合成词典";
			const replacement = {
				dictionary_id: activeDictionaryId,
				title: activeDictionaryTitle,
				revision: "1",
				entry_count: 3,
			};
			// The same-tab deletion mutation publishes its authoritative replacement.
			await updateDictionaryLibrary(readerClient, {
				dictionaries: [replacement],
				active_dictionary_id: activeDictionaryId,
			});
			await h.until(
				() => !h.container.querySelector(".dict-deck"),
				"Deleting the active dictionary must clear its cards when a replacement is selected",
			);
			check(
				!(
					frame.contentWindow as (Window & { CSS: typeof CSS }) | null
				)?.CSS.highlights.has("folio-dictionary"),
				"Deleting the active dictionary must clear its original-text highlight",
			);
			check(
				deferred.release,
				"Deleted dictionary lookup must have a held response",
			);
			const beforeReplacementResponse = lookupResponses;
			deferred.release();
			hold = false;
			await h.until(
				() => lookupResponses === beforeReplacementResponse + 1,
				"The deleted dictionary's response must finish before checking that its cards stay closed",
			);
			await settle();
			check(
				!h.container.querySelector(".dict-deck"),
				"A late response from a deleted dictionary must not restore its cards",
			);
			const beforeLookup = requests.length;
			await glyphClick(nextLeaf, 3, frame);
			await h.until(
				() =>
					h.container
						.querySelector(".dict-card")
						?.textContent?.includes("第二本词典的独立释义。") === true,
				"The next lookup must fetch definitions from the new dictionary",
			);
			const nextCard = h.container.querySelector(".dict-card");
			check(nextCard, "The replacement dictionary must have a resolved card");
			check(
				requests.length === beforeLookup + 1 &&
					requests.at(-1)?.expected_dictionary_id === activeDictionaryId &&
					nextCard?.textContent?.includes(activeDictionaryTitle) &&
					!nextCard.textContent.includes("合成中文释义，用于检查排版。"),
				"A dictionary switch must bypass old lookup cache and pair the new title with only its own definitions",
			);
			const nextProse = nextCard.querySelector('[data-dict-role="def2"]');
			check(
				nextProse,
				"The last installed dictionary must expose nested lookup prose",
			);
			hold = true;
			const lastRelease = deferred.release;
			await glyphClick(nextProse, 3);
			await h.until(
				() => !!deferred.release && deferred.release !== lastRelease,
				"The last dictionary must have an in-flight lookup before deletion in another tab",
			);
			activeDictionaryId = null;
			activeDictionaryTitle = null;
			const beforeDeletion = statusReads;
			broadcast();
			await h.until(
				() =>
					statusReads > beforeDeletion &&
					!h.container.querySelector(".dict-deck") &&
					button("即时查词").getAttribute("aria-pressed") === "true",
				"Deleting the last dictionary must clear cards and keep basic lookup enabled",
			);
			check(deferred.release, "The last dictionary must have a held response");
			const beforeEmptyResponse = lookupResponses;
			deferred.release();
			hold = false;
			await h.until(
				() => lookupResponses === beforeEmptyResponse + 1,
				"The last deleted dictionary's response must finish",
			);
			await settle();
			check(
				!h.container.querySelector(".dict-deck"),
				"A late response after the last dictionary is deleted must not restore cards",
			);
			const beforeBasicLookup = requests.length;
			await glyphClick(nextLeaf, 3, frame);
			await h.until(
				() =>
					h.container
						.querySelector(".dict-source")
						?.textContent?.includes("michi") === true,
				"After deletion, the same lookup still displays source information",
			);
			check(
				requests.length === beforeBasicLookup + 1 &&
					requests.at(-1)?.expected_dictionary_id === null &&
					!h.container.querySelector(".dict-entry"),
				"The no-dictionary result must use a separate query identity and omit entry markup",
			);
			button("即时查词").click();
			await h.until(
				() =>
					h.container
						.querySelector(".dict-config")
						?.textContent?.includes("仅显示读音与词形") === true,
				"An empty library must describe the available basic cards",
			);
			check(
				!!h.container.querySelector(".dict-modes"),
				"An empty library must expose lookup modes as ready",
			);
			button("关闭查词设置").click();
			hold = true;
			const emptyRelease = deferred.release;
			await glyphClick(nextLeaf, 5, frame);
			await h.until(
				() => !!deferred.release && deferred.release !== emptyRelease,
				"An empty-library query must still be in flight when a dictionary is installed",
			);
			activeDictionaryId = replacement.dictionary_id;
			activeDictionaryTitle = replacement.title;
			await updateDictionaryLibrary(readerClient, {
				dictionaries: [replacement],
				active_dictionary_id: activeDictionaryId,
			});
			await h.until(
				() => !h.container.querySelector(".dict-deck"),
				"Installing a dictionary must retire the basic card stack and its pending request",
			);
			check(deferred.release, "The no-dictionary request must be held");
			const beforeLateBasic = lookupResponses;
			deferred.release();
			hold = false;
			await h.until(
				() => lookupResponses === beforeLateBasic + 1,
				"Complete the no-dictionary request after installing a dictionary",
			);
			await settle();
			check(
				!h.container.querySelector(".dict-deck"),
				"A late basic result must not restore cards after installation",
			);
			await glyphClick(nextLeaf, 5, frame);
			await h.until(
				() =>
					h.container
						.querySelector(".dict-card")
						?.textContent?.includes("当前词典未找到释义。") === true,
				"An installed dictionary miss must still show source analysis",
			);
			check(
				h.container
					.querySelector(".dict-source")
					?.textContent?.includes("aruku") &&
					!h.container.querySelector(".dict-entry"),
				"A dictionary miss must show surface reading without fake definitions",
			);
		}
		dispose();
		dispose = await h.mount(<Outlet />, "/", "/materials/dictionary", [
			{ path: "materials/:id", element: <MaterialReader /> },
			{ path: "settings", element: <SettingsPage /> },
		]);
		await h.until(
			() => !!h.container.querySelector(".dict-trigger"),
			"Reader must remount for preference persistence",
		);
		button("即时查词").click();
		await h.until(
			() => !!h.container.querySelector(".dict-installed"),
			"Dictionary settings must reopen after Reader remount",
		);
		check(
			getComputedStyle(
				h.container.querySelector("main.reader-r1") as HTMLElement,
			)
				.getPropertyValue("--reader-popover-opacity")
				.trim() === "20%",
			"Shared opacity must persist across Reader remounts",
		);
		const manage = [
			...h.container.querySelectorAll<HTMLAnchorElement>(".dict-config a"),
		].find((link) => link.textContent?.trim() === "管理词典");
		check(
			manage?.getAttribute("href") === "/settings?section=dictionary",
			"The Reader dictionary menu must link to central dictionary settings",
		);
		check(
			!h.container.querySelector('.dict-config input[type="file"]'),
			"Dictionary imports must live in central settings",
		);
		manage.click();
		await h.until(
			() =>
				!!h.container.querySelector(
					`input[aria-label="使用${activeDictionaryTitle}"]`,
				),
			"The Reader management link must open the installed dictionary library",
		);
		const back = h.container.querySelector<HTMLAnchorElement>(
			"a#settings-reading-return",
		);
		check(
			back?.getAttribute("href") === "/materials/dictionary",
			"Dictionary settings reached from a book must provide its return reading link",
		);
		back.click();
		await h.until(
			() => !!h.container.querySelector(".dict-trigger"),
			"Returning from dictionary settings must reopen the source book",
		);
		return `dictionary: real body→Japanese child→${window.innerWidth >= 740 ? "four desktop levels" : "compact stack"}→back→close; settings/gallery coexistence and active-layer Escape; saved mark + Shift click retain records; late response ignored`;
	} finally {
		if (
			!(
				(optionsScene || basicsScene || selectionScene) &&
				params.has("capture")
			)
		)
			dispose();
	}
}
