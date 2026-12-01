import {
	type PointerEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
} from "react";

const HOVER_MENU_DELAY_MS = 200;

// Hover previews a menu; clicking or focusing its controls keeps it open.
export function useHoverMenu({
	open,
	enabled = true,
	onOpen,
	onClose,
}: {
	open: boolean;
	enabled?: boolean;
	onOpen: () => void;
	onClose: () => void;
}) {
	const openedByHover = useRef(false);
	const hoveringTrigger = useRef(false);
	const suppressed = useRef(false);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const latest = useRef({ open, enabled, onOpen, onClose });
	useLayoutEffect(() => {
		latest.current = { open, enabled, onOpen, onClose };
	});

	const clearTimer = useCallback(() => {
		clearTimeout(timer.current);
		timer.current = undefined;
	}, []);

	const interact = useCallback(() => {
		clearTimer();
		openedByHover.current = false;
	}, [clearTimer]);
	const cancelPendingOpen = useCallback(() => {
		if (!openedByHover.current) clearTimer();
	}, [clearTimer]);

	useEffect(() => {
		if (!open || !enabled) interact();
	}, [open, enabled, interact]);
	useEffect(() => {
		function onKeyDown(event: KeyboardEvent) {
			if (
				event.key === "Escape" &&
				!event.isComposing &&
				(latest.current.open || timer.current !== undefined)
			) {
				suppressed.current = hoveringTrigger.current;
			}
			cancelPendingOpen();
		}
		document.addEventListener("keydown", onKeyDown);
		document.addEventListener("pointerdown", cancelPendingOpen);
		document.addEventListener("click", cancelPendingOpen);
		return () => {
			clearTimer();
			document.removeEventListener("keydown", onKeyDown);
			document.removeEventListener("pointerdown", cancelPendingOpen);
			document.removeEventListener("click", cancelPendingOpen);
		};
	}, [clearTimer, cancelPendingOpen]);

	function onTriggerEnter(event: PointerEvent<HTMLElement>) {
		if (
			!latest.current.enabled ||
			event.pointerType !== "mouse" ||
			event.buttons !== 0
		)
			return;
		hoveringTrigger.current = true;
		clearTimer();
		if (latest.current.open || suppressed.current) return;
		timer.current = setTimeout(() => {
			timer.current = undefined;
			if (!latest.current.enabled || latest.current.open) return;
			openedByHover.current = true;
			latest.current.onOpen();
		}, HOVER_MENU_DELAY_MS);
	}

	function onPointerLeave(event: PointerEvent<HTMLElement>) {
		if (event.pointerType !== "mouse") return;
		hoveringTrigger.current = false;
		suppressed.current = false;
		clearTimer();
		if (!openedByHover.current) return;
		timer.current = setTimeout(() => {
			timer.current = undefined;
			if (openedByHover.current && latest.current.open) {
				openedByHover.current = false;
				latest.current.onClose();
			}
		}, HOVER_MENU_DELAY_MS);
	}

	function onPanelEnter(event: PointerEvent<HTMLElement>) {
		if (event.pointerType === "mouse") clearTimer();
	}

	return {
		openedByHover,
		interact,
		triggerProps: {
			onPointerEnter: onTriggerEnter,
			onPointerLeave,
		},
		panelProps: {
			onPointerEnter: onPanelEnter,
			onPointerLeave,
			onFocusCapture: interact,
		},
	};
}
