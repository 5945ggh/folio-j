import assert from "node:assert/strict";
import test from "node:test";
import type { VideoAnkiContext } from "../anki/context.ts";
import { studyTargetText } from "../materials/study-draft.ts";
import {
	freezeVideoContext,
	lookupPageReference,
	pointerLookupWindow,
} from "./anki-context.ts";
import { timedTextReference } from "./study-selection.ts";

function cue(id: string, text: string, start_ms: number, end_ms: number) {
	return { cue_id: id, text, text_sha256: `digest-${id}`, start_ms, end_ms };
}
const primary = [
	cue("first", "𠮷猫猫", 1234, 5000),
	cue("nested", "猫\n猫", 2000, 3000),
	cue("later", "終", 6000, 7000),
];
const player = {
	material_id: "film",
	version_id: "v1",
	source_id: "source",
	source_title: "番組",
	title: "猫",
	primary_cues: primary,
	secondary_cues: [
		cue("edge", "before", 0, 1234),
		cue("overlaps", "both", 1500, 2500),
		cue("inner", "inner", 2000, 2200),
		cue("point", "empty", 2500, 2500),
		cue("gap", "gap", 5000, 6000),
		cue("last", "last", 6000, 7500),
		cue("after", "after", 7000, 9000),
	],
};
function range(start: number, end: number, index: number) {
	return timedTextReference(
		"film",
		"v1",
		primary,
		{ index: 0, offset: start },
		{ index, offset: end },
	);
}

test("selection freezes the full cue sentence, precise focus, subtitle-only timestamp and maximum nested end", () => {
	const reference = range(2, 1, 1);
	const draft = freezeVideoContext(player, reference, { origin: "selection" });
	assert.equal(draft.sentence, "𠮷猫猫\n猫\n猫");
	assert.deepEqual(draft.sentenceFocus, { start: 2, end: 5, text: "猫\n猫" });
	assert.equal(draft.selection, studyTargetText(reference));
	assert.deepEqual(
		[draft.startMs, draft.endMs, draft.sourceMetadata],
		[1234, 5000, "番組 · 猫 · 0:01.234"],
	);
	assert.equal(draft.secondary, "both\ninner");
	assert.equal(draft.sentenceRubyPending, undefined);
	const all = freezeVideoContext(
		{ ...player, source_title: "" },
		range(0, 1, 2),
		{ origin: "selection" },
	);
	assert.equal(all.secondary, "both\ninner\nlast");
	assert.equal(all.sourceMetadata, "猫 · 0:01.234");
	assert.notEqual(draft.key, all.key);
	for (const change of [
		{ version_id: "other" },
		{ primary_cues: primary.slice(1) },
		{
			primary_cues: primary.map((item) => ({ ...item, text_sha256: "new" })),
		},
	])
		assert.throws(
			() =>
				freezeVideoContext({ ...player, ...change }, reference, {
					origin: "selection",
				}),
			/出处/,
		);
});

test("pointer lookup maps the actual root page back to its original occurrence after the active subtitle moves", () => {
	const window = pointerLookupWindow("film", "v1", primary, "first", 1, "猫猫");
	assert.ok(window);
	const reference = lookupPageReference(window, 1, 2, "猫");
	assert.ok(reference);
	const seed = { term: "ネコ", reading: "ねこ", surface: "猫", entries: [] };
	const draft = freezeVideoContext(player, reference, {
		origin: "dictionary",
		dictionarySeed: seed,
	});
	assert.equal(draft.dictionarySeed, seed);
	assert.deepEqual(draft.sentenceFocus, { start: 2, end: 3, text: "猫" });
	assert.equal(reference.ranges[0]?.cue_id, "first");
	assert.equal(
		pointerLookupWindow("film", "v1", primary, "first", 0, "猫猫"),
		null,
	);
	assert.equal(lookupPageReference(window, 0, 2, "猫"), null);
	const secondLine = pointerLookupWindow(
		"film",
		"v1",
		primary,
		"nested",
		2,
		"猫",
	);
	assert.equal(secondLine?.ranges[0]?.start, 2);
});

test("selected-text lookup maps code points over the inserted newline without confusing it with cue text", () => {
	const window = range(0, 3, 1);
	const reference = lookupPageReference(window, 2, 5, "猫\n猫");
	assert.ok(reference);
	assert.deepEqual(
		reference.ranges.map((part) => [
			part.cue_id,
			part.start,
			part.end,
			part.exact,
		]),
		[
			["first", 2, 3, "猫"],
			["nested", 0, 1, "猫"],
		],
	);
	assert.equal(lookupPageReference(window, 1, 4, "猫猫\n"), null);
	assert.equal(lookupPageReference(window, 3, 4, "\n"), null);
	assert.equal(lookupPageReference(window, 0, 2, "𠮷猫")?.ranges[0]?.end, 2);
	assert.equal(lookupPageReference(window, 4, 7, "猫\n猫")?.ranges.length, 1);
});

test("translation entry seeds the displayed result and its original cues, not a newer requested version", () => {
	const reference = range(1, 3, 0);
	const displayed: NonNullable<VideoAnkiContext["initialTranslation"]> = {
		kind: "timed_text_v1",
		id: "visible",
		material_id: "film",
		source_id: "source",
		task_id: "prior",
		identity_sha256: "identity",
		material_provenance: reference,
		location: {
			cue_ranges: [],
			position_label: "0:01",
			start_ms: 1234,
			end_ms: 5000,
		},
		context_before: "",
		context_after: "",
		created_at: "2026-12-04",
		text: "猫猫",
		translation: "显示中的旧译文",
		target_language: "中文",
		scheme_id: "s",
		scheme_name: "s",
		scheme_revision: 1,
		model_id: "m",
		provider_name: "p",
		protocol: "chat",
		prompt_version: "1",
		run_id: "r",
		temperature: null,
		reasoning_effort: null,
		max_output_tokens: null,
		reader_deleted: false,
		material_deleted: false,
		adopted_segment_ids: [],
	};
	const draft = freezeVideoContext(player, displayed.material_provenance, {
		origin: "translation",
		initialTranslation: displayed,
	});
	assert.equal(draft.initialTranslation?.translation, "显示中的旧译文");
	assert.equal(draft.reference, displayed.material_provenance);
	assert.deepEqual(draft.sentenceFocus, { start: 1, end: 3, text: "猫猫" });
});
