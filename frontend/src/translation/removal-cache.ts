import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type { components } from "../api/schema";
import type {
	TranslationRemoval,
	TranslationResult,
	TranslationTask,
} from "./api.ts";

type CachedQuery = {
	queryKey: readonly unknown[];
	state: { data: unknown };
};
type Activity = { tasks: TranslationTask[]; resultIds: string[] };
type ChapterTranslations = components["schemas"]["MaterialChapterTranslations"];
const removedTaskOrigins = new WeakMap<QueryClient, Map<string, string>>();
const removedResults = new WeakMap<QueryClient, Set<string>>();
export function wasTranslationResultRemoved(client: QueryClient, id: string) {
	return removedResults.get(client)?.has(id) ?? false;
}

export function wasTranslationTaskRemoved(
	client: QueryClient,
	taskId: string,
): boolean {
	return removedTaskOrigins.get(client)?.has(taskId) ?? false;
}

function belongsToMaterial(query: CachedQuery, materialId: string): boolean {
	const [kind, id] = query.queryKey;
	if (
		(kind === "translations" ||
			kind === "anki-ref-translation-history" ||
			kind === "video-study-translations" ||
			kind === "material-translation-activity" ||
			kind === "material-chapter-translations") &&
		id === materialId
	)
		return true;
	const data = query.state.data;
	return (
		(kind === "translation-result" || kind === "translation-task") &&
		typeof data === "object" &&
		data !== null &&
		"material_id" in data &&
		data.material_id === materialId
	);
}

function affectedHistory(
	query: CachedQuery,
	materialId: string,
	removed: TranslationRemoval,
): boolean {
	const [kind, id, identity] = query.queryKey;
	if (kind === "video-study-translations") return id === materialId;
	return (
		(kind === "translations" || kind === "anki-ref-translation-history") &&
		id === materialId &&
		(identity === undefined || identity === removed.identity_sha256)
	);
}

function affectedRead(
	query: CachedQuery,
	materialId: string,
	removed: TranslationRemoval,
): boolean {
	const [kind, id] = query.queryKey;
	return (
		affectedHistory(query, materialId, removed) ||
		((kind === "material-translation-activity" ||
			kind === "material-chapter-translations") &&
			id === materialId) ||
		(kind === "translation-result" &&
			removed.result_ids.includes(String(id))) ||
		(kind === "translation-task" && removed.task_ids.includes(String(id))) ||
		// A pending Segment list may not yet reveal the affected result IDs.
		kind === "segment-translations"
	);
}

/** A removed result must not be republished by a read already in flight. */
export async function cancelTranslationReads(
	client: QueryClient,
	materialId: string,
	removed?: TranslationRemoval,
): Promise<() => void> {
	const matches = (query: CachedQuery) =>
		removed
			? affectedRead(query, materialId, removed)
			: belongsToMaterial(query, materialId);
	const interrupted = new Set(
		client
			.getQueryCache()
			.findAll({ predicate: matches })
			.filter((query) => query.state.fetchStatus !== "idle"),
	);
	await client.cancelQueries({ predicate: (query) => interrupted.has(query) });
	return () => {
		void client.refetchQueries(
			{ type: "active", predicate: (query) => interrupted.has(query) },
			{ cancelRefetch: false },
		);
	};
}

/** Query remains the only owner of server facts; retained Segment snapshots stay readable. */
export async function applyTranslationRemoval(
	client: QueryClient,
	materialId: string,
	removed: TranslationRemoval,
): Promise<void> {
	const origins = removedTaskOrigins.get(client) ?? new Map<string, string>();
	for (const id of removed.task_ids) origins.set(id, removed.identity_sha256);
	removedTaskOrigins.set(client, origins);
	await cancelTranslationReads(client, materialId, removed);
	const taskIds = new Set(removed.task_ids);
	const resultIds = new Set(removed.result_ids);
	const forgotten = removedResults.get(client) ?? new Set<string>();
	for (const id of resultIds) forgotten.add(id);
	removedResults.set(client, forgotten);
	client.setQueryData<Activity>(
		["material-translation-activity", materialId],
		(activity) =>
			activity && {
				tasks: activity.tasks.filter((task) => !taskIds.has(task.id)),
				resultIds: activity.resultIds.filter((id) => !resultIds.has(id)),
			},
	);
	client.setQueriesData<InfiniteData<ChapterTranslations>>(
		{ queryKey: ["material-chapter-translations", materialId] },
		(data) =>
			data && {
				...data,
				pages: data.pages.map((page) => ({
					...page,
					items: page.items.filter(
						(item) => item.identity_sha256 !== removed.identity_sha256,
					),
				})),
			},
	);
	for (const id of resultIds)
		client.setQueryData<TranslationResult>(
			["translation-result", id],
			(result) => result && { ...result, reader_deleted: true },
		);
	for (const id of taskIds)
		client.removeQueries({ queryKey: ["translation-task", id], exact: true });
	client.setQueriesData<TranslationResult[]>(
		{ queryKey: ["segment-translations"] },
		(results) =>
			results?.map((result) =>
				resultIds.has(result.id) ? { ...result, reader_deleted: true } : result,
			),
	);
	// Deletion shifts every offset. Clearing all affected pages also prevents a
	// filtered, incomplete head page from masquerading as complete empty history.
	void client.resetQueries({
		predicate: (query) => affectedHistory(query, materialId, removed),
	});
	void client.invalidateQueries({
		predicate: (query) =>
			!affectedHistory(query, materialId, removed) &&
			affectedRead(query, materialId, removed),
	});
}
