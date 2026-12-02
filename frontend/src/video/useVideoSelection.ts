import {
	type RefObject,
	useCallback,
	useEffectEvent,
	useLayoutEffect,
	useState,
} from "react";
import type { PrimaryPlayerCue } from "./api";
import { readVideoSelection, type VideoSelection } from "./study-selection";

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
		function capture() {
			if (pointerId !== null || !versionId) return;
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
			setSelection(null);
			setError(null);
			freeze();
		}
		function end(event: PointerEvent) {
			if (pointerId !== event.pointerId) return;
			pointerId = null;
			if (event.type === "pointercancel") clear();
			else capture();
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
		window.addEventListener("blur", cancelGesture);
		return () => {
			document.removeEventListener("pointerdown", begin, true);
			document.removeEventListener("pointerup", end, true);
			document.removeEventListener("pointercancel", end, true);
			document.removeEventListener("selectionchange", capture);
			window.removeEventListener("blur", cancelGesture);
			clear();
		};
	}, [root, active, layout, cues, materialId, versionId, clear]);
	return { selection, error, frozenTime, clear };
}
