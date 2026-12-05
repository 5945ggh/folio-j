import {
	type AnkiDictionarySeed,
	type AnkiSentenceRuby,
	formatSourceMetadata,
	type VideoAnkiContext,
} from "../anki/context.ts";
import { videoTime } from "../catalog/video-files.ts";
import type { ReadingsResponse } from "../materials/api.ts";
import type { TimedTextProvenance } from "../materials/study-api.ts";
import { studyTargetText } from "../materials/study-draft.ts";
import type { PrimaryPlayerCue, VideoPlayerResponse } from "./api.ts";
import { cueRuby } from "./cue-readings.ts";
import { secondaryTranslation, timedTextReference } from "./study-selection.ts";

export type VideoAnkiSeed =
	| { origin: "selection" }
	| { origin: "dictionary"; dictionarySeed: AnkiDictionarySeed }
	| {
			origin: "translation";
			initialTranslation: NonNullable<VideoAnkiContext["initialTranslation"]>;
	  };

export function freezeVideoContext(
	player: Pick<
		VideoPlayerResponse,
		| "material_id"
		| "version_id"
		| "source_id"
		| "source_title"
		| "title"
		| "primary_cues"
		| "secondary_cues"
	>,
	reference: TimedTextProvenance,
	seed: VideoAnkiSeed,
) {
	const mismatch = () => new Error("主字幕出处与当前版本不一致，请重新选择。");
	if (
		player.material_id !== reference.material_id ||
		player.version_id !== reference.version_id ||
		!reference.ranges.length
	)
		throw mismatch();
	const first = player.primary_cues.findIndex(
		(cue) => cue.cue_id === reference.ranges[0]?.cue_id,
	);
	const cues = reference.ranges.map((range, index) => {
		const cue = player.primary_cues[first + index];
		if (
			!cue ||
			cue.cue_id !== range.cue_id ||
			cue.text_sha256 !== range.text_sha256 ||
			!Number.isInteger(range.start) ||
			range.start < 0 ||
			!Number.isInteger(range.end) ||
			range.end <= range.start ||
			range.end > Array.from(cue.text).length ||
			Array.from(cue.text).slice(range.start, range.end).join("") !==
				range.exact
		)
			throw mismatch();
		return cue;
	});
	const selection = studyTargetText(reference);
	const sentence = cues.map((cue) => cue.text).join("\n");
	const start = reference.ranges[0]?.start ?? 0;
	const end = start + Array.from(selection).length;
	if (Array.from(sentence).slice(start, end).join("") !== selection)
		throw mismatch();
	const startMs = Math.min(...cues.map((cue) => cue.start_ms));
	const context: VideoAnkiContext = {
		...seed,
		modality: "video",
		key: crypto.randomUUID(),
		reference,
		sourceId: player.source_id,
		selection,
		sentence,
		sentenceFocus:
			selection === sentence ? undefined : { start, end, text: selection },
		sourceMetadata: formatSourceMetadata([
			player.source_title,
			player.title,
			videoTime(startMs) +
				(startMs % 1000 ? `.${String(startMs % 1000).padStart(3, "0")}` : ""),
		]),
		startMs,
		endMs: Math.max(...cues.map((cue) => cue.end_ms)),
		secondary: secondaryTranslation(
			reference,
			player.primary_cues,
			player.secondary_cues,
		),
	};
	return { context, cues };
}

/** Project verified cue readings onto the full, newline-joined card sentence. */
export function videoSentenceRuby(
	reference: TimedTextProvenance,
	cues: readonly PrimaryPlayerCue[],
	generationId: string | null,
	readings: ReadingsResponse | undefined,
): AnkiSentenceRuby[] {
	if (
		!readings ||
		readings.material_id !== reference.material_id ||
		readings.version_id !== reference.version_id ||
		readings.generation_id !== generationId
	)
		return [];

	const assets = new Map(
		readings.resources.map((asset) => [asset.resource_id, asset]),
	);
	const ruby: AnkiSentenceRuby[] = [];
	let offset = 0;
	for (const cue of cues) {
		const asset = assets.get(cue.cue_id);
		const points = Array.from(cue.text);
		const cueStart = offset;
		offset += points.length + 1;
		if (asset?.text_sha256 !== cue.text_sha256) continue;
		for (const label of cueRuby(points, asset.tokens)) {
			ruby.push({
				...label,
				start: cueStart + label.start,
				end: cueStart + label.end,
			});
		}
	}
	return ruby;
}

export function pointerLookupWindow(
	materialId: string,
	versionId: string,
	cues: readonly PrimaryPlayerCue[],
	cueId: string,
	start: number,
	text: string,
) {
	const index = cues.findIndex((cue) => cue.cue_id === cueId);
	const end = start + Array.from(text).length;
	if (
		index < 0 ||
		!Number.isSafeInteger(start) ||
		start < 0 ||
		!text.trim() ||
		Array.from(cues[index]?.text ?? "")
			.slice(start, end)
			.join("") !== text
	)
		return null;
	return timedTextReference(
		materialId,
		versionId,
		cues,
		{ index, offset: start },
		{ index, offset: end },
	);
}

export function lookupPageReference(
	window: TimedTextProvenance,
	start: number,
	end: number,
	surface: string,
): TimedTextProvenance | null {
	if (
		!Number.isInteger(start) ||
		!Number.isInteger(end) ||
		start < 0 ||
		end <= start
	)
		return null;
	if (
		Array.from(studyTargetText(window)).slice(start, end).join("") !==
			surface ||
		end - start !== Array.from(surface).length
	)
		return null;
	let offset = 0;
	const ranges = window.ranges.flatMap((range) => {
		const size = range.end - range.start;
		const left = Math.max(0, start - offset),
			right = Math.min(size, end - offset);
		offset += size + 1;
		return right <= left
			? []
			: [
					{
						...range,
						start: range.start + left,
						end: range.start + right,
						exact: Array.from(range.exact).slice(left, right).join(""),
					},
				];
	});
	const reference = { ...window, ranges };
	return ranges.length && studyTargetText(reference) === surface
		? reference
		: null;
}
