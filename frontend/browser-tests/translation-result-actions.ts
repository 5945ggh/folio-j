import type { BrowserHarness } from "./harness";

export function visibleTranslationRemoval(host: ParentNode) {
	return [
		...host.querySelectorAll<HTMLElement>('button, [role="menuitem"]'),
	].find(
		(action) =>
			action.textContent?.trim() === "删除该处翻译记录" &&
			action.checkVisibility({ visibilityProperty: true }),
	);
}

/** Protect the shared action contract in floating and embedded result hosts. */
export function checkTranslationResultActions(
	h: BrowserHarness,
	host: ParentNode = h.container,
) {
	const check: BrowserHarness["check"] = h.check;
	const output = host.querySelector<HTMLElement>(".translation-output");
	const actions = host.querySelector<HTMLElement>(
		'fieldset[aria-label="译文操作"], [role="group"][aria-label="译文操作"]',
	);
	check(
		output && actions,
		"A complete translation needs its result action group",
	);
	const speech = [...actions.querySelectorAll("button")].find((button) =>
		["朗读原文", "重播原文", "暂停朗读", "继续朗读", "停止朗读"].includes(
			button.textContent?.trim() ?? "",
		),
	);
	const regenerate = actions.querySelector<HTMLButtonElement>(
		'[aria-label="重新翻译"], [aria-label="停止翻译"], [aria-label="重试确认"]',
	);
	const more = actions.querySelector<HTMLElement>(
		'[aria-label="更多翻译操作"]',
	);
	check(
		speech && regenerate && more,
		"Speech, translation and more controls share the result group",
	);
	check(
		regenerate.textContent?.trim() === regenerate.getAttribute("aria-label"),
		"Speech and translation must have visible labels",
	);
	const outputBounds = output.getBoundingClientRect();
	const controls = [speech, regenerate, more];
	const speechBounds = speech.getBoundingClientRect();
	const translationBounds = regenerate.getBoundingClientRect();
	const moreBounds = more.getBoundingClientRect();
	check(
		controls.every((control) =>
			control.checkVisibility({ visibilityProperty: true }),
		) &&
			[speechBounds, translationBounds, moreBounds].every(
				(rect) =>
					rect.width > 0 &&
					rect.height > 0 &&
					rect.top >= outputBounds.bottom - 1,
			) &&
			speechBounds.right <= translationBounds.left + 1 &&
			translationBounds.right <= moreBounds.left + 1,
		"Visible speech, translation and more controls must appear in that order below the result",
	);
	// The reading-aids preview provides the visual check for the speaker and refresh shapes.
	check(
		controls.every((control) => {
			const icon = control.querySelector('[aria-hidden="true"]');
			if (!icon) return false;
			const bounds = icon.getBoundingClientRect();
			const style = getComputedStyle(icon);
			return (
				bounds.width > 0 &&
				bounds.height > 0 &&
				style.visibility === "visible" &&
				style.opacity !== "0"
			);
		}),
		"Speech, translation and more controls must show their decorative icons",
	);
	check(
		!host.querySelector(".translation-original .device-speech") &&
			!host.querySelector(".translation-result-meta small") &&
			!host
				.querySelector(".translation-result-view")
				?.textContent?.includes("· 已留存") &&
			!host.querySelector('[aria-label="返回原处"]') &&
			![...host.querySelectorAll("button")].some(
				(button) => button.textContent?.trim() === "返回原处",
			),
		"Complete results omit duplicate original speech, saved-language status and return-to-origin action",
	);
	return { actions, speech, regenerate, more };
}
