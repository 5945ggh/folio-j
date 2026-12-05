import type { QueryClient } from "@tanstack/react-query";

export const chapterTranslationsKey = (
	materialId: string,
	versionId?: string,
	chapterId?: string,
) =>
	[
		"material-chapter-translations",
		materialId,
		...(versionId ? [versionId] : []),
		...(chapterId ? [chapterId] : []),
	] as const;

export const videoStudyTranslationsKey = (materialId: string) =>
	["video-study-translations", materialId] as const;

export function refreshStudyTranslations(
	client: QueryClient,
	materialId: string,
) {
	void client.invalidateQueries({
		queryKey: chapterTranslationsKey(materialId),
	});
	void client.resetQueries({ queryKey: videoStudyTranslationsKey(materialId) });
	void client.invalidateQueries({
		queryKey: ["anki-ref-translation-history", materialId],
	});
}
