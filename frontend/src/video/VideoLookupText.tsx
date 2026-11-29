import { useLayoutEffect, useRef } from "react";
import { DictionaryText } from "../dictionary/DictionaryDefinitions";
import type { DictionaryPassage } from "../dictionary/dictionary-passage";
import type { DictionaryMode } from "../dictionary/preferences";
import { SelectionActions } from "../selection/SelectionActions";
import type { MaterialReadingToken } from "./api";

export type VideoLookupHandler = (
	cueId: string,
	cueText: string,
	passage: DictionaryPassage,
	hover: boolean,
	tokens: readonly MaterialReadingToken[] | undefined,
) => void;

export function VideoLookupText({
	cueId,
	text,
	tokens,
	mode,
	enabled,
	onLookup,
	className,
}: {
	cueId: string;
	text: string;
	tokens?: readonly MaterialReadingToken[];
	mode: DictionaryMode;
	enabled: boolean;
	onLookup: VideoLookupHandler;
	className: string;
}) {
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
			<span data-video-cue-text={cueId}>{text}</span>
		</DictionaryText>
	);
}

export type VideoSelection = {
	cueId: string;
	text: string;
	anchor: DOMRect;
};

export function readVideoSelection(
	scope: Element | null,
): VideoSelection | null {
	const selection = document.getSelection();
	if (
		!scope ||
		!selection ||
		selection.isCollapsed ||
		selection.rangeCount !== 1
	)
		return null;
	const range = selection.getRangeAt(0);
	const start = range.startContainer;
	const target = (
		start instanceof Element ? start : start.parentElement
	)?.closest<HTMLElement>("[data-video-cue-text]");
	if (
		!target ||
		!scope.contains(target) ||
		target.closest("[inert]") ||
		!target.contains(range.endContainer)
	)
		return null;
	const text = selection.toString().trim();
	const cueId = target.dataset.videoCueText;
	if (!text || !cueId) return null;
	return { cueId, text, anchor: range.getBoundingClientRect() };
}

export function VideoSelectionToolbar({
	selection,
	boundsRoot,
	onLookup,
}: {
	selection: VideoSelection;
	boundsRoot: HTMLElement | null;
	onLookup: () => void;
}) {
	const toolbar = useRef<HTMLDivElement>(null);
	const { anchor } = selection;
	useLayoutEffect(() => {
		const element = toolbar.current;
		if (!element) return;
		const { offsetWidth, offsetHeight } = element;
		const bounds = boundsRoot?.getBoundingClientRect();
		const topLimit = Math.max(0, bounds?.top ?? 0) + 8;
		const bottomLimit =
			Math.min(window.innerHeight, bounds?.bottom ?? window.innerHeight) - 8;
		const leftLimit = Math.max(0, bounds?.left ?? 0) + 8;
		const rightLimit =
			Math.min(window.innerWidth, bounds?.right ?? window.innerWidth) - 8;
		const below = anchor.bottom + 6;
		const top =
			below + offsetHeight <= bottomLimit
				? below
				: Math.max(topLimit, anchor.top - offsetHeight - 6);
		element.style.left = `${Math.max(leftLimit, Math.min(rightLimit - offsetWidth, anchor.left))}px`;
		element.style.top = `${Math.max(topLimit, Math.min(bottomLimit - offsetHeight, top))}px`;
	}, [anchor, boundsRoot]);
	return (
		<SelectionActions
			ref={toolbar}
			className="video-selection-toolbar"
			lookupLabel="查选中文字"
			onLookup={onLookup}
		/>
	);
}
