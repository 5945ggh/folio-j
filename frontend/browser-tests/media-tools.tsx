import { focusManager } from "@tanstack/react-query";
import type { components } from "../src/api/schema";
import { type BrowserHarness, readGate } from "./harness";
import { nativePickerStub } from "./native-picker-stub";

type Schema = components["schemas"];
const home = "C:\\Users\\日本語と中文";
const bin = `${home}\\bin`;
const ffmpeg = `${bin}\\ffmpeg`;
const ffprobe = `${bin}\\ffprobe.exe`;
const foreignFfmpeg = "/opt/ffmpeg/bin/ffmpeg";
const recentDirectoryKey = "folio-j:local-fs:last-directory";

function probeResponse(
	paths: Schema["MediaToolPaths"],
	stale = false,
): Schema["MediaToolProbeResult"] {
	const foreign = paths.ffmpeg_path === foreignFfmpeg;
	return {
		ffmpeg: {
			path: paths.ffmpeg_path ?? ffmpeg,
			source: paths.ffmpeg_path ? "custom" : "path",
			status: foreign ? "not_executable" : "available",
			version: foreign
				? null
				: stale
					? "迟到的 FFmpeg 结果"
					: "ffmpeg version 8.0",
			message: foreign ? "请选择本机磁盘上的可执行文件" : null,
		},
		ffprobe: {
			path: paths.ffprobe_path,
			source: paths.ffprobe_path ? "custom" : "path",
			status: "missing",
			version: null,
			message: "找不到 ffprobe。",
		},
		encoders: foreign ? null : ["aac", "libmp3lame", "mjpeg"],
		encoder_status: foreign ? "unavailable" : "available",
		encoder_message: null,
		mkv_remux_ready: false,
		video_transcode_ready: false,
		audio_clip_ready: !foreign,
		frame_capture_ready: !foreign,
	};
}

export async function mediaTools(h: BrowserHarness, preview: boolean) {
	const { SettingsPage } = await import("../src/settings/SettingsPage");
	const { startAppTheme } = await import("../src/theme/browser");
	const { container, until, inputValue } = h;
	const check: BrowserHarness["check"] = h.check;
	const params = new URLSearchParams(location.search);
	startAppTheme().select(params.get("theme") === "dark" ? "dark" : "light");
	const previousDirectory = localStorage.getItem(recentDirectoryKey);
	localStorage.removeItem(recentDirectoryKey);
	const firstProbe = readGate();
	const staleWrite = readGate();
	const writes: Schema["MediaToolSettingsUpdate"][] = [];
	const writeCount = () => writes.length;
	const picker = nativePickerStub();
	const savedProbeRevisions: string[] = [];
	let stored: Schema["MediaToolSettings"] = {
		ffmpeg_path: null,
		ffprobe_path: null,
		revision: 0,
		updated_at: null,
	};
	let pendingProbe: AbortSignal | undefined;
	h.mock(async (request) => {
		const url = new URL(request.url);
		if (url.pathname === "/api/local-fs/pick" && request.method === "POST")
			return picker.request(request);
		if (url.pathname === "/api/settings/media-tools") {
			if (request.method === "GET") return Response.json(stored);
			if (request.method === "PUT") {
				const update: Schema["MediaToolSettingsUpdate"] = await request.json();
				writes.push(update);
				if (writes.length === 1) await staleWrite.promise;
				if (update.revision !== stored.revision)
					return Response.json(
						{ detail: "设置已在其他页面更改。" },
						{ status: 409 },
					);
				stored = { ...stored, ...update, revision: update.revision + 1 };
				return Response.json(stored);
			}
		}
		if (
			url.pathname === "/api/settings/media-tools/probe" &&
			request.method === "POST"
		) {
			const expected = url.searchParams.get("expected_revision");
			let paths: Schema["MediaToolPaths"];
			if (request.body) {
				paths = await request.json();
				check(
					expected === null && !("revision" in paths),
					"Draft detection must send only the input paths",
				);
				check(
					paths.ffmpeg_path !== foreignFfmpeg,
					"Cross-platform saved paths must not be sent as draft input",
				);
			} else {
				check(
					expected !== null,
					"Saved detection must send the expected revision",
				);
				savedProbeRevisions.push(expected);
				if (expected !== String(stored.revision))
					return Response.json(
						{ detail: "媒体工具设置已更新，请读取最新设置后重试" },
						{ status: 409 },
					);
				paths = stored;
			}
			if (!preview && !pendingProbe) {
				pendingProbe = request.signal;
				await firstProbe.promise;
				return Response.json(probeResponse(paths, true));
			}
			return Response.json(probeResponse(paths));
		}
		throw new Error(`Unexpected ${request.method} ${url.pathname}`);
	});
	const findButton = (name: string) =>
		[...container.querySelectorAll("button")].find(
			(button) =>
				(button.getAttribute("aria-label") ?? button.textContent?.trim()) ===
				name,
		);
	const click = (name: string) => {
		const button = findButton(name);
		check(button && !button.disabled, `Missing enabled action ${name}`);
		button.focus();
		button.click();
	};
	const shows = (text: string) =>
		container.textContent?.includes(text) === true;
	const chooserEnabled = (tool: "ffmpeg" | "ffprobe") =>
		findButton(`选择文件…（${tool}）`)?.disabled === false;
	async function nextPick(tool: "ffmpeg" | "ffprobe") {
		if (findButton(`更改路径（${tool}）`)) {
			click(`更改路径（${tool}）`);
			await until(
				() => chooserEnabled(tool),
				"Editing must expose the file picker",
			);
		}
		const index = picker.calls.length;
		click(`选择文件…（${tool}）`);
		await until(
			() =>
				picker.calls.length > index &&
				findButton(`选择文件…（${tool}）`)?.disabled === true,
			"The media picker must disable its launcher while its request is active",
		);
		const call = picker.calls[index];
		check(call, "The picker request must reach the backend");
		check(
			call.input.mode === "file" &&
				!call.input.extensions?.length &&
				call.input.title.includes(tool),
			"The tool picker must allow executables without an extension",
		);
		check(
			!container.querySelector("dialog"),
			"A system picker must not add a Web dialog",
		);
		check(
			!shows("请在系统窗口中选择") && !findButton("取消系统选择"),
			"The native window owns the selection and cancel action",
		);
		return call;
	}
	const draftPath = () =>
		container.querySelector<HTMLInputElement>(
			'input[aria-label="ffmpeg 可执行文件路径"]',
		);
	const dispose = await h.mount(
		<SettingsPage />,
		"/settings",
		"/settings?section=media-tools",
	);
	try {
		await until(
			() => !!findButton("更改路径（ffmpeg）"),
			"The media tools category must load its path fields",
		);
		check(
			container
				.querySelector('.settings-tabs a[aria-current="page"]')
				?.textContent?.trim() === "媒体工具",
			"Media tools must be the active category",
		);
		if (preview) {
			await until(() => shows("8.0"), "The initial diagnostic must load");
			await nextPick("ffmpeg");
			return `media tools preview ${innerWidth}px`;
		}
		await until(
			() => !!pendingProbe,
			"Opening settings must automatically probe the saved paths",
		);
		check(
			picker.calls.length === 0,
			"Mounting the form must not pre-open the chooser",
		);
		const firstPick = await nextPick("ffmpeg");
		check(
			!firstPick.input.initial_path,
			"The first pick must let the system use its default location",
		);
		picker.complete(firstPick, ffmpeg);
		await until(
			() => draftPath()?.value === ffmpeg && chooserEnabled("ffmpeg"),
			"Selecting an extensionless executable must fill the exact path in the draft",
		);
		check(
			writeCount() === 0 && pendingProbe?.aborted,
			"Selection must not save and must cancel the obsolete diagnostic",
		);
		firstProbe.release();
		click("检测当前输入");
		await until(
			() => shows("8.0") && shows("编码器（3）"),
			"Draft detection must render tool versions and the encoder count",
		);
		check(
			!shows("迟到的 FFmpeg 结果") &&
				shows("MP3 音频切片") &&
				shows("找不到 ffprobe。"),
			"Late probe results must stay isolated and capabilities must be shown independently",
		);
		const actions = container.querySelector(".media-tool-actions");
		const capabilities = container.querySelector(".media-capabilities");
		const list = capabilities?.querySelector("dl");
		const encoders = capabilities?.querySelector("details");
		const summary = encoders?.querySelector("summary");
		check(
			actions && capabilities && list && encoders && summary,
			"The diagnostic section must expose its capability and encoder details",
		);
		const textBounds = (node: Element) => {
			const range = document.createRange();
			range.selectNodeContents(node);
			return range.getBoundingClientRect();
		};
		const listBounds = list.getBoundingClientRect();
		const labels = [...list.querySelectorAll("dt, dd")].map(textBounds);
		const summaryText = textBounds(summary);
		const disclosureBounds = encoders.getBoundingClientRect();
		check(
			capabilities.getBoundingClientRect().top -
				actions.getBoundingClientRect().bottom >=
				24 &&
				labels.length > 0 &&
				labels.every(
					(bounds) =>
						bounds.width > 0 &&
						bounds.height > 0 &&
						bounds.left - listBounds.left >= 16 &&
						bounds.right <= listBounds.right &&
						bounds.left >= 0 &&
						bounds.right <= innerWidth,
				) &&
				summaryText.top - disclosureBounds.top >= 10 &&
				summary.getBoundingClientRect().left - disclosureBounds.left >= 16 &&
				summaryText.right <= Math.min(disclosureBounds.right, innerWidth),
			"Diagnostics must have separate spacing, inset capability cells and an inset encoder disclosure",
		);
		summary.click();
		check(
			encoders.open && encoders.querySelector("li")?.textContent === "aac",
			"Opening the encoder disclosure must show actual probe data",
		);
		const systemCancelled = await nextPick("ffprobe");
		check(
			systemCancelled.input.initial_path === bin,
			"A second target must use the remembered parent directory",
		);
		picker.complete(systemCancelled, null);
		await until(
			() => chooserEnabled("ffprobe"),
			"Native cancel must re-enable the chooser",
		);
		check(
			!container.querySelector('[role="alert"]') &&
				localStorage.getItem(recentDirectoryKey) === bin,
			"Native cancel must preserve the last directory and show no error",
		);
		const edited = await nextPick("ffmpeg");
		check(
			edited.input.initial_path === ffmpeg,
			"Current input must take precedence over the remembered directory",
		);
		const pendingFfmpegPath = draftPath();
		check(
			pendingFfmpegPath,
			"The ffmpeg input must remain editable while choosing",
		);
		inputValue(pendingFfmpegPath, "D:\\manual\\ffmpeg");
		await until(
			() => edited.signal.aborted && chooserEnabled("ffmpeg"),
			"Editing the path must abort the HTTP request",
		);
		inputValue(pendingFfmpegPath, ffmpeg);
		picker.complete(edited, "D:\\late\\ffmpeg");
		const unavailable = await nextPick("ffprobe");
		picker.unavailable(unavailable);
		await until(
			() => shows("在上方输入框粘贴完整路径"),
			"Picker errors must point to the real path input",
		);
		const ffprobeInput = container.querySelector<HTMLInputElement>(
			'input[aria-label="ffprobe 可执行文件路径"]',
		);
		check(ffprobeInput, "A manual ffprobe path input must remain available");
		inputValue(ffprobeInput, ffprobe);
		await until(
			() => ffprobeInput.value === ffprobe && !shows("系统选择窗口不可用"),
			"Manual input must work after picker failure",
		);
		click("取消（ffprobe）");
		await until(
			() => !ffprobeInput.isConnected && draftPath()?.value === ffmpeg,
			"Cancel must close only FFprobe and preserve the FFmpeg draft",
		);
		check(
			draftPath()?.value === ffmpeg &&
				localStorage.getItem(recentDirectoryKey) === bin,
			"A late result and an unavailable picker must preserve the path and directory",
		);
		stored = { ...stored, ffprobe_path: ffprobe, revision: 1 };
		click("保存路径");
		await until(() => writeCount() === 1, "The stale write must be in flight");
		check(
			writes[0]?.ffprobe_path === null,
			"Cancel must revert the FFprobe draft",
		);
		const picksBeforeFocus = picker.calls.length;
		focusManager.setFocused(false);
		focusManager.setFocused(true);
		await until(
			() => !!findButton("保留输入并准备重新保存"),
			"A background read of newer settings must present the conflict choices",
		);
		check(
			picker.calls.length === picksBeforeFocus,
			"Refocusing the page must not open the system picker",
		);
		check(
			findButton("保留输入并准备重新保存")?.disabled &&
				findButton("放弃输入并使用最新设置")?.disabled,
			"Conflict choices must stay disabled while an earlier write is in flight",
		);
		staleWrite.release();
		await until(
			() => findButton("保留输入并准备重新保存")?.disabled === false,
			"A finished stale write must enable its conflict choices",
		);
		check(
			writeCount() === 1 &&
				writes[0]?.revision === 0 &&
				draftPath()?.value === ffmpeg &&
				findButton("保存路径")?.disabled,
			"A conflict must retain the draft and require an explicit retry choice",
		);
		click("保留输入并准备重新保存");
		await until(
			() => findButton("保存路径")?.disabled === false,
			"Conflict resolution must enable explicit saving without writing yet",
		);
		check(writeCount() === 1, "Resolving a conflict must not save implicitly");
		click("保存路径");
		await until(
			() => shows("路径已保存") && shows("8.0"),
			"The successful revision must be saved and diagnosed",
		);
		check(
			writes[1]?.revision === 1 &&
				writes[1]?.ffmpeg_path === ffmpeg &&
				writes[1]?.ffprobe_path === ffprobe,
			"A resolved save must use the new revision and preserve edits to different tools from both drafts",
		);
		await until(
			() => !shows("路径已保存"),
			"Success feedback must clear automatically",
		);
		const editedFfmpeg = `${bin}\\ffmpeg-new.exe`;
		const editedFfprobe = `${bin}\\ffprobe-new.exe`;
		check(
			!draftPath() && !findButton("保存路径"),
			"Saved, available tools must start collapsed",
		);
		click("更改路径（ffmpeg）");
		await until(() => !!draftPath(), "Reopen the saved path");
		const ffmpegInput = draftPath();
		check(ffmpegInput, "FFmpeg input must remain available after saving");
		inputValue(ffmpegInput, editedFfmpeg);
		await until(
			() => findButton("保存路径")?.disabled === false,
			"Editing must enable saving",
		);
		stored = { ...stored, ffprobe_path: editedFfprobe, revision: 3 };
		click("保存路径");
		await until(
			() => findButton("保留输入并准备重新保存")?.disabled === false,
			"A second stale save must preserve the draft and reload the latest revision",
		);
		inputValue(ffmpegInput, ffmpeg);
		await until(
			() => !shows("有未保存的修改") && !shows("当前输入已保留"),
			"Undoing the local edit must adopt the latest baseline and clear the stale conflict",
		);
		inputValue(ffmpegInput, editedFfmpeg);
		await until(
			() => findButton("保存路径")?.disabled === false,
			"A fresh edit after undoing a conflict must be savable",
		);
		click("保存路径");
		await until(
			() => shows("路径已保存") && shows("8.0"),
			"The fresh edit must save and be diagnosed",
		);
		check(
			writes.at(-1)?.revision === 3 &&
				writes.at(-1)?.ffmpeg_path === editedFfmpeg &&
				writes.at(-1)?.ffprobe_path === editedFfprobe,
			"The new edit must preserve paths from the adopted revision",
		);
		stored = { ...stored, ffmpeg_path: foreignFfmpeg, revision: 5 };
		click("重新检测");
		await until(
			() =>
				draftPath()?.value === foreignFfmpeg &&
				shows("请选择本机磁盘上的可执行文件"),
			"Saved detection must reload a newer revision and diagnose its cross-platform path",
		);
		check(
			savedProbeRevisions.slice(-2).join(",") === "4,5",
			"A saved probe must reject an outdated revision and retry against the refreshed snapshot",
		);
		click("恢复自动探测（ffmpeg）");
		await until(
			() => draftPath()?.value === "",
			"Restore automatic must clear the path in the draft",
		);
		const appearance = container.querySelector<HTMLAnchorElement>(
			'a[href="/settings?section=appearance"]',
		);
		check(appearance, "The appearance category must exist");
		appearance.click();
		await until(
			() => !!findButton("保存后离开"),
			"A change to automatic mode must be protected on category navigation",
		);
		click("保存后离开");
		await until(
			() => appearance.getAttribute("aria-current") === "page",
			"Save-and-leave must proceed after saving",
		);
		check(
			writes.at(-1)?.revision === 5 && writes.at(-1)?.ffmpeg_path === null,
			"Restore automatic must save a null path with the latest revision",
		);
		check(
			document.documentElement.scrollWidth <= innerWidth + 1,
			"The settings page must fit the viewport",
		);
		const mediaTab = container.querySelector<HTMLAnchorElement>(
			'a[href="/settings?section=media-tools"]',
		);
		check(mediaTab, "The media tools category must remain available");
		mediaTab.click();
		await until(
			() => shows("8.0"),
			"Reentering the media tools page must restore its diagnostics",
		);
		const routeExit = await nextPick("ffmpeg");
		appearance.click();
		await until(
			() =>
				routeExit.signal.aborted &&
				appearance.getAttribute("aria-current") === "page",
			"Leaving settings must abort the chooser",
		);
		picker.complete(routeExit, "D:\\late\\ffmpeg");
		if (params.has("capture")) {
			mediaTab.click();
			await until(() => shows("8.0"), "Capture must show the media tools page");
		}
		return `media tools ${innerWidth}px: native pick and cancel, fallback paths, saved and draft detection, CAS merge and undo, save-and-leave`;
	} finally {
		firstProbe.release();
		staleWrite.release();
		focusManager.setFocused(undefined);
		if (!preview && !params.has("capture")) dispose();
		if (previousDirectory === null) localStorage.removeItem(recentDirectoryKey);
		else localStorage.setItem(recentDirectoryKey, previousDirectory);
	}
}
