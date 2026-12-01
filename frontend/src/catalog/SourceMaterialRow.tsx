import { Link } from "react-router";
import type { Book } from "./api";
import { BookCoverPlaceholder } from "./BookCoverPlaceholder";
import { Icon } from "./LibraryTools";
import { useMaterialCardCover } from "./MaterialCardMenu";
import { videoCardMetadata } from "./video-files";

export function SourceMaterialRow({
	material,
	returnTo,
}: {
	material: Book;
	returnTo: { to: string; label: string };
}) {
	const cover = useMaterialCardCover(material.cover_url);
	const video = material.material_type === "video";
	const detail = video ? videoCardMetadata(material.video) : null;
	return (
		<Link
			className="source-material-row"
			data-material-type={material.material_type}
			to={`/materials/${material.id}`}
			state={{ returnTo }}
		>
			<div className="source-art-slot" aria-hidden="true">
				<div className={video ? "source-video-art" : "source-book-art"}>
					{cover.src ? (
						<img
							src={cover.src}
							alt=""
							loading="lazy"
							onError={cover.onError}
						/>
					) : video ? (
						<Icon name="film" />
					) : (
						<BookCoverPlaceholder title={material.title} />
					)}
				</div>
			</div>
			<span className="source-row-copy">
				<strong title={material.title}>{material.title}</strong>
				<small>
					{video ? "视频" : "书籍"}
					{detail && ` · ${detail}`}
				</small>
			</span>
		</Link>
	);
}
