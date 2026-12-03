import type { components } from "../api/schema.d.ts";
import { originFailure } from "../materials/reader-origin.ts";
import type { SegmentProvenance } from "../materials/study-api.ts";
import type { VideoPlayerResponse } from "./api.ts";

export type CueSpan = Pick<
	components["schemas"]["CuePosition"],
	"start" | "end"
>;
export type VideoOrigin = VideoTextOrigin & { segmentId: string };
export type VideoTextOrigin = {
	materialId: string;
	versionId: string;
	start_ms: number;
	firstCue: string;
	ranges: ReadonlyMap<string, CueSpan>;
};

export function cueTextParts(text: string, { start, end }: CueSpan) {
	const points = Array.from(text);
	return [
		points.slice(0, start).join(""),
		points.slice(start, end).join(""),
		points.slice(end).join(""),
	] as const;
}

export function projectVideoOrigin(
	segmentId: string,
	materialId: string,
	versionId: string,
	origin: SegmentProvenance,
	player: Pick<
		VideoPlayerResponse,
		"material_id" | "version_id" | "primary_cues"
	>,
): VideoOrigin {
	if (origin.segment_id !== segmentId)
		throw new Error("出处不属于当前片段，无法定位字幕。");
	const failure = originFailure(origin);
	if (failure) throw new Error(failure);
	if (
		origin.kind !== "timed_text_v1" ||
		!origin.material_provenance ||
		!origin.location
	)
		throw new Error("出处不属于当前视频，无法定位字幕。");
	return {
		segmentId,
		...projectVideoTextOrigin(
			materialId,
			versionId,
			origin.material_provenance,
			origin.location,
			player,
		),
	};
}

export function projectVideoTextOrigin(
	materialId: string,
	versionId: string,
	reference: components["schemas"]["TimedTextProvenance"],
	location: components["schemas"]["TimedTextLocation"],
	player: Pick<
		VideoPlayerResponse,
		"material_id" | "version_id" | "primary_cues"
	>,
): VideoTextOrigin {
	if (
		reference.kind !== "timed_text_v1" ||
		reference.contract_version !== "1" ||
		reference.material_id !== materialId ||
		player.material_id !== materialId
	)
		throw new Error("出处不属于当前视频，无法定位字幕。");
	if (reference.version_id !== versionId || player.version_id !== versionId)
		throw new Error("字幕版本已变更，无法定位。");
	const first = location?.cue_ranges[0];
	const incomplete = "字幕出处不完整或与原文不符，无法精确定位。";
	if (
		!location ||
		!first ||
		location.cue_ranges.length !== reference.ranges.length ||
		!Number.isSafeInteger(location.start_ms) ||
		location.start_ms < 0
	)
		throw new Error(incomplete);
	const firstIndex = player.primary_cues.findIndex(
		(cue) => cue.cue_id === first.cue_id,
	);
	const ranges = new Map<string, CueSpan>();
	for (const [index, span] of location.cue_ranges.entries()) {
		const cue = player.primary_cues[firstIndex + index];
		const saved = reference.ranges[index];
		if (
			!cue ||
			!saved ||
			cue.cue_id !== span.cue_id ||
			saved.cue_id !== span.cue_id
		)
			throw new Error(incomplete);
		if (
			cue.start_ms !== span.start_ms ||
			cue.end_ms !== span.end_ms ||
			saved.start !== span.start ||
			saved.end !== span.end
		)
			throw new Error(incomplete);
		const length = Array.from(cue.text).length;
		if (
			!Number.isSafeInteger(span.start) ||
			!Number.isSafeInteger(span.end) ||
			span.start < 0 ||
			span.start >= span.end ||
			span.end > length ||
			(index > 0 && span.start !== 0) ||
			(index < location.cue_ranges.length - 1 && span.end !== length)
		)
			throw new Error(incomplete);
		if (
			saved.text_sha256 !== cue.text_sha256 ||
			saved.exact !== cueTextParts(cue.text, span)[1]
		)
			throw new Error(incomplete);
		ranges.set(cue.cue_id, span);
	}
	if (
		location.start_ms !== first.start_ms ||
		location.end_ms !==
			Math.max(...location.cue_ranges.map((span) => span.end_ms))
	)
		throw new Error(incomplete);
	return {
		materialId,
		versionId,
		firstCue: first.cue_id,
		start_ms: location.start_ms,
		ranges,
	};
}

export class VideoOriginSeek {
	private origin: VideoOrigin | null = null;
	private pendingTarget: VideoTextOrigin | null = null;
	private pauseRequired = false;
	isCurrent(origin: VideoOrigin | null) {
		return this.origin === origin;
	}
	enter(origin: VideoOrigin | null) {
		if (this.origin === origin) return false;
		this.origin = origin;
		this.pendingTarget = origin;
		this.pauseRequired = origin !== null;
		return true;
	}
	get pending() {
		return this.pendingTarget;
	}
	deferText(target: VideoTextOrigin) {
		this.pendingTarget = target;
		this.pauseRequired = true;
	}
	cancelDeferredText() {
		if (this.pendingTarget !== this.origin) this.pendingTarget = null;
	}
	get keepPaused() {
		return this.pauseRequired;
	}
	consume(target: VideoTextOrigin) {
		if (this.pendingTarget !== target) return false;
		this.pendingTarget = null;
		return true;
	}
	takeOver() {
		this.pendingTarget = null;
	}
	authorizePlayback() {
		this.takeOver();
		this.pauseRequired = false;
	}
}
