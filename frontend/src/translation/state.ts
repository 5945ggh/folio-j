import { canonicalRanges } from "../materials/provenance-ranges.ts";
import type { ExactProvenance } from "../materials/study-api.ts";

export { studyTargetText as targetText } from "../materials/study-draft.ts";

/** Identity excludes display chapter, selection rectangles and annotation generations. */
export function translationTargetKey(reference: ExactProvenance): string {
	return JSON.stringify([
		reference.kind,
		reference.material_id,
		reference.version_id,
		reference.contract_version,
		canonicalRanges(reference.ranges),
	]);
}
export function translationLimitError(
	text: string,
	before: string,
	after: string,
	limits: { max_target_characters: number; max_context_characters: number },
): string | null {
	const length = (value: string) => Array.from(value.normalize("NFC")).length;
	if (length(text) > limits.max_target_characters)
		return `翻译原文最多 ${limits.max_target_characters} 个字符。`;
	if (length(before) + length(after) > limits.max_context_characters)
		return `前后文合计最多 ${limits.max_context_characters} 个字符。`;
	return null;
}

export type TranslationBudget = {
	before_sentences: number;
	before_characters: number;
	after_sentences: number;
	after_characters: number;
};

export async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(text),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}
export function targetIdentity(reference: ExactProvenance): Promise<string> {
	const timed = reference.kind === "timed_text_v1";
	const payload = [
		...(timed ? [reference.kind] : []),
		reference.material_id,
		reference.version_id,
		canonicalRanges(reference.ranges, "location").map(
			({ id, spine, start, end }) =>
				timed ? [id, start, end] : [id, spine, start, end],
		),
	];
	const ascii = JSON.stringify(payload).replace(
		/[\u007f-\uffff]/g,
		(unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
	return sha256(ascii);
}
export function activeTranslation(
	task: { status: string } | undefined,
): boolean {
	return !!task && ["queued", "running", "stopping"].includes(task.status);
}

/** Navigate one known result pair without treating a paged history as the latest result. */
export function translationVersionShortcut(
	results: readonly { id: string }[],
	currentId: string | undefined,
	returnId: string | null,
): { id: string; label: "上一版" | "返回新版" | "返回刚才查看的版本" } | null {
	if (returnId && returnId !== currentId) {
		return {
			id: returnId,
			label: results[0]?.id === returnId ? "返回新版" : "返回刚才查看的版本",
		};
	}
	const index = results.findIndex((result) => result.id === currentId);
	const previous = index < 0 ? undefined : results[index + 1];
	return previous ? { id: previous.id, label: "上一版" } : null;
}
