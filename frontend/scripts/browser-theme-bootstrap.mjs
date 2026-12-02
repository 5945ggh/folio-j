import assert from "node:assert/strict";
import { THEME_STORAGE_KEY } from "../src/theme/preference.ts";

export async function verifyThemeBootstrap(
	command,
	sessionId,
	destination,
	pausedModule,
) {
	const send = (method, params) => command(method, params, sessionId);
	const url = new URL("/settings?section=appearance", destination);
	await send("Network.enable");
	await send("Network.setCacheDisabled", { cacheDisabled: true });
	await send("Fetch.enable", { patterns: [{ urlPattern: "*/src/main.tsx*" }] });

	async function waitForState(label, stage, ready) {
		const deadline = Date.now() + 10000;
		let state;
		do {
			const evaluated = await send("Runtime.evaluate", {
				expression: `(() => {
					const value = document.querySelector('meta[name="theme-color"]')?.content;
					const color = document.createElement("span").style;
					color.color = value || "";
					return {
						href: location.href,
						parsed: document.readyState !== "loading",
						mounted: Boolean(document.querySelector('[aria-label="应用颜色模式"]')),
						theme: document.documentElement.dataset.theme,
						color: color.color
					};
				})()`,
				returnByValue: true,
			});
			if (evaluated.exceptionDetails)
				throw new Error(JSON.stringify(evaluated.exceptionDetails));
			state = evaluated.result.value;
			if (state?.href === url.href && ready(state)) return state;
			await new Promise((resolve) => setTimeout(resolve, 20));
		} while (Date.now() < deadline);
		throw new Error(`${label}: ${stage}; last page ${JSON.stringify(state)}`);
	}

	const colors = new Map();
	for (const system of ["light", "dark"]) {
		await send("Emulation.setEmulatedMedia", {
			features: [{ name: "prefers-color-scheme", value: system }],
		});
		for (const saved of [
			null,
			"light",
			"dark",
			"system",
			"invalid",
			"blocked",
		]) {
			const label = `saved=${saved}, system=${system}`;
			const expected = saved === "light" || saved === "dark" ? saved : system;
			url.searchParams.set("bootstrap-case", label);
			const { identifier } = await send(
				"Page.addScriptToEvaluateOnNewDocument",
				{
					source: `(() => {
					const key = ${JSON.stringify(THEME_STORAGE_KEY)};
					const saved = ${JSON.stringify(saved)};
					if (saved === null || saved === "blocked") localStorage.removeItem(key);
					else localStorage.setItem(key, saved);
					if (saved === "blocked") {
						const getItem = Storage.prototype.getItem;
						Storage.prototype.getItem = function (name) {
							if (name === key) throw new DOMException("Access denied", "SecurityError");
							return getItem.call(this, name);
						};
					}
				})()`,
				},
			);
			await send("Page.navigate", { url: url.href });
			try {
				// The parsed document has run its inline scripts. The app still waits
				// for Chrome to receive the entry module from the real HTML document.
				const initial = await waitForState(
					label,
					"expected a parsed document with the application entry request paused",
					(state) => state.parsed && pausedModule.requestId,
				);
				assert.equal(
					initial.mounted,
					false,
					`${label}: app mounted before release`,
				);
				assert.equal(
					initial.theme,
					expected,
					`${label}: theme before app startup`,
				);
				assert.ok(
					initial.color,
					`${label}: visible theme color before app startup`,
				);
				const { requestId } = pausedModule;
				pausedModule.requestId = undefined;
				await send("Fetch.continueRequest", { requestId });

				const mounted = await waitForState(
					label,
					"expected the real appearance screen after releasing the module",
					(state) => state.mounted,
				);
				assert.equal(
					mounted.theme,
					expected,
					`${label}: theme after app startup`,
				);
				assert.equal(
					mounted.color,
					initial.color,
					`${label}: theme color changed at startup`,
				);
				colors.set(expected, mounted.color);
			} finally {
				await send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
			}
		}
	}
	assert.notEqual(
		colors.get("dark"),
		colors.get("light"),
		"Light and dark need distinct theme colors",
	);
	return "theme bootstrap: real HTML before and after app startup, 12 saved-preference/system combinations";
}
