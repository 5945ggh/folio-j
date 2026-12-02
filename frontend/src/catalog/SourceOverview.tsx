import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "react-router";
import type { Source } from "../content";
import { dateLabel, InlineError } from "../Shared";
import { sourceOverviewQueries } from "./api";
import { useCatalogScroll } from "./hooks";
import { ImportCards, useImportTasks } from "./ImportCards";
import { Icon } from "./LibraryTools";
import { SegmentMetadata } from "./SegmentMetadata";
import { SourceImportAction } from "./SourceImportAction";
import { SourceMaterialRow } from "./SourceMaterialRow";
import { analysisDestination, type SourceView } from "./state";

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
	onView: (view: SourceView) => void;
	onAddSegment: () => void;
	onShowInfo: () => void;
}) {
	const location = useLocation();
	const overview = sourceOverviewQueries(source.id);
	const analyses = useQuery(overview.analyses);
	const segments = useQuery(overview.segments);
	const books = useQuery(overview.books);
	const videos = useQuery(overview.videos);
	const videoItems = videos.isSuccess ? videos.data.items : [];
	// Reserve space for both kinds when the four-row summary is full.
	const renderedBooks = books.isSuccess
		? books.data.items.slice(0, Math.max(2, 4 - videoItems.length))
		: [];
	const renderedVideos = videoItems.slice(0, 4 - renderedBooks.length);
	const imports = useImportTasks(
		renderedBooks,
		source.id,
		books.isSuccess &&
			!books.isFetching &&
			videos.isSuccess &&
			!videos.isFetching,
	);
	useCatalogScroll(
		!analyses.isPending &&
			!segments.isPending &&
			!books.isPending &&
			!videos.isPending,
		`source-overview-${source.id}`,
		"source-content",
	);
	const returnTo = {
		to: `${location.pathname}${location.search}`,
		label: source.title,
	};
	const emptyLearning =
		analyses.isSuccess &&
		segments.isSuccess &&
		analyses.data.total === 0 &&
		segments.data.total === 0;
	const materialCount =
		books.isSuccess && videos.isSuccess
			? books.data.total + videos.data.total
			: null;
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

	return (
		<div className="source-overview">
			<div className="overview-learning">
				{emptyLearning ? (
					<section className="overview-section" aria-label="片段与讲解">
						<div className="overview-heading">
							<h2>片段与讲解</h2>
						</div>
						<div className="overview-learning-empty">
							<Icon name="file-text" />
							<p>还没有片段与讲解</p>
							<small>可以先添加一段原文，也可以在阅读时摘录。</small>
							<button
								type="button"
								className="source-text-button"
								onClick={(event) => {
									event.currentTarget.focus();
									onAddSegment();
								}}
							>
								<Icon name="plus" />
								添加片段
							</button>
						</div>
					</section>
				) : (
					<>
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
					</>
				)}
			</div>
			<aside className="overview-reference">
				<section className="overview-materials" aria-label="所属素材">
					<div className="overview-heading">
						<h2>
							所属素材
							{materialCount !== null && materialCount > 0 && (
								<span className="source-group-count">{materialCount}</span>
							)}
						</h2>
						{materialCount !== 0 && (
							<button
								className="source-text-button"
								type="button"
								onClick={() => onView("materials")}
							>
								查看全部
							</button>
						)}
					</div>
					<div className="overview-books">
						<ImportCards tasks={imports} returnLabel={source.title} />
						{[...renderedBooks, ...renderedVideos].map((material) => (
							<SourceMaterialRow
								key={material.id}
								material={material}
								returnTo={returnTo}
							/>
						))}
					</div>
					{(books.isPending || videos.isPending) && (
						<p role="status">正在加载素材…</p>
					)}
					{books.isError && (
						<Retry error={books.error} retry={() => void books.refetch()} />
					)}
					{videos.isError && (
						<Retry error={videos.error} retry={() => void videos.refetch()} />
					)}
					{materialCount === 0 && imports.length === 0 && (
						<p className="overview-empty-hint">尚未导入素材</p>
					)}
					<SourceImportAction sourceId={source.id} />
				</section>
				{note}
			</aside>
		</div>
	);
}
