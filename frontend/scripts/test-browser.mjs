import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import {
	assertBrowserResult,
	browserScenarioUrl,
	browserScreenshotName,
	selectBrowserScenarios,
} from "./browser-test-plan.mjs";
import { verifyThemeBootstrap } from "./browser-theme-bootstrap.mjs";
import { connectCdpPipe } from "./cdp-pipe.mjs";
import { findChromium } from "./chromium.mjs";
import { historicalReaderBaseline } from "./reader-baseline.mjs";

const frontend = fileURLToPath(new URL("..", import.meta.url));
const scenarios = selectBrowserScenarios(
	[
		[1280, 900, "?suite=anki-composer"],
		...[
			"selection",
			"lookup-pointer",
			"lookup-selection",
			"translation",
			"preferences",
			"partial",
			"rebind",
			"late",
			"unknown",
			"unbound",
			"missing",
			"tools",
			"segment-settings",
		].map((scene) => [1280, 900, `?suite=video-anki&scene=${scene}`]),
		[390, 900, "?suite=video-anki&scene=translation"],
		...[390, 780, 781, 959, 1280].flatMap((width) =>
			["light", "dark"].map((theme) => [
				width,
				844,
				`?suite=video-anki&scene=layout&theme=${theme}`,
			]),
		),
		[1280, 844, "?suite=video-anki&scene=native"],
		[390, 844, "?suite=video-anki&scene=fallback"],
		[390, 844, "?suite=video-anki&scene=references&theme=light"],
		[780, 844, "?suite=video-anki&scene=references&theme=dark"],
		[1280, 900, "?suite=chapter-records&scene=anki"],
		[390, 700, "?suite=anki-composer"],
		[1280, 900, "?suite=anki-composer&reduced-motion"],
		[390, 700, "?suite=anki-composer&reduced-motion"],
		[1280, 900, "?suite=native-select&theme=light"],
		[1280, 900, "?suite=native-select&theme=dark"],
		[320, 900, "?suite=native-select&theme=light"],
		[320, 900, "?suite=native-select&theme=dark"],
		[1280, 900, "?suite=app-theme&system=light"],
		[1280, 900, "?suite=app-theme&system=dark"],
		[390, 900, "?suite=app-theme&system=light"],
		[390, 900, "?suite=app-theme&system=dark"],
		[1280, 900, "?suite=theme-bootstrap"],
		[1280, 900, "?suite=settings-models"],
		[390, 900, "?suite=settings-models"],
		[1280, 900, "?suite=data-location"],
		[320, 900, "?suite=data-location"],
		[1280, 900, "?suite=data-location&theme=dark"],
		[320, 900, "?suite=data-location&theme=dark"],
		[1280, 900, "?suite=media-tools"],
		[320, 900, "?suite=media-tools&theme=dark"],
		[1280, 900, "?suite=video-catalog"],
		[1280, 900, "?suite=video-catalog&theme=dark"],
		[1280, 900, "?suite=video-catalog&scene=overview"],
		[390, 900, "?suite=video-catalog"],
		[1280, 900, "?suite=video-native-picker"],
		[390, 900, "?suite=video-native-picker"],
		[1280, 900, "?suite=video-player&theme=light"],
		[1280, 900, "?suite=video-player&theme=dark"],
		[390, 900, "?suite=video-player&theme=light"],
		[390, 900, "?suite=video-player&theme=dark"],
		[1280, 900, "?suite=video-player&scene=persistence"],
		[1280, 900, "?suite=video-player&scene=retention"],
		[1280, 900, "?suite=video-player&scene=force-plan"],
		[1280, 900, "?suite=video-player&scene=cancel"],
		[1280, 900, "?suite=video-player&scene=gestures"],
		[1280, 900, "?suite=video-player&scene=keyboard"],
		[390, 900, "?suite=video-player&scene=subtitle-document&theme=dark"],
		[1280, 900, "?suite=video-player&scene=loop"],
		[1280, 900, "?suite=video-origin&scene=return"],
		[390, 700, "?suite=video-origin&scene=cold"],
		[390, 700, "?suite=video-origin&scene=document"],
		[390, 700, "?suite=video-origin&scene=missing"],
		[1280, 900, "?suite=video-origin&scene=conflict"],
		[1280, 900, "?suite=video-origin&scene=takeover&reduced-motion"],
		[1280, 900, "?suite=video-origin&scene=controls&reduced-motion"],
		[1280, 900, "?suite=video-origin&scene=missing-inspect"],
		[1280, 900, "?suite=video-origin&scene=missing-timestamp"],
		[1280, 900, "?suite=video-origin&scene=pending-settings"],
		[1280, 900, "?suite=video-origin&scene=slash-settings"],
		[1280, 900, "?suite=video-translation&scene=sidebar"],
		[1280, 900, "?suite=video-translation&scene=drafts"],
		[1280, 900, "?suite=video-translation&scene=session-races"],
		...[
			"late",
			"edit-first",
			"edit-after",
			"save-first",
			"rejected",
			"remove-first",
			"remove-after",
			"lost",
			"notify",
			"retry-history",
		].flatMap((order) =>
			[1280, 390].map((width) => [
				width,
				900,
				`?suite=video-translation&scene=adoption-${order}`,
			]),
		),
		[390, 844, "?suite=video-translation&scene=document"],
		[1280, 900, "?suite=video-translation&scene=settings"],
		[390, 844, "?suite=video-translation&scene=missing"],
		[1280, 900, "?suite=video-translation&scene=native"],
		[390, 844, "?suite=video-translation&scene=fallback"],
		[1280, 900, "?suite=video-study&scene=sidebar"],
		[1280, 900, "?suite=video-study&scene=native"],
		[390, 900, "?suite=video-study&scene=fallback"],
		[390, 900, "?suite=video-study&scene=document"],
		[1280, 900, "?suite=startup-page"],
		[320, 900, "?suite=startup-page"],
		[1280, 900, "?suite=model-setup"],
		[390, 900, "?suite=model-setup"],
		[1280, 900, "?suite=workbench-activity"],
		[320, 900, "?suite=workbench-activity"],
		[1280, 900, "?suite=focused-navigation"],
		[320, 900, "?suite=focused-navigation"],
		[1280, 900, "?suite=focused-navigation&scene=reader"],
		[1280, 900, "?suite=focused-navigation&scene=anki"],
		[390, 900, "?suite=focused-navigation&scene=anki"],
		[320, 900, "?suite=focused-navigation&scene=reader"],
		[1280, 900, "?suite=focused-navigation&notice-metadata=failed"],
		[320, 900, "?suite=focused-navigation&notice-metadata=failed"],
		[1280, 900, "?suite=focused-navigation&notice-metadata=long"],
		[320, 900, "?suite=focused-navigation&notice-metadata=long"],
		[1280, 900, "?suite=settings-return"],
		[390, 900, "?suite=settings-return"],
		[1280, 900, "?suite=settings-return&long-title"],
		[320, 900, "?suite=settings-return&theme=dark&long-title"],
		[1280, 900, "?suite=dictionary-settings"],
		[390, 900, "?suite=dictionary-settings"],
		[320, 900, "?suite=dictionary-settings"],
		[1280, 900, "?suite=dictionary-settings&theme=dark"],
		[320, 900, "?suite=dictionary-settings&theme=dark"],
		[1280, 900, "?suite=dictionary-settings&scene=delete"],
		[320, 900, "?suite=dictionary-settings&scene=delete"],
		[1280, 900, "?suite=dictionary-settings&theme=dark&scene=delete"],
		[320, 900, "?suite=dictionary-settings&theme=dark&scene=delete"],
		[1280, 900, "?suite=route-loading"],
		[390, 900, "?suite=route-loading"],
		[1280, 900, "?suite=route-loading&direction=vertical-rl"],
		[1280, 900, "?suite=catalog-overview"],
		[390, 900, "?suite=catalog-overview"],
		[320, 900, "?suite=catalog-overview"],
		[1280, 900, "?suite=catalog-reuse"],
		[390, 900, "?suite=catalog-reuse"],
		[320, 900, "?suite=catalog-reuse"],
		[1280, 900, "?suite=catalog-toolbar"],
		[390, 900, "?suite=catalog-toolbar"],
		[320, 900, "?suite=catalog-toolbar"],
		[1280, 900, "?suite=segment-catalog"],
		[390, 900, "?suite=segment-catalog"],
		[320, 900, "?suite=segment-catalog"],
		[1280, 900, "?suite=material-import"],
		[390, 900, "?suite=material-import"],
		[1280, 900, "?suite=material-import&reduced-motion"],
		[1280, 900, "?suite=material-vocabulary"],
		[390, 900, "?suite=material-vocabulary"],
		[320, 900, "?suite=material-vocabulary"],
		[1280, 900, "?suite=material-vocabulary&mode=dark"],
		[390, 900, "?suite=material-vocabulary&mode=dark"],
		[1280, 900, "?suite=route-motion"],
		[390, 900, "?suite=route-motion"],
		[1280, 900, "?suite=route-motion&reduced-motion"],
		[1280, 900, "?suite=reader-search"],
		[320, 900, "?suite=reader-search"],
		[1280, 900, "?suite=reader-search&mode=dark"],
		[1280, 900, "?suite=reader-search&scene=translation-read-error"],
		[1280, 900, "?suite=reader-search&scene=segment-read-error"],
		[320, 900, "?suite=reader-search&scene=translation-read-pending"],
		[1280, 900, "?suite=reader-search&scene=preview-refresh"],
		[1280, 900, "?suite=reader-search&scene=inline-overlap-pending"],
		[1280, 900, "?suite=reader-session"],
		[1280, 900, "?suite=segment-navigation"],
		[1280, 900, "?suite=segment-navigation&direction=vertical-rl"],
		[1280, 900, "?suite=reader-layout-switch"],
		[390, 900, "?suite=reader-layout-switch"],
		[1280, 900, "?suite=reader-layout-switch&direction=vertical-rl"],
		[390, 900, "?suite=reader-layout-switch&direction=vertical-rl"],
		[1280, 900, "?suite=reader-scrollbar"],
		[390, 900, "?suite=reader-scrollbar"],
		[1280, 900, "?suite=reader-images"],
		[1280, 900, "?suite=reader-images&strict"],
		[1280, 900, "?suite=reader-image-performance"],
		[390, 900, "?suite=reader-images"],
		[1280, 900, "?suite=reader-images&direction=vertical-rl"],
		[1280, 900, "?suite=reader-images&reduced-motion"],
		[390, 900, "?suite=reader-session"],
		[1280, 900, "?suite=reader-session&direction=vertical-rl"],
		[1280, 900, "?suite=reader-clipboard"],
		[1280, 900, "?suite=reader-settings"],
		[1280, 900, "?suite=reader-settings&theme=dark"],
		[390, 900, "?suite=reader-settings&theme=dark"],
		[390, 900, "?suite=reader-settings&direction=vertical-rl"],
		[320, 900, "?suite=reader-settings"],
		[320, 900, "?suite=reader-settings&direction=vertical-rl"],
		[1280, 900, "?suite=reader-dictionary"],
		[1280, 900, "?suite=reader-dictionary&scene=background-dismissal"],
		[1280, 900, "?suite=reader-dictionary&scene=basics"],
		[1280, 900, "?suite=reader-dictionary&scene=selection"],
		[1280, 900, "?suite=reader-dictionary&scene=selection&theme=dark"],
		[320, 900, "?suite=reader-dictionary&scene=selection"],
		[1280, 900, "?suite=reader-dictionary&scene=selection-lifecycle"],
		[1280, 900, "?suite=reader-dictionary&scene=options"],
		[1280, 900, "?suite=reader-dictionary&scene=options&theme=dark"],
		[320, 320, "?suite=reader-dictionary&scene=options"],
		[320, 320, "?suite=reader-dictionary&scene=options&theme=dark"],
		[640, 360, "?suite=reader-dictionary&scene=options"],
		[1280, 900, "?suite=dictionary-inflection-layout"],
		[1280, 900, "?suite=dictionary-inflection-layout&scene=basics"],
		[320, 900, "?suite=dictionary-inflection-layout&scene=basics"],
		[900, 900, "?suite=reader-dictionary"],
		[740, 900, "?suite=reader-dictionary"],
		[390, 900, "?suite=reader-dictionary"],
		[320, 900, "?suite=reader-dictionary"],
		[1280, 900, "?suite=segment-dictionary"],
		[390, 900, "?suite=segment-dictionary"],
		[320, 900, "?suite=segment-dictionary"],
		[1280, 900, "?suite=segment-dictionary&scene=card&theme=light"],
		[320, 900, "?suite=segment-dictionary&scene=card&theme=light"],
		[320, 320, "?suite=segment-dictionary&scene=options&theme=dark"],
		[1280, 900, "?suite=segment-dictionary&scene=lifecycle"],
		[1280, 900, "?suite=segment-dictionary&scene=dialog"],
		[390, 900, "?suite=segment-dictionary&scene=dialog"],
		[1280, 900, "?suite=segment-dictionary&scene=speech&theme=light"],
		[
			390,
			900,
			"?suite=segment-dictionary&scene=speech&theme=dark&dictionary=failed",
		],
		[1280, 900, "?suite=reader-context-copy"],
		[1280, 900, "?suite=reader-context-copy&direction=vertical-rl"],
		[320, 900, "?suite=reader-context-copy"],
		[320, 900, "?suite=reader-context-copy&direction=vertical-rl"],
		[600, 900, ""],
		[1280, 900, "?suite=explanation"],
		[390, 900, "?suite=explanation"],
		[1280, 900, "?suite=workbench"],
		[390, 900, "?suite=workbench"],
		[1280, 900, "?suite=workbench-history"],
		[1280, 900, "?suite=workbench-render"],
		[390, 900, "?suite=workbench-render"],
		[320, 900, "?suite=workbench-render&theme=dark&reduced-motion"],
		[1280, 900, "?suite=segment-materials"],
		[1280, 900, "?suite=analysis-reading"],
		[1280, 900, "?suite=source-edit-delete"],
		[390, 900, "?suite=source-edit-delete"],
		[1280, 900, "?suite=source-deletion"],
		[390, 900, "?suite=source-deletion"],
		[1280, 900, "?suite=source-directory"],
		[390, 900, "?suite=source-directory"],
		[1280, 900, "?suite=source-onboarding"],
		[390, 900, "?suite=source-onboarding"],
		[1280, 900, "?suite=analysis-rename"],
		[390, 900, "?suite=analysis-rename"],
		[320, 900, "?suite=analysis-reading"],
		[320, 900, "?suite=segment-materials"],
		[1280, 900, "?suite=reader-bookmarks"],
		[1280, 900, "?suite=position-bookmarks&scene=protocol"],
		[390, 900, "?suite=position-bookmarks"],
		[1280, 900, "?suite=position-bookmarks&direction=vertical-rl&scene=anchor"],
		[390, 900, "?suite=position-bookmarks&direction=vertical-rl"],
		[1280, 900, "?suite=position-bookmarks&theme=light"],
		[390, 900, "?suite=position-bookmarks&direction=vertical-rl&theme=light"],
		[320, 900, "?suite=position-bookmarks&theme=light"],
		[1280, 900, "?suite=position-bookmarks&compact"],
		[1280, 900, "?suite=position-bookmarks&theme=light&compact"],
		[1280, 900, "?suite=inline-records"],
		[1280, 900, "?suite=inline-records&performance"],
		[1280, 900, "?suite=inline-records&performance&reduced-motion"],
		[390, 900, "?suite=inline-records"],
		[1280, 900, "?suite=inline-records&direction=vertical-rl"],
		[1280, 900, "?suite=translation-removal"],
		[390, 900, "?suite=translation-removal"],
		[1280, 900, "?suite=translation-removal&direction=vertical-rl"],
		[390, 900, "?suite=translation-removal&direction=vertical-rl"],
		[1280, 900, "?suite=margin-record-targets"],
		[1280, 900, "?suite=margin-record-targets&direction=vertical-rl"],
		[1280, 900, "?suite=chapter-records"],
		[1280, 900, "?suite=chapter-records&theme=dark"],
		[1280, 900, "?suite=chapter-records&direction=vertical-rl"],
		[1280, 900, "?suite=chapter-records&direction=vertical-rl&theme=dark"],
		[320, 900, "?suite=chapter-records"],
		[320, 900, "?suite=chapter-records&theme=dark"],
		[320, 900, "?suite=chapter-records&direction=vertical-rl"],
		[320, 900, "?suite=chapter-records&direction=vertical-rl&theme=dark"],
		[1280, 900, "?suite=chapter-records&detached"],
		[1280, 900, "?suite=chapter-records&detached&evicted"],
		[
			320,
			900,
			"?suite=chapter-records&direction=vertical-rl&theme=dark&detached",
		],
		[1280, 900, "?suite=record-saving"],
		[390, 900, "?suite=record-saving"],
		[1280, 900, "?suite=record-saving&direction=vertical-rl&theme=dark"],
		[1280, 900, "?suite=navigation-feedback"],
		[1280, 900, "?suite=navigation-feedback&theme=dark"],
		[390, 900, "?suite=navigation-feedback"],
		[1280, 900, "?suite=navigation-feedback&direction=vertical-rl"],
		[1280, 900, "?suite=navigation-feedback&reduced-motion"],
		[1280, 900, "?suite=translation"],
		[390, 900, "?suite=translation"],
		[1280, 900, "?suite=reading-aids"],
		[1280, 900, "?suite=segment-share"],
		[390, 900, "?suite=segment-share"],
		[320, 320, "?suite=segment-share"],
		[640, 360, "?suite=segment-share"],
		[390, 900, "?suite=reading-aids"],
		[320, 900, "?suite=reading-aids"],
		[320, 320, "?suite=reading-aids&scenario=short"],
		[640, 360, "?suite=reading-aids&scenario=short"],
		[1280, 900, "?suite=theme&system=light"],
		[1280, 900, "?suite=theme&system=dark"],
		[320, 900, "?suite=theme&system=light"],
		[320, 900, "?suite=theme&system=dark"],
	],
	process.env,
);
const chrome = await findChromium();
const profile = await mkdtemp(path.join(tmpdir(), "folio-j-browser-tests-"));
let server;
try {
	server = await createServer({
		root: frontend,
		cacheDir: path.join(profile, "vite-cache"),
		// The test-only virtual import must be prebundled before the page mounts.
		optimizeDeps: { include: ["react-markdown"] },
		configFile: path.join(frontend, "vite.config.ts"),
		server: {
			host: "127.0.0.1",
			fs: {
				allow: [
					frontend,
					fileURLToPath(
						new URL("../../backend/static/startup/index.html", import.meta.url),
					),
				],
			},
			port: 0,
			strictPort: false,
			proxy: {},
			hmr: false,
			watch: null,
		},
		plugins: [
			...(process.env.BROWSER_TEST_BASELINE
				? [historicalReaderBaseline(frontend)]
				: []),
			{
				name: "block-unmocked-browser-test-api",
				configureServer(testServer) {
					// Runs before Vite's proxy middleware, including proxies merged from the app config.
					testServer.middlewares.use((request, response, next) => {
						const pathname = new URL(request.url ?? "/", "http://offline.test")
							.pathname;
						if (pathname !== "/api" && !pathname.startsWith("/api/"))
							return next();
						const detail = `Offline browser test blocked unmocked API request: ${request.method} ${pathname}`;
						console.error(detail);
						response.statusCode = 500;
						response.setHeader("Content-Type", "application/json");
						response.end(JSON.stringify({ detail }));
					});
				},
			},
			{
				name: "count-chat-markdown-parses",
				enforce: "pre",
				resolveId(source, importer) {
					if (
						source === "react-markdown" &&
						importer?.split("?")[0].endsWith("/src/analysis/Markdown.tsx")
					)
						return "\0browser-test-markdown";
				},
				load(id) {
					if (id !== "\0browser-test-markdown") return;
					// Observe actual Markdown processing through its plugin interface.
					return `import ReactMarkdown from "react-markdown";
import { createElement } from "react";
function countParse() {
  return (_tree, file) => {
    const text = String(file.value);
    globalThis.__chatMarkdownParses ??= {};
    globalThis.__chatMarkdownParses[text] = (globalThis.__chatMarkdownParses[text] ?? 0) + 1;
  };
}
export default function ObservedMarkdown(props) {
  return createElement(ReactMarkdown, {...props, remarkPlugins: [countParse, ...(props.remarkPlugins ?? [])]});
}`;
				},
			},
		],
	});
	await server.listen();
	const address = server.httpServer?.address();
	if (!address || typeof address === "string")
		throw new Error("Vite did not select a port");
	const url = `http://127.0.0.1:${address.port}/browser-tests/`;
	console.log(`Browser regression page: ${url}`);
	let completed = 0;
	for (const [width, height, query] of scenarios) {
		const destination = browserScenarioUrl(url, query, process.env);
		const scene = `${width}x${height}${destination.search}`;
		console.log(
			`Browser scenario ${completed + 1}/${scenarios.length}: ${scene}`,
		);
		const browser = spawn(
			chrome,
			[
				"--headless",
				"--no-first-run",
				"--no-default-browser-check",
				"--disable-background-networking",
				"--disable-component-update",
				"--disable-extensions",
				"--disable-sync",
				"--disable-default-apps",
				"--disable-dev-shm-usage",
				"--remote-debugging-pipe",
				"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
				`--user-data-dir=${profile}`,
				`--window-size=${width},${height}`,
			],
			{ stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] },
		);
		let lastPageState;
		const pausedModule = { requestId: undefined };
		const exceptions = new Map();
		const cdp = connectCdpPipe(browser, (message) => {
			if (message.method === "Fetch.requestPaused")
				pausedModule.requestId = message.params.requestId;
			if (message.method === "Runtime.exceptionThrown") {
				const details = message.params.exceptionDetails;
				exceptions.set(details.exceptionId, details);
			} else if (message.method === "Runtime.exceptionRevoked") {
				exceptions.delete(message.params.exceptionId);
			}
			if (
				message.method === "Runtime.bindingCalled" &&
				message.params.name === "__dispatchBrowserPointer"
			) {
				const { id, events } = JSON.parse(message.params.payload);
				return (async () => {
					for (const event of events) {
						await command("Input.dispatchMouseEvent", event, message.sessionId);
						await command(
							"Runtime.evaluate",
							{
								expression:
									"new Promise(resolve => requestAnimationFrame(() => resolve()))",
								awaitPromise: true,
							},
							message.sessionId,
						);
					}
					await command(
						"Runtime.evaluate",
						{ expression: `window.__pointerResolvers.get(${id})()` },
						message.sessionId,
					);
				})();
			}
			if (
				message.method === "Runtime.bindingCalled" &&
				message.params.name === "__dispatchBrowserKey"
			) {
				const { id, key, type } = JSON.parse(message.params.payload);
				return (async () => {
					for (const eventType of type ? [type] : ["keyDown", "keyUp"])
						await command(
							"Input.dispatchKeyEvent",
							{
								type: eventType,
								key,
								code: key === "Shift" ? "ShiftLeft" : key,
								windowsVirtualKeyCode: {
									Escape: 27,
									Shift: 16,
									Tab: 9,
									Enter: 13,
								}[key],
								text:
									key === "Enter" && eventType === "keyDown" ? "\r" : undefined,
								modifiers: key === "Shift" && eventType === "keyDown" ? 8 : 0,
							},
							message.sessionId,
						);
					await command(
						"Runtime.evaluate",
						{ expression: `window.__keyResolvers.get(${id})()` },
						message.sessionId,
					);
				})();
			}
			if (
				message.method === "Runtime.bindingCalled" &&
				message.params.name === "__dispatchBrowserResize"
			) {
				const { id, width, height } = JSON.parse(message.params.payload);
				return (async () => {
					await command(
						"Emulation.setDeviceMetricsOverride",
						{ width, height, deviceScaleFactor: 1, mobile: false },
						message.sessionId,
					);
					await command(
						"Runtime.evaluate",
						{
							expression: `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))).then(() => window.__resizeResolvers.get(${id})())`,
							awaitPromise: true,
						},
						message.sessionId,
					);
				})();
			}
			if (
				message.method === "Runtime.bindingCalled" &&
				message.params.name === "__dispatchBrowserTheme"
			) {
				const { id, mode } = JSON.parse(message.params.payload);
				return (async () => {
					await command(
						"Emulation.setEmulatedMedia",
						{ features: [{ name: "prefers-color-scheme", value: mode }] },
						message.sessionId,
					);
					await command(
						"Runtime.evaluate",
						{ expression: `window.__themeResolvers.get(${id})()` },
						message.sessionId,
					);
				})();
			}
		});
		const { command } = cdp;
		const timeout = setTimeout(() => {
			cdp.abort(
				new Error(
					`Browser regression timed out in ${scene}; last command ${cdp.lastMethod}; page ${JSON.stringify(lastPageState)}; exceptions ${JSON.stringify([...exceptions.values()])}\n${cdp.stderr}`,
				),
			);
			browser.kill();
		}, 60000);
		try {
			const { targetId } = await command("Target.createTarget", {
				url: "about:blank",
			});
			const { sessionId } = await command("Target.attachToTarget", {
				targetId,
				flatten: true,
			});
			await command("Page.enable", {}, sessionId);
			await command("Page.bringToFront", {}, sessionId);
			await command("Runtime.enable", {}, sessionId);
			await command(
				"Runtime.addBinding",
				{ name: "__dispatchBrowserKey" },
				sessionId,
			);
			await command(
				"Page.addScriptToEvaluateOnNewDocument",
				{
					source: `window.__keyResolvers = new Map(); window.browserKey = (key, type) => new Promise((resolve) => { const id = window.__keyResolvers.size + 1; window.__keyResolvers.set(id, resolve); window.__dispatchBrowserKey(JSON.stringify({id,key,type})); });`,
				},
				sessionId,
			);
			await command(
				"Runtime.addBinding",
				{ name: "__dispatchBrowserPointer" },
				sessionId,
			);
			await command(
				"Page.addScriptToEvaluateOnNewDocument",
				{
					source: `window.__pointerResolvers = new Map(); window.browserPointer = (events) => new Promise((resolve) => { const id = window.__pointerResolvers.size + 1; window.__pointerResolvers.set(id, resolve); window.__dispatchBrowserPointer(JSON.stringify({id,events})); });`,
				},
				sessionId,
			);
			await command(
				"Runtime.addBinding",
				{ name: "__dispatchBrowserResize" },
				sessionId,
			);
			await command(
				"Page.addScriptToEvaluateOnNewDocument",
				{
					source: `window.__resizeResolvers = new Map(); window.browserResize = (width, height) => new Promise((resolve) => { const id = window.__resizeResolvers.size + 1; window.__resizeResolvers.set(id, resolve); window.__dispatchBrowserResize(JSON.stringify({id,width,height})); });`,
				},
				sessionId,
			);
			await command(
				"Runtime.addBinding",
				{ name: "__dispatchBrowserTheme" },
				sessionId,
			);
			await command(
				"Page.addScriptToEvaluateOnNewDocument",
				{
					source: `window.__themeResolvers = new Map(); window.browserTheme = (mode) => new Promise((resolve) => { const id = window.__themeResolvers.size + 1; window.__themeResolvers.set(id, resolve); window.__dispatchBrowserTheme(JSON.stringify({id,mode})); });`,
				},
				sessionId,
			);
			if (
				["theme", "app-theme"].includes(destination.searchParams.get("suite"))
			) {
				await command(
					"Emulation.setEmulatedMedia",
					{
						features: [
							{
								name: "prefers-color-scheme",
								value: destination.searchParams.get("system") ?? "light",
							},
						],
					},
					sessionId,
				);
			}
			if (destination.searchParams.has("reduced-motion")) {
				await command(
					"Emulation.setEmulatedMedia",
					{ features: [{ name: "prefers-reduced-motion", value: "reduce" }] },
					sessionId,
				);
			}
			await command(
				"Emulation.setDeviceMetricsOverride",
				{
					width,
					height,
					deviceScaleFactor: 1,
					mobile: false,
				},
				sessionId,
			);
			let result;
			if (destination.searchParams.get("suite") === "theme-bootstrap") {
				const text = await verifyThemeBootstrap(
					command,
					sessionId,
					destination,
					pausedModule,
				);
				result = { status: "passed", text };
			} else {
				await command("Page.navigate", { url: destination.href }, sessionId);
				// Use actual rendering and scroll/ResizeObserver delivery, not virtual time.
				// Probe from Node so waiting cannot remain bound to a discarded document.
				while (!result) {
					const evaluated = await command(
						"Runtime.evaluate",
						{
							expression: `({href: location.href, ready: document.readyState, status: document.querySelector('#result')?.dataset.status, text: document.querySelector('#result')?.textContent})`,
							returnByValue: true,
						},
						sessionId,
					);
					if (evaluated.exceptionDetails)
						throw new Error(JSON.stringify(evaluated.exceptionDetails));
					lastPageState = evaluated.result.value;
					if (lastPageState?.href === destination.href && lastPageState.status)
						result = lastPageState;
					else await new Promise((resolve) => setTimeout(resolve, 20));
				}
			}
			if (
				result.status === "passed" &&
				process.env.BROWSER_TEST_SCREENSHOT_DIR
			) {
				await command(
					"Runtime.evaluate",
					{
						expression:
							"document.querySelector('#result')?.setAttribute('hidden', '')",
					},
					sessionId,
				);
				const directory = path.resolve(process.env.BROWSER_TEST_SCREENSHOT_DIR);
				await mkdir(directory, { recursive: true });
				const filename = browserScreenshotName(
					width,
					height,
					destination.search,
				);
				const captured = await command(
					"Page.captureScreenshot",
					{ format: "png", captureBeyondViewport: false },
					sessionId,
				);
				const screenshot = path.join(directory, filename);
				await writeFile(screenshot, Buffer.from(captured.data, "base64"));
				console.log(`Screenshot: ${screenshot}`);
			}
			assertBrowserResult(scene, result, [...exceptions.values()]);
			console.log(result.text);
			completed++;
		} finally {
			clearTimeout(timeout);
			await cdp.close();
		}
	}
	console.log(`Browser scenarios passed: ${completed}/${scenarios.length}`);
} finally {
	await server?.close();
	await rm(profile, { recursive: true, force: true });
}
