import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { SelectionActions } from "../selection/SelectionActions";
import type { ScreenAnchor } from "./reader-study";
import { studyOverlayPosition } from "./study-overlays";
import "./study-overlays.css";
import "./reader-popover.css";

export function SelectionToolbar({
	onLookup,
	anchor,
	onSave,
	onAnki,
	onTranslate,
	onSpeak,
	onCopy,
	copying = false,
	onClose,
}: {
	onLookup?: () => void;
	onTranslate?: () => void;
	onSpeak?: () => void;
	onCopy?: () => void;
	copying?: boolean;
	anchor: ScreenAnchor;
	onSave: () => void;
	onAnki?: () => void;
	onClose: () => void;
}) {
	const element = useRef<HTMLDivElement>(null);
	const close = useRef(onClose);
	close.current = onClose;
	useEffect(() => {
		const node = element.current;
		const handleEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented || event.isComposing)
				return;
			event.preventDefault();
			event.stopPropagation();
			close.current();
		};
		node?.addEventListener("keydown", handleEscape);
		return () => node?.removeEventListener("keydown", handleEscape);
	}, []);
	const [position, setPosition] = useState({ left: 12, top: 64 });
	useLayoutEffect(() => {
		const node = element.current;
		if (!node) return;
		const measure = () =>
			setPosition(
				studyOverlayPosition(
					anchor,
					{ width: window.innerWidth, height: window.innerHeight },
					{ width: node.offsetWidth, height: node.offsetHeight },
				),
			);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		window.addEventListener("resize", measure);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", measure);
		};
	}, [anchor]);
	return (
		<SelectionActions
			ref={element}
			style={position}
			data-reader-tool=""
			onTranslate={onTranslate}
			onSpeak={onSpeak}
			onLookup={onLookup}
			onCopy={onCopy}
			copying={copying}
			onSave={onSave}
			onAnki={onAnki}
			saveButtonId="reader-selection-save"
		/>
	);
}
