import assert from "node:assert/strict";
import test from "node:test";
import {
	cueTextParts,
	projectVideoOrigin,
	VideoOriginSeek,
} from "./segment-origin.ts";
import { cueSeekMediaTimeMs } from "./timeline.ts";

const cues = ["声𠮷声", "声が", "別句"].map((text, index) => ({
	cue_id: `cue-${index}`,
	text,
	text_sha256: "0".repeat(64),
	start_ms: 1000,
	end_ms: 1800,
}));
const player = {
	material_id: "video",
	version_id: "version",
	primary_cues: cues,
};
function fixture(count = 2) {
	const spans = cues.slice(0, count).map((cue, index) => ({
		cue_id: cue.cue_id,
		start: index === 0 ? 1 : 0,
		end: index < count - 1 || index === 0 ? Array.from(cue.text).length : 1,
		start_ms: 1000,
		end_ms: 1800,
	}));
	return {
		kind: "timed_text_v1" as const,
		segment_id: "segment",
		status: "resolved" as const,
		assembly_rule: "cue-newline-nfc-v1",
		location: {
			start_ms: 1000,
			end_ms: 1800,
			position_label: "",
			cue_ranges: spans,
		},
		material_provenance: {
			kind: "timed_text_v1" as const,
			contract_version: "1" as const,
			material_id: "video",
			version_id: "version",
			ranges: spans.map((span, index) => ({
				...span,
				exact: cueTextParts(cues[index]?.text ?? "", span)[1],
				prefix: "",
				suffix: "",
				text_sha256: "0".repeat(64),
			})),
		},
	};
}
const project = (origin = fixture()) =>
	projectVideoOrigin("segment", "video", "version", origin, player);
test("all exact primary cue spans use code points even when times and text repeat", () => {
	assert.equal(project(fixture(1)).ranges.size, 1);
	const target = project();
	assert.deepEqual([...target.ranges.keys()], ["cue-0", "cue-1"]);
	const first = target.ranges.get(target.firstCue);
	assert.ok(first);
	assert.deepEqual(cueTextParts("声𠮷声", first), ["声", "𠮷声", ""]);
});
test("video origin projection rejects wrong identities and incomplete coordinates atomically", () => {
	for (const change of [
		(origin: ReturnType<typeof fixture>) => {
			origin.segment_id = "other";
		},
		(origin) => {
			origin.material_provenance.material_id = "other";
		},
		(origin) => {
			origin.material_provenance.version_id = "other";
		},
		(origin) => {
			origin.location.cue_ranges = [];
		},
		(origin) => {
			origin.location.cue_ranges.pop();
		},
		(origin) => {
			const last = origin.location.cue_ranges.at(-1);
			assert.ok(last);
			last.cue_id = "missing";
		},
		(origin) => {
			for (const ranges of [
				origin.location.cue_ranges,
				origin.material_provenance.ranges,
			]) {
				const first = ranges[0];
				assert.ok(first);
				first.end = 4;
			}
		},
		(origin) => {
			const first = origin.material_provenance.ranges[0];
			assert.ok(first);
			first.exact = "声𠮷";
		},
	] satisfies ((origin: ReturnType<typeof fixture>) => void)[]) {
		const origin = fixture();
		change(origin);
		assert.throws(() => project(origin));
	}
	assert.throws(() =>
		projectVideoOrigin("segment", "video", "version", fixture(), {
			...player,
			version_id: "new",
		}),
	);
});
test("a visit consumes one seek; settings preserve ownership, a repeated click creates a new visit", () => {
	const seek = new VideoOriginSeek();
	const first = project(),
		second = project();
	seek.enter(first);
	seek.enter(second);
	assert.equal(seek.consume(first), false);
	assert.equal(seek.pending, second);
	assert.equal(seek.consume(second), true);
	assert.equal(seek.pending, null);
	assert.equal(seek.keepPaused, true);
	seek.takeOver();
	assert.equal(seek.enter(second), false);
	assert.equal(seek.keepPaused, true);
	seek.authorizePlayback();
	assert.equal(seek.keepPaused, false);
	const repeated = project();
	assert.ok(seek.enter(repeated));
	assert.equal(seek.pending, repeated);
	seek.takeOver();
	assert.equal(seek.consume(repeated), false);
	assert.equal(seek.keepPaused, true);
});
test("a multi-cue origin must include every code point between its endpoints", () => {
	assert.equal(project(fixture(3)).ranges.size, 3);
	for (const [index, start, end] of [
		[0, 1, 2],
		[1, 1, 2],
		[1, 0, 1],
		[2, 1, 2],
	] as const) {
		const source = fixture(3);
		const cue = cues[index];
		const position = source.location.cue_ranges[index];
		const range = source.material_provenance.ranges[index];
		assert.ok(cue && position && range);
		const span = { start, end };
		Object.assign(position, span);
		Object.assign(range, span, { exact: cueTextParts(cue.text, span)[1] });
		assert.throws(() => project(source), /不完整/);
	}
});
test("origin media seek adds the live offset and clamps against media, not subtitle duration", () => {
	const target = project();
	assert.equal(cueSeekMediaTimeMs(target, 200, 3500), 1200);
	assert.equal(cueSeekMediaTimeMs(target, -2200, 3500), 0);
	assert.equal(cueSeekMediaTimeMs(target, 30000, 3500), 3500);
	assert.equal(cueSeekMediaTimeMs(target, 30000, null), 31000);
});
