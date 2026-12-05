import type { ChapterTranslation } from "../materials/chapter-translations-query";
import type { ChapterSegment } from "../materials/study-api";

export type ReferenceRecords = {
	segments: readonly Pick<
		ChapterSegment,
		"segment_id" | "excerpt" | "created_at"
	>[];
	translations: readonly Pick<
		ChapterTranslation,
		"identity_sha256" | "excerpt"
	>[];
	truncated?: boolean;
};
