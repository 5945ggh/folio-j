import type { CSSProperties } from "react";
import type { DictionaryMode } from "../dictionary/preferences";
import type { MaterialReadingToken, TimedTextCue } from "./api";
import type { BelowSubtitleFont, SubtitlePlacement } from "./preferences";
import { type VideoLookupHandler, VideoLookupText } from "./VideoLookupText";

export function SubtitleSurface({
	placement,
	showPrimary,
	showSecondary,
	subtitleScale,
	belowFont,
	primaryCue,
	secondaryCues,
	tokensForCue,
	showRuby,
	dictionaryMode,
	dictionaryEnabled,
	onLookup,
	fullscreen = false,
}: {
	placement: SubtitlePlacement;
	showPrimary: boolean;
	showSecondary: boolean;
	subtitleScale: number;
	belowFont: BelowSubtitleFont;
	primaryCue: TimedTextCue | null;
	secondaryCues: readonly TimedTextCue[];
	tokensForCue: (cueId: string) => readonly MaterialReadingToken[] | undefined;
	showRuby: boolean;
	dictionaryMode: DictionaryMode;
	dictionaryEnabled: boolean;
	onLookup: VideoLookupHandler;
	fullscreen?: boolean;
}) {
	const hasPrimary = showPrimary && primaryCue !== null;
	const hasSecondary = showSecondary && secondaryCues.length > 0;
	if (placement === "overlay" && !hasPrimary && !hasSecondary) {
		return null;
	}
	if (placement === "below" && !showPrimary && !showSecondary) {
		return null;
	}
	const style = {
		"--subtitle-scale": String(subtitleScale),
	} as CSSProperties;
	return (
		<div
			className={
				placement === "overlay"
					? "video-subtitle-overlay"
					: "video-subtitle-below"
			}
			data-placement={placement}
			data-video-surface="single"
			data-fullscreen={fullscreen || undefined}
			data-font={placement === "below" ? belowFont : "sans"}
			style={style}
			aria-live="off"
		>
			{(hasPrimary || hasSecondary) && (
				<div className="video-subtitle-stack">
					{hasPrimary && primaryCue && (
						<VideoLookupText
							showRuby={showRuby}
							cueId={primaryCue.cue_id}
							text={primaryCue.text}
							tokens={tokensForCue(primaryCue.cue_id)}
							mode={dictionaryMode}
							enabled={dictionaryEnabled}
							onLookup={onLookup}
							className="video-subtitle-primary"
						/>
					)}
					{hasSecondary && (
						<div className="video-subtitle-secondary" lang="zh">
							{secondaryCues.map((cue) => (
								<p key={cue.cue_id}>{cue.text}</p>
							))}
						</div>
					)}
				</div>
			)}
		</div>
	);
}
