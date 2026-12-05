import { rawBoundary } from "../materials/position.ts";
import type { TimedTextProvenance } from "../materials/study-api.ts";
import { studyTargetText } from "../materials/study-draft.ts";
import type { PrimaryPlayerCue, TimedTextCue } from "./api.ts";
import { findOverlappingSecondaryCues } from "./timeline.ts";

type Endpoint = { index: number; offset: number };

export function timedTextReference(
	materialId: string,
	versionId: string,
	cues: readonly PrimaryPlayerCue[],
	first: Endpoint,
	last: Endpoint,
): TimedTextProvenance {
	const reference: TimedTextProvenance = {
		kind: "timed_text_v1",
		contract_version: "1",
		material_id: materialId,
		version_id: versionId,
		ranges: [],
	};
	for (let index = first.index; index <= last.index; index++) {
		const cue = cues[index];
		if (!cue) throw new Error("选区与主字幕不匹配，请重新选择。");
		const points = Array.from(cue.text);
		const start = index === first.index ? first.offset : 0;
		const end = index === last.index ? last.offset : points.length;
		if (start === end && (index === first.index || index === last.index))
			continue;
		if (end <= start || start < 0 || end > points.length)
			throw new Error("请选择连续的主字幕正文。");
		reference.ranges.push({
			cue_id: cue.cue_id,
			start,
			end,
			exact: points.slice(start, end).join(""),
			text_sha256: cue.text_sha256,
			prefix: "",
			suffix: "",
		});
		if (reference.ranges.length > 64)
			throw new Error("一次最多保存 64 条连续主字幕，请缩小选区。");
	}
	const text = studyTargetText(reference);
	if (!/\P{White_Space}/u.test(text)) throw new Error("所选主字幕不能为空白。");
	if (Array.from(text).length > 100_000)
		throw new Error("所选原文超过 100,000 个字符，请缩小选区。");
	return reference;
}

export function cueBoundary(
	root: Node,
	node: Node,
	offset: number,
	canonical: string,
): number {
	let raw = "";
	let boundary: number | undefined;
	function visit(current: Node) {
		if (current.nodeName === "RT" || current.nodeName === "RP") return;
		if (current.nodeType === 3) {
			const value = current.nodeValue ?? "";
			if (current === node && offset >= 0 && offset <= value.length)
				boundary = raw.length + offset;
			raw += value;
			return;
		}
		for (const [index, child] of Array.from(current.childNodes).entries()) {
			if (current === node && index === offset) boundary = raw.length;
			visit(child);
		}
		if (current === node && offset === current.childNodes.length)
			boundary = raw.length;
	}
	visit(root);
	if (boundary === undefined || raw.normalize("NFC") !== canonical)
		throw new Error("主字幕显示与选区不匹配，请重新选择。");
	return rawBoundary(raw, boundary, canonical);
}

export type VideoSelection = {
	reference: TimedTextProvenance;
	text: string;
	range: Range;
	surface: HTMLElement;
	lastPrimary: HTMLElement;
};

export function readVideoSelection(
	scope: Element | null,
	cues: readonly PrimaryPlayerCue[],
	materialId: string,
	versionId: string,
): VideoSelection | null {
	const selection = scope?.ownerDocument.getSelection();
	if (
		!scope ||
		!selection ||
		selection.isCollapsed ||
		selection.rangeCount !== 1
	)
		return null;
	const range = selection.getRangeAt(0);
	function endpoint(node: Node, offset: number, start: boolean) {
		const element = node instanceof Element ? node : node.parentElement;
		if (
			!element ||
			!scope?.contains(element) ||
			(element.ownerDocument.fullscreenElement &&
				!element.ownerDocument.fullscreenElement.contains(element)) ||
			element.closest("rt,rp,[inert],[hidden]")
		)
			return null;
		const surface = element.closest<HTMLElement>("[data-video-surface]");
		let primary = element.closest<HTMLElement>("[data-video-cue-text]");
		if (!primary && surface && node instanceof Element) {
			for (const forward of [start, !start]) {
				let edge: Node | null = node.childNodes.item(
					forward ? offset : offset - 1,
				);
				while (
					edge instanceof HTMLElement &&
					!edge.matches("[data-video-cue-text]")
				) {
					edge = forward ? edge.firstChild : edge.lastChild;
				}
				if (
					!(edge instanceof HTMLElement) ||
					edge.closest("[inert],[hidden]") ||
					edge.closest("[data-video-surface]") !== surface
				)
					continue;
				primary = edge;
				node = edge;
				offset = forward ? 0 : edge.childNodes.length;
				break;
			}
		}
		if (!primary || !surface) return null;
		const index = cues.findIndex(
			(cue) => cue.cue_id === primary.dataset.videoCueText,
		);
		const cue = cues[index];
		if (!cue) return null;
		return {
			index,
			surface,
			primary,
			offset: cueBoundary(primary, node, offset, cue.text),
		};
	}
	const start = endpoint(range.startContainer, range.startOffset, true);
	const end = endpoint(range.endContainer, range.endOffset, false);
	if (
		!start ||
		!end ||
		start.surface !== end.surface ||
		end.index < start.index
	)
		return null;
	if (start.primary !== end.primary) {
		if (start.surface.dataset.videoSurface !== "list") return null;
		const visible = start.surface.querySelectorAll<HTMLElement>(
			"[data-video-cue-text]",
		);
		const first = Array.prototype.indexOf.call(visible, start.primary);
		for (let index = start.index; index <= end.index; index++) {
			if (
				visible[first + index - start.index]?.dataset.videoCueText !==
				cues[index]?.cue_id
			)
				return null;
		}
	}
	const reference = timedTextReference(materialId, versionId, cues, start, end);
	return {
		reference,
		text: studyTargetText(reference),
		range: range.cloneRange(),
		surface: start.surface,
		lastPrimary: end.primary,
	};
}

export function secondaryTranslation(
	reference: TimedTextProvenance,
	primary: readonly PrimaryPlayerCue[],
	secondary: readonly TimedTextCue[],
): string {
	const selected = new Set(reference.ranges.map((range) => range.cue_id));
	const matches = new Set<string>();
	for (const cue of primary) {
		if (!selected.has(cue.cue_id) || cue.end_ms <= cue.start_ms) continue;
		for (const item of findOverlappingSecondaryCues(secondary, cue))
			if (item.end_ms > item.start_ms) matches.add(item.cue_id);
	}
	return secondary
		.filter((cue) => matches.delete(cue.cue_id))
		.map((cue) => cue.text)
		.join("\n");
}
