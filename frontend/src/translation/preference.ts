import type { ExactProvenance } from "../materials/study-api.ts";
import { translationReferenceKey } from "../materials/study-translation.ts";
import type { TranslationResult } from "./api.ts";

const RECENT_CHOICES = 32;

/** Keep a bounded user choice, without retaining the result or its entire chapter. */
export class TranslationPreferences {
	private choices = new Map<string, { identity: string; resultId: string }>();
	remember(result: TranslationResult): void {
		if (result.reader_deleted || result.material_deleted) return;
		const reference = translationReferenceKey(result.material_provenance);
		if (!reference) return;
		this.choices.delete(reference);
		this.choices.set(reference, {
			identity: result.identity_sha256,
			resultId: result.id,
		});
		while (this.choices.size > RECENT_CHOICES) {
			const oldest = this.choices.keys().next().value;
			if (oldest === undefined) break;
			this.choices.delete(oldest);
		}
	}
	forget(identity: string): void {
		for (const [reference, choice] of this.choices) {
			if (choice.identity === identity) this.choices.delete(reference);
		}
	}
	matching(reference: ExactProvenance): string | null {
		const key = translationReferenceKey(reference);
		return key ? (this.choices.get(key)?.resultId ?? null) : null;
	}
}
