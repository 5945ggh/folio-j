import {
	memo,
	type RefObject,
	useCallback,
	useEffectEvent,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { videoTime } from "../catalog/video-files";
import type { DictionaryMode } from "../dictionary/preferences";
import type { MaterialReadingToken, TimedTextCue } from "./api";
import {
	cuePreviewWindow,
	findOverlappingSecondaryCues,
	needsGentleFollowScroll,
} from "./timeline";
import { type VideoLookupHandler, VideoLookupText } from "./VideoLookupText";

type CueActions = {
	showRuby: boolean;
	dictionaryMode: DictionaryMode;
	dictionaryEnabled: boolean;
	onPreviewCue: (cue: TimedTextCue) => void;
	onJumpToCue: (cue: TimedTextCue) => void;
	onInspectCue: (cueId: string) => void;
	onLookup: VideoLookupHandler;
};

const CueRow = memo(function CueRow({
	cue,
	secondary,
	tokens,
	active,
	inspected,
	loop,
	register,
	showRuby,
	dictionaryMode,
	dictionaryEnabled,
	onJumpToCue,
	onPreviewCue,
	previewing,
	canPreview,
	onInspectCue,
	onLookup,
}: CueActions & {
	cue: TimedTextCue;
	secondary?: readonly TimedTextCue[];
	tokens?: readonly MaterialReadingToken[];
	active: boolean;
	inspected: boolean;
	loop: boolean;
	previewing: boolean;
	canPreview: boolean;
	register: (cueId: string, node: HTMLElement | null) => void;
}) {
	const time = videoTime(cue.start_ms);
	const rowRef = useCallback(
		(node: HTMLElement | null) => register(cue.cue_id, node),
		[cue.cue_id, register],
	);
	return (
		<article
			ref={rowRef}
			className="video-cue-row"
			data-cue-id={cue.cue_id}
			data-active={active || undefined}
			data-interaction={inspected || undefined}
			data-loop={loop || undefined}
			aria-current={active ? "time" : undefined}
		>
			<div className="video-cue-rail">
				<button
					type="button"
					className="video-cue-time"
					aria-label={`播放此句 ${time}`}
					data-tooltip="跳到此句播放"
					data-tooltip-align="start"
					data-tooltip-pos="bottom"
					onClick={() => {
						onInspectCue(cue.cue_id);
						onJumpToCue(cue);
					}}
				>
					<span className="video-cue-time-text">{time}</span>
				</button>
				<button
					type="button"
					className="video-cue-preview"
					disabled={!canPreview && !previewing}
					aria-label={`${previewing ? "结束试听" : "听原声"} ${time}`}
					data-previewing={previewing || undefined}
					data-tooltip-pos="bottom"
					data-tooltip={
						previewing ? "结束试听，返回原位置" : "听原声，播完返回原位置"
					}
					data-tooltip-align="start"
					onClick={() => onPreviewCue(cue)}
				>
					<svg
						width="16"
						height="16"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.8"
						strokeLinejoin="round"
						aria-hidden="true"
					>
						{previewing ? (
							<rect
								x="5"
								y="5"
								width="14"
								height="14"
								rx="2"
								fill="currentColor"
								stroke="none"
							/>
						) : (
							<>
								<path d="M3 16v-4a9 9 0 0 1 18 0v4" />
								<rect x="3" y="13" width="5" height="8" rx="2" />
								<rect x="16" y="13" width="5" height="8" rx="2" />
							</>
						)}
					</svg>
				</button>
			</div>
			<div
				className="video-cue-body"
				onPointerDown={() => onInspectCue(cue.cue_id)}
			>
				<VideoLookupText
					showRuby={showRuby}
					cueId={cue.cue_id}
					text={cue.text}
					tokens={tokens}
					mode={dictionaryMode}
					enabled={dictionaryEnabled}
					onLookup={onLookup}
					className="video-cue-primary"
				/>
				{!!secondary?.length && (
					<div className="video-cue-secondary" lang="zh">
						{secondary.map((item) => (
							<p key={item.cue_id}>{item.text}</p>
						))}
					</div>
				)}
			</div>
			{loop && (
				<span className="video-cue-loop-dot" role="img" aria-label="单句循环中">
					↻
				</span>
			)}
		</article>
	);
});

export const SubtitleSidebar = memo(function SubtitleSidebar({
	primaryCues,
	secondaryCues,
	showSecondary,
	activeCueId,
	followCueId,
	interactionCueId,
	loopCueId,
	previewCueId,
	previewDurationMs,
	syncOffsetMs,
	followPlayback,
	originAnchored,
	savedScrollTop,
	tokensForCue,
	onFollowChange,
	...actions
}: CueActions & {
	primaryCues: readonly TimedTextCue[];
	secondaryCues: readonly TimedTextCue[];
	showSecondary: boolean;
	activeCueId: string | null;
	followCueId: string | null;
	interactionCueId: string | null;
	loopCueId: string | null;
	previewCueId: string | null;
	previewDurationMs: number;
	syncOffsetMs: number;
	followPlayback: boolean;
	originAnchored: boolean;
	savedScrollTop: RefObject<number>;
	tokensForCue: (cueId: string) => readonly MaterialReadingToken[] | undefined;
	onFollowChange: (follow: boolean) => void;
}) {
	const listRef = useRef<HTMLElement>(null);
	const contentsRef = useRef<HTMLDivElement>(null);
	const rows = useRef(new Map<string, HTMLElement>());
	const register = useCallback((id: string, node: HTMLElement | null) => {
		if (node) rows.current.set(id, node);
		else rows.current.delete(id);
	}, []);
	const [direction, setDirection] = useState<"↑" | "↓">("↓");
	const secondaryByCue = useMemo(
		() =>
			primaryCues.map((cue) =>
				findOverlappingSecondaryCues(secondaryCues, cue),
			),
		[primaryCues, secondaryCues],
	);

	const positionTarget = useCallback(
		(follow: boolean) => {
			if ((originAnchored || previewCueId) && follow) return;
			const list = listRef.current;
			const row = followCueId && rows.current.get(followCueId);
			if (!list || !row || !list.clientHeight) return;
			const viewport = list.getBoundingClientRect();
			const item = row.getBoundingClientRect();
			const offset = item.top - viewport.top;
			if (!follow) {
				setDirection(
					offset + item.height / 2 < list.clientHeight / 2 ? "↑" : "↓",
				);
				return;
			}
			if (
				!needsGentleFollowScroll(
					viewport.top,
					list.clientHeight,
					item.top,
					item.height,
				)
			)
				return;
			const top = Math.max(
				0,
				Math.min(
					list.scrollHeight - list.clientHeight,
					list.scrollTop +
						offset -
						Math.max(0, (list.clientHeight - item.height) / 2),
				),
			);
			list.scrollTo({ top, behavior: "instant" });
			savedScrollTop.current = list.scrollTop;
		},
		[followCueId, savedScrollTop, originAnchored, previewCueId],
	);

	useLayoutEffect(() => {
		const list = listRef.current;
		if (list && !originAnchored) {
			list.scrollTop = savedScrollTop.current;
			savedScrollTop.current = list.scrollTop;
		}
	}, [savedScrollTop, originAnchored]);
	useLayoutEffect(() => {
		positionTarget(followPlayback);
	}, [followPlayback, positionTarget]);

	const repositionAfterResize = useEffectEvent(() =>
		positionTarget(followPlayback),
	);
	useLayoutEffect(() => {
		const list = listRef.current;
		const contents = contentsRef.current;
		if (!list || !contents) return;
		const observer = new ResizeObserver(repositionAfterResize);
		observer.observe(list);
		observer.observe(contents);
		return () => observer.disconnect();
	}, []);

	return (
		<div className="video-sidebar-shell">
			<section
				ref={listRef}
				className="video-sidebar-list"
				data-video-surface="list"
				aria-label="逐句字幕"
				onScroll={({ currentTarget: list }) => {
					const expected = Math.min(
						savedScrollTop.current,
						list.scrollHeight - list.clientHeight,
					);
					const moved = Math.abs(list.scrollTop - expected) >= 1;
					savedScrollTop.current = list.scrollTop;
					if (!moved) return;
					positionTarget(false);
					if (followPlayback) onFollowChange(false);
				}}
			>
				<div ref={contentsRef}>
					{primaryCues.length === 0 ? (
						<p className="video-sidebar-empty">暂无主字幕</p>
					) : (
						primaryCues.map((cue, index) => (
							<CueRow
								key={cue.cue_id}
								cue={cue}
								tokens={tokensForCue(cue.cue_id)}
								secondary={showSecondary ? secondaryByCue[index] : undefined}
								active={activeCueId === cue.cue_id}
								inspected={interactionCueId === cue.cue_id}
								loop={loopCueId === cue.cue_id}
								previewing={previewCueId === cue.cue_id}
								canPreview={
									!!cuePreviewWindow(cue, syncOffsetMs, previewDurationMs)
								}
								register={register}
								{...actions}
							/>
						))
					)}
				</div>
			</section>
			{followCueId && (
				<button
					type="button"
					className="video-follow-button"
					inert={followPlayback}
					data-visible={!followPlayback || undefined}
					onClick={() => {
						positionTarget(true);
						onFollowChange(true);
					}}
				>
					{direction} 回到当前句
				</button>
			)}
		</div>
	);
});
