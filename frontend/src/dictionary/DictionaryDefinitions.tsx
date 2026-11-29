import {
	type MouseEvent,
	type PointerEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { FOCUS_TIMING } from "../materials/focus";
import type { LookupLevel } from "./DictionaryCards";
import { DictionaryDefinitionNodes } from "./DictionaryDefinitionNodes";
import type { DictionaryNode } from "./dictionary-api";
import {
	type DictionaryPassage,
	dictionaryPassage,
} from "./dictionary-passage";
import type { DictionaryMode } from "./preferences";

function covers(coverage: Range | null | undefined, glyph: Range) {
	return (
		coverage?.startContainer.isConnected &&
		coverage.endContainer.isConnected &&
		coverage.compareBoundaryPoints(Range.START_TO_START, glyph) <= 0 &&
		coverage.compareBoundaryPoints(Range.END_TO_END, glyph) >= 0
	);
}

export function DictionaryDefinitions({
	nodes,
	...props
}: {
	nodes: DictionaryNode[];
} & Omit<
	Parameters<typeof DictionaryText>[0],
	"children" | "contentKey" | "lang"
>) {
	return (
		<DictionaryText {...props} contentKey={nodes} lang="ja">
			<DictionaryDefinitionNodes nodes={nodes} />
		</DictionaryText>
	);
}

/** Selectable text with settled Shift pointing and optional click lookup. */
export function DictionaryText({
	children,
	contentKey,
	resetKey,
	mode,
	enabled,
	pending = false,
	child,
	onLookup,
	className = "dict-definitions",
	lang,
	requireShift = false,
	ignoreStationaryContentChange = false,
}: {
	children: ReactNode;
	contentKey: unknown;
	resetKey?: unknown;
	mode: DictionaryMode;
	enabled: boolean;
	pending?: boolean;
	child?: LookupLevel;
	onLookup: (passage: DictionaryPassage, hover: boolean) => void;
	className?: string;
	lang?: string;
	requireShift?: boolean;
	ignoreStationaryContentChange?: boolean;
}) {
	const container = useRef<HTMLDivElement>(null);
	const latest = useRef({
		contentKey,
		mode,
		enabled,
		pending,
		child,
		onLookup,
	});
	latest.current = { contentKey, mode, enabled, pending, child, onLookup };
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const candidate = useRef<Range | null>(null);
	const lastLookup = useRef<Range | null>(null);
	const [inside, setInside] = useState(false);
	const insideRef = useRef(false);
	insideRef.current = inside;
	const requirePointerMove = useRef(false);
	const lastMovedCoords = useRef<{ x: number; y: number } | null>(null);
	const pointer = useRef<{ x: number; y: number; buttons: number } | null>(
		null,
	);
	const press = useRef<{
		x: number;
		y: number;
		blocked: boolean;
		pointerType: string;
	} | null>(null);
	const cancel = useCallback(() => {
		if (timer.current !== null) clearTimeout(timer.current);
		timer.current = null;
		candidate.current = null;
	}, []);
	const getPassage = useCallback((x: number, y: number) => {
		const element = container.current;
		if (
			!element?.isConnected ||
			!element.contains(element.ownerDocument.elementFromPoint(x, y)) ||
			element.ownerDocument
				.elementFromPoint(x, y)
				?.closest("a,button,input,textarea,select,[contenteditable]")
		)
			return null;
		return dictionaryPassage(element, x, y);
	}, []);
	const alreadyOpen = useCallback((glyph: Range) => {
		const active = latest.current.child;
		const page = active?.pages[active.index];
		return covers(
			page && active?.origin.passage?.range(page.start, page.end),
			glyph,
		);
	}, []);
	const lookup = useCallback(
		(passage: DictionaryPassage, explicit = false) => {
			const glyph = passage.range(passage.offset, passage.offset + 1);
			if (
				!glyph ||
				alreadyOpen(glyph) ||
				((!explicit || latest.current.pending) &&
					covers(lastLookup.current, glyph))
			)
				return;
			lastLookup.current = glyph;
			latest.current.onLookup(passage, !explicit);
		},
		[alreadyOpen],
	);
	const schedule = useCallback(() => {
		const position = pointer.current;
		const current = latest.current;
		if (
			!position ||
			position.buttons ||
			current.mode !== "hover" ||
			!current.enabled ||
			!container.current?.ownerDocument.getSelection()?.isCollapsed
		) {
			cancel();
			return;
		}
		const { x, y } = position;
		const passage = getPassage(x, y);
		const glyph = passage?.range(passage.offset, passage.offset + 1);
		if (!glyph || alreadyOpen(glyph) || covers(lastLookup.current, glyph)) {
			cancel();
			return;
		}
		if (covers(candidate.current, glyph)) return;
		cancel();
		candidate.current = glyph;
		const content = current.contentKey;
		timer.current = setTimeout(() => {
			cancel();
			const active = latest.current;
			if (
				active.mode !== "hover" ||
				!active.enabled ||
				active.contentKey !== content ||
				!container.current?.ownerDocument.getSelection()?.isCollapsed
			)
				return;
			const settled = getPassage(x, y);
			const settledGlyph = settled?.range(settled.offset, settled.offset + 1);
			if (settled && settledGlyph && covers(glyph, settledGlyph))
				lookup(settled);
		}, FOCUS_TIMING.dictionaryHover);
	}, [alreadyOpen, cancel, getPassage, lookup]);
	// Only the definition beneath the mouse listens globally. This also lets a
	// stationary mouse start pointing when Shift is pressed in the reader.
	useEffect(() => {
		if (!inside || mode !== "hover" || !enabled) return;
		const doc = container.current?.ownerDocument;
		if (!doc) return;
		const keys = (event: KeyboardEvent) => {
			if (
				event.key === "Shift" &&
				event.type === "keydown" &&
				!event.repeat &&
				event.shiftKey &&
				!event.altKey &&
				!event.ctrlKey &&
				!event.metaKey
			) {
				requirePointerMove.current = false;
				schedule();
			} else if (
				!event.shiftKey ||
				event.altKey ||
				event.ctrlKey ||
				event.metaKey
			)
				cancel();
		};
		const selected = () => {
			if (!doc.getSelection()?.isCollapsed) cancel();
		};
		doc.addEventListener("keyup", keys);
		doc.addEventListener("keydown", keys);
		doc.addEventListener("selectionchange", selected);
		doc.addEventListener("scroll", cancel, true);
		doc.defaultView?.addEventListener("blur", cancel);
		return () => {
			cancel();
			doc.removeEventListener("keyup", keys);
			doc.removeEventListener("keydown", keys);
			doc.removeEventListener("selectionchange", selected);
			doc.removeEventListener("scroll", cancel, true);
			doc.defaultView?.removeEventListener("blur", cancel);
		};
	}, [inside, mode, enabled, cancel, schedule]);
	useEffect(() => {
		if (mode !== "hover" || !enabled) cancel();
	}, [mode, enabled, cancel]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: Replacing a definition invalidates its DOM hit identity even when React reuses a text node.
	useEffect(() => {
		lastLookup.current = null;
		if (ignoreStationaryContentChange && insideRef.current) {
			requirePointerMove.current = true;
		}
		return cancel;
	}, [contentKey, resetKey, cancel, ignoreStationaryContentChange]);
	const previousChild = useRef(child);
	useEffect(() => {
		if (pending) return;
		if (!child && previousChild.current) lastLookup.current = null;
		previousChild.current = child;
	}, [child, pending]);
	const track = (event: PointerEvent<HTMLDivElement>) => {
		if (event.pointerType !== "mouse") {
			pointer.current = null;
			setInside(false);
			cancel();
			return false;
		}
		pointer.current = {
			x: event.clientX,
			y: event.clientY,
			buttons: event.buttons,
		};
		setInside(true);
		return true;
	};
	const move = (event: PointerEvent<HTMLDivElement>) => {
		if (
			press.current &&
			Math.hypot(
				event.clientX - press.current.x,
				event.clientY - press.current.y,
			) >= FOCUS_TIMING.drag
		)
			press.current.blocked = true;
		const previous = lastMovedCoords.current;
		const moved =
			!previous || previous.x !== event.clientX || previous.y !== event.clientY;
		if (event.pointerType === "mouse") {
			lastMovedCoords.current = { x: event.clientX, y: event.clientY };
		}
		if (requirePointerMove.current) {
			if (!moved) {
				track(event);
				return;
			}
			requirePointerMove.current = false;
		}
		if (
			track(event) &&
			event.shiftKey &&
			!event.ctrlKey &&
			!event.metaKey &&
			!event.altKey
		)
			schedule();
		else cancel();
	};
	const down = (event: PointerEvent<HTMLDivElement>) => {
		cancel();
		requirePointerMove.current = false;
		track(event);
		const passage = getPassage(event.clientX, event.clientY);
		const shiftPointing =
			mode === "hover" &&
			enabled &&
			event.pointerType === "mouse" &&
			event.shiftKey &&
			!event.ctrlKey &&
			!event.metaKey &&
			!event.altKey &&
			event.currentTarget.ownerDocument.getSelection()?.isCollapsed &&
			!!passage;
		press.current = {
			x: event.clientX,
			y: event.clientY,
			blocked: shiftPointing || event.button !== 0,
			pointerType: event.pointerType,
		};
		if (shiftPointing && event.button === 0) {
			// A quick Shift click commits the pending point immediately. Consume its
			// later click even when Shift is released between down and click.
			event.preventDefault();
			lookup(passage, true);
		}
	};
	const click = (event: MouseEvent<HTMLDivElement>) => {
		const blocked = press.current?.blocked;
		const pointerType = press.current?.pointerType ?? "mouse";
		press.current = null;
		cancel();
		if (
			blocked ||
			!enabled ||
			mode === "off" ||
			(requireShift && mode === "hover" && pointerType === "mouse") ||
			event.button !== 0 ||
			event.detail > 1 ||
			event.shiftKey ||
			event.ctrlKey ||
			event.metaKey ||
			event.altKey ||
			!event.currentTarget.ownerDocument.getSelection()?.isCollapsed
		)
			return;
		const passage = getPassage(event.clientX, event.clientY);
		if (!passage) return;
		if (mode === "hover") lookup(passage, true);
		else onLookup(passage, false);
	};
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: A pointer looks up a glyph; keyboard users can query an explicit selection.
		<div
			className={className}
			data-dictionary-text=""
			lang={lang}
			ref={container}
			onClick={click}
			onPointerEnter={track}
			onPointerMove={move}
			onPointerDown={down}
			onPointerUp={track}
			onPointerLeave={() => {
				pointer.current = null;
				lastMovedCoords.current = null;
				requirePointerMove.current = false;
				setInside(false);
				cancel();
			}}
			onPointerCancel={() => {
				pointer.current = null;
				lastMovedCoords.current = null;
				requirePointerMove.current = false;
				setInside(false);
				cancel();
				if (press.current) press.current.blocked = true;
			}}
		>
			{children}
		</div>
	);
}
