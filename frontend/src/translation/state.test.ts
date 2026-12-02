import assert from "node:assert/strict";
import test from "node:test";
import { translationReferenceKey } from "../materials/study-translation.ts";
import {
	targetIdentity,
	targetText,
	translationLimitError,
	translationTargetKey,
	translationVersionShortcut,
} from "./state.ts";

const range = {
	resource_id: "r",
	spine_index: 0,
	start: 0,
	end: 1,
	exact: "猫",
	text_sha256: "hash",
	prefix: "",
	suffix: "",
};
const target = {
	kind: "epub_ranges_v1" as const,
	contract_version: "1" as const,
	material_id: "m",
	version_id: "v",
	ranges: [
		{
			resource_id: "r",
			spine_index: 0,
			start: 0,
			end: 1,
			exact: "猫",
			text_sha256: "hash",
			prefix: "",
			suffix: "",
		},
	],
};
test("same text at different spine occurrence never reuses identity", () => {
	assert.notEqual(
		translationTargetKey(target),
		translationTargetKey({
			...target,
			ranges: [{ ...range, spine_index: 1 }],
		}),
	);
	assert.equal(
		translationTargetKey(target),
		translationTargetKey({
			...target,
			ranges: [{ ...range, prefix: "ignored" }],
		}),
	);
});
test("version shortcut returns to the exact newer result even when history pages change", () => {
	const results = [{ id: "new" }, { id: "previous" }, { id: "old" }];
	assert.deepEqual(translationVersionShortcut(results, "new", null), {
		id: "previous",
		label: "上一版",
	});
	assert.deepEqual(translationVersionShortcut(results, "previous", "new"), {
		id: "new",
		label: "返回新版",
	});
	assert.deepEqual(
		translationVersionShortcut([{ id: "old" }], "previous", "new"),
		{ id: "new", label: "返回刚才查看的版本" },
	);
	assert.deepEqual(translationVersionShortcut(results, "previous", null), {
		id: "old",
		label: "上一版",
	});
	assert.equal(translationVersionShortcut(results, "old", null), null);
	assert.equal(translationVersionShortcut(results, "unloaded", null), null);
	assert.equal(translationVersionShortcut([], undefined, null), null);
});
test("snapshot concatenates base text before NFC", () => {
	assert.equal(
		targetText({
			...target,
			ranges: [
				{ ...range, exact: "か" },
				{ ...range, exact: "\u3099" },
			],
		}),
		"が",
	);
});

const cue = (cue_id: string, start: number, exact: string) => ({
	cue_id,
	start,
	end: start + Array.from(exact).length,
	exact,
	text_sha256: "snapshot",
	prefix: "",
	suffix: "",
});
const timed = {
	...target,
	kind: "timed_text_v1" as const,
	ranges: [cue("c1", 0, "𠮷猫"), cue("c2", 0, "音")],
};

test("history identity reproduces Python ASCII JSON digests, including canonical slices and unchanged IDs", async () => {
	const ascii =
		"7aa16c6ead65da3e79445554183cd6fdf54879b3f0eca750f5e6320c38e35c57";
	assert.equal(await targetIdentity(timed), ascii);
	const split = {
		...timed,
		ranges: [cue("c1", 0, "𠮷"), cue("c1", 1, "猫"), cue("c2", 0, "音")],
	};
	assert.equal(await targetIdentity(split), ascii);
	assert.equal(translationTargetKey(split), translationTargetKey(timed));
	assert.equal(
		await targetIdentity({
			...timed,
			material_id: "書e\u0301",
			version_id: "版𠮷",
			ranges: [cue("字\u007f", 0, "𠮷猫")],
		}),
		"3588411d729dcda2990ab568320e043b7b9b292eb658f8912bc3f1aa8d9e9974",
	);
	assert.equal(
		await targetIdentity(target),
		"f5bf40ab85ed436748a64e30a94518c5ef866e4286706d0b08d8305a197e5f37",
	);
	assert.equal(
		targetText({
			...split,
			ranges: [cue("c1", 0, "か"), cue("c1", 1, "\u3099"), cue("c2", 0, "𠮷")],
		}),
		"が\n𠮷",
	);
	const other = {
		...timed,
		ranges: [cue("other", 0, "𠮷猫"), cue("c2", 0, "音")],
	};
	assert.notEqual(await targetIdentity(other), ascii);
	assert.notEqual(
		translationReferenceKey(other),
		translationReferenceKey(timed),
	);
});

test("adoption trims only whole-target White_Space and retains internal cue boundaries, hashes and coordinates", async () => {
	const reference = {
		...timed,
		ranges: [
			cue("left", 0, "\u0085"),
			cue("a", 2, "　𠮷"),
			cue("a", 4, "猫 "),
			cue("b", 0, " 音\u00a0"),
			cue("right", 0, "\n"),
		],
	};
	const core = { ...timed, ranges: [cue("a", 3, "𠮷猫 "), cue("b", 0, " 音")] };
	assert.equal(
		translationReferenceKey(reference),
		translationReferenceKey(core),
	);
	assert.notEqual(await targetIdentity(reference), await targetIdentity(core));
	assert.notEqual(
		translationReferenceKey({
			...core,
			ranges: [cue("a", 3, "𠮷猫"), cue("b", 1, "音")],
		}),
		translationReferenceKey(core),
	);
	assert.notEqual(
		translationReferenceKey({
			...core,
			ranges: [
				cue("a", 3, "𠮷猫 "),
				{ ...cue("b", 0, " 音"), text_sha256: "new" },
			],
		}),
		translationReferenceKey(core),
	);
	assert.equal(
		translationReferenceKey({ ...core, ranges: [cue("a", 1, "　\u0085")] }),
		null,
	);
	const limits = { max_target_characters: 3, max_context_characters: 2 };
	assert.equal(
		translationLimitError("か\u3099\n𠮷", "か\u3099", "𠮷", limits),
		null,
	);
	assert.ok(translationLimitError("か\u3099\n𠮷猫", "", "", limits));
	assert.ok(translationLimitError("猫", "𠮷\n", "猫", limits));
});
