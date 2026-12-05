import type { components } from "../src/api/schema";
import { sha256 } from "../src/translation/state";
import {
	type ankiRouteFixture,
	readBrowserBlob,
	type sliceFixture,
} from "./anki-route-fixture";
import { type BrowserHarness, readGate } from "./harness";
import { settings } from "./workbench";

type Schema = components["schemas"];
function node<T extends HTMLElement = HTMLElement>(
	selector: string,
	root: ParentNode = document,
): T {
	const found = root.querySelector<T>(selector);
	if (!found) throw Error(`Missing ${selector}`);
	return found;
}
function button(label: string, root: ParentNode = document) {
	const found = [...root.querySelectorAll("button")].find(
		(item) =>
			(item.getAttribute("aria-label") ?? item.textContent?.trim()) === label &&
			item.checkVisibility(),
	);
	if (!found) throw Error(`Missing button: ${label}`);
	return found;
}
export async function selectSubtitle(
	h: BrowserHarness,
	cue: Element,
	start = 0,
	end = cue.textContent.length,
) {
	cue.scrollIntoView({ block: "nearest", behavior: "instant" });
	const text = cue.firstChild;
	if (!text) throw Error("Missing subtitle glyphs");
	const range = new Range();
	range.setStart(text, start);
	range.setEnd(text, end);
	const selection = document.getSelection();
	selection?.removeAllRanges();
	selection?.addRange(range);
	await h.until(
		() => !!document.querySelector(".video-selection-toolbar"),
		"Subtitle selection toolbar",
	);
}
export async function videoAnki(
	h: BrowserHarness,
	scene: string,
	primary: Schema["PrimaryPlayerCue"][],
	base: (request: Request) => Promise<Response>,
	anki: ReturnType<typeof ankiRouteFixture>,
	slices: ReturnType<typeof sliceFixture>,
	enableTools: () => void,
	mount: () => Promise<() => void>,
) {
	const check: BrowserHarness["check"] = h.check;
	const { until } = h;
	const lookup = scene.startsWith("lookup-");
	const full = scene === "native" || scene === "fallback";
	const layout = full || scene === "layout" || scene === "references";
	if (scene === "fallback")
		Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
			configurable: true,
			value: undefined,
		});
	const { browserPointer, browserKey } = window as Window & {
		browserPointer?: (events: object[]) => Promise<void>;
		browserKey?: (key: string) => Promise<void>;
	};
	check(browserPointer && browserKey, "Trusted browser input available");
	const pointClick = (x: number, y: number) =>
		browserPointer([
			{ type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 },
			{
				type: "mouseReleased",
				x,
				y,
				button: "left",
				buttons: 0,
				clickCount: 1,
			},
		]);
	const hit = async (control: HTMLElement) => {
		let previous: DOMRect | undefined;
		await until(
			() => {
				const current = control.getBoundingClientRect();
				const stationary =
					previous &&
					current.x === previous.x &&
					current.y === previous.y &&
					current.width === previous.width &&
					current.height === previous.height;
				previous = current;
				return (
					!!stationary &&
					control.contains(
						document.elementFromPoint(
							current.left + current.width / 2,
							current.top + current.height / 2,
						),
					)
				);
			},
			`Stationary, visible target: ${control.getAttribute("aria-label") ?? control.textContent}`,
		);
		const rect = control.getBoundingClientRect();
		const x = rect.left + rect.width / 2,
			y = rect.top + rect.height / 2;
		check(
			control.contains(document.elementFromPoint(x, y)),
			`Obscured ${control.textContent}: ${document.elementFromPoint(x, y)?.outerHTML.slice(0, 140)}`,
		);
		await pointClick(x, y);
	};
	const cue = primary[1];
	check(cue, "Second cue");
	if (lookup) {
		for (const item of primary.slice(0, 2))
			Object.assign(item, {
				text: "日本語と日本語",
				text_sha256: await sha256("日本語と日本語"),
				start_ms: 1500,
				end_ms: 2800,
			});
	}
	const gate = readGate();
	let pendingPatch = false,
		rebindings = 0,
		blockedFrame = false,
		lateReturned = false;
	let committed: Schema["VideoPlayerBinding"] | undefined;
	const failure = (code: string, status: number) =>
		Response.json({ code, detail: code }, { status });
	slices.control.before = async ({ kind }) => {
		if (scene === "selection" && kind === "clip") await gate.promise;
		if (scene === "late" && kind === "frame" && blockedFrame) {
			await gate.promise;
			lateReturned = true;
		}
		if (
			(scene === "partial" || (scene === "rebind" && !rebindings)) &&
			kind === "frame"
		)
			return failure("binding_revision_conflict", 409);
		if (scene === "missing") return failure("video_file_missing", 404);
	};
	h.mock(async (request) => {
		const path = new URL(request.url).pathname;
		if (path === "/api/settings") return Response.json(settings);
		if (path === "/api/local-fs/pick" && scene === "rebind")
			return Response.json({
				status: "selected",
				path: "/movies/replacement.mp4",
			});
		if (path === "/api/videos/video-1/binding" && request.method === "PUT")
			rebindings++;
		if (path.endsWith("/binding/preferences") && scene === "preferences") {
			if ((await request.clone().json()).preferred_audio_stream === 2) {
				pendingPatch = true;
				await gate.promise;
			}
			const response = await base(request);
			committed = await response.clone().json();
			return response;
		}
		if (lookup && path === "/api/dictionary/lookup") {
			const body: Schema["DictionaryLookupRequest"] = await request
				.clone()
				.json();
			const response: Schema["DictionaryLookupResponse"] = await (
				await base(request)
			).json();
			const start = body.text.lastIndexOf("日本語");
			check(
				start >= 0 &&
					(scene !== "lookup-pointer" || (body.position ?? -1) >= start),
				"Lookup targets the second occurrence",
			);
			for (const item of [...(response.analyses ?? []), ...response.matches])
				Object.assign(item, { start, end: start + 3 });
			return Response.json(response);
		}
		if (scene === "missing" && path.endsWith("/playback-plan"))
			return Response.json({
				status: "subtitle_only",
				reason: "file_missing",
				file_exists: false,
				message: "原视频文件不存在",
				binding_revision: 1,
				audio_streams: [],
				selected_audio_stream: null,
			});
		return base(request);
	});
	const dispose = await mount();
	const send = () =>
		node<HTMLButtonElement>(".anki-composer-foot .anki-btn-primary");
	const draft = () => node<HTMLInputElement>("#anki-f-selection");
	const media = (kind: string) =>
		node(`.anki-media-drop:has(input[accept*='.${kind}'])`);
	const names = () =>
		[...document.querySelectorAll(".anki-media-filename")].map(
			(item) => item.textContent,
		);
	const ready = () =>
		until(
			() => names().length === 2 && !send().disabled,
			"Default MP3 and JPEG are ready",
		);
	const sent = async () => {
		await until(() => !send().disabled, "Send is enabled");
		send().click();
		await until(() => anki.exports.length === 1, "One export from user action");
		const payload = anki.exports[0];
		check(payload, "Captured Anki export payload");
		return payload;
	};
	try {
		const surface =
			scene === "unbound"
				? ".video-subtitle-document"
				: lookup || scene === "preferences" || scene === "missing"
					? ".video-sidebar-list"
					: ".video-subtitle-overlay";
		const selector = `${surface} [data-video-cue-text="cue-2"]`;
		await until(
			() => !!document.querySelector(selector),
			"Loaded material subtitle",
		);
		if (layout)
			check(
				document.documentElement.dataset.theme ===
					(new URLSearchParams(location.search).get("theme") ?? "light"),
				"Expected application theme before opening the card",
			);
		if (full) {
			await hit(button("全屏 (F)"));
			await until(
				() => !!document.querySelector(".video-stage-column[data-fullscreen]"),
				"Fullscreen active",
			);
			check(
				!!document.fullscreenElement === (scene === "native"),
				"Expected fullscreen mechanism",
			);
		}
		if (scene === "preferences") {
			button("字幕设置").click();
			await until(
				() => !!document.querySelector(".video-offset-steps"),
				"Offset controls",
			);
			button("+500").click();
			button("字幕设置").click();
			button("更多播放选项").click();
			await until(
				() => !!document.querySelector(".video-more-menu"),
				"Audio tracks",
			);
			button("コメンタリー · aac · 2ch").click();
			await until(() => pendingPatch, "Audio preference not yet committed");
		}
		const target = node(selector);
		if (lookup) {
			button("即时查词").click();
			await until(
				() => !!document.querySelector(".dict-modes"),
				"Dictionary ready",
			);
			button("点击查词").click();
			button("关闭查词设置").click();
			await until(
				() => !document.querySelector(".dict-config"),
				"Return to subtitles",
			);
		}
		if (scene === "lookup-pointer") {
			target.scrollIntoView({ block: "nearest" });
			const text = target.firstChild;
			check(text, "Rendered lookup cue text");
			const range = new Range();
			range.setStart(text, 4);
			range.setEnd(text, 5);
			const rect = range.getBoundingClientRect();
			await pointClick(rect.left + 1, rect.top + rect.height / 2);
		} else {
			await selectSubtitle(h, target, lookup ? 4 : 0, lookup ? 7 : 3);
			button(
				lookup ? "查选中文字" : "制卡（发送到 Anki）",
				node(".video-selection-toolbar"),
			).click();
		}
		if (lookup) {
			await until(
				() => !!document.querySelector(".dict-card .dict-definitions"),
				"Root dictionary result",
			);
			button("制卡", node(".dict-card")).click();
		}
		await until(
			() => !!document.querySelector("#anki-f-selection"),
			"Composer on material route",
		);
		const frozen = slices.references;
		await until(
			() => frozen.length > 0,
			"Read references for the frozen selection",
		);
		const ref = frozen[0]?.ranges[0];
		check(
			ref?.cue_id === cue.cue_id &&
				ref.text_sha256 === cue.text_sha256 &&
				ref.start === (lookup ? 4 : 0) &&
				ref.end === (lookup ? 7 : 3) &&
				ref.exact === "日本語",
			"Exact cue, hash, and occurrence offsets are preserved",
		);
		check(
			draft().value === "日本語" &&
				node(".anki-sentence-focus-text").textContent === "日本語",
			"Visible headword and sentence focus",
		);
		h.inputValue(node<HTMLTextAreaElement>("#anki-f-meaning"), "日语");
		if (scene === "preferences") {
			check(
				!slices.calls.length && send().disabled,
				"No slicing/export while preference flush is pending",
			);
			gate.release();
			await ready();
			const audio = slices.calls.find((call) => call.kind === "audio")?.body;
			check(
				committed?.preferred_audio_stream === 2 &&
					audio &&
					slices.calls.every(
						(call) =>
							call.body.expected_binding_revision ===
							committed?.binding_revision,
					) &&
					audio.start_ms === 2000 &&
					audio.end_ms === 3300 &&
					(audio.audio_stream_index ?? committed.preferred_audio_stream) ===
						2 &&
					slices.calls.find((call) => call.kind === "frame")?.body
						.timestamp_ms === 2650,
				`Both clips use committed offset, track and revision: ${JSON.stringify(slices.calls)}`,
			);
		} else if (
			scene === "unbound" ||
			scene === "missing" ||
			scene === "tools"
		) {
			const issue =
				scene === "unbound"
					? "纯字幕模式"
					: scene === "missing"
						? "重新关联或刷新核验"
						: "媒体工具或编码器不可用";
			await until(
				() => media("mp3").textContent.includes(issue),
				`Recovery: ${issue}`,
			);
			if (scene === "tools") {
				h.inputValue(draft(), "保留工具设置草稿");
				node<HTMLAnchorElement>(
					'a[href*="section=media-tools"]',
					media("mp3"),
				).click();
				await until(
					() => !!document.querySelector("#settings-reading-return"),
					"Open tool settings",
				);
				enableTools();
				node("#settings-reading-return").click();
				await until(
					() =>
						draft().checkVisibility() &&
						[...media("mp3").querySelectorAll("button")].some(
							(item) => item.textContent === "重新截取" && !item.disabled,
						),
					"Returned with available tool",
				);
				button("重新截取", media("mp3")).click();
				await until(
					() => names().some((name) => name.endsWith(".mp3")),
					"Recovered audio",
				);
				check(draft().value === "保留工具设置草稿", "Retained draft");
			} else {
				check(button("关联视频", media("mp3")), "Recovery action");
				const payload = await sent();
				check(
					!names().length &&
						payload.fields
							.filter((field) => field.type !== "text")
							.every((field) => field.value === null) &&
						payload.fields.find((field) => field.id === "selection")?.value ===
							"日本語" &&
						(scene !== "unbound" || !slices.calls.length),
					"Text-only export without attachments",
				);
			}
		} else if (scene === "partial" || scene === "rebind") {
			await until(
				() =>
					names().length === 1 &&
					media("jpg").textContent.includes("重新关联或刷新核验"),
				"409 preserves successful audio",
			);
			h.inputValue(draft(), "部分成功");
			if (scene === "partial") {
				const payload = await sent();
				check(
					payload.fields.find((field) => field.id === "selection")?.value ===
						"部分成功" &&
						!!payload.fields.find((field) => field.type === "audio")?.value &&
						!payload.fields.find((field) => field.type === "image")?.value,
					"Send text and good audio only",
				);
			} else {
				button("重新截取", media("jpg")).click();
				await until(
					() =>
						slices.calls.filter((call) => call.kind === "frame").length === 2 &&
						!send().disabled,
					"Retry still conflicting",
				);
				button("关联视频", media("jpg")).click();
				await until(() => rebindings === 1, "Replace local binding via picker");
				button("刷新核验", media("jpg")).click();
				await until(
					() => media("jpg").textContent.includes("确认更换绑定并重切"),
					"Explicit binding change",
				);
				node(".anki-target-summary").click();
				await until(
					() => !!document.querySelector("#anki-composer-config"),
					"Open target options",
				);
				const config = node<HTMLSelectElement>("#anki-composer-config");
				const original = config.value;
				for (const value of ["personal-export.sentence", original]) {
					config.value = value;
					config.dispatchEvent(new Event("change", { bubbles: true }));
					await new Promise(requestAnimationFrame);
					await until(
						() =>
							config.value === value &&
							media("jpg").textContent.includes("确认更换绑定并重切"),
						"Configuration rechecks current binding",
					);
				}
				button("确认更换绑定并重切", media("jpg")).click();
				await ready();
				check(
					slices.calls
						.slice(-2)
						.every((call) => call.body.expected_binding_revision === 2) &&
						draft().value === "部分成功",
					"A→B→A never reverts binding or draft",
				);
			}
		} else {
			await ready();
			check(
				slices.calls
					.map((call) => call.kind)
					.sort()
					.join() === "audio,frame",
				"Only audio and frame automatically requested",
			);
			if (scene === "selection") {
				button("生成短视频", media("mp4")).click();
				await until(
					() =>
						slices.calls.some((call) => call.kind === "clip") &&
						send().disabled,
					"Clip generating",
				);
				send().click();
				check(!anki.exports.length, "No export while clip pending");
				gate.release();
				await until(
					() =>
						(media("mp4").querySelector("video")?.videoWidth ?? 0) > 0 &&
						!send().disabled,
					"Attachment video decoded metadata",
				);
				h.inputValue(draft(), "发送快照");
				const visible = names(),
					word = draft().value,
					meaning = node<HTMLTextAreaElement>("#anki-f-meaning").value,
					sentence = node(".anki-quote-inline").textContent,
					source = node(".anki-summary-inline").textContent;
				const previews = [
					...node(".anki-composer").querySelectorAll<
						HTMLMediaElement | HTMLImageElement
					>(".anki-media-drop :is(audio,img,video)[src]"),
				];
				const previewBytes = await Promise.all(
					previews.map(
						async (preview) =>
							new Uint8Array(
								await (await readBrowserBlob(preview.src)).arrayBuffer(),
							),
					),
				);
				const payload = await sent();
				const field = (id: string) =>
					payload.fields.find((item) => item.id === id);
				const attachments = payload.fields.filter(
					(item) => item.type !== "text",
				);
				check(
					payload.deck === "日语" &&
						field("selection")?.value === word &&
						field("meaning")?.value === meaning &&
						field("sentence")?.value === sentence &&
						field("source")?.value === source &&
						attachments.length === 3 &&
						attachments.every((item, index) => {
							if (
								!item.value ||
								typeof item.value !== "object" ||
								item.value.name !== visible[index]
							)
								return false;
							const bytes = previewBytes[index];
							const sent = atob(item.value.data_base64);
							return (
								bytes &&
								bytes.length > 0 &&
								bytes.length === sent.length &&
								bytes.every(
									(byte, position) => byte === sent.charCodeAt(position),
								)
							);
						}),
					"Posted target, text, source and three media match card",
				);
			} else if (scene === "late") {
				blockedFrame = true;
				button("重新截取", media("jpg")).click();
				await until(
					() => send().disabled && slices.calls.length === 3,
					"Replacement outstanding",
				);
				button("移除", media("jpg")).click();
				gate.release();
				await until(
					() => lateReturned && !send().disabled,
					"Late response after removal",
				);
				await new Promise((resolve) => setTimeout(resolve, 0));
				await new Promise(requestAnimationFrame);
				await new Promise((resolve) => setTimeout(resolve, 0));
				await new Promise(requestAnimationFrame);
				check(
					!names().some((name) => name.endsWith(".jpg")) &&
						!media("jpg").querySelector("img"),
					"Late frame did not repopulate removed field",
				);
				const payload = await sent();
				check(
					!payload.fields.find((field) => field.type === "image")?.value &&
						!!payload.fields.find((field) => field.type === "audio")?.value,
					"Late frame did not return to export",
				);
			} else if (scene === "unknown") {
				Object.assign(anki.result, {
					status: "unknown",
					note_id: null,
					stage: "note",
					uploaded_media: names(),
					media_may_remain: true,
				});
				await sent();
				await until(
					() =>
						node(".anki-composer").textContent.includes("结果未确认") &&
						node(".anki-composer").textContent.includes(
							"部分媒体文件可能已上传",
						),
					"Unknown note write after upload",
				);
				button("预览").click();
				await browserKey("Escape");
				await new Promise(requestAnimationFrame);
				check(
					anki.exports.length === 1 && names().length === 2,
					"Preview or dismiss never retries unknown send",
				);
			} else if (layout) {
				const card = node(".anki-composer");
				await hit(button("展开参考资料", card));
				await until(
					() => !!card.querySelector(".anki-ref-tabs"),
					"Reference panel",
				);
				await hit(button("翻译", node(".anki-ref-tabs", card)));
				await until(
					() => card.textContent.includes("副字幕"),
					"Secondary reference readable",
				);
				if (full)
					check(
						!!card.closest(".video-stage-column[data-fullscreen]") &&
							getComputedStyle(card).colorScheme === "dark",
						"Light application uses dark fullscreen study portal",
					);
				if (innerWidth <= 780) {
					check(
						node(".anki-composer-form-pane").inert,
						"Single pane: draft inert while in references",
					);
					if (scene === "references") {
						const pane = node(".anki-ref-pane");
						const back = button("← 返回草稿", pane);
						back.focus();
						check(
							document.activeElement === back &&
								pane.scrollWidth <= pane.clientWidth + 1 &&
								document.documentElement.scrollWidth <= innerWidth + 1,
							"Compact reference panel fits and exposes a focusable way back",
						);
						return `Video Anki reference pane · ${innerWidth}×${innerHeight}`;
					}
					await hit(button("← 返回草稿"));
				} else
					check(card.dataset.dualPane, "Wide composer keeps references open");
				const scroll = node(".anki-composer-scroll");
				scroll.scrollTop = scroll.scrollHeight;
				await new Promise(requestAnimationFrame);
				check(
					scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 1,
					"Draft is scrolled to the bottom",
				);
				button("预览", card).focus();
				await browserKey("Tab");
				check(
					document.activeElement === send(),
					"Tab reaches send after preview",
				);
				const rect = card.getBoundingClientRect();
				check(
					rect.left >= 0 &&
						rect.right <= innerWidth + 1 &&
						rect.top >= 0 &&
						rect.bottom <= innerHeight + 1 &&
						scroll.scrollWidth <= scroll.clientWidth + 1 &&
						document.documentElement.scrollWidth <= innerWidth + 1,
					"Card and fields fit viewport",
				);
				anki.result.status = "duplicate";
				await hit(send());
				await until(
					() =>
						anki.exports.length === 1 &&
						!!card.querySelector('.anki-banner[role="alert"]'),
					"Trusted click reaches send and displays the response",
				);
				scroll.scrollTop = scroll.scrollHeight;
				await new Promise(requestAnimationFrame);
			} else if (lookup) {
				const payload = await sent();
				const sentence = payload.fields.find(
					(field) => field.id === "sentence",
				);
				check(
					sentence?.sentence_focus?.start === 4 &&
						sentence.sentence_focus.end === 7 &&
						sentence.value === cue.text &&
						!sentence.sentence_ruby?.length,
					"Word card exports exact second word without ruby",
				);
			}
		}
		return `Video Anki ${scene} · ${innerWidth}×${innerHeight}`;
	} finally {
		gate.release();
		if (!(layout && new URLSearchParams(location.search).has("capture")))
			dispose();
	}
}
