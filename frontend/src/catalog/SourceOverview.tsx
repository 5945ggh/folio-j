import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import type { Source } from "../content";
import { dateLabel, InlineError } from "../Shared";
import { type Book, sourceOverviewQueries } from "./api";
import { BookDeleteDialog } from "./BookDeleteDialog";
import { BookEditDialog } from "./BookEditDialog";
import { BookCard } from "./Books";
import { useCatalogScroll } from "./hooks";
import { ImportCards, useImportTasks } from "./ImportCards";
import { ImportDialog } from "./ImportDialog";
import { Icon } from "./LibraryTools";
import { SegmentMetadata } from "./SegmentMetadata";
import { analysisDestination } from "./state";
import { useVideoImportFeedback } from "./VideoImportFeedback";

function Retry({ error, retry }: { error: Error; retry: () => void }) {
	return (
		<>
			<InlineError error={error} />
			<button className="source-text-button" type="button" onClick={retry}>
				重试
			</button>
		</>
	);
}
export function SourceOverview({
	source,
	onView,
	onAddSegment,
	onShowInfo,
}: {
	source: Source;
	onView: (view: string) => void;
	onAddSegment: () => void;
	onShowInfo: () => void;
}) {
	const location = useLocation();
	const { feedback, onVideoImported } = useVideoImportFeedback();
	const [adding, setAdding] = useState<Book["type"] | null>(null);
	const [editing, setEditing] = useState<string | null>(null);
	const [deleting, setDeleting] = useState<Book | null>(null);
	const focusAfterEdit = useRef(false);
	const client = useQueryClient();
	const overview = sourceOverviewQueries(source.id);
	const analyses = useQuery(overview.analyses);
	const segments = useQuery(overview.segments);
	const books = useQuery(overview.books);
	const videos = useQuery(overview.videos);
	const renderedVideos = videos.data?.items ?? [];
	const renderedBooks = books.isSuccess ? books.data.items : [];
	const imports = useImportTasks(
		renderedBooks,
		source.id,
		books.isSuccess && !books.isFetching,
	);
	useEffect(() => {
		if (
			editing !== null ||
			deleting !== null ||
			!focusAfterEdit.current ||
			books.isFetching ||
			books.data !== client.getQueryData(overview.books.queryKey)
		)
			return;
		focusAfterEdit.current = false;
		const active = document.activeElement;
		const container = document.getElementById("source-content-panel-overview");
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
	const settled =
		!analyses.isPending &&
		!segments.isPending &&
		!books.isPending &&
		!videos.isPending;
	useCatalogScroll(settled, `source-overview-${source.id}`);
	const returnTo = {
		to: `${location.pathname}${location.search}`,
		label: source.title,
	};
	const emptyLearning =
		analyses.isSuccess &&
		segments.isSuccess &&
		analyses.data.total === 0 &&
		segments.data.total === 0;
	const empty =
		emptyLearning &&
		books.isSuccess &&
		books.data.total === 0 &&
		videos.isSuccess &&
		videos.data.total === 0 &&
		imports.length === 0;
	const note = source.note && (
		<section className="overview-note">
			<h2>来源备注</h2>
			<p>{source.note}</p>
			<button
				type="button"
				className="source-text-button"
				onClick={(event) => {
					event.currentTarget.focus();
					onShowInfo();
				}}
			>
				查看完整信息
			</button>
		</section>
	);
	const materials = (
		<section className="overview-materials" aria-label="所属素材">
			<div className="overview-heading">
				<h2>所属素材</h2>
				<button
					type="button"
					className="source-text-button"
					onClick={() => onView("materials")}
				>
					查看全部
				</button>
			</div>
			{(imports.length > 0 ||
				renderedBooks.length > 0 ||
				renderedVideos.length > 0) && (
				<div className="overview-books">
					<ImportCards tasks={imports} returnLabel={source.title} />
					{[...renderedBooks, ...renderedVideos].map((book) => (
						<BookCard
							key={book.id}
							book={book}
							returnLabel={source.title}
							onEdit={setEditing}
							onDelete={setDeleting}
						/>
					))}
				</div>
			)}
			{books.isPending ? (
				<p role="status">正在加载素材…</p>
			) : books.isError ? (
				<Retry error={books.error} retry={() => void books.refetch()} />
			) : books.data.total === 0 &&
				videos.data?.total === 0 &&
				imports.length === 0 ? (
				<p className="overview-empty-hint">尚未导入素材</p>
			) : null}
			{videos.isError && (
				<Retry error={videos.error} retry={() => void videos.refetch()} />
			)}
			<button
				type="button"
				className="source-text-button overview-import"
				onClick={(event) => {
					event.currentTarget.focus();
					setAdding("book");
				}}
			>
				导入书籍
			</button>{" "}
			<button
				type="button"
				className="source-text-button overview-import"
				onClick={() => setAdding("video")}
			>
				导入视频
			</button>
		</section>
	);
	return (
		<>
			{empty ? (
				<div className="overview-empty">
					<div className="source-welcome">
						<div className="source-welcome-icon">
							<Icon name="book" />
						</div>
						<h2>从第一段内容开始</h2>
						<p>可以添加日文片段，也可以先导入素材。</p>
						<div className="actions">
							<button
								type="button"
								className="button primary"
								onClick={(event) => {
									event.currentTarget.focus();
									onAddSegment();
								}}
							>
								添加片段
							</button>
							<button
								type="button"
								className="button secondary"
								onClick={(event) => {
									event.currentTarget.focus();
									setAdding("book");
								}}
							>
								导入书籍
							</button>{" "}
							<button
								type="button"
								className="button secondary"
								onClick={() => setAdding("video")}
							>
								导入视频
							</button>
						</div>
					</div>
					{note}
				</div>
			) : emptyLearning && books.isSuccess ? (
				<div className="overview-sparse">
					{materials}
					<section className="sparse-learning">
						<h2>片段与讲解</h2>
						<p className="overview-empty-hint">
							还没有片段和讲解，阅读时可以随时摘录。
						</p>
						<button
							type="button"
							className="source-text-button"
							onClick={(event) => {
								event.currentTarget.focus();
								onAddSegment();
							}}
						>
							添加片段
						</button>
					</section>
					{note}
				</div>
			) : (
				<div className="source-overview">
					<div className="overview-learning">
						<section className="overview-section" aria-label="最近更新的讲解">
							<div className="overview-heading">
								<h2>最近更新的讲解</h2>
								<button
									type="button"
									className="source-text-button"
									onClick={() => onView("analyses")}
								>
									查看全部
								</button>
							</div>
							{analyses.isPending ? (
								<p role="status">正在加载讲解…</p>
							) : analyses.isError ? (
								<Retry
									error={analyses.error}
									retry={() => void analyses.refetch()}
								/>
							) : analyses.data.total === 0 ? (
								<p className="overview-empty-hint">暂无讲解</p>
							) : (
								analyses.data.items.map((analysis) => (
									<Link
										className="overview-analysis"
										key={analysis.id}
										to={analysisDestination(analysis)}
										state={{ returnTo }}
									>
										<h3>{analysis.title}</h3>
										<p>{analysis.excerpt}</p>
										<blockquote lang="ja">
											{analysis.segment_excerpt}
										</blockquote>
										<small>更新于 {dateLabel(analysis.updated_at)}</small>
									</Link>
								))
							)}
						</section>
						<section className="overview-section" aria-label="最近添加的片段">
							<div className="overview-heading">
								<h2>最近添加的片段</h2>
								<div className="actions">
									<button
										type="button"
										className="source-text-button"
										onClick={(event) => {
											event.currentTarget.focus();
											onAddSegment();
										}}
									>
										添加片段
									</button>
									<button
										type="button"
										className="source-text-button"
										onClick={() => onView("segments")}
									>
										查看全部
									</button>
								</div>
							</div>
							{segments.isPending ? (
								<p role="status">正在加载片段…</p>
							) : segments.isError ? (
								<Retry
									error={segments.error}
									retry={() => void segments.refetch()}
								/>
							) : segments.data.total === 0 ? (
								<p className="overview-empty-hint">
									还没有片段，可直接录入日文。
								</p>
							) : (
								segments.data.items.map((segment) => (
									<article className="overview-segment" key={segment.id}>
										<Link to={`/segments/${segment.id}`} state={{ returnTo }}>
											<p lang="ja">{segment.text}</p>
											<SegmentMetadata segment={segment} />
										</Link>
										<Link
											className="source-text-button"
											to={`/segments/${segment.id}?chat=1`}
											state={{ returnTo }}
										>
											对话
										</Link>
									</article>
								))
							)}
						</section>
					</div>
					<aside className="overview-reference">
						{materials}
						{note}
					</aside>
				</div>
			)}
			{feedback}
			{adding && (
				<ImportDialog
					onVideoImported={onVideoImported}
					type={adding}
					sourceId={source.id}
					close={() => setAdding(null)}
				/>
			)}
			{deleting !== null && (
				<BookDeleteDialog
					book={deleting}
					close={() => {
						focusAfterEdit.current = true;
						setDeleting(null);
					}}
					restoreFocusId="source-content-panel-overview"
				/>
			)}
			{editing !== null && (
				<BookEditDialog
					id={editing}
					close={() => {
						focusAfterEdit.current = true;
						setEditing(null);
					}}
					restoreFocusId="source-content-panel-overview"
				/>
			)}
		</>
	);
}
