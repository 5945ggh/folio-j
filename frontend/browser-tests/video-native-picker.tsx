import { useState } from "react";
import { Outlet } from "react-router";
import type { components } from "../src/api/schema";
import { type BrowserHarness, readGate } from "./harness";
import { nativePickerStub } from "./native-picker-stub";

type Schema = components["schemas"];
const folder = "/临时 日文";
const stem = '回\\ "話"';
const ass = `${folder}/${stem}.ass`;
const mp4 = `${folder}/${stem}.mp4`;
const mkv = "/参考视频/夏.mkv";
const srt = "/参考视频/夏.srt";
const alternateSubtitle = "/参考视频/夏.ass";
const chosenSecondary = "/本机字幕/参考译文.srt";
const pastedSecondary = "/本机字幕/替换译文.srt";
const secondaryPath = "/本机字幕/中文.srt";
const largeSecondary = "/本机字幕/过大.srt";
const badPath = "/不存在/坏路径.srt";
const missingListingMedia = "/读取失败/夏.webm";
const pastedMedia = "/手动路径/冬.mp4";
const savedVersion = "video-subtitle-version";
const source = {
	id: "video-source",
	title: "本机视频",
	description: "",
	note: "",
	segment_count: 0,
	created_at: "2026-10-25T00:00:00Z",
	updated_at: "2026-10-25T00:00:00Z",
} satisfies Schema["SourceResponse"];
const subtitleFile = {
	cue_count: 1,
	encoding: "utf-8",
	requires_encoding_confirmation: false,
	styles: [],
} satisfies Schema["SubtitleFilePreview"];

function fileEntry(path: string, readable = true): Schema["LocalFsEntry"] {
	return {
		name: path.slice(path.lastIndexOf("/") + 1),
		path,
		kind: "file",
		readable,
		size_bytes: 64,
		modified_at: null,
	};
}

export async function videoNativePicker(h: BrowserHarness) {
	const { ImportDialog } = await import("../src/catalog/ImportDialog");
	const { BookDetailsPage } = await import("../src/catalog/BookDetailsPage");
	const { container, until, inputValue } = h;
	const check: BrowserHarness["check"] = h.check;
	const picker = nativePickerStub();
	const previews: Schema["SubtitlePreviewInput"][] = [];
	const listings: URLSearchParams[] = [];
	const imports: Schema["VideoImportInput"][] = [];
	const bindings: Schema["VideoBindingInput"][] = [];
	const bindingCount = () => bindings.length;
	const bindingGate = readGate();
	let detailReads = 0;
	let binding: Schema["VideoBindingDetails"] | null = null;
	const recentDirectory = "folio-j:local-fs:last-directory";
	const previousDirectory = localStorage.getItem(recentDirectory);
	localStorage.removeItem(recentDirectory);
	h.mock(async (request) => {
		const url = new URL(request.url);
		const { pathname, searchParams } = url;
		if (request.method === "POST" && pathname === "/api/local-fs/pick")
			return picker.request(request);
		if (request.method === "GET" && pathname === "/api/sources")
			return Response.json([source]);
		if (request.method === "GET" && pathname === "/api/local-fs/list") {
			listings.push(searchParams);
			const directory = searchParams.get("path");
			if (directory === "/读取失败")
				return Response.json({ detail: "目录暂不可访问" }, { status: 503 });
			check(
				directory === folder ||
					directory === "/参考视频" ||
					directory === "/手动路径",
				"Pair lookup must use the selected file's directory",
			);
			const entries =
				directory === folder
					? [
							fileEntry(mp4),
							fileEntry(`${folder}/${stem}.mkv`, false),
							fileEntry(`${folder}/other.mp4`),
						]
					: directory === "/参考视频"
						? [
								fileEntry(srt),
								fileEntry(alternateSubtitle),
								fileEntry("/参考视频/其他.srt"),
							]
						: [];
			return Response.json({
				current_path: directory,
				parent_path: "/",
				roots: ["/"],
				entries,
				truncated: false,
			} satisfies Schema["LocalFsListing"]);
		}
		if (
			request.method === "POST" &&
			pathname === "/api/videos/subtitle-preview"
		) {
			const input: Schema["SubtitlePreviewInput"] = await request.json();
			previews.push(input);
			const secondaryPathInput =
				input.secondary && "path" in input.secondary
					? input.secondary.path
					: undefined;
			if (secondaryPathInput === badPath) {
				return Response.json({ detail: "找不到此字幕。" }, { status: 422 });
			}
			const needsEncoding =
				secondaryPathInput === secondaryPath &&
				input.secondary?.encoding !== "cp932";
			const mainEmpty = input.selection?.style_roles?.JP === "ignore";
			const overBudget = secondaryPathInput === largeSecondary;
			return Response.json({
				can_import: !(needsEncoding || mainEmpty || overBudget),
				duration_ms: 1234,
				primary_count: mainEmpty ? 0 : 1,
				primary_cues: mainEmpty
					? []
					: [{ cue_id: "p1", start_ms: 0, end_ms: 1234, text: "日本語の字幕" }],
				primary_file: {
					...subtitleFile,
					styles:
						"path" in input.primary && input.primary.path === ass
							? [
									{
										cue_count: 1,
										default_role: "primary",
										name: "JP",
										samples: ["日本語"],
									},
								]
							: [],
				},
				secondary_count: input.secondary ? 1 : 0,
				secondary_cues: input.secondary
					? [{ cue_id: "s1", start_ms: 0, end_ms: 1234, text: "参考字幕" }]
					: [],
				secondary_file: input.secondary
					? {
							...subtitleFile,
							encoding:
								secondaryPathInput === secondaryPath ? "cp932" : "utf-8",
							requires_encoding_confirmation: needsEncoding,
						}
					: null,
				warnings: [
					...(mainEmpty ? ["主字幕没有可用条目，请检查文件或分轨设置"] : []),
					...(needsEncoding
						? ["副字幕 · 已尝试用 CP932 解码，请在预览中核对文字并选择 CP932"]
						: []),
					...(overBudget ? ["字幕编译包超出存储预算，请精简字幕后重试。"] : []),
					...("path" in input.primary && input.primary.path === srt
						? ["主字幕 · 已跳过 1 条无效字幕"]
						: []),
				],
			} satisfies Schema["SubtitlePreview"]);
		}
		if (
			request.method === "POST" &&
			pathname === `/api/sources/${source.id}/videos`
		) {
			imports.push(await request.json());
			return Response.json({
				material_id: "video-local",
				version_id: savedVersion,
				reused: false,
			} satisfies Schema["VideoImportReceipt"]);
		}
		if (
			request.method === "GET" &&
			pathname === "/api/materials/video-local/details"
		) {
			detailReads++;
			return Response.json({
				id: "video-local",
				title: "测试视频",
				source_id: source.id,
				source_title: source.title,
				created_at: source.created_at,
				last_opened_at: null,
				metadata_revision: 0,
				type: "video",
				material_type: "video",
				status: "not_started",
				usage_revision: 0,
				version_id: savedVersion,
				contract_version: "1",
				product_sha256: "a".repeat(64),
				source_sha256: "b".repeat(64),
				cover_url: null,
				custom_cover: false,
				chapter_count: 0,
				duration_ms: 4000,
				warnings: [],
				binding,
			} satisfies Schema["MaterialDetailsResponse"]);
		}
		if (
			request.method === "PUT" &&
			pathname === "/api/videos/video-local/binding"
		) {
			const input: Schema["VideoBindingInput"] = await request.json();
			check(
				Object.keys(input).join(",") === "media_path",
				"Video binding must submit only a path and leave the subtitle version alone",
			);
			bindings.push(input);
			if (input.media_path === badPath)
				return Response.json({ detail: "找不到本机视频。" }, { status: 422 });
			if (input.media_path === mkv) await bindingGate.promise;
			binding =
				input.media_path === null
					? null
					: {
							media_path: input.media_path,
							media_fingerprint: "test-media",
							binding_revision: bindings.length,
							probe: { status: "unavailable" },
						};
			return new Response(null, { status: 204 });
		}
		throw new Error(`Unexpected ${request.method} ${pathname}`);
	});
	const shows = (text: string, root: ParentNode & Node = container) =>
		root.textContent?.includes(text) ?? false;
	const visible = (element: Element | null | undefined) =>
		element?.checkVisibility({ visibilityProperty: true }) === true;
	const button = (label: string, root: ParentNode = container) =>
		[...root.querySelectorAll("button")].find(
			(element) =>
				(element.getAttribute("aria-label") ?? element.textContent?.trim()) ===
				label,
		);
	function click(label: string, root: ParentNode = container) {
		const element = button(label, root);
		check(element && !element.disabled, `Missing enabled action ${label}`);
		element.click();
	}
	const chooserEnabled = (label: string) => button(label)?.disabled === false;
	async function nextPick(label: string, extensions: string) {
		const index = picker.calls.length;
		click(label);
		await until(
			() => picker.calls.length > index && button(label)?.disabled === true,
			`Waiting for ${label}`,
		);
		const call = picker.calls[index];
		check(
			call?.input.mode === "file" &&
				call.input.extensions?.join(",") === extensions,
			`Wrong picker request for ${label}`,
		);
		check(
			container.querySelectorAll("dialog").length ===
				(container.querySelector(".video-import-dialog") ? 1 : 0),
			"The native picker must not open a second Web dialog",
		);
		check(
			!shows("请在系统窗口中选择") && !button("取消系统选择"),
			"The native window owns the selection and cancel action",
		);
		return call;
	}
	function input(root: ParentNode, selector = 'input:not([type="file"])') {
		const element = root.querySelector<HTMLInputElement>(selector);
		check(element, `Missing input ${selector}`);
		return element;
	}
	function manualPath(root: ParentNode) {
		const manual = root.querySelector<HTMLDetailsElement>(".manual-local-path");
		check(manual, "A usable manual path disclosure must be present");
		manual.querySelector("summary")?.click();
		check(manual.open, "The fallback must reveal the path input");
		return manual;
	}
	function section(label: string) {
		const element = container.querySelector<HTMLElement>(
			`section[aria-label="${label}"]`,
		);
		check(element, `Missing ${label} section`);
		return element;
	}
	function hasChosenPath(label: string, path: string) {
		const row = section(label);
		return (
			row.dataset.state === "selected" &&
			[...row.querySelectorAll("[title]")].some(
				(element) => element.getAttribute("title") === path && visible(element),
			)
		);
	}
	async function showFileMenu(label: string) {
		const row = section(label);
		const trigger = button(`${label}更多操作`, row);
		check(trigger, `Missing more actions for ${label}`);
		if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
		await until(
			() => trigger.getAttribute("aria-expanded") === "true",
			`Opening more actions for ${label}`,
		);
		return row;
	}
	async function editPath(label: string) {
		const row = await showFileMenu(label);
		click("粘贴路径", row);
		await until(
			() => visible(row.querySelector('input:not([type="file"])')),
			"Showing the manual path input",
		);
		const field = input(row);
		return { row, field };
	}
	const settings = () =>
		container.querySelector<HTMLButtonElement>(".video-parse-toggle");
	const settingsExpanded = () =>
		settings()?.getAttribute("aria-expanded") === "true";
	function fieldLabel(text: string) {
		const label = [...container.querySelectorAll("label")].find(
			(element) => element.textContent?.trim() === text,
		);
		check(label, `Missing ${text} field`);
		return label;
	}
	function selectValue(select: HTMLSelectElement, value: string) {
		select.value = value;
		select.dispatchEvent(new Event("change", { bubbles: true }));
	}
	function ImportHarness() {
		const [open, setOpen] = useState(true);
		return (
			<>
				<button type="button" onClick={() => setOpen(true)}>
					打开视频导入
				</button>
				{open && <ImportDialog type="video" close={() => setOpen(false)} />}
			</>
		);
	}
	const dispose = await h.mount(<Outlet />, "/", "/materials?type=video", [
		{ path: "materials", element: <ImportHarness /> },
		{ path: "materials/:id/details", element: <BookDetailsPage /> },
	]);
	try {
		const subtitles = "ass,srt";
		const videos = "mp4,mkv,webm";
		await until(
			() => !!button("选择本机主字幕"),
			"The video import must mount",
		);
		const primaryRow = section("主字幕");
		const title = fieldLabel("视频标题");
		const sourcePicker = fieldLabel("所属来源").control;
		check(
			sourcePicker instanceof HTMLSelectElement,
			"Import must offer a labeled source picker",
		);
		check(
			section("副字幕").parentElement === primaryRow.parentElement &&
				section("本机视频").parentElement === primaryRow.parentElement &&
				Boolean(
					primaryRow.compareDocumentPosition(title) &
						Node.DOCUMENT_POSITION_FOLLOWING,
				) &&
				Boolean(
					title.compareDocumentPosition(sourcePicker) &
						Node.DOCUMENT_POSITION_FOLLOWING,
				) &&
				sourcePicker.value === "",
			"The three files should share one group, followed by title and an optional initial source",
		);
		check(
			!visible(button("粘贴路径", primaryRow)) && button("导入")?.disabled,
			"The blank file row must keep manual path entry in the more menu",
		);
		await showFileMenu("主字幕");
		check(
			visible(button("粘贴路径", primaryRow)) &&
				!button("上传主字幕", primaryRow) &&
				!container.querySelector('.video-import-dialog input[type="file"]'),
			"The primary subtitle menu must offer a path without mounting an upload input",
		);
		const menuTrigger = button("主字幕更多操作", primaryRow);
		const browserKey = (
			window as Window & { browserKey?: (key: string) => Promise<void> }
		).browserKey;
		check(
			menuTrigger && browserKey,
			"Opening the file menu must allow browser keyboard interaction",
		);
		await browserKey("Escape");
		await until(
			() =>
				menuTrigger.getAttribute("aria-expanded") === "false" &&
				document.activeElement === menuTrigger &&
				Boolean(container.querySelector(".video-import-dialog[open]")),
			"Escape must close the menu and return focus without dismissing the import dialog",
		);
		const primaryPick = await nextPick("选择本机主字幕", subtitles);
		inputValue(input(title), "自定义标题");
		picker.complete(primaryPick, ass);
		await until(
			() =>
				shows("UTF-8 · 1 条字幕", primaryRow) &&
				!!button(`使用同名视频 · ${stem}.mp4`, section("本机视频")),
			"The selected path must preview and find same-name video",
		);
		check(
			input(title).value === "自定义标题" && !hasChosenPath("本机视频", mp4),
			"Primary selection must preserve the newer title and must not apply a candidate automatically",
		);
		check(
			listings.at(-1)?.getAll("extensions").join(",") === videos &&
				!button(`使用同名视频 · ${stem}.mkv`),
			"Video pairing must filter extensions and omit unreadable matches",
		);
		check(
			settings() &&
				!settingsExpanded() &&
				!visible(container.querySelector('select[aria-label="JP 分轨"]')),
			"A successful subtitle parse must keep regular controls hidden by default",
		);
		selectValue(sourcePicker, source.id);
		const alternative = await nextPick("选择视频文件", videos);
		picker.complete(alternative, null);
		await until(
			() => chooserEnabled("选择视频文件"),
			"The suggested video row must still let the user pick a different file",
		);
		check(
			section("本机视频").dataset.state === "candidate" &&
				!hasChosenPath("本机视频", mp4),
			"Canceling the chooser must leave the suggestion unassociated",
		);
		click(`使用同名视频 · ${stem}.mp4`);
		await until(
			() => hasChosenPath("本机视频", mp4),
			"Confirming the candidate must set the associated video",
		);
		settings()?.click();
		await until(
			settingsExpanded,
			"The settings button must reveal preview and ASS roles",
		);
		const style = container.querySelector<HTMLSelectElement>(
			'select[aria-label="JP 分轨"]',
		);
		check(
			style && visible(style) && shows("日本語の字幕"),
			"ASS roles and the subtitle preview must be usable",
		);
		selectValue(style, "ignore");
		await until(
			() =>
				previews.at(-1)?.selection?.style_roles?.JP === "ignore" &&
				shows("主字幕没有可用条目") &&
				settingsExpanded() &&
				button("导入")?.disabled === true,
			"Empty primary-track warnings and the controls for recovery must remain visible",
		);
		const systemCancelled = await nextPick("选择本机主字幕", subtitles);
		check(
			systemCancelled.input.initial_path === ass,
			"A subtitle's current path takes precedence over the remembered directory",
		);
		picker.complete(systemCancelled, null);
		await until(
			() => chooserEnabled("选择本机主字幕"),
			"System cancel must re-enable the subtitle chooser",
		);
		check(
			hasChosenPath("主字幕", ass) &&
				input(title).value === "自定义标题" &&
				style.value === "ignore" &&
				!shows("系统选择窗口不可用"),
			"A system cancel must preserve the existing subtitle, title, and track settings",
		);
		selectValue(style, "primary");
		await until(
			() => button("导入")?.disabled === false,
			"Correcting the ASS role must restore import",
		);
		if (settingsExpanded()) settings()?.click();
		await until(
			() => !settingsExpanded(),
			"Ordinary settings can close after the problem is addressed",
		);
		const secondaryPick = await nextPick("选择本机副字幕", subtitles);
		picker.complete(secondaryPick, chosenSecondary);
		await until(
			() =>
				hasChosenPath("副字幕", chosenSecondary) &&
				chooserEnabled("选择本机副字幕"),
			"Native selection must populate the secondary subtitle",
		);
		const secondaryMenu = await showFileMenu("副字幕");
		check(
			visible(button("粘贴路径", secondaryMenu)) &&
				!button("上传副字幕", secondaryMenu) &&
				!secondaryMenu.querySelector('input[type="file"]'),
			"The secondary subtitle menu must offer a path without browser upload",
		);
		await browserKey("Escape");
		await until(
			() => !visible(secondaryMenu.querySelector('[role="menu"]')),
			"Closing the more menu must allow a new native selection",
		);
		const superseded = await nextPick("选择本机副字幕", subtitles);
		const manualSubtitle = await editPath("副字幕");
		inputValue(manualSubtitle.field, pastedSecondary);
		await until(
			() =>
				superseded.signal.aborted && hasChosenPath("副字幕", chosenSecondary),
			"Editing the path must abort the older picker while keeping the selected subtitle",
		);
		click("应用路径", manualSubtitle.row);
		await until(() => {
			const secondary = previews.at(-1)?.secondary;
			return (
				hasChosenPath("副字幕", pastedSecondary) &&
				secondary != null &&
				"path" in secondary &&
				secondary.path === pastedSecondary
			);
		}, "Applying the pasted subtitle must submit its local path for preview");
		picker.complete(superseded, secondaryPath);
		const unavailable = await nextPick("选择本机副字幕", subtitles);
		picker.unavailable(unavailable);
		await until(
			() => shows("系统选择窗口不可用") && shows("粘贴路径"),
			"Unavailable chooser must advertise the path fallback",
		);
		check(
			hasChosenPath("副字幕", pastedSecondary) &&
				!hasChosenPath("副字幕", secondaryPath),
			"Late picker results and failure must preserve the manually applied subtitle",
		);
		const secondary = await editPath("副字幕");
		inputValue(secondary.field, badPath);
		click("应用路径", secondary.row);
		await until(
			() =>
				shows("找不到此字幕。") &&
				settingsExpanded() &&
				button("导入")?.disabled === true,
			"Pasted subtitle errors must force parse settings open and keep import disabled",
		);
		const corrected = await editPath("副字幕");
		inputValue(corrected.field, secondaryPath);
		click("应用路径", corrected.row);
		const encodingConfirmation = () =>
			section("副字幕").querySelector(".video-encoding-confirmation");
		await until(
			() =>
				hasChosenPath("副字幕", secondaryPath) &&
				visible(encodingConfirmation()) &&
				!shows("找不到此字幕。") &&
				button("导入")?.disabled === true,
			"Detected CP932 must request encoding confirmation next to the correct file",
		);
		const encoding = encodingConfirmation()?.querySelector("select");
		check(
			encoding && visible(encoding) && shows("参考字幕", corrected.row),
			"CP932 confirmation must offer the encoding control and a decoded sample",
		);
		selectValue(encoding, "cp932");
		await until(
			() =>
				previews.at(-1)?.secondary?.encoding === "cp932" &&
				!visible(encodingConfirmation()) &&
				button("导入")?.disabled === false,
			"Explicitly choosing CP932 must resolve the gate",
		);
		if (settingsExpanded()) settings()?.click();
		const oversized = await editPath("副字幕");
		inputValue(oversized.field, largeSecondary);
		click("应用路径", oversized.row);
		await until(
			() =>
				settingsExpanded() &&
				shows("字幕编译包超出存储预算") &&
				button("导入")?.disabled === true,
			"A blocked import must expose the server's storage warning from a closed panel",
		);

		const closed = await nextPick("更换视频文件", videos);
		check(
			closed.input.initial_path === mp4,
			"Changing video should use the current video path",
		);
		const close = container.querySelector<HTMLButtonElement>(
			"[data-dialog-cancel]",
		);
		check(close, "Import must have a separate close action");
		close.click();
		await until(
			() =>
				closed.signal.aborted &&
				!container.querySelector(".video-import-dialog"),
			"Closing the import must abort the selection",
		);
		click("打开视频导入");
		await until(
			() => !!button("选择视频文件"),
			"The import must reopen with a clean draft",
		);
		const media = await nextPick("选择视频文件", videos);
		picker.complete(closed, mp4);
		picker.complete(media, missingListingMedia);
		await until(
			() =>
				hasChosenPath("本机视频", missingListingMedia) &&
				listings.at(-1)?.get("path") === "/读取失败",
			"A failed pairing lookup must leave the selected video in place",
		);
		check(
			!hasChosenPath("本机视频", mp4),
			"A late result must not overwrite the reopened form",
		);
		const typedOver = await nextPick("更换视频文件", videos);
		const videoPath = await editPath("本机视频");
		inputValue(videoPath.field, pastedMedia);
		await until(
			() => typedOver.signal.aborted && chooserEnabled("更换视频文件"),
			"Editing a manual path must abort the system picker before applying the path",
		);
		picker.complete(typedOver, mp4);
		check(
			hasChosenPath("本机视频", missingListingMedia),
			"Editing alone must not replace the video",
		);
		click("应用路径", videoPath.row);
		await until(
			() =>
				hasChosenPath("本机视频", pastedMedia) &&
				listings.at(-1)?.get("path") === "/手动路径",
			"Applying a pasted video must set the path and run the same pairing lookup",
		);
		check(
			!hasChosenPath("本机视频", mp4),
			"An older result must not overwrite the manually entered video path",
		);

		const replacement = await nextPick("更换视频文件", videos);
		picker.complete(replacement, mkv);
		await until(
			() =>
				!!button("使用同名字幕 · 夏.srt", section("主字幕")) &&
				!!button("使用同名字幕 · 夏.ass", section("主字幕")),
			"Selecting a video first must find its same-name primary subtitle",
		);
		check(
			listings.at(-1)?.getAll("extensions").join(",") === subtitles &&
				!hasChosenPath("主字幕", srt) &&
				!hasChosenPath("主字幕", alternateSubtitle) &&
				!container.querySelector('[aria-label="字幕预览"]'),
			"Reverse pairing must offer each candidate without selecting one",
		);
		const reopenedSource = fieldLabel("所属来源").control;
		check(
			reopenedSource instanceof HTMLSelectElement,
			"The source picker survives re-opening",
		);
		click("使用同名字幕 · 夏.srt");
		await until(
			() =>
				hasChosenPath("主字幕", srt) && shows("主字幕 · 已跳过 1 条无效字幕"),
			"Confirming a candidate must show the selected file and parse warning",
		);
		const warn = [...container.querySelectorAll("p")].find(
			(element) => element.textContent === "主字幕 · 已跳过 1 条无效字幕",
		);
		check(
			visible(warn) &&
				!settingsExpanded() &&
				input(fieldLabel("视频标题")).value === "夏" &&
				button("导入")?.disabled,
			"The non-blocking warning must be visible, settings remain closed, and the title fills before source selection",
		);
		selectValue(reopenedSource, source.id);
		await until(
			() => button("导入")?.disabled === false,
			"Confirming the subtitle must enable import after validation",
		);
		click("导入");
		await until(
			() => shows("视频已导入。"),
			"Confirmed file paths must use the existing import entry point",
		);
		const submitted = imports.at(-1);
		check(
			submitted?.media_path === mkv &&
				"path" in submitted.primary &&
				submitted.primary.path === srt,
			"Import must send exactly the confirmed pair",
		);
		const view = container.querySelector<HTMLAnchorElement>(
			'a[href="/materials/video-local/details"]',
		);
		check(view, "Import must link to the new video's details");
		view.click();
		await until(
			() => !!button("绑定视频文件"),
			"Video details must load with the ordinary binding controls",
		);

		const detailCancel = await nextPick("绑定视频文件", videos);
		picker.complete(detailCancel, null);
		await until(
			() => chooserEnabled("绑定视频文件"),
			"System cancellation must re-enable the binding chooser",
		);
		check(
			bindingCount() === 0,
			"System cancellation must not update the binding",
		);
		const detailUnavailable = await nextPick("绑定视频文件", videos);
		picker.unavailable(detailUnavailable);
		await until(
			() => shows("系统选择窗口不可用"),
			"The details binding must present the picker failure inline",
		);
		const detailPath = manualPath(container);
		inputValue(input(detailPath), badPath);
		click("应用路径", detailPath);
		await until(
			() => shows("找不到本机视频。"),
			"Pasted details paths must use binding validation",
		);
		inputValue(input(detailPath), mp4);
		click("应用路径", detailPath);
		await until(
			() => !!button("重新绑定") && shows(mp4),
			"Manual binding must display the saved path",
		);

		const editedBinding = await nextPick("重新绑定", videos);
		check(
			editedBinding.input.initial_path === mp4,
			"Details replacement must start at the existing binding",
		);
		inputValue(input(detailPath), pastedMedia);
		await until(
			() => editedBinding.signal.aborted && chooserEnabled("重新绑定"),
			"Editing a binding path must abort the picker",
		);
		const replaceBinding = await nextPick("重新绑定", videos);
		picker.complete(editedBinding, missingListingMedia);
		picker.complete(replaceBinding, mkv);
		await until(
			() => bindingCount() === 3 && Boolean(button("解绑")?.disabled),
			"An in-flight binding must prevent a concurrent write in the same details form",
		);
		check(
			button("重新绑定")?.disabled &&
				button("应用路径", detailPath)?.disabled &&
				input(detailPath).value === pastedMedia &&
				bindings.at(-1)?.media_path === mkv,
			"A late canceled result must not update the binding or unlock active controls",
		);
		bindingGate.release();
		await until(
			() => shows(mkv) && button("解绑")?.disabled === false,
			"Replacement should refresh details with the new path",
		);
		click("解绑");
		await until(
			() => shows("未绑定") && bindingCount() === 4,
			"Unbind must keep using the existing binding API",
		);
		check(
			detailReads >= 4 && bindings.at(-1)?.media_path === null,
			"Binding changes must refresh the versioned details and preserve the explicit unbind payload",
		);
		const leaving = await nextPick("绑定视频文件", videos);
		const back =
			container.querySelector<HTMLAnchorElement>(".book-details-back");
		check(back, "Video details must link back to the library");
		back.click();
		await until(
			() =>
				leaving.signal.aborted &&
				!container.querySelector(".book-details-page"),
			"Leaving details must abort the selection request",
		);
		picker.complete(leaving, mp4);
		await until(
			() => !!button("选择本机主字幕"),
			"Returning to the library must show a separate fresh form",
		);
		check(
			bindingCount() === 4 && !shows(mp4),
			"A result after navigation must neither bind nor populate the new form",
		);
		return `video native picker ${innerWidth}px: grouped files and menu, explicit pairing, parse warnings and confirmation, close and cancel isolation, binding replacement and unbind`;
	} finally {
		bindingGate.release();
		dispose();
		if (previousDirectory === null) localStorage.removeItem(recentDirectory);
		else localStorage.setItem(recentDirectory, previousDirectory);
	}
}
