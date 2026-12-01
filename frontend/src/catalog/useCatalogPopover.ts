import { type RefObject, useLayoutEffect } from "react";

/** Keep a native top-layer popover anchored while its source pane scrolls or resizes. */
export function useCatalogPopover(
	trigger: RefObject<HTMLButtonElement | null>,
	menu: RefObject<HTMLDivElement | null>,
	align: "start" | "end" = "end",
	ready = true,
) {
	useLayoutEffect(() => {
		const button = trigger.current;
		const panel = menu.current;
		if (!ready || !button || !panel) return;
		const content = button.closest(".source-detail-content");
		function position() {
			if (!button || !panel?.matches(":popover-open")) return;
			const box = button.getBoundingClientRect();
			const area = content?.getBoundingClientRect();
			if (
				box.bottom <= Math.max(0, area?.top ?? 0) ||
				box.top >= Math.min(innerHeight, area?.bottom ?? innerHeight)
			) {
				panel.hidePopover();
				return;
			}
			const left = align === "start" ? box.left : box.right - panel.offsetWidth;
			panel.style.left = `${Math.max(12, Math.min(left, innerWidth - panel.offsetWidth - 12))}px`;
			panel.style.right = "auto";
			const below = box.bottom + 6;
			const above = box.top - 6 - panel.offsetHeight;
			const bottomLimit = innerHeight - panel.offsetHeight - 12;
			panel.style.top = `${below > bottomLimit && above >= 12 ? above : Math.max(12, Math.min(below, bottomLimit))}px`;
		}
		const layout = new ResizeObserver(position);
		function stopTracking() {
			layout.disconnect();
			content?.removeEventListener("scroll", position);
			window.removeEventListener("scroll", position);
			window.removeEventListener("resize", position);
		}
		function track() {
			stopTracking();
			if (!panel?.matches(":popover-open") || !button) return;
			position();
			layout.observe(button);
			if (content) layout.observe(content);
			content?.addEventListener("scroll", position, { passive: true });
			window.addEventListener("scroll", position, { passive: true });
			window.addEventListener("resize", position);
		}
		panel.addEventListener("toggle", track);
		return () => {
			panel.removeEventListener("toggle", track);
			stopTracking();
		};
	}, [ready, align, trigger, menu]);
}
