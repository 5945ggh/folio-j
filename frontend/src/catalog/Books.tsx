import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type CSSProperties, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import { InlineError } from "../Shared";
import { type Book, type BookQuery, catalogBooks, catalogKeys } from "./api";
import { BookCoverPlaceholder } from "./BookCoverPlaceholder";
import { BookDeleteDialog } from "./BookDeleteDialog";
import { BookEditDialog } from "./BookEditDialog";
import { Pagination } from "./Controls";
import {
	readPreference,
	savePreference,
	useCatalogScroll,
	useCatalogState,
} from "./hooks";
import { ImportCards, useImportTasks } from "./ImportCards";
import type { ImportTask } from "./import-state";
import { Icon, LibraryTools } from "./LibraryTools";
import {
	MaterialCardMenu,
	type MaterialCardProps,
	useMaterialCardCover,
	useMaterialCardReturnTo,
} from "./MaterialCardMenu";
import { bookListState, cardWidth, videoCardWidth } from "./presentation";
import { lastCatalogPage } from "./state";
import { VideoCard } from "./VideoCard";
export function BookCard({
	book,
	returnLabel,
	onEdit,
	onDelete,
}: MaterialCardProps) {
	const returnTo = useMaterialCardReturnTo(returnLabel);
	const cover = useMaterialCardCover(book.cover_url);
	return (
		<article className="book-card">
			<Link
				className="book-main-link"
				to={`/materials/${book.id}`}
				state={{ returnTo }}
			>
				<div className="book-cover">
					{cover.src ? (
						<img
							key={cover.src}
							src={cover.src}
							alt=""
							loading="lazy"
							onError={cover.onError}
						/>
					) : (
						<BookCoverPlaceholder title={book.title} />
					)}
				</div>
				<h3 className="book-title" title={book.title}>
					{book.title}
				</h3>
			</Link>
			<MaterialCardMenu
				book={book}
				returnLabel={returnLabel}
				onEdit={onEdit}
				onDelete={onDelete}
				actionsClassName="book-actions"
				onRetryCover={cover.onRetryCover}
			/>
		</article>
	);
}
export function MaterialGrid({
	books,
	returnLabel,
	onEdit,
	onDelete,
	imports = [],
	type = "book",
}: {
	books: readonly Book[];
	returnLabel: string;
	onEdit: (id: string) => void;
	onDelete: (book: Book) => void;
	imports?: readonly ImportTask[];
	type?: Book["type"];
}) {
	const Card = type === "video" ? VideoCard : BookCard;
	return (
		<div
			className={
				type === "video"
					? "material-grid video-grid"
					: "material-grid book-grid"
			}
		>
			<ImportCards tasks={imports} returnLabel={returnLabel} />
			{books.map((book) => (
				<Card
					key={book.id}
					book={book}
					returnLabel={returnLabel}
					onEdit={onEdit}
					onDelete={onDelete}
				/>
			))}
		</div>
	);
}
export function BookCatalog({
	type = "book",
	onTypeChange,
	sources,
	add,
}: {
	type?: Book["type"];
	onTypeChange: (value: Book["type"]) => void;
	sources?: readonly { id: string; title: string }[];
	add: () => void;
}) {
	const catalogId = useId();
	const [editing, setEditing] = useState<string | null>(null);
	const [deleting, setDeleting] = useState<Book | null>(null);
	const focusAfterEdit = useRef(false);
	const client = useQueryClient();
	const { state, change } = useCatalogState("books", "books");
	const query: BookQuery = {
		type,
		source_id: state.source_id || undefined,
		q: state.q,
		status: state.status || undefined,
		sort: state.sort as BookQuery["sort"],
		order: state.order,
		page: state.page,
		page_size: 50,
	};
	const books = useQuery({
		queryKey: catalogKeys.books(query),
		queryFn: () => catalogBooks(query),
	});
	const renderedBooks = books.isSuccess ? books.data.items : [];
	const epubImports = useImportTasks(
		renderedBooks,
		undefined,
		type === "book" && books.isSuccess && !books.isFetching,
	);
	useEffect(() => {
		if (
			editing !== null ||
			deleting !== null ||
			!focusAfterEdit.current ||
			books.isFetching ||
			(books.data &&
				state.page > lastCatalogPage(books.data.total, books.data.page_size)) ||
			books.data !== client.getQueryData(catalogKeys.books(query))
		)
			return;
		focusAfterEdit.current = false;
		const active = document.activeElement;
		const container = document.getElementById(catalogId);
		if (
			!active ||
			active === document.body ||
			!active.isConnected ||
			active === container
		)
			(
				container?.querySelector<HTMLElement>(
					".book-menu-trigger, button:not(:disabled), a[href]",
				) ?? container
			)?.focus();
	});
	const scroll = useCatalogScroll(books.isSuccess, "books");
	const lastPage = books.data
		? lastCatalogPage(books.data.total, books.data.page_size)
		: null;
	const imports = type === "book" ? epubImports : [];
	const noun = type === "book" ? "书籍" : "视频";
	useEffect(() => {
		if (
			editing === null &&
			deleting === null &&
			lastPage !== null &&
			state.page > lastPage
		)
			change({ page: lastPage });
	}, [editing, deleting, lastPage, state.page, change]);
	const [bookSize, setBookSize] = useState(() =>
		cardWidth(readPreference("card-width")),
	);
	const [videoSize, setVideoSize] = useState(() =>
		videoCardWidth(readPreference("video-card-width")),
	);
	const size = type === "video" ? videoSize : bookSize;
	const filtered = Boolean(state.q || state.status || state.source_id);
	const view = books.data
		? bookListState(
				books.data.total,
				books.data.items.length,
				filtered,
				state.page,
			)
		: null;
	const trueEmpty =
		books.isSuccess && !books.isFetching && view === "empty" && !imports.length;
	return (
		<>
			<LibraryTools
				type={type}
				onTypeChange={onTypeChange}
				state={state}
				change={change}
				sources={sources}
				size={size}
				setSize={(value) => {
					if (type === "video") {
						setVideoSize(value);
						savePreference("video-card-width", String(value));
					} else {
						setBookSize(value);
						savePreference("card-width", String(value));
					}
				}}
				empty={trueEmpty}
				add={add}
			/>

			<div
				id={catalogId}
				tabIndex={-1}
				style={
					{
						[type === "video" ? "--video-card-width" : "--card-width"]:
							`${size}px`,
					} as CSSProperties
				}
				ref={scroll}
				className="catalog-body"
			>
				{(imports.length > 0 || renderedBooks.length > 0) && (
					<MaterialGrid
						books={renderedBooks}
						type={type}
						imports={imports}
						returnLabel="素材库"
						onEdit={setEditing}
						onDelete={setDeleting}
					/>
				)}
				{books.isPending || (books.isFetching && view === "empty") ? (
					<p role="status">正在加载{noun}…</p>
				) : books.isError ? (
					<>
						<InlineError error={books.error} />
						<button
							className="button secondary"
							type="button"
							onClick={() => void books.refetch()}
						>
							重试
						</button>
					</>
				) : imports.length &&
					books.data.items.length === 0 ? null : trueEmpty ? (
					<button
						id="library-empty-import"
						type="button"
						className="library-empty-import"
						aria-label={`导入${noun}`}
						onClick={(event) => {
							event.currentTarget.focus();
							add();
						}}
					>
						<Icon name={type === "video" ? "film" : "book"} />
						<span className="library-empty-title">
							{type === "book" ? "导入第一本书" : "导入第一个视频"}
						</span>
						<span>
							{type === "book"
								? "点击此处选择 EPUB 文件"
								: "选择本机视频并配置字幕"}
						</span>
					</button>
				) : books.data.items.length === 0 ? (
					<div className="empty-state">
						<p>
							{view === "out-of-page"
								? "正在加载…"
								: filtered
									? `没有找到匹配的${noun}`
									: type === "book"
										? "还没有书籍，导入 EPUB 后即可开始阅读。"
										: "还没有视频。"}
						</p>
						{filtered && (
							<button
								type="button"
								className="button secondary"
								onClick={() => change({ q: "", status: "", source_id: "" })}
							>
								清空筛选
							</button>
						)}
					</div>
				) : null}
				{books.data && (
					<Pagination
						page={state.page}
						total={books.data.total}
						pageSize={books.data.page_size}
						onChange={(page) => change({ page })}
					/>
				)}
			</div>
			{deleting !== null && (
				<BookDeleteDialog
					book={deleting}
					close={() => {
						focusAfterEdit.current = true;
						setDeleting(null);
					}}
					restoreFocusId={catalogId}
				/>
			)}
			{editing !== null && (
				<BookEditDialog
					id={editing}
					close={() => {
						focusAfterEdit.current = true;
						setEditing(null);
					}}
					restoreFocusId={catalogId}
				/>
			)}
		</>
	);
}
