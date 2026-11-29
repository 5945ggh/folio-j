import { useEffect, useMemo, useRef } from "react";
import { videoTime } from "../catalog/video-files";
import type { DictionaryMode } from "../dictionary/preferences";
import type { MaterialReadingToken, TimedTextCue } from "./api";
import {
	findOverlappingSecondaryCues,
	needsGentleFollowScroll,
} from "./timeline";
import { type VideoLookupHandler, VideoLookupText } from "./VideoLookupText";

export function SubtitleSidebar({
	primaryCues,
	secondaryCues,
	showSecondary,
	activeCueId,
	interactionCueId,
	loopCueId,
	followPlayback,
	tokensForCue,
	dictionaryMode,
	dictionaryEnabled,
	onJumpToCue,
	onInspectCue,
	onLookup,
	onPauseFollow,
	onResumeFollow,
}: {
	primaryCues: readonly TimedTextCue[];
	secondaryCues: readonly TimedTextCue[];
	showSecondary: boolean;
	activeCueId: string | null;
	interactionCueId: string | null;
	loopCueId: string | null;
	followPlayback: boolean;
	tokensForCue: (cueId: string) => readonly MaterialReadingToken[] | undefined;
	dictionaryMode: DictionaryMode;
	dictionaryEnabled: boolean;
	onJumpToCue: (cue: TimedTextCue) => void;
	onInspectCue: (cue: TimedTextCue) => void;
	onLookup: VideoLookupHandler;
	onPauseFollow: () => void;
	onResumeFollow: () => void;
}) {
	const listRef = useRef<HTMLDivElement>(null);
	const rowRefs = useRef(new Map<string, HTMLElement>());
	const programmaticUntil = useRef(0);
	const lastAutoFollowedCue = useRef<string | null>(null);

	const secondaryByCueId = useMemo(() => {
		const map = new Map<string, TimedTextCue[]>();
		for (const cue of primaryCues) {
			map.set(cue.cue_id, findOverlappingSecondaryCues(secondaryCues, cue));
		}
		return map;
	}, [primaryCues, secondaryCues]);

	const scrollToActiveCue = (force: boolean) => {
		if (!activeCueId) return;
		const list = listRef.current;
		const row = rowRefs.current.get(activeCueId);
		if (!list || !row) return;
		const listRect = list.getBoundingClientRect();
		const rowRect = row.getBoundingClientRect();
		if (
			!force &&
			!needsGentleFollowScroll(
				listRect.top,
				listRect.height,
				rowRect.top,
				rowRect.height,
			)
		) {
			return;
		}
		const targetTop = Math.max(
			0,
			row.offsetTop - Math.max(0, (list.clientHeight - row.offsetHeight) / 2),
		);
		const reduced =
			typeof matchMedia === "function" &&
			matchMedia("(prefers-reduced-motion: reduce)").matches;
		programmaticUntil.current = Date.now() + 650;
		list.scrollTo({
			top: targetTop,
			behavior: reduced ? "auto" : "smooth",
		});
	};

	// Gentle follow when activeCue transitions outside the middle comfort zone.
	// biome-ignore lint/correctness/useExhaustiveDependencies: scrollToActiveCue closes over current activeCueId and DOM refs.
	useEffect(() => {
		if (!followPlayback || !activeCueId) return;
		if (lastAutoFollowedCue.current === activeCueId) return;
		lastAutoFollowedCue.current = activeCueId;
		scrollToActiveCue(false);
	}, [activeCueId, followPlayback]);

	const handleUserScrollIntent = () => {
		programmaticUntil.current = 0;
		if (followPlayback) onPauseFollow();
	};

	return (
		<div className="video-sidebar-shell">
			<section
				ref={listRef}
				className="video-sidebar-list"
				aria-label="逐句字幕"
				onWheel={handleUserScrollIntent}
				onTouchMove={handleUserScrollIntent}
				onScroll={() => {
					if (Date.now() > programmaticUntil.current && followPlayback) {
						onPauseFollow();
					}
				}}
			>
				{primaryCues.length === 0 ? (
					<p className="video-sidebar-empty">暂无主字幕</p>
				) : (
					primaryCues.map((cue) => {
						const isActive = cue.cue_id === activeCueId;
						const isInteraction = cue.cue_id === interactionCueId;
						const isLoop = cue.cue_id === loopCueId;
						const overlappingSecondary = showSecondary
							? (secondaryByCueId.get(cue.cue_id) ?? [])
							: [];
						return (
							<article
								key={cue.cue_id}
								ref={(node) => {
									if (node) rowRefs.current.set(cue.cue_id, node);
									else rowRefs.current.delete(cue.cue_id);
								}}
								className="video-cue-row"
								data-cue-id={cue.cue_id}
								data-active={isActive || undefined}
								data-interaction={isInteraction || undefined}
								data-loop={isLoop || undefined}
							>
								<div className="video-cue-rail">
									<button
										type="button"
										className="video-cue-time"
										aria-label={`跳转到 ${videoTime(cue.start_ms)}`}
										onClick={() => onJumpToCue(cue)}
									>
										{videoTime(cue.start_ms)}
									</button>
									<button
										type="button"
										className="video-cue-play"
										aria-label={`播放此句 ${videoTime(cue.start_ms)}`}
										title="播放此句"
										onClick={() => onJumpToCue(cue)}
									>
										<svg
											viewBox="0 0 16 16"
											width="12"
											height="12"
											fill="currentColor"
											aria-hidden="true"
										>
											<path d="M4.5 3.2v9.6L12.5 8z" />
										</svg>
									</button>
									{isLoop && (
										<span
											className="video-cue-loop-dot"
											title="单句循环中"
											aria-hidden="true"
										>
											↻
										</span>
									)}
								</div>
								<div
									className="video-cue-body"
									onPointerDown={() => onInspectCue(cue)}
								>
									<VideoLookupText
										cueId={cue.cue_id}
										text={cue.text}
										tokens={tokensForCue(cue.cue_id)}
										mode={dictionaryMode}
										enabled={dictionaryEnabled}
										onLookup={(cueId, cueText, passage, hover, tokens) => {
											onInspectCue(cue);
											onLookup(cueId, cueText, passage, hover, tokens);
										}}
										className="video-cue-primary"
									/>
									{overlappingSecondary.length > 0 && (
										<div className="video-cue-secondary" lang="zh">
											{overlappingSecondary.map((sec) => (
												<p key={sec.cue_id}>{sec.text}</p>
											))}
										</div>
									)}
								</div>
							</article>
						);
					})
				)}
			</section>
			{!followPlayback && activeCueId && (
				<button
					type="button"
					className="video-follow-button"
					onClick={() => {
						onResumeFollow();
						lastAutoFollowedCue.current = activeCueId;
						scrollToActiveCue(true);
					}}
				>
					↓ 回到当前句
				</button>
			)}
		</div>
	);
}
