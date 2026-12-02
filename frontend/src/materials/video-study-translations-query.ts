import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import {
	getTranslationHistory,
	getTranslationResult,
} from "../translation/api";
import { trackStudyTranslationTasks } from "./chapter-translations-query";
import type { ExactProvenance } from "./study-api";
import {
	newestStudyResult,
	videoStudyTranslationPage,
} from "./study-translation";
import { videoStudyTranslationsKey } from "./study-translation-cache";

export function useVideoStudyTranslation(
	sourceId: string,
	reference: ExactProvenance,
	key: string | null,
	preferredId: string | null | undefined,
	enabled: boolean,
) {
	const client = useQueryClient();
	const query = useInfiniteQuery({
		queryKey: [
			...videoStudyTranslationsKey(reference.material_id),
			sourceId,
			key,
			preferredId ?? null,
		],
		queryFn: async ({ pageParam, signal }) => {
			const { activeTasks, ...page } = await videoStudyTranslationPage(
				sourceId,
				reference,
				key,
				preferredId,
				pageParam,
				signal,
				getTranslationResult,
				getTranslationHistory,
			);
			signal.throwIfAborted();
			trackStudyTranslationTasks(client, reference.material_id, activeTasks);
			return page;
		},
		initialPageParam: 0,
		getNextPageParam: (page) => page.nextOffset,
		enabled,
		gcTime: 0,
		refetchOnMount: "always",
		retry: false,
	});
	const { hasNextPage, isFetching, isError, fetchNextPage } = query;
	const nextOffset = query.data?.pages.at(-1)?.nextOffset;
	useEffect(() => {
		if (enabled && nextOffset != null && !isFetching && !isError)
			void fetchNextPage();
	}, [enabled, nextOffset, isFetching, isError, fetchNextPage]);
	const complete = enabled && query.isSuccess && !isFetching && !hasNextPage;
	const result = complete
		? newestStudyResult(query.data.pages.map((page) => page.result))
		: null;
	return {
		result,
		noMatch: complete && !result,
		checking:
			enabled && !isError && (query.isPending || isFetching || hasNextPage),
		older: hasNextPage,
		error: enabled ? query.error : null,
		retry: () =>
			query.isFetchNextPageError ? fetchNextPage() : query.refetch(),
	};
}
