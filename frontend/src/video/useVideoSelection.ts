import {
	type RefObject,
	useCallback,
	useEffectEvent,
	useLayoutEffect,
	useState,
} from "react";
import type { PrimaryPlayerCue } from "./api";
import { readVideoSelection, type VideoSelection } from "./study-selection";

// Native drags starting on ruby text can start just *after* the base.
function annotationBase(target: EventTarget | null) {
	const base =
		target instanceof Element
			? target.closest("[data-video-cue-text] rt")?.parentElement?.firstChild
			: null;
	return base instanceof Text ? base : null;
}

function includeAnnotatedBase(anchor: Text | null, focus: Text | null) {
	const selection = document.getSelection();
	if (
		(!anchor && !focus) ||
		!selection?.anchorNode ||
		!selection.focusNode ||
		selection.isCollapsed
	)
		return;
	const range = selection.getRangeAt(0);
	const forward =
		range.startContainer === selection.anchorNode &&
		range.startOffset === selection.anchorOffset;
	const start = anchor ? (forward ? 0 : anchor.length) : selection.anchorOffset;
	const end = focus ? (forward ? focus.length : 0) : selection.focusOffset;
	if (
		(!anchor ||
			(anchor === selection.anchorNode && start === selection.anchorOffset)) &&
		(!focus || (focus === selection.focusNode && end === selection.focusOffset))
	)
		return;
	selection.setBaseAndExtent(
		anchor ?? selection.anchorNode,
		start,
		focus ?? selection.focusNode,
		end,
	);
}

export function useVideoSelection(
	root: RefObject<HTMLElement | null>,
	active: boolean,
	layout: string,
	cues: readonly PrimaryPlayerCue[],
	materialId: string,
	versionId: string | undefined,
	subtitleTime: number,
) {
	const [selection, setSelection] = useState<VideoSelection | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [frozenTime, setFrozenTime] = useState<number | null>(null);
	const freeze = useEffectEvent(() =>
		setFrozenTime((previous) => previous ?? subtitleTime),
	);
	const clear = useCallback(() => {
		const native = document.getSelection();
		if (
			native?.anchorNode &&
			root.current?.contains(native.anchorNode) &&
			!native.isCollapsed
		)
			native.removeAllRanges();
		setSelection(null);
		setFrozenTime(null);
		setError(null);
	}, [root]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: A snapshot and its pointer gesture belong to one visible layout.
	useLayoutEffect(() => {
		if (!active || !versionId) return;
		let pointerId: number | null = null;
		let annotation: Text | null = null;
		function capture() {
			if (pointerId !== null) {
				includeAnnotatedBase(annotation, null);
				return;
			}
			if (
				!versionId ||
				document.activeElement?.closest(".reader-copy-fallback")
			)
				return;
			try {
				const next = readVideoSelection(
					root.current,
					cues,
					materialId,
					versionId,
				);
				setSelection(next);
				setError(null);
				if (next) freeze();
				else setFrozenTime(null);
			} catch (cause) {
				setSelection(null);
				setFrozenTime(null);
				setError(
					cause instanceof Error ? cause.message : "无法识别主字幕选区。",
				);
			}
		}
		function begin(event: PointerEvent) {
			if (
				event.button !== 0 ||
				!(event.target instanceof Element) ||
				!root.current?.contains(event.target) ||
				!event.target.closest("[data-video-cue-text]")
			)
				return;
			pointerId = event.pointerId;
			annotation = event.shiftKey ? null : annotationBase(event.target);
			setSelection(null);
			setError(null);
			freeze();
		}
		function end(event: PointerEvent) {
			if (pointerId !== event.pointerId) return;
			pointerId = null;
			if (event.type === "pointercancel") clear();
			else {
				includeAnnotatedBase(
					annotation,
					annotationBase(
						document.elementFromPoint(event.clientX, event.clientY),
					),
				);
				capture();
			}
			annotation = null;
		}
		function copy(event: ClipboardEvent) {
			if (!versionId || !event.clipboardData || event.defaultPrevented) return;
			if (
				event.target instanceof Element &&
				event.target.closest("input, textarea, [contenteditable]")
			)
				return;
			try {
				const selected = readVideoSelection(
					root.current,
					cues,
					materialId,
					versionId,
				);
				if (!selected) return;
				event.clipboardData.setData("text/plain", selected.text);
				event.preventDefault();
			} catch {
				/* Leave unrelated native selections to the browser. */
			}
		}
		function cancelGesture() {
			if (pointerId !== null) {
				pointerId = null;
				clear();
			}
		}
		document.addEventListener("pointerdown", begin, true);
		document.addEventListener("pointerup", end, true);
		document.addEventListener("pointercancel", end, true);
		document.addEventListener("selectionchange", capture);
		document.addEventListener("copy", copy);
		window.addEventListener("blur", cancelGesture);
		return () => {
			document.removeEventListener("pointerdown", begin, true);
			document.removeEventListener("pointerup", end, true);
			document.removeEventListener("pointercancel", end, true);
			document.removeEventListener("selectionchange", capture);
			document.removeEventListener("copy", copy);
			window.removeEventListener("blur", cancelGesture);
			clear();
		};
	}, [root, active, layout, cues, materialId, versionId, clear]);
	return { selection, error, frozenTime, clear };
}
