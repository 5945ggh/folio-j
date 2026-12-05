import { useState } from "react";
import { Link, Outlet } from "react-router";
import type { components } from "../src/api/schema";
import { type BrowserHarness, readGate } from "./harness";
import { nativePickerStub } from "./native-picker-stub";

type Schema = components["schemas"];
const folder = "/临时 日文";
const stem = '回\\ "話"';
const bilingualAss = `${folder}/双语-01.ass`;
const nextBilingualAss = `${folder}/双语-02.ass`;
const extraStyleAss = `${folder}/双语-03.ass`;
const bilingualLines = `${folder}/双语行.srt`;
const mp4 = `${folder}/${stem}.mp4`;
const mkv = "/参考视频/夏.mkv";
const srt = "/参考视频/夏.srt";
const alternateSubtitle = "/参考视频/夏.ass";
const chosenSecondary = "/本机字幕/参考译文.srt";
const secondaryPath = "/本机字幕/中文.srt";
const largeSecondary = "/本机字幕/过大.srt";
const badPath = "/不存在/坏路径.srt";
const missingListingMedia = "/读取失败/夏.webm";
const pastedMedia = "/手动路径/冬.mp4";
const subtitleBody = "1\n00:00:00,000 --> 00:00:01,234\n字幕\n";
const filename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const subtitleFileName = (
	input: Schema["SubtitlePreviewInput"]["secondary"],
) =>
	input ? ("path" in input ? filename(input.path) : input.filename) : undefined;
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
const otherSource = {
	...source,
	id: "other-video-source",
	title: "另一个来源",
};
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
	const { useVideoImportFeedback } = await import(
		"../src/catalog/VideoImportFeedback"
	);
	const { container, until, inputValue } = h;
	const check: BrowserHarness["check"] = h.check;
	const picker = nativePickerStub();
	const previews: Schema["SubtitlePreviewInput"][] = [];
	const listings: URLSearchParams[] = [];
	const imports: Schema["VideoImportInput"][] = [];
	const bindings: Schema["VideoBindingInput"][] = [];
	let reuseNext = false;
	const bindingCount = () => bindings.length;
	const importCount = () => imports.length;
	const bindingGate = readGate();
	let detailReads = 0;
	let binding: Schema["VideoBindingDetails"] | null = null;
	const recentDirectory = "folio-j:local-fs:last-directory";
	const previousDirectory = localStorage.getItem(recentDirectory);
	localStorage.removeItem(recentDirectory);
	h.mock(async (request) => {
		const url = new URL(request.url);
		const { pathname, searchParams } = url;
		if (request.method === "POST" && pathname === "/api/anki/probe")
			return Response.json({ detail: "未连接 Anki" }, { status: 502 });
		if (request.method === "POST" && pathname === "/api/local-fs/pick")
			return picker.request(request);
		if (request.method === "GET" && pathname === "/api/sources")
			return Response.json([source, otherSource]);
		if (request.method === "GET" && pathname === "/api/local-fs/list") {
			listings.push(searchParams);
			const directory = searchParams.get("path");
			if (directory === "/读取失败")
				return Response.json({ detail: "目录暂不可访问" }, { status: 503 });
			check(
				directory === folder || directory === "/参考视频",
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
			const secondaryName = subtitleFileName(input.secondary);
			if (secondaryName === filename(badPath)) {
				return Response.json({ detail: "找不到此字幕。" }, { status: 422 });
			}
			const needsEncoding =
				secondaryName === filename(secondaryPath) &&
				input.secondary?.encoding !== "cp932";
			const primaryName = subtitleFileName(input.primary);
			const bilingual =
				primaryName === filename(bilingualAss) ||
				primaryName === filename(nextBilingualAss) ||
				primaryName === filename(extraStyleAss);
			const japaneseRole = input.selection?.style_roles?.JP ?? "primary";
			const chineseRole = input.selection?.style_roles?.CN ?? "primary";
			const mainEmpty =
				japaneseRole !== "primary" && (!bilingual || chineseRole !== "primary");
			const chinese = {
				cue_id: "cn1",
				start_ms: 0,
				end_ms: 1234,
				text: "中文字幕",
			};
			const japanese = {
				cue_id: "p1",
				start_ms: 0,
				end_ms: 1234,
				text: "日本語の字幕",
			};
			const lineSample: [string, string] | undefined =
				primaryName === filename(bilingualLines)
					? [japanese.text, chinese.text]
					: undefined;
			const splitPair =
				input.selection?.line_split === "first_primary_second_secondary";
			const primaryCues = [
				...(japaneseRole === "primary"
					? [
							{
								...japanese,
								text:
									lineSample && !splitPair
										? lineSample.join("\n")
										: japanese.text,
							},
						]
					: []),
				...(bilingual && chineseRole === "primary" ? [chinese] : []),
			];
			const secondaryCues = input.secondary
				? [{ cue_id: "s1", start_ms: 0, end_ms: 1234, text: "参考字幕" }]
				: (bilingual && chineseRole === "secondary") ||
						(lineSample && splitPair)
					? [chinese]
					: [];
			const nextEpisode = primaryName === filename(nextBilingualAss);
			if (nextEpisode && japaneseRole === "primary") {
				primaryCues.push({
					cue_id: "p2",
					start_ms: 1400,
					end_ms: 2600,
					text: "また明日。",
				});
			}
			if (nextEpisode && chineseRole === "secondary") {
				secondaryCues.push({
					cue_id: "cn2",
					start_ms: 1400,
					end_ms: 2600,
					text: "明天见。",
				});
			}
			const overBudget = secondaryName === filename(largeSecondary);
			return Response.json({
				can_import: !(needsEncoding || mainEmpty || overBudget),
				duration_ms: nextEpisode ? 2600 : 1234,
				primary_count: primaryCues.length,
				primary_cues: primaryCues,
				primary_file: {
					...subtitleFile,
					bilingual_line_sample: lineSample,
					styles: bilingual
						? [
								{
									cue_count: 1,
									default_role: "primary",
									name: "JP",
									samples: ["日本語"],
								},
								...(bilingual
									? [
											{
												cue_count: 1,
												default_role: "primary" as const,
												name: "CN",
												samples: ["中文"],
											},
											{
												cue_count: nextEpisode ? 1 : 0,
												default_role: "ignore" as const,
												name: "Default",
												samples: nextEpisode ? ["制作"] : [],
											},
										]
									: []),
								...(primaryName === filename(extraStyleAss)
									? [
											{
												cue_count: 1,
												default_role: "primary" as const,
												name: "Signs",
												samples: ["看板の字幕"],
											},
										]
									: []),
							]
						: [],
				},
				secondary_count: secondaryCues.length,
				secondary_cues: secondaryCues,
				secondary_file: input.secondary
					? {
							...subtitleFile,
							encoding:
								secondaryName === filename(secondaryPath) ? "cp932" : "utf-8",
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
			const reused = reuseNext;
			reuseNext = false;
			return Response.json({
				material_id: "video-local",
				version_id: savedVersion,
				reused,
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
		await until(
			() => chooserEnabled(label),
			`Showing enabled chooser ${label}`,
		);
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
	const browserKey = (
		window as Window & {
			browserKey?: (key: "Enter" | "Escape") => Promise<void>;
		}
	).browserKey;
	const subtitleInput = () =>
		container.querySelector<HTMLInputElement>('input[aria-label="添加字幕"]');
	const configOpen = () =>
		Boolean(container.querySelector(".video-subtitle-editor"));
	async function configure() {
		await until(
			() => chooserEnabled("配置字幕"),
			"The selected video enables subtitle setup",
		);
		const configure = button("配置字幕");
		check(
			browserKey && configure,
			"The runner must support opening configuration with Enter",
		);
		configure.focus();
		await browserKey("Enter");
		await until(
			configOpen,
			"The subtitle configuration must present a file chooser",
		);
	}
	function populateFiles(pickerInput: HTMLInputElement, paths: string[]) {
		const files = new DataTransfer();
		for (const path of paths) {
			files.items.add(
				new File([subtitleBody], filename(path), { type: "text/plain" }),
			);
		}
		pickerInput.files = files.files;
		pickerInput.dispatchEvent(new Event("change", { bubbles: true }));
	}
	async function removeFile(path: string) {
		const label = `移除 ${filename(path)}`;
		click(label);
		await until(() => !button(label), `Waiting to remove ${filename(path)}`);
	}
	async function upload(...paths: string[]) {
		await until(
			() => {
				const input = subtitleInput();
				return Boolean(
					input && !input.disabled && (paths.length === 1 || input.multiple),
				);
			},
			`Waiting for space to add ${paths.map(filename).join(", ")}`,
		);
		const pickerInput = subtitleInput();
		check(pickerInput, "Missing subtitle chooser");
		populateFiles(pickerInput, paths);
	}

	const importOpen = () =>
		Boolean(container.querySelector(".video-import-dialog[open]"));
	function labeledSelect(label: string) {
		return container.querySelector<HTMLSelectElement>(
			`select[aria-label="${label}"]`,
		);
	}
	const styleRole = (name: string) => labeledSelect(`${name} 分轨`);
	const configReady = () => chooserEnabled("确认配置");
	const importReady = () => chooserEnabled("导入");
	const candidate = (path: string) => `使用同名字幕 · ${filename(path)}`;
	const sourceField = () => {
		const field = fieldLabel("所属来源").control;
		check(field instanceof HTMLSelectElement, "Missing source chooser");
		return field;
	};
	const titleField = () => input(fieldLabel("视频标题"));
	async function selectVideo(path: string, replacing = false) {
		const call = await nextPick(
			replacing ? "更换视频文件" : "选择视频文件",
			videos,
		);
		picker.complete(call, path);
		await until(
			() => shows(filename(path)) && chooserEnabled("更换视频文件"),
			"The chosen video must be visible",
		);
	}
	async function confirmConfig() {
		await until(configReady, "Waiting for a usable subtitle configuration");
		click("确认配置");
		await until(
			() => !configOpen() && importReady(),
			"Confirmed subtitles should enable import",
		);
	}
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
		const { feedback, onVideoImported } = useVideoImportFeedback();
		return (
			<>
				<button type="button" onClick={() => setOpen(true)}>
					打开视频导入
				</button>
				<Link to="/materials/video-local/details">打开测试视频详情</Link>
				{imports.length > 0 && (
					<Link className="video-card-link" to="/materials/video-local">
						测试视频卡片
					</Link>
				)}
				{feedback}
				{open && (
					<ImportDialog
						type="video"
						close={() => setOpen(false)}
						onVideoImported={onVideoImported}
					/>
				)}
			</>
		);
	}
	const dispose = await h.mount(<Outlet />, "/", "/materials?type=video", [
		{ path: "materials", element: <ImportHarness /> },
		{ path: "materials/:id/details", element: <BookDetailsPage /> },
	]);
	const videos = "mp4,mkv,webm";
	try {
		await until(
			() => chooserEnabled("选择视频文件"),
			"The video import must mount",
		);
		check(
			document.activeElement === button("选择视频文件") &&
				!chooserEnabled("配置字幕") &&
				!importReady() &&
				!subtitleInput() &&
				!button("粘贴路径"),
			"The main form should start at the required video and keep subtitle controls in their own view",
		);
		const fieldBox = (name: string) => fieldLabel(name).getBoundingClientRect();
		check(
			fieldBox("所属来源").top > fieldBox("视频标题").bottom - 1,
			"Title and source should occupy separate rows on desktop and narrow screens",
		);
		const cancelled = await nextPick("选择视频文件", videos);
		picker.complete(cancelled, null);
		await until(
			() => chooserEnabled("选择视频文件"),
			"Canceling must re-enable the video picker",
		);
		check(
			!titleField().value && !importReady(),
			"Canceling must leave the empty draft intact",
		);
		const unavailable = await nextPick("选择视频文件", videos);
		picker.unavailable(unavailable);
		await until(
			() => shows("系统选择窗口不可用"),
			"The failed native picker should explain how to retry",
		);
		check(
			!button("粘贴路径"),
			"The import must not expose its old path fallback on an error",
		);
		const closed = await nextPick("选择视频文件", videos);
		click("取消");
		await until(
			() => closed.signal.aborted && !importOpen(),
			"Closing the dialog must abort the picker",
		);

		click("打开视频导入");
		const opened = await nextPick("选择视频文件", videos);
		picker.complete(closed, mp4);
		picker.complete(opened, mkv);
		await until(
			() => chooserEnabled("更换视频文件") && titleField().value === "夏",
			"The newly selected video stem must supply the title and reject the stale result",
		);
		check(
			!subtitleInput() && !importReady(),
			"Video selection alone cannot submit",
		);
		inputValue(titleField(), "夏の動画");
		selectValue(sourceField(), source.id);
		await configure();
		await until(
			() =>
				chooserEnabled(candidate(srt)) &&
				chooserEnabled(candidate(alternateSubtitle)),
			"Opening setup should offer both readable subtitles with the video's filename stem",
		);
		check(
			listings.at(-1)?.get("path") === "/参考视频" &&
				listings.at(-1)?.getAll("extensions").join(",") === "ass,srt" &&
				!chooserEnabled(candidate("/参考视频/其他.srt")) &&
				!configReady() &&
				!importReady() &&
				!visible(button("更换视频文件")),
			"Candidate lookup must be restricted to subtitle siblings and require an explicit choice",
		);
		for (const path of [srt, alternateSubtitle]) {
			const action = button(candidate(path));
			check(
				action && visible(action) && action.tabIndex >= 0,
				"Candidates must be keyboard reachable",
			);
			check(
				action.getBoundingClientRect().right <= innerWidth + 1,
				"Candidate controls must fit the viewport",
			);
		}
		click(candidate(srt));
		await until(
			() => configReady() && shows("主字幕 · 已跳过 1 条无效字幕"),
			"An explicitly selected candidate must display its parsed warning and preview",
		);
		click("取消");
		await until(
			() =>
				!configOpen() &&
				!importReady() &&
				document.activeElement === button("配置字幕"),
			"Canceling a fresh draft must restore focus and keep the import gated",
		);
		check(importCount() === 0, "Subtitle editing cannot import independently");
		await configure();
		await until(
			() => chooserEnabled(candidate(srt)),
			"The unconfirmed draft must not persist",
		);
		click(candidate(srt));
		await confirmConfig();
		check(
			importCount() === 0 && document.activeElement === button("配置字幕"),
			"Using the config only updates the main form and returns focus",
		);
		await configure();
		await upload(bilingualLines);
		await until(
			() =>
				previews.some(
					({ primary }) =>
						subtitleFileName(primary) === filename(bilingualLines),
				),
			"A fresh upload must preview inside the existing configuration",
		);
		check(browserKey, "The browser harness must support Escape");
		await browserKey("Escape");
		await until(
			() => !configOpen() && importReady(),
			"Escape must discard modifications without closing the import",
		);
		await configure();
		check(
			button(`移除 ${filename(srt)}`) &&
				!button(`移除 ${filename(bilingualLines)}`),
			"Abandoning edits must retain the previously confirmed subtitle",
		);
		click("取消");
		await until(
			() => !configOpen(),
			"Exiting the editor should return to video import",
		);

		const systemCancelled = await nextPick("更换视频文件", videos);
		check(
			systemCancelled.input.initial_path === mkv,
			"Replacement should open at the selected video",
		);
		picker.complete(systemCancelled, null);
		await until(
			() => importReady(),
			"Canceling video replacement must preserve the confirmed config",
		);
		await selectVideo(missingListingMedia, true);
		check(
			titleField().value === "夏の動画" && !importReady(),
			"A different video must clear subtitle confirmation while preserving the manual title",
		);
		await configure();
		await until(
			() => listings.at(-1)?.get("path") === "/读取失败",
			"Configuration should try the directory for the new video",
		);
		check(
			!configReady() && subtitleInput()?.multiple,
			"An unavailable directory must leave ordinary subtitle upload usable",
		);
		await upload(srt);
		await confirmConfig();

		click("导入");
		await until(
			() =>
				!importOpen() &&
				shows("已导入《夏の動画》") &&
				document.activeElement === container.querySelector(".video-card-link"),
			"A successful import closes the dialog, reports the new title, and focuses the card",
		);
		const watch = container.querySelector<HTMLAnchorElement>(
			'.video-import-feedback a[href="/materials/video-local"]',
		);
		check(
			watch?.textContent === "开始观看",
			"The notice must offer a direct watch link",
		);
		const submitted = imports.at(-1);
		check(
			submitted?.media_path === missingListingMedia &&
				"filename" in submitted.primary &&
				submitted.primary.filename === filename(srt) &&
				submitted.primary.data_base64.length > 0 &&
				!submitted.secondary,
			"The submission must contain the selected video and confirmed subtitle bytes",
		);

		const detailLink = container.querySelector<HTMLAnchorElement>(
			'a[href="/materials/video-local/details"]',
		);
		check(detailLink, "The test harness must link to video details");
		detailLink.click();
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
			() => chooserEnabled("选择视频文件"),
			"Returning to the library must show a separate fresh form",
		);
		check(
			bindingCount() === 4 && !shows(mp4) && !configOpen(),
			"A result after navigation must neither bind nor populate the new form",
		);

		await selectVideo(mp4);
		selectValue(sourceField(), source.id);
		await configure();
		await upload(badPath, chosenSecondary);
		await until(
			() => visible(labeledSelect(`${filename(chosenSecondary)} 用途`)),
			"Two uploaded subtitles must offer explicit file roles",
		);
		function assign(primary: string, secondary: string) {
			const mainRole = labeledSelect(`${filename(primary)} 用途`);
			const refRole = labeledSelect(`${filename(secondary)} 用途`);
			check(mainRole && refRole, "Missing uploaded file role controls");
			selectValue(mainRole, "primary");
			selectValue(refRole, "secondary");
		}
		check(
			!subtitleInput() &&
				!configReady() &&
				labeledSelect(`${filename(chosenSecondary)} 用途`)?.value === "",
			"Two new files must wait for a role choice",
		);
		assign(chosenSecondary, badPath);
		await until(
			() => shows("找不到此字幕。") && !configReady(),
			"An invalid subtitle must show its server error and block confirmation",
		);
		await removeFile(badPath);
		await upload(secondaryPath);
		await until(
			() => visible(labeledSelect(`${filename(secondaryPath)} 用途`)),
			"Replacing the selected files should update the role controls",
		);
		assign(chosenSecondary, secondaryPath);
		const encodingConfirmation = () =>
			container.querySelector(".video-encoding-confirmation");
		await until(
			() => visible(encodingConfirmation()) && !configReady(),
			"Detected CP932 must request explicit confirmation for the uploaded file",
		);
		const encoding = encodingConfirmation()?.querySelector("select");
		check(encoding && visible(encoding), "Missing CP932 encoding action");
		selectValue(encoding, "cp932");
		await until(
			() =>
				previews.at(-1)?.secondary?.encoding === "cp932" &&
				!visible(encodingConfirmation()) &&
				configReady(),
			"Explicitly choosing CP932 must resolve the gate",
		);
		await confirmConfig();
		await configure();
		const removeReference = `移除 ${filename(secondaryPath)}`;
		click(removeReference);
		await until(
			() => Boolean(subtitleInput()),
			"Removing one file restores the add action",
		);
		const append = subtitleInput();
		check(append && !append.multiple, "Only one slot remains in this draft");
		populateFiles(append, [largeSecondary]);
		await until(
			() => visible(labeledSelect(`${filename(largeSecondary)} 用途`)),
			"Replacing a confirmed pair should stay within the configuration draft",
		);
		check(
			labeledSelect(`${filename(largeSecondary)} 用途`)?.value === "" &&
				!configReady(),
			"Appending must preserve the original and leave the added file unassigned",
		);
		assign(chosenSecondary, largeSecondary);
		await until(
			() => shows("字幕编译包超出存储预算") && !configReady(),
			"A blocked setup must expose the server storage warning",
		);
		await browserKey("Escape");
		await until(
			() => importOpen() && !configOpen() && importReady(),
			"Escape must preserve the confirmed pair and leave the main import open",
		);
		click("导入");
		await until(
			() => !importOpen() && importCount() === 2,
			"The preserved two-file configuration must import",
		);
		const pair = imports.at(-1);
		check(
			pair?.media_path === mp4 &&
				subtitleFileName(pair.primary) === filename(chosenSecondary) &&
				subtitleFileName(pair.secondary) === filename(secondaryPath) &&
				pair.secondary?.encoding === "cp932",
			"The upload must preserve the confirmed role order and the chosen encoding",
		);

		async function reopen(path: string, sourceId: string) {
			click("打开视频导入");
			await selectVideo(path);
			selectValue(sourceField(), sourceId);
			await configure();
		}
		async function chooseAss(path: string) {
			await upload(path);
			await until(
				() => visible(styleRole("JP")) && visible(styleRole("CN")),
				"Conflicting ASS styles must open their role controls",
			);
			const jp = styleRole("JP");
			const cn = styleRole("CN");
			check(
				jp && cn && !visible(styleRole("Default")),
				"Only populated styles need role decisions",
			);
			return { jp, cn };
		}

		await reopen(mp4, source.id);
		const firstRoles = await chooseAss(bilingualAss);
		check(
			shows("ASS · 3 种样式"),
			"The file row must summarize the parsed ASS styles",
		);
		check(!configReady(), "Ambiguous ASS styles must block confirmation");
		selectValue(firstRoles.cn, "secondary");
		selectValue(firstRoles.jp, "ignore");
		await until(
			() => shows("主字幕没有可用条目") && !configReady(),
			"The error for an empty learning track must leave the role controls available",
		);
		selectValue(firstRoles.jp, "primary");
		await confirmConfig();
		await configure();
		await removeFile(bilingualAss);
		const abandoned = await chooseAss(nextBilingualAss);
		check(
			abandoned.cn.value !== "secondary" && !configReady(),
			"Roles from an unimported configuration must not be remembered for another subtitle file",
		);
		await browserKey("Escape");
		await until(
			() => !configOpen() && importReady(),
			"Abandoning the next episode must keep the first confirmed config",
		);
		click("导入");
		await until(() => !importOpen(), "A confirmed ASS import should succeed");
		check(
			imports.at(-1)?.selection?.style_roles?.JP === "primary" &&
				imports.at(-1)?.selection?.style_roles?.CN === "secondary",
			"The confirmed ASS assignments must be sent to the server",
		);

		await reopen(mp4, otherSource.id);
		const unrelated = await chooseAss(nextBilingualAss);
		check(
			unrelated.cn.value !== "secondary" && !configReady(),
			"Role memory must be scoped to its own source",
		);
		await browserKey("Escape");
		await until(
			() => !configOpen(),
			"Abandoning this source's config should return to import",
		);
		selectValue(sourceField(), source.id);
		await configure();
		await chooseAss(nextBilingualAss);
		await until(
			() => styleRole("CN")?.value === "secondary" && configReady(),
			"A successful prior import should prefill the source's next episode",
		);
		check(importCount() === 3, "Prefilling roles must not submit a video");
		await removeFile(nextBilingualAss);
		const changed = await chooseAss(extraStyleAss);
		await until(
			() => visible(styleRole("Signs")) && !configReady(),
			"A newly encountered nonempty style needs review",
		);
		check(
			changed.cn.value === "secondary",
			"Familiar styles must keep their saved roles",
		);
		const signs = styleRole("Signs");
		check(signs, "Missing new style role chooser");
		selectValue(signs, "ignore");
		await until(
			configReady,
			"Resolving the new style should allow configuration confirmation",
		);
		await removeFile(extraStyleAss);
		await upload(bilingualLines);
		const lineSplitSelect = () =>
			container.querySelector<HTMLSelectElement>(
				'select:has(option[value="first_primary_second_secondary"])',
			);
		await until(
			() => visible(lineSplitSelect()) && !configReady(),
			"A probable bilingual line pair requires explicit split selection",
		);
		const split = lineSplitSelect();
		check(split, "Missing bilingual line assignment");
		selectValue(split, "first_primary_second_secondary");
		await until(
			() =>
				previews.at(-1)?.selection?.line_split ===
					"first_primary_second_secondary" && configReady(),
			"Choosing line roles must update preview and enable configuration confirmation",
		);
		click("取消");
		await until(
			() => !configOpen() && !importReady(),
			"Unused drafts must leave the main import unconfirmed",
		);
		click("取消");
		await until(
			() => !importOpen(),
			"Canceling the main form must dismiss the import",
		);

		await reopen(mp4, source.id);
		const reused = await chooseAss(nextBilingualAss);
		selectValue(reused.jp, "secondary");
		selectValue(reused.cn, "primary");
		await confirmConfig();
		reuseNext = true;
		click("导入");
		await until(
			() => !importOpen() && shows("此字幕已导入该来源"),
			"A reused import should close with reuse feedback",
		);
		await reopen(mp4, source.id);
		const afterReuse = await chooseAss(nextBilingualAss);
		await until(
			() => afterReuse.cn.value === "secondary" && configReady(),
			"A reused import must not replace the earlier confirmed source preference",
		);
		const preview = container.querySelector(".video-preview");
		const progress = () => preview?.querySelector("nav span")?.textContent;
		await until(
			() => progress() === "1 / 2",
			"Preview must show its navigable sample count",
		);
		check(
			button("上一组字幕")?.disabled,
			"Previous is unavailable at the first sample",
		);
		click("下一组字幕");
		await until(
			() =>
				progress() === "2 / 2" &&
				preview?.querySelector("p[lang=ja]")?.textContent === "また明日。" &&
				preview?.querySelector(".video-sample-reference")?.textContent ===
					"明天见。",
			"Paging must update both lines for the same interval",
		);
		check(
			button("下一组字幕")?.disabled,
			"Next is unavailable at the last sample",
		);
		click("上一组字幕");
		await until(
			() => progress() === "1 / 2",
			"Previous restores the first sample",
		);
		const disclosures =
			container.querySelectorAll<HTMLDetailsElement>(".video-disclosure");
		check(
			disclosures.length === 2,
			"Both ignored styles and advanced settings must be available",
		);
		for (const disclosure of disclosures) {
			const summary = disclosure.querySelector("summary");
			check(summary && !disclosure.open, "The disclosure must start collapsed");
			summary.focus();
			await browserKey("Enter");
			await until(
				() => disclosure.open,
				"Native keyboard activation must expand the disclosure",
			);
			if (disclosure.classList.contains("video-advanced")) {
				const fields = disclosure.querySelectorAll<HTMLSelectElement>(
					".video-setting-row select",
				);
				check(
					fields.length === 2 &&
						fields[0]?.selectedOptions[0]?.text === "不拆分" &&
						fields[1]?.selectedOptions[0]?.text === "自动 · UTF-8",
					"Advanced fields must show the current split mode and detected encoding",
				);
				const context = document.createElement("canvas").getContext("2d");
				check(context, "Option width measurement requires a canvas context");
				for (const field of fields) {
					const css = getComputedStyle(field);
					context.font = `${css.fontSize} ${css.fontFamily}`;
					const textWidth =
						field.clientWidth -
						parseFloat(css.paddingLeft) -
						parseFloat(css.paddingRight);
					check(
						Array.from(field.options).every(
							(option) => context.measureText(option.text).width <= textWidth,
						),
						"Every option must fit beside the arrow when selected",
					);
					const textHeight =
						field.clientHeight -
						parseFloat(css.paddingTop) -
						parseFloat(css.paddingBottom);
					check(
						textHeight >= parseFloat(css.lineHeight),
						"The full option line must fit vertically inside the closed select",
					);
				}
			}
			await browserKey("Enter");
			await until(
				() => !disclosure.open,
				"Native keyboard activation must collapse the disclosure",
			);
		}
		if (new URLSearchParams(location.search).has("capture")) {
			container
				.querySelector<HTMLDetailsElement>(".video-advanced")
				?.querySelector("summary")
				?.click();
		}
		return `video native picker ${innerWidth}px: video-first import, independent subtitle draft, single and double uploads, same-name candidates, title and binding protections, style and line confirmation, source memory and historical binding`;
	} finally {
		bindingGate.release();
		if (!new URLSearchParams(location.search).has("capture")) dispose();
		if (previousDirectory === null) localStorage.removeItem(recentDirectory);
		else localStorage.setItem(recentDirectory, previousDirectory);
	}
}
