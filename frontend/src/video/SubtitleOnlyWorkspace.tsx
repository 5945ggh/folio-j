import { type ReactNode, useMemo } from "react";
import { Link } from "react-router";
import { videoExtensions, videoTime } from "../catalog/video-files";
import type { DictionaryMode } from "../dictionary/preferences";
import { ManualPath } from "../local-fs/ManualPath";
import type { useNativePicker } from "../local-fs/native-picker";
import type { ReturnDestination } from "../navigation";
import { InlineError } from "../Shared";
import { SettingsLink } from "../settings/SettingsNavigation";
import type { MaterialReadingToken, TimedTextCue } from "./api";
import { findOverlappingSecondaryCues } from "./timeline";
import { type VideoLookupHandler, VideoLookupText } from "./VideoLookupText";

export function SubtitleOnlyWorkspace({
	materialId,
	title,
	returnTo,
	primaryCues,
	secondaryCues,
	showSecondary,
	tokensForCue,
	dictionaryMode,
	dictionaryEnabled,
	dictionaryTrigger,
	onLookup,
	picker,
	bindingPending,
	bindingError,
	onBindPath,
}: {
	materialId: string;
	title: string;
	returnTo: ReturnDestination;
	primaryCues: readonly TimedTextCue[];
	secondaryCues: readonly TimedTextCue[];
	showSecondary: boolean;
	tokensForCue: (cueId: string) => readonly MaterialReadingToken[] | undefined;
	dictionaryMode: DictionaryMode;
	dictionaryEnabled: boolean;
	dictionaryTrigger: ReactNode;
	onLookup: VideoLookupHandler;
	picker: ReturnType<typeof useNativePicker<"video">>;
	bindingPending: boolean;
	bindingError: Error | null;
	onBindPath: (path: string) => void;
}) {
	const secondaryByCueId = useMemo(() => {
		const map = new Map<string, TimedTextCue[]>();
		for (const cue of primaryCues) {
			map.set(cue.cue_id, findOverlappingSecondaryCues(secondaryCues, cue));
		}
		return map;
	}, [primaryCues, secondaryCues]);

	return (
		<div className="video-subtitle-only-page">
			<header className="video-topbar">
				<div className="video-topbar-left">
					<Link
						className="video-topbar-icon"
						to="/"
						aria-label="首页"
						title="首页"
					>
						<svg
							viewBox="0 0 24 24"
							width="18"
							height="18"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.7"
							strokeLinecap="round"
							strokeLinejoin="round"
							aria-hidden="true"
						>
							<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z" />
						</svg>
					</Link>
					<span className="video-topbar-divider" aria-hidden="true" />
					<Link
						className="video-topbar-back"
						to={returnTo.to}
						state={returnTo.state}
					>
						<span aria-hidden="true">←</span>
						<span>{returnTo.label}</span>
					</Link>
				</div>
				<h1 className="video-topbar-title" title={title}>
					{title}
				</h1>
				<div className="video-topbar-right">
					{dictionaryTrigger}
					<Link
						className="video-topbar-link"
						to={`/materials/${materialId}/details`}
						state={{
							returnTo: {
								to: `/materials/${materialId}`,
								label: title,
								parent: { to: returnTo.to, label: returnTo.label },
							},
						}}
					>
						视频详情
					</Link>
					<SettingsLink
						className="video-topbar-icon"
						to="/settings"
						aria-label="全局设置"
						title="全局设置"
					>
						<svg
							viewBox="0 0 24 24"
							width="18"
							height="18"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.6"
							strokeLinecap="round"
							strokeLinejoin="round"
							aria-hidden="true"
						>
							<path d="M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
						</svg>
					</SettingsLink>
				</div>
			</header>

			<div className="video-unbound-banner">
				<div className="video-unbound-banner-row">
					<span className="video-unbound-banner-label">尚未关联视频文件</span>
					<button
						type="button"
						className="button secondary video-unbound-bind-btn"
						disabled={bindingPending || picker.pending}
						onClick={() =>
							void picker.pick("video", {
								mode: "file",
								title: "关联本机视频",
								extensions: videoExtensions,
							})
						}
					>
						关联视频…
					</button>
					<ManualPath
						label="视频"
						value=""
						disabled={bindingPending}
						onEdit={() => picker.cancel("video")}
						onApply={onBindPath}
					/>
				</div>
				<InlineError error={picker.errorFor("video")} />
				<InlineError error={bindingError} />
			</div>

			<main className="video-subtitle-document" aria-label="纯字幕阅读文档">
				{primaryCues.length === 0 ? (
					<p className="video-sidebar-empty">暂无字幕内容</p>
				) : (
					primaryCues.map((cue) => {
						const overlapping = showSecondary
							? (secondaryByCueId.get(cue.cue_id) ?? [])
							: [];
						return (
							<article key={cue.cue_id} className="video-doc-cue">
								<span className="video-doc-time">
									{videoTime(cue.start_ms)}
								</span>
								<div className="video-doc-text">
									<VideoLookupText
										cueId={cue.cue_id}
										text={cue.text}
										tokens={tokensForCue(cue.cue_id)}
										mode={dictionaryMode}
										enabled={dictionaryEnabled}
										onLookup={onLookup}
										className="video-doc-primary"
									/>
									{overlapping.length > 0 && (
										<div className="video-doc-secondary" lang="zh">
											{overlapping.map((sec) => (
												<p key={sec.cue_id}>{sec.text}</p>
											))}
										</div>
									)}
								</div>
							</article>
						);
					})
				)}
			</main>
		</div>
	);
}
