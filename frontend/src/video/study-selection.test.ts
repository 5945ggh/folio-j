import assert from "node:assert/strict";
import test from "node:test";
import { prefillVideoContext } from "../materials/study-context.ts";
import { studyTargetText } from "../materials/study-draft.ts";
import type { PrimaryPlayerCue } from "./api.ts";
import {
	cueBoundary,
	secondaryTranslation,
	timedTextReference,
} from "./study-selection.ts";

function cues(...texts: string[]): PrimaryPlayerCue[] {
	return texts.map((text, index) => ({
		cue_id: `cue-${index}`,
		text,
		text_sha256: String(index).padStart(64, "0"),
		start_ms: index * 100,
		end_ms: index * 100 + 50,
	}));
}
function reference(
	track: PrimaryPlayerCue[],
	start: number,
	end: number,
	first = 0,
	last = track.length - 1,
) {
	return timedTextReference(
		"material",
		"version",
		track,
		{ index: first, offset: start },
		{ index: last, offset: end },
	);
}

test("DOM text and element boundaries exclude readings, reject surrogate/NFC splits", () => {
	const textNode = (value: string) =>
		({
			nodeName: "#text",
			nodeType: 3,
			nodeValue: value,
			childNodes: [],
		}) as unknown as Node;
	const element = (name: string, ...children: Node[]) =>
		({ nodeName: name, nodeType: 1, childNodes: children }) as unknown as Node;
	const text = textNode("𠮷カ");
	const annotation = textNode("よし");
	const tail = textNode("\u3099乙");
	const root = element(
		"SPAN",
		element("RUBY", text, element("RT", annotation)),
		tail,
	);
	assert.equal(cueBoundary(root, text, 2, "𠮷ガ乙"), 1);
	assert.equal(cueBoundary(root, root, 2, "𠮷ガ乙"), 3);
	assert.throws(() => cueBoundary(root, annotation, 1, "𠮷ガ乙"));
	assert.throws(() => cueBoundary(root, text, 1, "𠮷ガ乙"));
	assert.throws(() => cueBoundary(root, root, 1, "𠮷ガ乙"));
	assert.throws(() => cueBoundary(root, text, 2, "違う"));
});

test("repeated text retains occurrence, cue digest, edge spaces and excludes empty boundary cues", () => {
	const track = cues("𠮷日 日 ", "同文", "同文", "次");
	const range = reference(track, 2, 0);
	assert.deepEqual(
		range.ranges.map(({ cue_id, start, end, exact, text_sha256 }) => [
			cue_id,
			start,
			end,
			exact,
			text_sha256,
		]),
		track
			.slice(0, 3)
			.map((cue, index) => [
				cue.cue_id,
				index ? 0 : 2,
				index ? 2 : 5,
				index ? "同文" : " 日 ",
				cue.text_sha256,
			]),
	);
	assert.equal(studyTargetText(range), " 日 \n同文\n同文");
	assert.deepEqual(
		reference(track, 5, 1, 0, 1).ranges,
		reference(track, 0, 1, 1, 1).ranges,
	);
	assert.equal(reference(track, 3, 4, 0, 0).ranges[0]?.start, 3);
	const epub = {
		spine_index: 0,
		resource_id: "resource",
		start: 0,
		end: 1,
		text_sha256: "0".repeat(64),
		prefix: "",
		suffix: "",
	};
	assert.equal(
		studyTargetText({
			kind: "epub_ranges_v1",
			contract_version: "1",
			material_id: "m",
			version_id: "v",
			ranges: [
				{ ...epub, exact: "カ" },
				{ ...epub, exact: "\u3099" },
			],
		}),
		"ガ",
	);
});

test("blank selections and range/codepoint budgets fail without clipping; LF counts", () => {
	assert.throws(() => reference(cues("　", "\u0085"), 0, 1), /空白/);
	assert.throws(() => reference(cues(...Array(65).fill("句")), 0, 1), /64/);
	const long = "𠮷".repeat(50000);
	assert.equal(reference(cues(long, long), 0, 49999).ranges.length, 2);
	assert.throws(() => reference(cues(long, long), 0, 50000), /100,000/);
});

test("independent context budgets count sentences within edge cues and charge inter-cue LF", () => {
	const track = cues("遠い", "前。近い。語残る。次。", "外側", "末尾");
	const target = {
		primaryCues: track,
		reference: reference(track, 5, 6, 1, 1),
		secondaryTranslation: "",
	};
	const budget = {
		enabled: true,
		before_sentences: 1,
		after_sentences: 1,
		before_characters: 40,
		after_characters: 40,
	};
	assert.deepEqual(prefillVideoContext(target, budget), {
		before: "近い。",
		after: "残る。",
		beforeTruncated: false,
		afterTruncated: false,
	});
	assert.deepEqual(
		prefillVideoContext(target, {
			...budget,
			before_sentences: 0,
			after_sentences: 3,
			after_characters: 7,
		}),
		{
			before: "",
			after: "残る。次。\n外",
			beforeTruncated: false,
			afterTruncated: true,
		},
	);
	assert.equal(
		prefillVideoContext(target, { ...budget, before_characters: 0 }).before,
		"",
	);
	const quoted = cues("「語。」次。");
	assert.equal(
		prefillVideoContext(
			{ ...target, primaryCues: quoted, reference: reference(quoted, 1, 3) },
			budget,
		).after,
		"」",
	);
});

test("secondary overlaps are half-open per primary cue, deduplicated by identity in track order", () => {
	const track = cues("甲", "乙");
	const secondary = [
		[0, 120, "跨句"],
		[5, 10, "同文"],
		[50, 100, "接边空档"],
		[65, 80, "空档"],
		[110, 130, "同文"],
		[150, 180, "接边"],
	] as const;
	assert.equal(
		secondaryTranslation(
			reference(track, 0, 1),
			track,
			secondary.map(([start_ms, end_ms, text], index) => ({
				start_ms,
				end_ms,
				text,
				cue_id: String(index),
			})),
		),
		"跨句\n同文\n同文",
	);
});
