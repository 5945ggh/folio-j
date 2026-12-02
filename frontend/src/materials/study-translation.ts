import type {
	getTranslationHistory,
	getTranslationResult,
	TranslationResult,
	TranslationTask,
} from "../translation/api.ts";
import { activeTranslation } from "../translation/state.ts";
import type { ChapterTranslation } from "./chapter-translations-query.ts";
import { canonicalRanges } from "./provenance-ranges.ts";
import type { ExactProvenance } from "./study-api.ts";

/** Trim only the whole target's Unicode whitespace, retaining its exact occurrence. */
export function translationReferenceKey(
	reference: ExactProvenance,
): string | null {
	const pieces = reference.ranges.map((range) => Array.from(range.exact));
	if (
		pieces.some(
			(points, index) =>
				points.length !==
				(reference.ranges[index]?.end ?? 0) -
					(reference.ranges[index]?.start ?? 0),
		)
	)
		return null;
	const points = pieces.flat();
	let start = 0;
	let end = points.length;
	while (start < end && /\p{White_Space}/u.test(points[start] ?? "")) start++;
	while (end > start && /\p{White_Space}/u.test(points[end - 1] ?? "")) end--;
	if (start === end) return null;
	const ranges: ExactProvenance["ranges"][number][] = [];
	let offset = 0;
	for (const [index, range] of reference.ranges.entries()) {
		const text = pieces[index] ?? [];
		const left = Math.max(0, start - offset);
		const right = Math.min(text.length, end - offset);
		offset += text.length;
		if (left >= right) continue;
		const next = {
			...range,
			start: range.start + left,
			end: range.start + right,
			exact: text.slice(left, right).join(""),
		};
		ranges.push(next);
	}
	return JSON.stringify([
		reference.kind,
		reference.contract_version,
		reference.material_id,
		reference.version_id,
		canonicalRanges(ranges),
	]);
}

export function matchingStudyTranslation(
	reference: ExactProvenance,
	latest: readonly ChapterTranslation[],
	preferred: readonly TranslationResult[],
): string | null {
	const key = translationReferenceKey(reference);
	if (!key) return null;
	const selected = [...preferred]
		.reverse()
		.find(
			(result) =>
				!result.material_deleted &&
				!result.reader_deleted &&
				translationReferenceKey(result.material_provenance) === key,
		);
	if (selected) return selected.id;
	return (
		[...latest]
			.filter(
				(item) => translationReferenceKey(item.material_provenance) === key,
			)
			.sort(
				(left, right) =>
					right.created_at.localeCompare(left.created_at) ||
					right.result_id.localeCompare(left.result_id),
			)[0]?.result_id ?? null
	);
}

export function newestStudyResult(
	results: readonly (TranslationResult | null)[],
): TranslationResult | null {
	return results.reduce<TranslationResult | null>((latest, result) => {
		if (!result) return latest;
		if (!latest || result.created_at > latest.created_at) return result;
		if (result.created_at === latest.created_at && result.id > latest.id)
			return result;
		return latest;
	}, null);
}

export function validStudyTranslation(
	result: TranslationResult,
	sourceId: string,
	reference: ExactProvenance,
	key: string | null,
): boolean {
	return (
		key !== null &&
		!result.reader_deleted &&
		!result.material_deleted &&
		result.source_id === sourceId &&
		result.material_id === reference.material_id &&
		result.kind === reference.kind &&
		translationReferenceKey(result.material_provenance) === key
	);
}

export async function videoStudyTranslationPage(
	sourceId: string,
	reference: ExactProvenance,
	key: string | null,
	preferredId: string | null | undefined,
	offset: number,
	signal: AbortSignal,
	readResult: typeof getTranslationResult,
	readHistory: typeof getTranslationHistory,
): Promise<{
	result: TranslationResult | null;
	nextOffset: number | null;
	activeTasks: TranslationTask[];
}> {
	const activeTasks: TranslationTask[] = [];
	if (!key) return { result: null, nextOffset: null, activeTasks };
	if (offset === 0 && preferredId) {
		try {
			const chosen = await readResult(preferredId, signal);
			if (
				chosen.id === preferredId &&
				validStudyTranslation(chosen, sourceId, reference, key)
			)
				return { result: chosen, nextOffset: null, activeTasks };
		} catch (error) {
			if (
				!(
					error &&
					typeof error === "object" &&
					"status" in error &&
					error.status === 404
				)
			)
				throw error;
		}
	}
	signal.throwIfAborted();
	const page = await readHistory(
		reference.material_id,
		offset,
		undefined,
		signal,
	);
	const results = new Map(page.results.map((result) => [result.id, result]));
	const matches: TranslationResult[] = [];
	for (const task of page.tasks) {
		if (
			activeTranslation(task) &&
			task.source_id === sourceId &&
			task.material_id === reference.material_id &&
			translationReferenceKey(task.material_provenance) === key
		)
			activeTasks.push(task);
		if (task.status !== "succeeded" || !task.result_id) continue;
		const result = results.get(task.result_id);
		if (
			result?.task_id === task.id &&
			validStudyTranslation(result, sourceId, reference, key)
		)
			matches.push(result);
	}
	if (page.next_offset !== null && page.next_offset <= offset)
		throw new Error("译文历史分页位置无效。");
	return {
		result: newestStudyResult(matches),
		nextOffset: page.next_offset,
		activeTasks,
	};
}
