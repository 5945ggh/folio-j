import { focusManager } from "@tanstack/react-query";
import type { components } from "../src/api/schema";
import { type BrowserHarness, readGate } from "./harness";

type Schema = components["schemas"];
const home = "C:\\Users\\日本語と中文";
const bin = `${home}\\bin`;
const ffmpeg = `${bin}\\ffmpeg.exe`;
const ffprobe = `${bin}\\ffprobe.exe`;
const foreignFfmpeg = "/opt/ffmpeg/bin/ffmpeg";
const missing = `${home}\\missing`;
const recentDirectoryKey = "folio-j:local-fs:last-directory";

function directoryResponse(path: string): Schema["LocalFsListing"] {
	const entries: Schema["LocalFsEntry"][] =
		path === bin
			? [ffmpeg, ffprobe].map((executable) => ({
					name: executable.slice(bin.length + 1),
					path: executable,
					kind: "file",
					readable: true,
					size_bytes: 16,
					modified_at: null,
				}))
			: [
					{
						name: "bin",
						path: bin,
						kind: "directory",
						readable: true,
						size_bytes: null,
						modified_at: null,
					},
				];
	return {
		current_path: path,
		parent_path: path === bin ? home : "C:\\Users",
		roots: ["C:\\", "D:\\"],
		entries,
		truncated: path === home,
	};
}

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
	const listings: string[] = [];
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
		if (url.pathname === "/api/local-fs/list" && request.method === "GET") {
			check(
				url.searchParams.get("mode") === "file",
				"Tool browsing must request files with directory navigation",
			);
			const path = url.searchParams.get("path") ?? home;
			listings.push(path);
			return path === missing
				? Response.json({ detail: "目录不存在。" }, { status: 404 })
				: Response.json(directoryResponse(path));
		}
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
	const currentPath = () =>
		container.querySelector<HTMLInputElement>(".local-file-picker input");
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
			() => !!draftPath(),
			"The media tools category must load its path fields",
		);
		check(
			container
				.querySelector('.settings-tabs a[aria-current="page"]')
				?.textContent?.trim() === "媒体工具",
			"Media tools must be the active category",
		);
		if (preview) {
			await until(
				() => shows("ffmpeg version 8.0"),
				"The initial diagnostic must load",
			);
			click("浏览本机…（ffmpeg）");
			await until(
				() => currentPath()?.value === home,
				"The picker must open at the configured default",
			);
			return `media tools preview ${innerWidth}px`;
		}
		await until(
			() => !!pendingProbe,
			"Opening settings must automatically probe the saved paths",
		);
		click("浏览本机…（ffmpeg）");
		await until(
			() => currentPath()?.value === home && !!findButton("打开目录 bin"),
			"The default directory and its child directory must load",
		);
		check(
			document.activeElement === currentPath() && shows("仅显示部分项目"),
			"The picker must focus the path input and present truncation",
		);
		check(
			!findButton("选择此目录"),
			"File mode must keep directories available for navigation only",
		);
		click("打开目录 bin");
		await until(
			() => currentPath()?.value === bin && !!findButton("ffmpeg.exe"),
			"Directory navigation must expose the file entries",
		);
		check(
			document.activeElement === currentPath(),
			"Directory navigation must retain a useful keyboard focus",
		);
		click("上级目录");
		await until(
			() => currentPath()?.value === home,
			"Parent navigation must restore the parent directory",
		);
		const path = currentPath();
		check(path, "Picker path input must exist");
		inputValue(path, missing);
		click("前往");
		await until(
			() => shows("目录不存在。"),
			"An invalid directory must explain the failure",
		);
		check(
			currentPath()?.value === missing,
			"A failed location lookup must retain the typed path",
		);
		click("返回起始目录");
		await until(
			() => currentPath()?.value === home && !!findButton("打开目录 bin"),
			"The picker must recover from an invalid directory",
		);
		click("打开目录 bin");
		await until(
			() => !!findButton("ffmpeg.exe"),
			"The executable must be selectable after recovery",
		);
		click("ffmpeg.exe");
		await until(
			() => findButton("选择文件")?.disabled === false,
			"Selecting a file must enable confirmation",
		);
		click("选择文件");
		await until(
			() => draftPath()?.value === ffmpeg && !currentPath(),
			"Selecting a file must fill the exact path in the draft",
		);
		check(
			document.activeElement === findButton("浏览本机…（ffmpeg）"),
			"Closing the picker must restore the trigger's focus",
		);
		check(
			writeCount() === 0 && pendingProbe?.aborted,
			"Selection must not save and must cancel the obsolete diagnostic",
		);
		firstProbe.release();
		click("检测当前输入");
		await until(
			() => shows("ffmpeg version 8.0") && shows("编码器（3）"),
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
		const item = capabilities?.querySelector(".media-capability-list > div");
		const encoders = capabilities?.querySelector("details");
		const summary = encoders?.querySelector("summary");
		check(
			actions && capabilities && item && encoders && summary,
			"The diagnostic section must expose its capability and encoder details",
		);
		check(
			capabilities.getBoundingClientRect().top -
				actions.getBoundingClientRect().bottom >=
				24 &&
				Number.parseFloat(getComputedStyle(item).paddingInlineStart) >= 16 &&
				Number.parseFloat(getComputedStyle(summary).paddingBlockStart) >= 10 &&
				summary.getBoundingClientRect().left -
					encoders.getBoundingClientRect().left >=
					16,
			"Diagnostics must have separate spacing, inset capability cells and an inset encoder disclosure",
		);
		summary.click();
		check(
			encoders.open && encoders.querySelector("li")?.textContent === "aac",
			"Opening the encoder disclosure must show actual probe data",
		);
		click("浏览本机…（ffprobe）");
		await until(
			() => currentPath()?.value === bin,
			"Reopening the picker must start in the remembered directory",
		);
		check(
			listings.at(-1) === bin,
			"The remembered directory must be used in the request",
		);
		const dialog = container.querySelector(".local-file-picker");
		check(dialog, "The native dialog must be open");
		dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
		await until(
			() => !currentPath(),
			"Canceling the native dialog must close the picker",
		);
		check(
			document.activeElement === findButton("浏览本机…（ffprobe）"),
			"Canceling must restore focus to the correct trigger",
		);
		stored = { ...stored, ffprobe_path: ffprobe, revision: 1 };
		click("保存路径");
		await until(() => writeCount() === 1, "The stale write must be in flight");
		focusManager.setFocused(false);
		focusManager.setFocused(true);
		await until(
			() => !!findButton("保留输入并准备重新保存"),
			"A background read of newer settings must present the conflict choices",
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
			() => shows("路径已保存") && shows("ffmpeg version 8.0"),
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
			() => shows("路径已保存") && shows("ffmpeg version 8.0"),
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
		if (params.has("capture")) {
			container
				.querySelector<HTMLAnchorElement>(
					'a[href="/settings?section=media-tools"]',
				)
				?.click();
			await until(
				() => shows("ffmpeg version 8.0"),
				"Capture must show the media tools page",
			);
		}
		return `media tools ${innerWidth}px: directory navigation, focus, saved and draft detection, CAS merge and undo, save-and-leave`;
	} finally {
		firstProbe.release();
		staleWrite.release();
		focusManager.setFocused(undefined);
		if (!preview && !params.has("capture")) dispose();
		if (previousDirectory === null) localStorage.removeItem(recentDirectoryKey);
		else localStorage.setItem(recentDirectoryKey, previousDirectory);
	}
}
