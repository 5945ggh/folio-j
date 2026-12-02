import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import type { Source } from "../content";
import { NativeSelect } from "../NativeSelect";
import { InlineError } from "../Shared";
import { type Book, type BookQuery, catalogBooks, catalogKeys } from "./api";
import { BookDeleteDialog } from "./BookDeleteDialog";
import { BookEditDialog } from "./BookEditDialog";
import { MaterialGrid } from "./Books";
import { Pagination } from "./Controls";
import { useCatalogScroll, useCatalogState } from "./hooks";
import { useImportTasks } from "./ImportCards";
import { Icon, Tool } from "./LibraryTools";
import { SearchInput } from "./SearchInput";
import {
	type CatalogState,
	catalogPage,
	isDefaultCatalogSort,
	lastCatalogPage,
	readCatalogState,
	sortFieldLabel,
	sortFields,
} from "./state";

const statusNames = {
	not_started: "未开始",
	in_progress: "进行中",
	completed: "已完成",
};

export function SourceMaterialFilter({ sourceId }: { sourceId: string }) {
	const searchId = useId();
	const { state, change } = useCatalogState(
		"books",
		`source-books-${sourceId}`,
	);
	const active = Boolean(
		state.q ||
			state.status ||
			!isDefaultCatalogSort("books", state.sort, state.order),
	);
	return (
		<Tool label="筛选素材" name="filter" active={active}>
			<label htmlFor={searchId}>
				搜索素材
				<SearchInput
					id={searchId}
					onKeyDown={(event) => {
						if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
						event.preventDefault();
						event.stopPropagation();
						event.currentTarget
							.closest<HTMLElement>("[popover]")
							?.hidePopover();
						event.currentTarget
							.closest(".library-tool")
							?.querySelector("button")
							?.focus({ preventScroll: true });
					}}
					value={state.q}
					onValueChange={(q) => change({ q })}
					placeholder="素材标题"
				/>
			</label>
			<label>
				使用状态
				<NativeSelect
					value={state.status}
					onChange={(e) =>
						change({ status: e.target.value as CatalogState["status"] })
					}
				>
					<option value="">全部状态</option>
					{Object.entries(statusNames).map(([value, name]) => (
						<option key={value} value={value}>
							{name}
						</option>
					))}
				</NativeSelect>
			</label>
			<label>
				排序依据
				<NativeSelect
					value={state.sort}
					onChange={(e) =>
						change({ sort: e.target.value as CatalogState["sort"] })
					}
				>
					{sortFields.books.map((field) => (
						<option key={field} value={field}>
							{sortFieldLabel("books", field)}
						</option>
					))}
				</NativeSelect>
			</label>
			<label>
				排序方向
				<NativeSelect
					value={state.order}
					onChange={(e) =>
						change({ order: e.target.value as CatalogState["order"] })
					}
				>
					<option value="asc">升序</option>
					<option value="desc">降序</option>
				</NativeSelect>
			</label>
		</Tool>
	);
}

function pageQuery(query: BookQuery) {
	return {
		queryKey: catalogKeys.books(query),
		queryFn: () => catalogBooks(query),
	};
}

export function SourceMaterials({
	source,
	search,
}: {
	source: Source;
	search: string;
}) {
	const client = useQueryClient();
	const [, setParams] = useSearchParams();
	const [editing, setEditing] = useState<string | null>(null);
	const [deleting, setDeleting] = useState<Book | null>(null);
	const originMenu = useRef<{ type: Book["type"]; index: number } | null>(null);
	const pageFocus = useRef<{ type: Book["type"]; search: string } | null>(null);
	const panel = useRef<HTMLDivElement>(null);
	const state = readCatalogState(search, "books");
	const bookPage = state.page;
	const videoPage = catalogPage(new URLSearchParams(search).get("videoPage"));
	const common: BookQuery = {
		source_id: source.id,
		q: state.q,
		status: state.status || undefined,
		sort: state.sort as BookQuery["sort"],
		order: state.order,
		page_size: 50,
	};
	const bookOptions = pageQuery({ ...common, type: "book", page: bookPage });
	const videoOptions = pageQuery({ ...common, type: "video", page: videoPage });
	const books = useQuery(bookOptions);
	const videos = useQuery(videoOptions);
	const bookLast = books.isSuccess
		? lastCatalogPage(books.data.total, books.data.page_size)
		: null;
	const videoLast = videos.isSuccess
		? lastCatalogPage(videos.data.total, videos.data.page_size)
		: null;
	const bookOutOfRange = bookLast !== null && bookPage > bookLast;
	const videoOutOfRange = videoLast !== null && videoPage > videoLast;
	const imports = useImportTasks(
		books.isSuccess ? books.data.items : [],
		source.id,
		books.isSuccess && !books.isFetching && !bookOutOfRange,
	);
	const ready =
		!books.isPending &&
		!videos.isPending &&
		!bookOutOfRange &&
		!videoOutOfRange;
	useCatalogScroll(ready, `source-materials-${source.id}`, "source-content");

	const setPages = useCallback(
		(book: number, video: number, focus?: Book["type"]) => {
			const next = new URLSearchParams(search);
			if (book === 1) next.delete("page");
			else next.set("page", String(book));
			if (video === 1) next.delete("videoPage");
			else next.set("videoPage", String(video));
			pageFocus.current = focus
				? { type: focus, search: next.toString() }
				: null;
			setParams(next, { replace: true });
		},
		[search, setParams],
	);

	// When paging, land at the group the user was browsing, even below a long book grid.
	// Returning from a work or its details instead uses the ordinary URL-based restoration.
	useEffect(() => {
		const target = pageFocus.current;
		if (!target || target.search !== search || !ready) return;
		const frame = requestAnimationFrame(() => {
			pageFocus.current = null;
			const heading = panel.current?.querySelector<HTMLElement>(
				`[data-type="${target.type}"] h2`,
			);
			heading?.focus({ preventScroll: true });
			heading?.scrollIntoView({ block: "start", behavior: "instant" });
		});
		return () => cancelAnimationFrame(frame);
	}, [ready, search]);
	useEffect(() => {
		if (editing || deleting || (!bookOutOfRange && !videoOutOfRange)) return;
		setPages(
			bookOutOfRange ? bookLast : bookPage,
			videoOutOfRange ? videoLast : videoPage,
		);
	}, [
		bookOutOfRange,
		videoOutOfRange,
		bookPage,
		videoPage,
		bookLast,
		videoLast,
		editing,
		deleting,
		setPages,
	]);
	useEffect(() => {
		if (
			!originMenu.current ||
			editing ||
			deleting ||
			books.isFetching ||
			videos.isFetching ||
			bookOutOfRange ||
			videoOutOfRange
		)
			return;
		if (
			books.data !== client.getQueryData(bookOptions.queryKey) ||
			videos.data !== client.getQueryData(videoOptions.queryKey)
		)
			return;
		const original = originMenu.current;
		originMenu.current = null;
		const active = document.activeElement;
		if (
			active &&
			active !== document.body &&
			active.isConnected &&
			active.id !== "source-content-panel-materials"
		)
			return;
		const actions = groupActions(original.type);
		(
			actions?.[Math.min(original.index, actions.length - 1)] ??
			document.getElementById("source-content-tab-materials")
		)?.focus();
	});
	function groupActions(type: Book["type"]) {
		return panel.current?.querySelectorAll<HTMLButtonElement>(
			`[data-type="${type}"] .book-menu-trigger`,
		);
	}
	function rememberMenu(type: Book["type"]) {
		const buttons: Element[] = Array.from(groupActions(type) ?? []);
		originMenu.current = {
			type,
			index: Math.max(
				0,
				document.activeElement ? buttons.indexOf(document.activeElement) : 0,
			),
		};
	}
	const groups = [
		{
			type: "book",
			title: "书籍",
			page: bookPage,
			result: books,
			tasks: imports,
		},
		{
			type: "video",
			title: "视频",
			page: videoPage,
			result: videos,
			tasks: [],
		},
	] as const;
	const empty =
		books.isSuccess &&
		videos.isSuccess &&
		books.data.total === 0 &&
		videos.data.total === 0 &&
		!imports.length;
	return (
		<div className="source-materials" ref={panel}>
			{(state.q || state.status) && (
				<div className="source-material-filter-summary">
					<span>
						{[
							state.q && `搜索「${state.q}」`,
							state.status && statusNames[state.status],
						]
							.filter(Boolean)
							.join(" · ")}
					</span>
					<button
						type="button"
						className="source-text-button"
						onClick={() =>
							setParams(
								(prev) => {
									const next = new URLSearchParams(prev);
									for (const key of ["q", "status", "page", "videoPage"])
										next.delete(key);
									return next;
								},
								{ replace: true },
							)
						}
					>
						清空筛选
					</button>
				</div>
			)}
			{groups.map(({ type, title, page, result, tasks }) => {
				const items = result.isSuccess ? result.data.items : [];
				const total = result.data?.total;
				if (result.isSuccess && total === 0 && !tasks.length) return null;
				return (
					<section
						key={type}
						className="source-material-group"
						data-type={type}
						aria-label={`来源${title}`}
					>
						<h2 tabIndex={-1}>
							<Icon name={type === "book" ? "book" : "film"} />
							{title}
							{total !== undefined && total > 0 && (
								<span className="source-group-count">{total}</span>
							)}
						</h2>
						{(items.length > 0 || tasks.length > 0) && (
							<MaterialGrid
								books={items}
								imports={tasks}
								type={type}
								returnLabel={source.title}
								onEdit={(id) => {
									rememberMenu(type);
									setEditing(id);
								}}
								onDelete={(book) => {
									rememberMenu(type);
									setDeleting(book);
								}}
							/>
						)}
						{result.isError ? (
							<>
								<InlineError error={result.error} />
								<button
									className="source-text-button"
									type="button"
									onClick={() => void result.refetch()}
								>
									重试
								</button>
							</>
						) : (
							result.isPending && <p role="status">正在加载{title}…</p>
						)}
						{result.data && result.data.total > result.data.page_size && (
							<Pagination
								page={page}
								total={result.data.total}
								pageSize={result.data.page_size}
								onChange={(n) =>
									type === "book"
										? setPages(n, videoPage, type)
										: setPages(bookPage, n, type)
								}
							/>
						)}
					</section>
				);
			})}
			{empty && (
				<p className="overview-empty-hint">
					{state.q || state.status ? "没有找到匹配的素材" : "尚未导入素材"}
				</p>
			)}
			{editing && (
				<BookEditDialog
					id={editing}
					close={() => setEditing(null)}
					restoreFocusId="source-content-panel-materials"
				/>
			)}
			{deleting && (
				<BookDeleteDialog
					book={deleting}
					close={() => setDeleting(null)}
					restoreFocusId="source-content-panel-materials"
				/>
			)}
		</div>
	);
}
