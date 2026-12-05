import {
	type ReactNode,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { videoTime } from "../catalog/video-files";
import { DictionaryText } from "../dictionary/DictionaryDefinitions";
import type { DictionaryPassage } from "../dictionary/dictionary-passage";
import type { DictionaryMode } from "../dictionary/preferences";
import { formatContextCopy } from "../materials/context-copy";
import {
	ContextCopyFeedback,
	useReaderContextCopy,
} from "../materials/ReaderContextCopy";
import { prefillVideoContext } from "../materials/study-context";
import { SelectionActions } from "../selection/SelectionActions";
import type { useContextCopySettings } from "../settings/context-copy-query";
import type { MaterialReadingToken, PrimaryPlayerCue } from "./api";
import { cueRuby } from "./cue-readings";
import type { VideoSelection } from "./study-selection";

export type VideoLookupHandler = (
	cueId: string,
	cueText: string,
	passage: DictionaryPassage,
	hover: boolean,
	tokens: readonly MaterialReadingToken[] | undefined,
) => void;

export function ListRubySwitch({
	enabled,
	onToggle,
}: {
	enabled: boolean;
	onToggle: () => void;
}) {
	return (
		<button
			type="button"
			className="video-list-ruby"
			aria-pressed={enabled}
			aria-label="逐句字幕注音"
			aria-keyshortcuts="X"
			onClick={onToggle}
		>
			注音 <kbd>X</kbd>
		</button>
	);
}

export function VideoLookupText({
	showRuby,
	cueId,
	text,
	tokens,
	mode,
	enabled,
	onLookup,
	className,
}: {
	showRuby: boolean;
	cueId: string;
	text: string;
	tokens?: readonly MaterialReadingToken[];
	mode: DictionaryMode;
	enabled: boolean;
	onLookup: VideoLookupHandler;
	className: string;
}) {
	const content = useMemo(() => {
		if (!showRuby || !tokens?.length) return text;
		const points = Array.from(text);
		const parts: ReactNode[] = [];
		let cursor = 0;
		for (const { start, end, reading } of cueRuby(points, tokens)) {
			if (start > cursor) parts.push(points.slice(cursor, start).join(""));
			parts.push(
				<ruby key={start}>
					{points.slice(start, end).join("")}
					<rt data-reading={reading} aria-label={reading} />
				</ruby>,
			);
			cursor = end;
		}
		if (cursor < points.length) parts.push(points.slice(cursor).join(""));
		return parts;
	}, [text, tokens, showRuby]);
	return (
		<DictionaryText
			mode={mode}
			enabled={enabled}
			contentKey={`${cueId}:${text}`}
			className={className}
			lang="ja"
			requireShift
			ignoreStationaryContentChange
			onLookup={(passage, hover) =>
				onLookup(cueId, text, passage, hover, tokens)
			}
		>
			<span data-video-cue-text={cueId} data-ruby={showRuby || undefined}>
				{content}
			</span>
		</DictionaryText>
	);
}

export function VideoSelectionToolbar({
	selection,
	primaryCues,
	settings,
	title,
	boundsRoot,
	onLookup,
	onTranslate,
	onSave,
	onAnki,
}: {
	selection: VideoSelection;
	settings: ReturnType<typeof useContextCopySettings>;
	primaryCues: readonly PrimaryPlayerCue[];
	title: string;
	boundsRoot: HTMLElement | null;
	onLookup?: () => void;
	onTranslate: () => void;
	onSave: () => void;
	onAnki: () => void;
}) {
	const toolbar = useRef<HTMLDivElement>(null);
	const { reference } = selection;
	const copy = useReaderContextCopy(reference.version_id);
	const [error, setError] = useState<string | null>(null);
	function copySelection() {
		copy.dismiss();
		if (!settings.isSuccess) {
			setError("复制设置尚未就绪，请稍后再点「带前后文复制」。");
			if (!settings.isFetching) void settings.refetch();
			return;
		}
		try {
			const context = prefillVideoContext(
				{ primaryCues, reference },
				{ ...settings.data, enabled: true },
			);
			const first = primaryCues.find(
				(cue) => cue.cue_id === reference.ranges[0]?.cue_id,
			);
			if (!first) throw new Error("选区与主字幕不匹配，请重新选择。");
			setError(null);
			void copy.copy(
				formatContextCopy(
					context,
					selection.text,
					settings.data,
					title,
					videoTime(first.start_ms),
				),
			);
		} catch (cause) {
			setError(
				cause instanceof Error ? cause.message : "无法提取主字幕前后文。",
			);
		}
	}
	useLayoutEffect(() => {
		const element = toolbar.current;
		if (!element) return;
		const { range, surface, lastPrimary } = selection;
		const stack = lastPrimary.closest(".video-subtitle-stack");
		const row = lastPrimary.closest("article");
		const controls = boundsRoot?.querySelector(".video-controls");
		const position = () => {
			const anchor = range.getBoundingClientRect();
			const bounds = boundsRoot?.getBoundingClientRect();
			const viewport = surface.getBoundingClientRect();
			const top = Math.max(0, bounds?.top ?? 0);
			const bottom = Math.min(innerHeight, bounds?.bottom ?? innerHeight);
			const left = Math.max(0, bounds?.left ?? 0);
			const right = Math.min(innerWidth, bounds?.right ?? innerWidth);
			const visibleTop = Math.max(top, viewport.top, anchor.top);
			const visibleBottom = Math.min(bottom, viewport.bottom, anchor.bottom);
			if (
				visibleBottom <= visibleTop ||
				anchor.right <= left ||
				anchor.left >= right
			) {
				element.style.visibility = "hidden";
				return;
			}
			element.style.visibility = "";
			const width = element.offsetWidth;
			const height = element.offsetHeight;
			const center = (anchor.left + anchor.right) / 2;
			const x = Math.max(
				left + 8,
				Math.min(right - width - 8, center - width / 2),
			);
			// Keep the whole bilingual stack clear, including ruby and secondary lines.
			const block = stack?.getBoundingClientRect();
			const above = (block?.top ?? visibleTop) - height - 6;
			const below =
				(block?.bottom ??
					row?.getBoundingClientRect().bottom ??
					visibleBottom) + 6;
			const bar = controls?.getBoundingClientRect();
			const fits = (y: number) =>
				y >= top + 8 &&
				y + height <= bottom - 8 &&
				(!bar ||
					x >= bar.right ||
					x + width <= bar.left ||
					y >= bar.bottom ||
					y + height <= bar.top);
			const choices = stack ? [above, below] : [below, above];
			const y =
				choices.find(fits) ??
				(visibleTop - top > bottom - visibleBottom ? above : below);
			element.style.left = `${x}px`;
			element.style.top = `${Math.max(top + 8, Math.min(bottom - height - 8, y))}px`;
		};
		position();
		const resize = new ResizeObserver(position);
		resize.observe(element);
		resize.observe(surface);
		if (boundsRoot) resize.observe(boundsRoot);
		window.addEventListener("scroll", position, true);
		window.addEventListener("resize", position);
		return () => {
			resize.disconnect();
			window.removeEventListener("scroll", position, true);
			window.removeEventListener("resize", position);
		};
	}, [selection, boundsRoot]);
	return (
		<>
			{error && (
				<div className="reader-copy-feedback" role="alert">
					{error}
					<button
						type="button"
						aria-label="关闭复制提示"
						onClick={() => setError(null)}
					>
						×
					</button>
				</div>
			)}
			{copy.feedback && (
				<ContextCopyFeedback feedback={copy.feedback} onClose={copy.dismiss} />
			)}
			<SelectionActions
				onCopy={copySelection}
				copying={copy.busy}
				ref={toolbar}
				className="video-selection-toolbar"
				lookupLabel="查选中文字"
				onLookup={onLookup}
				onTranslate={onTranslate}
				onSave={onSave}
				onAnki={onAnki}
			/>
		</>
	);
}
