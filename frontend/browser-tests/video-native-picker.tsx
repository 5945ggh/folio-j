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
const secondaryPath = "/本机字幕/中文.srt";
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
						? [fileEntry(srt), fileEntry("/参考视频/其他.srt")]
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
			if (
				input.secondary &&
				"path" in input.secondary &&
				input.secondary.path === badPath
			) {
				return Response.json({ detail: "找不到此字幕。" }, { status: 422 });
			}
			return Response.json({
				can_import: true,
				duration_ms: 1234,
				primary_count: 1,
				primary_cues: [
					{ cue_id: "p1", start_ms: 0, end_ms: 1234, text: "日本語の字幕" },
				],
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
				secondary_cues: [],
				secondary_file: input.secondary ? subtitleFile : null,
				warnings: [],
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
	function ImportHarness() {
		const [open, setOpen] = useState(true);
		return (
			<>
				<button type="button" onClick={() => setOpen(true)}>
					打开视频导入
				</button>
				{open && (
					<ImportDialog
						type="video"
						sourceId={source.id}
						close={() => setOpen(false)}
					/>
				)}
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
		const primaryPick = await nextPick("选择本机主字幕", subtitles);
		const title = [...container.querySelectorAll("label")].find(
			(element) => element.textContent?.trim() === "视频标题",
		);
		check(title, "Import must offer a title field");
		inputValue(input(title), "自定义标题");
		picker.complete(primaryPick, ass);
		await until(
			() => shows("日本語の字幕") && !!button(`使用同名视频 · ${stem}.mp4`),
			"The selected path must preview and find same-name video",
		);
		check(
			input(title).value === "自定义标题" && !shows(mp4),
			"Primary selection must preserve the newer title and must not apply a candidate automatically",
		);
		check(
			listings.at(-1)?.getAll("extensions").join(",") === videos &&
				!button(`使用同名视频 · ${stem}.mkv`),
			"Video pairing must filter extensions and omit unreadable matches",
		);
		click(`使用同名视频 · ${stem}.mp4`);
		await until(
			() => shows(mp4),
			"Confirming the candidate must set the associated video",
		);
		const style = container.querySelector<HTMLSelectElement>(
			'select[aria-label="JP 分轨"]',
		);
		check(style, "The existing ASS Style controls must be available");
		style.value = "ignore";
		style.dispatchEvent(new Event("change", { bubbles: true }));
		await until(
			() => previews.at(-1)?.selection?.style_roles?.JP === "ignore",
			"Changing ASS roles must update preview",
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
			shows(ass) &&
				input(title).value === "自定义标题" &&
				style.value === "ignore" &&
				!container.querySelector('[role="alert"]'),
			"A system cancel must preserve the existing subtitle, title, and track settings",
		);
		const superseded = await nextPick("选择本机副字幕", subtitles);
		const upload = input(section("副字幕"), 'input[type="file"]');
		const transfer = new DataTransfer();
		transfer.items.add(
			new File(["1\n00:00:00,000 --> 00:00:01,000\n字幕\n"], "上传.srt"),
		);
		upload.files = transfer.files;
		upload.dispatchEvent(new Event("change", { bubbles: true }));
		await until(
			() =>
				superseded.signal.aborted &&
				previews.at(-1)?.secondary != null &&
				shows("上传.srt"),
			"Uploading a new subtitle must abort the older picker and use the existing upload preview",
		);
		check(
			previews.some(
				(preview) =>
					preview.secondary &&
					"filename" in preview.secondary &&
					preview.secondary.filename === "上传.srt",
			),
			"Subtitle uploads must still send uploaded bytes to preview",
		);
		picker.complete(superseded, secondaryPath);
		const unavailable = await nextPick("选择本机副字幕", subtitles);
		picker.unavailable(unavailable);
		await until(
			() => shows("可展开「粘贴路径」手动填写"),
			"Unavailable chooser must advertise the path fallback",
		);
		check(
			shows("上传.srt") && !shows(secondaryPath),
			"Late picker results and failure must preserve the uploaded subtitle",
		);
		const secondary = manualPath(section("副字幕"));
		inputValue(input(secondary), badPath);
		click("应用路径", secondary);
		await until(
			() => shows("找不到此字幕。"),
			"Pasted subtitles must pass through the existing preview validation",
		);
		inputValue(input(secondary), secondaryPath);
		click("应用路径", secondary);
		await until(
			() => shows(secondaryPath) && !shows("找不到此字幕。"),
			"A valid pasted subtitle must enter preview and clear the previous failure",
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
				shows(missingListingMedia) &&
				listings.at(-1)?.get("path") === "/读取失败",
			"A failed pairing lookup must leave the selected video in place",
		);
		check(!shows(mp4), "A late result must not overwrite the reopened form");
		const typedOver = await nextPick("更换视频文件", videos);
		const videoPath = manualPath(section("本机视频"));
		inputValue(input(videoPath), pastedMedia);
		await until(
			() => typedOver.signal.aborted && chooserEnabled("更换视频文件"),
			"Editing a manual path must abort the system picker before applying the path",
		);
		picker.complete(typedOver, mp4);
		check(
			shows(missingListingMedia),
			"Editing alone must not replace the video",
		);
		click("应用路径", videoPath);
		await until(
			() => shows(pastedMedia) && listings.at(-1)?.get("path") === "/手动路径",
			"Applying a pasted video must set the path and run the same pairing lookup",
		);
		check(
			!shows(mp4),
			"An older result must not overwrite the manually entered video path",
		);

		const replacement = await nextPick("更换视频文件", videos);
		picker.complete(replacement, mkv);
		await until(
			() => !!button("使用同名字幕 · 夏.srt"),
			"Selecting a video first must find its same-name primary subtitle",
		);
		check(
			listings.at(-1)?.getAll("extensions").join(",") === subtitles &&
				!container.querySelector('[aria-label="字幕预览"]'),
			"Reverse pairing must restrict extensions and require confirmation before preview",
		);
		click("使用同名字幕 · 夏.srt");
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
		return `video native picker ${innerWidth}px: upload and manual paths, two-way pairing, close and cancel isolation, binding replacement and unbind`;
	} finally {
		bindingGate.release();
		dispose();
		if (previousDirectory === null) localStorage.removeItem(recentDirectory);
		else localStorage.setItem(recentDirectory, previousDirectory);
	}
}
