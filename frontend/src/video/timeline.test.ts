import assert from "node:assert/strict";
import test from "node:test";
import type { MaterialReadingToken, TimedTextCue } from "./api.ts";
import {
	computeLoopWindow,
	cueSeekMediaTimeMs,
	findActiveCueIndex,
	findActiveCues,
	findOverlappingSecondaryCues,
	followCueIndex,
	LOOP_PADDING_AFTER_MS,
	LOOP_PADDING_BEFORE_MS,
	needsGentleFollowScroll,
	nextCueBoundaryMs,
	nextCueIndex,
	previousCueIndex,
	resolveLoopTargetIndex,
	shouldClearLoopOnSeek,
	shouldWrapLoop,
	tokenHintsForCuePassage,
} from "./timeline.ts";

const c1: TimedTextCue = {
	cue_id: "c1",
	start_ms: 1000,
	end_ms: 2500,
	text: "おはようございます",
};
const c2: TimedTextCue = {
	cue_id: "c2",
	start_ms: 2600,
	end_ms: 4000,
	text: "いい天気ですね",
};
const c3: TimedTextCue = {
	cue_id: "c3",
	start_ms: 5000,
	end_ms: 7000,
	text: "出かけましょう\n公園へ",
};
const primaryCues: TimedTextCue[] = [c1, c2, c3];

test("sidebar follows the nearest interval across gaps, including a nested earlier cue", () => {
	const cues = [c1, { ...c2, start_ms: 1200, end_ms: 1500 }, c3];
	for (const [time, expected] of [
		[0, 0],
		[1200, 1],
		[1500, 0],
		[3749, 0],
		[3750, 2],
		[8000, 2],
	] as const) {
		assert.equal(
			followCueIndex(cues, time, findActiveCueIndex(cues, time)),
			expected,
		);
	}
	assert.equal(followCueIndex([], 5000, null), null);
	assert.equal(nextCueBoundaryMs(cues, 1201), 1500);
	assert.equal(nextCueBoundaryMs(cues, 1500), 2500);
	assert.equal(nextCueBoundaryMs(cues, 2500, true), 3750);
	assert.equal(nextCueBoundaryMs(cues, 3750, true), 5000);
	assert.equal(nextCueBoundaryMs(cues, 2500), 5000);
	assert.equal(nextCueBoundaryMs(cues, 7000), Infinity);
});

test("findActiveCueIndex handles sync_offset_ms positive and negative shifts and gaps", () => {
	// Zero offset
	assert.equal(findActiveCueIndex(primaryCues, 999), null);
	assert.equal(findActiveCueIndex(primaryCues, 1000), 0);
	assert.equal(findActiveCueIndex(primaryCues, 2499), 0);
	assert.equal(findActiveCueIndex(primaryCues, 2500), null); // gap [2500, 2600)
	assert.equal(findActiveCueIndex(primaryCues, 2600), 1);
	assert.equal(findActiveCueIndex(primaryCues, 4500), null);
	assert.equal(findActiveCueIndex(primaryCues, 5500), 2);

	// Positive sync_offset_ms = +500 -> subtitleTime = mediaTime - 500
	assert.equal(findActiveCueIndex(primaryCues, 1499 - 500), null);
	assert.equal(findActiveCueIndex(primaryCues, 1500 - 500), 0);

	// Negative sync_offset_ms = -500 -> subtitleTime = mediaTime - (-500) = mediaTime + 500
	assert.equal(findActiveCueIndex(primaryCues, 500 - -500), 0);
});

test("findOverlappingSecondaryCues and findActiveCues map overlapping secondary cues", () => {
	const secondary: TimedTextCue[] = [
		{ cue_id: "s1", start_ms: 900, end_ms: 2000, text: "早上好" },
		{ cue_id: "s2", start_ms: 1800, end_ms: 3200, text: "今天天气真好" },
		{ cue_id: "s3", start_ms: 4800, end_ms: 7200, text: "我们出门吧" },
	];
	const forC1 = findOverlappingSecondaryCues(secondary, c1);
	assert.deepEqual(
		forC1.map((c) => c.cue_id),
		["s1", "s2"],
	);
	const forC2 = findOverlappingSecondaryCues(secondary, c2);
	assert.deepEqual(
		forC2.map((c) => c.cue_id),
		["s2"],
	);
	const activeAt1900 = findActiveCues(secondary, 1900);
	assert.deepEqual(
		activeAt1900.map((c) => c.cue_id),
		["s1", "s2"],
	);
});

test("long overlapping cues remain active across much earlier short cue endings", () => {
	const long = { cue_id: "long", start_ms: 0, end_ms: 180_000, text: "長い" };
	const brief = { cue_id: "short", start_ms: 1000, end_ms: 1500, text: "短い" };
	const recent = {
		cue_id: "recent",
		start_ms: 140_000,
		end_ms: 141_000,
		text: "直前",
	};
	const cues = [long, brief, recent];
	assert.equal(findActiveCueIndex(cues, 150_000), 0);
	assert.deepEqual(findActiveCues(cues, 150_000), [long]);
	assert.deepEqual(
		findOverlappingSecondaryCues(cues, {
			...c1,
			start_ms: 150_000,
			end_ms: 152_000,
		}),
		[long],
	);
	assert.equal(findActiveCueIndex(cues, 180_000), null);
	assert.deepEqual(findActiveCues(cues, 180_000), []);
});

test("computeLoopWindow applies 250/350ms padding, sync_offset_ms, and clamps to [0, mediaDurationMs]", () => {
	const earlyCue: TimedTextCue = {
		cue_id: "early",
		start_ms: 100,
		end_ms: 1000,
		text: "最初",
	};
	// start = 100 + 0 - 250 = -150 -> clamped to 0
	// end = 1000 + 0 + 350 = 1350
	assert.deepEqual(computeLoopWindow(earlyCue, 0, 1200), {
		cueId: "early",
		startMs: 0,
		endMs: 1200,
	});

	// With positive sync offset +500
	assert.deepEqual(computeLoopWindow(c1, 500, 10000), {
		cueId: "c1",
		startMs: 1000 + 500 - LOOP_PADDING_BEFORE_MS,
		endMs: 2500 + 500 + LOOP_PADDING_AFTER_MS,
	});

	// Wrap and seek separation
	const win = computeLoopWindow(c1, 0, 10000);
	assert.ok(win);
	assert.equal(shouldWrapLoop(win, 2849), false);
	assert.equal(shouldWrapLoop(win, 2850), true);
	assert.equal(shouldClearLoopOnSeek(win, 1500), false);
	assert.equal(shouldClearLoopOnSeek(win, 4500), true);
});

test("a loop wholly outside the playable media has no window", () => {
	assert.equal(computeLoopWindow(c1, -3000, 10000), null);
	assert.equal(computeLoopWindow(c3, 1000, 6000 - 250), null);
	assert.deepEqual(computeLoopWindow(c3, 0, 6000), {
		cueId: "c3",
		startMs: 4750,
		endMs: 6000,
	});
});

test("loop-locked next/previous navigation does not drift into adjacent cue during post-padding", () => {
	// Cue 1 ends at 2500, post-padding goes to 2850. Cue 2 starts at 2600.
	// At mediaTimeMs = 2700 (inside cue 1 post-padding), activeCueIndex is 1 (c2),
	// while loopTarget is still 0 (c1). Pressing next should go to 1 (c2), not 2 (c3).
	const activeDuringPadding = findActiveCueIndex(primaryCues, 2700);
	assert.equal(activeDuringPadding, 1);
	assert.equal(nextCueIndex(primaryCues, 2700, activeDuringPadding, 0), 1);
	assert.equal(previousCueIndex(primaryCues, 2700, activeDuringPadding, 1), 0);
});

test("resolveLoopTargetIndex separates activeCue from interactionCue", () => {
	// When activeCue exists, loop locks activeCue even if interactionCue differs.
	assert.equal(resolveLoopTargetIndex(primaryCues, 1500, 0, "c3"), 0);
	// When in a gap, falls back to interactionCue if set, else preceding cue.
	assert.equal(resolveLoopTargetIndex(primaryCues, 4500, null, "c3"), 2);
	assert.equal(resolveLoopTargetIndex(primaryCues, 4500, null, null), 1);
});

test("cueSeekMediaTimeMs clamps to [0, mediaDurationMs]", () => {
	assert.equal(cueSeekMediaTimeMs(c1, -1500, 5000), 0);
	assert.equal(cueSeekMediaTimeMs(c3, 3000, 6000), 6000);
});

test("needsGentleFollowScroll only triggers outside comfort zone", () => {
	// Viewport 0..500 -> comfort zone 100..400
	assert.equal(needsGentleFollowScroll(0, 500, 150, 60), false);
	assert.equal(needsGentleFollowScroll(0, 500, 80, 60), true);
	assert.equal(needsGentleFollowScroll(0, 500, 360, 60), true);
});

test("tokenHintsForCuePassage aligns Sudachi tokens for whole cue and multi-line split passages", () => {
	const cueText = "出かけましょう\n公園へ";
	const tokens: MaterialReadingToken[] = [
		{
			start: 0,
			end: 7,
			surface: "出かけましょう",
			reading: "デカケマショウ",
			dictionary_form: "出かける",
			normalized_form: "出掛ける",
			pos: ["動詞"],
			is_oov: false,
		},
		{
			start: 8,
			end: 10,
			surface: "公園",
			reading: "コウエン",
			dictionary_form: "公園",
			normalized_form: "公園",
			pos: ["名詞"],
			is_oov: false,
		},
		{
			start: 10,
			end: 11,
			surface: "へ",
			reading: "ヘ",
			dictionary_form: "へ",
			normalized_form: "へ",
			pos: ["助詞"],
			is_oov: false,
		},
	];
	const line2Hints = tokenHintsForCuePassage(tokens, cueText, "公園へ", 0);
	assert.deepEqual(
		line2Hints?.map((t) => [t.start, t.end, t.surface]),
		[
			[0, 2, "公園"],
			[2, 3, "へ"],
		],
	);
});
