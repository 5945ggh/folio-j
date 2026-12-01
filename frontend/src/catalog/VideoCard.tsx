import { Link } from "react-router";
import { Icon } from "./LibraryTools";
import {
	MaterialCardMenu,
	type MaterialCardProps,
	useMaterialCardCover,
	useMaterialCardReturnTo,
} from "./MaterialCardMenu";
import { videoCardMetadata, videoTime } from "./video-files";
import "./video-card.css";

export function VideoCard({
	book,
	returnLabel,
	onEdit,
	onDelete,
}: MaterialCardProps) {
	const cover = useMaterialCardCover(book.cover_url);
	const returnTo = useMaterialCardReturnTo(returnLabel);
	const duration = book.video?.duration_ms ?? 0;
	const position = book.video?.position_ms ?? 0;
	const metadata = videoCardMetadata(book.video);
	return (
		<article className="video-card">
			<Link
				className="video-card-link"
				to={`/materials/${book.id}`}
				state={{ returnTo }}
			>
				<div className="video-card-thumbnail">
					<span className="video-card-placeholder" aria-hidden="true">
						<Icon name="film" />
					</span>
					{cover.src && (
						<img
							key={cover.src}
							src={cover.src}
							onError={cover.onError}
							alt=""
							loading="lazy"
						/>
					)}
					<span className="video-card-play" aria-hidden="true">
						<svg aria-hidden="true" viewBox="0 0 20 20" fill="currentColor">
							<path d="M5 3.5a.8.8 0 0 1 1.2-.7l10.5 6.5a.8.8 0 0 1 0 1.4L6.2 17.2a.8.8 0 0 1-1.2-.7Z" />
						</svg>
					</span>
					{duration > 0 && (
						<span
							className="video-card-duration"
							title={`时长 ${videoTime(duration)}`}
						>
							{videoTime(duration)}
						</span>
					)}
					{duration > 0 && position > 0 && (
						<span className="video-card-progress" aria-hidden="true">
							<span
								style={{
									width: `${Math.min(100, (100 * position) / duration)}%`,
								}}
							/>
						</span>
					)}
				</div>
				<h3 className="video-card-title" title={book.title}>
					{book.title}
				</h3>
			</Link>
			<MaterialCardMenu
				book={book}
				returnLabel={returnLabel}
				onEdit={onEdit}
				onDelete={onDelete}
				actionsClassName="video-card-actions"
				onRetryCover={cover.onRetryCover}
			/>
			{metadata && (
				<p
					className={
						position > 0
							? "video-card-meta"
							: "video-card-meta video-card-subtitles"
					}
				>
					{metadata}
				</p>
			)}
		</article>
	);
}
