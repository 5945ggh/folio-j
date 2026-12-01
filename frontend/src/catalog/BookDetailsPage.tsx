import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { BookImportWarnings } from "../materials/BookImportWarnings";
import { returnDestination, returnState } from "../navigation";
import { dateLabel, InlineError, Shell } from "../Shared";
import { type Book, bookDetailsKey, getBookDetails } from "./api";
import { BookCoverPlaceholder } from "./BookCoverPlaceholder";
import { BookDeleteDialog } from "./BookDeleteDialog";
import { BookEditDialog } from "./BookEditDialog";
import { BookStatistics } from "./BookStatistics";
import { statusLabels } from "./Controls";
import { VideoDetailFields } from "./VideoDetailFields";
import "./book-management.css";

export function BookDetailsPage() {
	const { id = "" } = useParams();
	return <BookDetails key={id} id={id} />;
}
function BookDetails({ id }: { id: string }) {
	const location = useLocation();
	const navigate = useNavigate();
	const details = useQuery({
		queryKey: bookDetailsKey(id),
		queryFn: ({ signal }) => getBookDetails(id, signal),
	});
	const [editing, setEditing] = useState(false);
	const [failedCover, setFailedCover] = useState<string | null>(null);
	const [coverAttempt, setCoverAttempt] = useState(0);
	const book = details.data;
	const video = book?.material_type === "video";
	const readerPath = `/materials/${id}`;
	const noun = book ? (video ? "视频" : "书籍") : "素材";
	const [deleting, setDeleting] = useState<Book | null>(null);
	const back = returnDestination(location.state, {
		to: video ? "/materials?type=video" : "/materials",
		label: "素材库",
	});
	return (
		<Shell className="book-details-page">
			<header className="book-details-toolbar">
				<Link className="book-details-back" to={back.to} state={back.state}>
					<span aria-hidden="true">←</span> {back.label}
				</Link>
				<span className="book-details-toolbar-divider" aria-hidden="true" />
				<span>{noun}详情</span>
			</header>
			{details.isPending ? (
				<p role="status">正在加载素材信息…</p>
			) : details.isError ? (
				<div className="state-card">
					<h1>素材信息暂不可用</h1>
					<InlineError error={details.error} />
					<button
						type="button"
						className="book-details-action"
						onClick={() => void details.refetch()}
					>
						重试
					</button>
				</div>
			) : (
				book && (
					<section className="book-details" aria-label={`${noun}详情`}>
						<div className="book-details-artwork">
							<div className="book-details-cover">
								{book.cover_url && book.cover_url !== failedCover ? (
									<img
										key={`${book.cover_url}:${coverAttempt}`}
										src={`${book.cover_url}${coverAttempt ? `${book.cover_url.includes("?") ? "&" : "?"}retry=${coverAttempt}` : ""}`}
										alt={`${book.title} 封面`}
										onError={() => setFailedCover(book.cover_url)}
									/>
								) : (
									<BookCoverPlaceholder title={book.title} />
								)}
							</div>
							{book.cover_url && book.cover_url === failedCover && (
								<button
									className="book-details-action"
									type="button"
									onClick={() => {
										setFailedCover(null);
										setCoverAttempt((value) => value + 1);
									}}
								>
									重新加载封面
								</button>
							)}
						</div>
						<div className="book-details-content">
							<h1>{book.title}</h1>
							<p className="book-details-summary">
								{video
									? `主字幕 ${book.primary_cue_count ?? 0} 条 · 副字幕 ${book.secondary_cue_count ?? 0} 条`
									: `EPUB · ${book.chapter_count} 章`}
							</p>
							<div className="book-details-actions">
								<Link
									className="book-details-action primary"
									to={readerPath}
									state={returnState(
										{
											to: `${readerPath}/details`,
											label: video ? "视频详情" : "书籍详情",
										},
										back,
										readerPath,
									)}
								>
									{video ? "观看" : "阅读"}
								</Link>
								<button
									type="button"
									className="book-details-action"
									onClick={() => setEditing(true)}
								>
									编辑{noun}信息
								</button>
								{video && (
									<button
										type="button"
										id="video-delete"
										className="book-details-action text-danger"
										onClick={() => setDeleting(book)}
									>
										删除视频
									</button>
								)}
							</div>
						</div>
						<dl className="book-details-fields">
							{!video && (
								<div>
									<dt>原书名</dt>
									<dd>{book.original_title || "—"}</dd>
								</div>
							)}
							<div>
								<dt>所属来源</dt>
								<dd>
									<Link to={`/sources/${book.source_id}`}>
										{book.source_title}
									</Link>
								</dd>
							</div>
							<div>
								<dt>导入时间</dt>
								<dd>{dateLabel(book.created_at)}</dd>
							</div>
							{video ? (
								<VideoDetailFields book={book} />
							) : (
								<div>
									<dt>阅读状态</dt>
									<dd>{statusLabels[book.status]}</dd>
								</div>
							)}
							<div>
								<dt>最近打开</dt>
								<dd>
									{book.last_opened_at
										? dateLabel(book.last_opened_at)
										: "尚未打开"}
								</dd>
							</div>
						</dl>
						{video ? (
							book.warnings.length > 0 && (
								<details className="book-details-warnings">
									<summary>导入提示（{book.warnings.length}）</summary>
									<ul>
										{[...new Set(book.warnings)].map((w) => (
											<li key={w}>{w}</li>
										))}
									</ul>
								</details>
							)
						) : (
							<BookImportWarnings
								className="book-details-warnings"
								warnings={book.warnings}
							/>
						)}
					</section>
				)
			)}
			{details.isSuccess && book && !video && (
				<BookStatistics materialId={book.id} versionId={book.version_id} />
			)}
			{deleting && (
				<BookDeleteDialog
					book={deleting}
					restoreFocusId="video-delete"
					close={() => setDeleting(null)}
					onDeleted={() =>
						navigate(back.to, { replace: true, state: back.state })
					}
				/>
			)}
			{editing && <BookEditDialog id={id} close={() => setEditing(false)} />}
		</Shell>
	);
}
