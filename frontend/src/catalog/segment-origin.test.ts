import assert from "node:assert/strict";
import test from "node:test";
import type { CatalogSegment } from "./api.ts";
import { segmentOriginParts } from "./segment-origin.ts";

const manual: Pick<
	CatalogSegment,
	"material_provenance" | "provenance_summary" | "source_ref"
> = {
	material_provenance: null,
	provenance_summary: {
		status: "none",
		kind: "unknown",
		display: null,
		title: null,
	},
	source_ref: "",
};
const material: typeof manual = {
	material_provenance: {
		kind: "epub_ranges_v1",
		contract_version: "1",
		material_id: "book",
		version_id: "version",
		ranges: [],
	},
	provenance_summary: {
		status: "resolved",
		display: "雪国 · 第一章 · 章内约 35%",
		title: "雪国",
		chapter_title: "第一章",
		chapter_percent: 35,
	},
	source_ref: "",
};

test("独立字段分组不切割名称内部的分隔符", () => {
	const title = "长书名 · 副标题";
	const chapter = "第10话 · 前篇";
	assert.deepEqual(
		segmentOriginParts({
			...material,
			provenance_summary: {
				status: "resolved",
				title,
				chapter_title: chapter,
				chapter_percent: 2,
				display: "兼容显示文案不参与分组",
			},
		}),
		[
			{ kind: "title", text: title },
			{ kind: "chapter", text: chapter },
			{ kind: "position", text: "本章约 2%" },
		],
	);
});

test("缺少章名时仍保留书名和整块位置", () => {
	assert.deepEqual(
		segmentOriginParts({
			...material,
			provenance_summary: {
				status: "resolved",
				title: "雪国",
				chapter_title: null,
				display: "雪国 · 本章约 2%",
				chapter_percent: 2,
			},
		}),
		[
			{ kind: "title", text: "雪国" },
			{ kind: "position", text: "本章约 2%" },
		],
	);
});

test("未知显示格式整体保留，失效状态不提取旧章名或位置", () => {
	assert.deepEqual(
		segmentOriginParts({
			...material,
			provenance_summary: {
				...material.provenance_summary,
				display: "不同格式的可靠出处",
				chapter_percent: undefined,
			},
		}),
		[{ kind: "reference", text: "不同格式的可靠出处" }],
	);
	assert.deepEqual(
		segmentOriginParts({
			...material,
			provenance_summary: {
				...material.provenance_summary,
				status: "material_deleted",
			},
		}),
		[
			{ kind: "title", text: "雪国" },
			{ kind: "state", text: "原书已删除" },
		],
	);
});

test("手动片段展示已填出处，空白时明确手动录入", () => {
	assert.deepEqual(segmentOriginParts(manual), [
		{ kind: "reference", text: "手动录入" },
	]);
	assert.deepEqual(
		segmentOriginParts({ ...manual, source_ref: "  第三集 05:30  " }),
		[{ kind: "reference", text: "第三集 05:30" }],
	);
});

test("具体书籍位置优先，手填出处作为补充且不重复书名", () => {
	const origin = [
		{ kind: "title", text: "雪国" },
		{ kind: "chapter", text: "第一章" },
		{ kind: "position", text: "本章约 35%" },
	];
	assert.deepEqual(segmentOriginParts(material), origin);
	assert.deepEqual(segmentOriginParts({ ...material, source_ref: "文库版" }), [
		...origin,
		{ kind: "supplement", text: "补充：文库版" },
	]);
	assert.deepEqual(
		segmentOriginParts({ ...material, source_ref: "雪国" }),
		origin,
	);
});

test("失效出处保留可靠书名和状态，不沿用失效的章名与位置", () => {
	for (const [status, label] of [
		["material_deleted", "原书已删除"],
		["version_unavailable", "原书版本已变更"],
		["snapshot_mismatch", "原文与保存的出处不符，无法定位"],
		["invalid_reference", "无法定位到原文"],
	] as const) {
		assert.deepEqual(
			segmentOriginParts({
				...material,
				provenance_summary: { ...material.provenance_summary, status },
			}),
			[
				{ kind: "title", text: "雪国" },
				{ kind: "state", text: label },
			],
		);
	}
});

test("损坏出处即使缺少原始定位仍显示失效，不冒充手动片段", () => {
	for (const [kind, label] of [
		["unknown", "材料出处"],
		["timed_text_v1", "字幕出处"],
	] as const) {
		assert.deepEqual(
			segmentOriginParts({
				...manual,
				provenance_summary: { kind, status: "invalid_reference" },
			}),
			[
				{ kind: "title", text: label },
				{ kind: "state", text: "无法定位到原文" },
			],
		);
	}
	assert.deepEqual(
		segmentOriginParts({
			...manual,
			provenance_summary: {
				status: "invalid_reference",
				display: null,
				title: null,
				chapter_title: null,
			},
			source_ref: "文库版",
		}),
		[
			{ kind: "title", text: "书籍出处" },
			{ kind: "state", text: "无法定位到原文" },
			{ kind: "supplement", text: "补充：文库版" },
		],
	);
});
