export type CatalogKind = "books" | "sources" | "segments" | "analyses";
export const sortFields = {
	books: ["title", "created_at", "last_opened_at"],
	sources: ["title", "created_at", "updated_at"],
	segments: ["created_at", "updated_at"],
	analyses: ["title", "created_at", "updated_at"],
} as const;
export type CatalogSort =
	| "title"
	| "created_at"
	| "updated_at"
	| "last_opened_at";

const bookSortLabels: Record<CatalogSort, string> = {
	title: "标题",
	created_at: "添加时间",
	updated_at: "更新时间",
	last_opened_at: "最近打开",
};

export function defaultCatalogSort(kind: CatalogKind): {
	sort: CatalogSort;
	order: "asc" | "desc";
} {
	return kind === "segments"
		? { sort: "created_at", order: "desc" }
		: { sort: "title", order: "asc" };
}

export function isDefaultCatalogSort(
	kind: CatalogKind,
	sort: CatalogSort,
	order: "asc" | "desc",
): boolean {
	const defaults = defaultCatalogSort(kind);
	return sort === defaults.sort && order === defaults.order;
}

export function sortFieldLabel(kind: CatalogKind, field: CatalogSort): string {
	if (kind === "sources" && field === "title") return "名称";
	if (kind !== "books" && field === "created_at") return "创建时间";
	return bookSortLabels[field];
}

export function sortDirectionArrow(order: "asc" | "desc"): string {
	return order === "desc" ? "↓" : "↑";
}

export function sortDirectionLabel(order: "asc" | "desc"): string {
	return order === "desc" ? "降序" : "升序";
}

export function nextSourceNavigationIndex(
	count: number,
	current: number,
	key: string,
): number | null {
	if (count <= 0 || current < 0 || current >= count) return null;
	switch (key) {
		case "ArrowDown":
			return Math.min(count - 1, current + 1);
		case "ArrowUp":
			return Math.max(0, current - 1);
		case "Home":
			return 0;
		case "End":
			return count - 1;
		default:
			return null;
	}
}

export type CatalogState = {
	q: string;
	source_id: string;
	status: "" | "not_started" | "in_progress" | "completed";
	sort: CatalogSort;
	order: "asc" | "desc";
	page: number;
};
export function catalogPage(value: string | null): number {
	const page = Number(value);
	return Number.isSafeInteger(page) && page > 0 ? page : 1;
}
export function readCatalogState(
	search: string,
	kind: CatalogKind,
	preference = "",
	prefix = "",
): CatalogState {
	const params = new URLSearchParams(search);
	const saved = new URLSearchParams(preference);
	const defaults = defaultCatalogSort(kind);
	const sort =
		params.get(`${prefix}sort`) ?? saved.get("sort") ?? defaults.sort;
	const order =
		params.get(`${prefix}order`) ?? saved.get("order") ?? defaults.order;
	const status = params.get(`${prefix}status`);
	return {
		q: params.get(`${prefix}q`) ?? "",
		source_id: params.get(`${prefix}source`) ?? "",
		status:
			status === "not_started" ||
			status === "in_progress" ||
			status === "completed"
				? status
				: "",
		sort: (sortFields[kind] as readonly string[]).includes(sort)
			? (sort as CatalogSort)
			: (defaults.sort as CatalogSort),
		order: order === "desc" ? "desc" : "asc",
		page: catalogPage(params.get(`${prefix}page`)),
	};
}
export function updateCatalogSearch(
	search: string,
	patch: Partial<CatalogState>,
	prefix = "",
): string {
	const params = new URLSearchParams(search);
	for (const [key, value] of Object.entries(patch)) {
		const name = `${prefix}${key === "source_id" ? "source" : key}`;
		if (value === "" || (key === "page" && value === 1)) params.delete(name);
		else params.set(name, String(value));
	}
	if (!("page" in patch)) {
		params.delete(`${prefix}page`);
		if (!prefix && params.get("view") === "materials")
			params.delete("videoPage");
	}
	return params.toString();
}
export function lastCatalogPage(total: number, pageSize = 50): number {
	return Math.max(1, Math.ceil(total / pageSize));
}
export function analysisDestination(item: {
	segment_id: string;
	id: string;
	current_revision_id: string;
}): string {
	const params = new URLSearchParams({
		analysis: item.id,
		revision: item.current_revision_id,
	});
	return `/segments/${encodeURIComponent(item.segment_id)}?${params}`;
}
export type SourceView = "overview" | "materials" | "segments" | "analyses";
export function sourceView(search: string, _legacyPreference = ""): SourceView {
	const params = new URLSearchParams(search);
	const view = params.get("view");
	if (
		view === "overview" ||
		view === "materials" ||
		view === "segments" ||
		view === "analyses"
	)
		return view;
	return !view && ["book", "video"].includes(params.get("expanded") ?? "")
		? "materials"
		: "overview";
}

/** Resolve the content pane without consuming the independent source-directory query. */
export function readSourceContentLocation(
	search: string,
	sourceId: string,
	preference: (key: string) => string,
) {
	const params = new URLSearchParams(search);
	const view = sourceView(search);
	params.set("view", view);
	if (view !== "overview") {
		const kind = view === "materials" ? "books" : view;
		const scope = view === "materials" ? "source-books" : view;
		const defaults = readCatalogState(
			search,
			kind,
			preference(`sort-${scope}-${sourceId}`),
		);
		params.set("sort", defaults.sort);
		params.set("order", defaults.order);
	}
	// Old links addressed a single material type in a modal. Preserve its page and filters.
	if (
		view === "materials" &&
		params.get("expanded") === "video" &&
		params.has("page")
	) {
		const page = catalogPage(params.get("page"));
		if (page > 1) params.set("videoPage", String(page));
		else params.delete("videoPage");
		params.delete("page");
	}
	params.delete("expanded");
	return { view, search: params.toString() };
}

export function sourceViewSearch(search: string, view: SourceView) {
	const params = new URLSearchParams(search);
	params.set("view", view);
	for (const key of [
		"expanded",
		"q",
		"status",
		"sort",
		"order",
		"page",
		"videoPage",
	])
		params.delete(key);
	return params.toString();
}

export function sourceOverviewDestination(id: string, search = ""): string {
	const params = new URLSearchParams(sourceListSearch(search, "s", "s"));
	params.set("view", "overview");
	return `/sources/${encodeURIComponent(id)}?${params}`;
}

export function sourceListSearch(
	search: string,
	fromPrefix: string,
	toPrefix: string,
): string {
	const current = new URLSearchParams(search);
	const next = new URLSearchParams();
	for (const key of ["q", "sort", "order", "page"]) {
		const value = current.get(`${fromPrefix}${key}`);
		if (value) next.set(`${toPrefix}${key}`, value);
	}
	const query = next.toString();
	return query ? `?${query}` : "";
}

export function catalogScrollSearch(search: string): string {
	const params = new URLSearchParams(search);
	for (const key of ["sq", "ssort", "sorder", "spage"]) params.delete(key);
	params.sort();
	return params.toString();
}

// The former standalone source directory used unprefixed list parameters.
export function sourceEntrySearch(search: string): string {
	const current = new URLSearchParams(search);
	const params = new URLSearchParams(sourceListSearch(search, "", "s"));
	for (const key of ["sq", "ssort", "sorder", "spage"]) {
		if (!current.has(key)) continue;
		const value = current.get(key);
		if (value) params.set(key, value);
		else params.delete(key);
	}
	return params.toString();
}
