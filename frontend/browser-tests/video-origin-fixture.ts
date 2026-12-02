import type { components } from "../src/api/schema";

type Schema = components["schemas"];
export function resolvedVideoOrigin(
	segmentId: string,
	reference: Schema["TimedTextProvenance"],
	cues: readonly Schema["PrimaryPlayerCue"][],
): Schema["TimedSegmentOrigin"] {
	const positions = reference.ranges.map(({ cue_id, start, end }) => {
		const cue = cues.find((item) => item.cue_id === cue_id);
		if (!cue) throw new Error(`Missing fixture cue ${cue_id}`);
		return { cue_id, start, end, start_ms: cue.start_ms, end_ms: cue.end_ms };
	});
	return {
		kind: "timed_text_v1",
		segment_id: segmentId,
		status: "resolved",
		assembly_rule: "cue-newline-nfc-v1",
		material_provenance: reference,
		location: {
			start_ms: Math.min(...positions.map((item) => item.start_ms)),
			end_ms: Math.max(...positions.map((item) => item.end_ms)),
			position_label: "主字幕",
			cue_ranges: positions,
		},
	};
}
