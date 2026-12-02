import type { ExactProvenance } from "./study-api.ts";

type Range = ExactProvenance["ranges"][number];

function occurrence(range: Range): [string, number | null] {
	return "cue_id" in range
		? [range.cue_id, null]
		: [range.resource_id, range.spine_index];
}

export function canonicalRanges(
	ranges: readonly Range[],
	compare: "snapshot" | "location" = "snapshot",
) {
	const result: {
		id: string;
		spine: number | null;
		start: number;
		end: number;
		exact: string;
		digest: string;
	}[] = [];
	for (const range of ranges) {
		const [id, spine] = occurrence(range);
		const previous = result.at(-1);
		if (
			previous &&
			previous.id === id &&
			previous.spine === spine &&
			previous.end === range.start &&
			(compare === "location" || previous.digest === range.text_sha256)
		) {
			previous.end = range.end;
			previous.exact += range.exact;
		} else {
			result.push({
				id,
				spine,
				start: range.start,
				end: range.end,
				exact: range.exact,
				digest: range.text_sha256,
			});
		}
	}
	return result;
}
