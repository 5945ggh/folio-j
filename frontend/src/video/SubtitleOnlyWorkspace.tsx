import { useMemo } from "react";
import { videoExtensions, videoTime } from "../catalog/video-files";
import type { DictionaryMode } from "../dictionary/preferences";
import { ManualPath } from "../local-fs/ManualPath";
import type { useNativePicker } from "../local-fs/native-picker";
import { InlineError } from "../Shared";
import "../switch.css";
import type { MaterialReadingToken, TimedTextCue } from "./api";
import { findOverlappingSecondaryCues } from "./timeline";
import {
	ListRubySwitch,
	type VideoLookupHandler,
	VideoLookupText,
} from "./VideoLookupText";

export function SubtitleOnlyWorkspace({
	primaryCues,
	secondaryCues,
	showSecondary,
	onSecondaryChange,
	tokensForCue,
	showRuby,
	onToggleRuby,
	dictionaryMode,
	dictionaryEnabled,
	onLookup,
	onInspectCue,
	picker,
	bindingPending,
	bindingError,
	onBindPath,
}: {
	primaryCues: readonly TimedTextCue[];
	secondaryCues: readonly TimedTextCue[];
	showSecondary: boolean;
	onSecondaryChange: (show: boolean) => void;
	tokensForCue: (cueId: string) => readonly MaterialReadingToken[] | undefined;
	showRuby: boolean;
	onToggleRuby: () => void;
	dictionaryMode: DictionaryMode;
	dictionaryEnabled: boolean;
	onLookup: VideoLookupHandler;
	onInspectCue: (cueId: string) => void;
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
					<ListRubySwitch enabled={showRuby} onToggle={onToggleRuby} />
					{secondaryCues.length > 0 && (
						<label
							className="video-document-switch"
							data-tooltip={showSecondary ? "隐藏副字幕" : "显示副字幕"}
							data-tooltip-pos="bottom"
						>
							副字幕
							<input
								type="checkbox"
								role="switch"
								className="app-switch reading-switch"
								checked={showSecondary}
								aria-checked={showSecondary}
								onChange={(event) => onSecondaryChange(event.target.checked)}
							/>
						</label>
					)}
				</div>
				<InlineError error={picker.errorFor("video")} />
				<InlineError error={bindingError} />
			</div>

			<main
				className="video-subtitle-document"
				data-video-surface="list"
				aria-label="纯字幕阅读文档"
			>
				{primaryCues.length === 0 ? (
					<p className="video-sidebar-empty">暂无字幕内容</p>
				) : (
					primaryCues.map((cue) => {
						const overlapping = showSecondary
							? (secondaryByCueId.get(cue.cue_id) ?? [])
							: [];
						return (
							<article
								key={cue.cue_id}
								className="video-doc-cue"
								onPointerDown={() => onInspectCue(cue.cue_id)}
							>
								<span className="video-doc-time">
									{videoTime(cue.start_ms)}
								</span>
								<div className="video-doc-text">
									<VideoLookupText
										showRuby={showRuby}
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
