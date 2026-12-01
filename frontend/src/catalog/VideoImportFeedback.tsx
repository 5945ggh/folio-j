import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";

export type VideoImportResult = {
	materialId: string;
	title: string;
	reused: boolean;
};

export function useVideoImportFeedback() {
	const [result, setResult] = useState<VideoImportResult | null>(null);
	const location = useLocation();
	const notice = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!result) return;
		const url = `/materials/${CSS.escape(result.materialId)}`;
		const links = document.querySelectorAll<HTMLAnchorElement>(
			`a:is(.video-card-link, .source-material-row)[href="${url}"]`,
		);
		const card = Array.from(links).find((link) => link.getClientRects().length);
		(card ?? notice.current?.querySelector("a"))?.focus();
		const timer = window.setTimeout(() => {
			if (!notice.current?.contains(document.activeElement)) setResult(null);
		}, 8000);
		return () => window.clearTimeout(timer);
	}, [result]);
	const feedback = result && (
		<div className="video-import-feedback" ref={notice}>
			<span role="status">
				{result.reused ? "此字幕已导入该来源。" : `已导入《${result.title}》`}
			</span>
			<Link
				to={`/materials/${result.materialId}`}
				state={{
					returnTo: {
						to: location.pathname + location.search,
						label: location.pathname === "/materials" ? "素材库" : "来源",
					},
				}}
			>
				开始观看
			</Link>
			<button
				type="button"
				aria-label="关闭导入提示"
				onClick={() => setResult(null)}
			>
				×
			</button>
		</div>
	);
	return { feedback, onVideoImported: setResult };
}
