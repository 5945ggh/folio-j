import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { NavigationHighlightLifetime } from "../materials/navigation-highlight";
import { cueTextParts, type VideoTextOrigin } from "./segment-origin";

const highlightName = "folio-video-origin";

export function useVideoOriginHighlight(
	root: RefObject<HTMLElement | null>,
	origin: VideoTextOrigin | null,
	active: boolean,
	subtitleOnly: boolean,
	hasPlayer: boolean,
) {
	const [dismissed, setDismissed] = useState<VideoTextOrigin | null>(null);
	const presented = useRef<VideoTextOrigin | null>(null);
	const lifetime = useRef<NavigationHighlightLifetime | null>(null);
	const following = useRef(false);
	const visible = active && hasPlayer && origin !== dismissed ? origin : null;
	useLayoutEffect(() => {
		if ((!active || !hasPlayer) && presented.current)
			setDismissed(presented.current);
	}, [active, hasPlayer]);
	useLayoutEffect(() => {
		const element = root.current;
		if (!visible || !element) return;
		following.current = true;
		let holdingControl = false;
		let expired = false;
		let releaseTimer: ReturnType<typeof setTimeout>;
		const release = () => {
			holdingControl = false;
			if (expired) setDismissed(visible);
		};
		const releaseAfterClick = () => {
			if (holdingControl) releaseTimer = setTimeout(release, 0);
		};
		const timer = new NavigationHighlightLifetime(
			() => {
				expired = true;
				if (!holdingControl) setDismissed(visible);
			},
			undefined,
			{
				opacity: (value) =>
					element.style.setProperty(
						"--video-origin-strength",
						`${value * 100}%`,
					),
			},
		);
		lifetime.current = timer;
		timer.replace();
		const dismiss = (event: Event) => {
			if (
				event.type === "pointerdown" ||
				(event instanceof KeyboardEvent && [" ", "Enter"].includes(event.key))
			) {
				holdingControl =
					event.target instanceof Element &&
					!!event.target.closest("button, .video-sidebar-resizer");
			}
			following.current = false;
			timer.clear();
		};
		const interactions = [
			"pointerdown",
			"click",
			"selectstart",
			"input",
			"wheel",
		];
		for (const event of interactions)
			element.addEventListener(event, dismiss, true);
		window.addEventListener("keydown", dismiss, true);
		window.addEventListener("pointerup", releaseAfterClick, true);
		window.addEventListener("keyup", releaseAfterClick, true);
		window.addEventListener("pointercancel", release, true);
		window.addEventListener("blur", release);
		return () => {
			for (const event of interactions)
				element.removeEventListener(event, dismiss, true);
			window.removeEventListener("keydown", dismiss, true);
			window.removeEventListener("pointerup", releaseAfterClick, true);
			window.removeEventListener("keyup", releaseAfterClick, true);
			window.removeEventListener("pointercancel", release, true);
			window.removeEventListener("blur", release);
			clearTimeout(releaseTimer);
			timer.dispose();
			lifetime.current = null;
		};
	}, [root, visible]);
	useLayoutEffect(() => {
		if (!visible) return;
		const list = root.current?.querySelector<HTMLElement>(
			subtitleOnly ? ".video-subtitle-document" : ".video-sidebar-list",
		);
		if (!list) return;
		const mark = new Highlight();
		mark.priority = -1;
		let anchor: HTMLElement | null = null;
		for (const [cueId, span] of visible.ranges) {
			const text = list.querySelector(
				`[data-video-cue-text="${CSS.escape(cueId)}"]`,
			)?.firstChild;
			if (!(text instanceof Text)) return;
			const [prefix, exact] = cueTextParts(text.data, span);
			const range = new Range();
			range.setStart(text, prefix.length);
			range.setEnd(text, prefix.length + exact.length);
			mark.add(range);
			if (cueId === visible.firstCue)
				anchor = text.parentElement?.closest("article") ?? null;
		}
		CSS.highlights.set(highlightName, mark);
		const position = () => {
			if (!following.current || !anchor?.getClientRects().length) return;
			anchor.scrollIntoView({
				block: "center",
				inline: "nearest",
				behavior: "instant",
			});
			presented.current = visible;
			lifetime.current?.presented();
		};
		position();
		const observer = new ResizeObserver(position);
		observer.observe(list);
		const stage = root.current?.querySelector(".video-stage-column");
		if (stage) observer.observe(stage);
		return () => {
			observer.disconnect();
			CSS.highlights.delete(highlightName);
		};
	}, [root, visible, subtitleOnly]);
	return visible !== null;
}
