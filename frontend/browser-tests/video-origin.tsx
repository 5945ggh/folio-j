import { useLocation, useNavigate } from "react-router";
import type { components } from "../src/api/schema";
import { returnState } from "../src/navigation";
import { sha256 } from "../src/translation/state";
import { VIDEO_LOCAL_PREFERENCES_KEY } from "../src/video/preferences";
import { type BrowserHarness, readGate } from "./harness";
import { defaultContextCopySettings } from "./reader-context-copy-fixture";
import { materialSegment } from "./segment-materials";
import { resolvedVideoOrigin } from "./video-origin-fixture";
import { settings } from "./workbench";

type Schema = components["schemas"];
const workspace = "/materials/video-1";
const segmentUrl =
	"/segments/saved?analysis=analysis&revision=old&thread=thread&chat=0";
const link = (segment: string) => `${workspace}?segment=${segment}`;
const nextPaint = () =>
	new Promise<void>((resolve) =>
		requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
	);

export async function videoOriginRegression(
	h: BrowserHarness,
	scene: string,
	respond: (request: Request) => Promise<Response>,
	baseCues: Schema["PrimaryPlayerCue"][],
) {
	const { App, appRoutes } = await import("../src/App");
	localStorage.setItem(
		VIDEO_LOCAL_PREFERENCES_KEY,
		JSON.stringify({ muted: true }),
	);
	const { container, until } = h;
	const check: BrowserHarness["check"] = h.check;
	const checkable = <T extends HTMLElement>(selector: string) => {
		const found = container.querySelector<T>(selector);
		if (!found) throw new Error(`Missing ${selector}`);
		return found;
	};
	const click = (selector: string) => checkable(selector).click();
	const pointerClick = async (selector: string) => {
		const control = checkable(selector);
		control.scrollIntoView({ block: "nearest" });
		const rect = control.getBoundingClientRect();
		const point = {
			x: rect.left + rect.width / 2,
			y: rect.top + rect.height / 2,
		};
		check(
			control.contains(document.elementFromPoint(point.x, point.y)),
			`Hit target ${selector}`,
		);
		const { browserPointer } = window as Window & {
			browserPointer?: (events: object[]) => Promise<void>;
		};
		check(
			typeof browserPointer === "function",
			"Browser pointer helper must be installed",
		);
		await browserPointer([
			{
				type: "mousePressed",
				...point,
				button: "left",
				buttons: 1,
				clickCount: 1,
			},
			{
				type: "mouseReleased",
				...point,
				button: "left",
				buttons: 0,
				clickCount: 1,
			},
		]);
	};
	const button = (label: string) => {
		const found = [...container.querySelectorAll("button")].find(
			(item) =>
				(item.getAttribute("aria-label") ?? item.textContent?.trim()) === label,
		);
		if (!found) throw new Error(`Missing ${label}`);
		found.click();
	};
	const data = await Promise.all(
		baseCues.map(async (cue, index) => {
			if (index < 16 || index > 18) return cue;
			const text =
				index === 16 ? "声𠮷声𠮷" : index === 17 ? "あ声" : "重なる別の字幕";
			return {
				...cue,
				text,
				text_sha256: await sha256(text),
				start_ms: 7000,
				end_ms: 7600,
			};
		}),
	);
	const origin = (id: string) => {
		const spans =
			id === "second"
				? [[1, 2, 3]]
				: [
						[16, 2, 4],
						[17, 0, 1],
					];
		return resolvedVideoOrigin(
			id,
			{
				kind: "timed_text_v1",
				contract_version: "1",
				material_id: "video-1",
				version_id: "ver-1",
				ranges: spans.map(([index = 0, start = 0, end = 0]) => {
					const cue = data[index];
					if (!cue) throw new Error("Missing origin cue");
					return {
						cue_id: cue.cue_id,
						start,
						end,
						exact: [...cue.text].slice(start, end).join(""),
						text_sha256: cue.text_sha256,
						prefix: "",
						suffix: "",
					};
				}),
			},
			data,
		);
	};
	const playerGate = readGate(),
		jobGate = readGate(),
		audioGate = readGate(),
		staleGate = readGate();
	let staleStarted = false,
		playerStarted = false,
		jobStarted = false,
		audioPatchStarted = false,
		pendingPlan = scene === "cold" || scene === "pending-settings",
		missing = scene.startsWith("missing"),
		deleted = false;
	let conflict = scene === "conflict",
		resynced = false,
		opened = 0,
		plays = 0,
		reads = 0;
	let captureMetadata = scene === "cold" || scene === "takeover",
		delayedMedia: HTMLVideoElement | undefined;
	const capture = (event: Event) => {
		if (captureMetadata && event.target instanceof HTMLVideoElement) {
			delayedMedia = event.target;
			event.stopImmediatePropagation();
		}
	};
	document.addEventListener("loadedmetadata", capture, true);
	const originalPlay = HTMLMediaElement.prototype.play;
	HTMLMediaElement.prototype.play = function () {
		plays++;
		return originalPlay.call(this);
	};
	const writes: Schema["VideoPlaybackPositionUpdate"][] = [];
	let cutRequests = 0;
	let copySettings = { ...defaultContextCopySettings };
	h.mock(async (request) => {
		const path = new URL(request.url).pathname;
		if (
			request.method === "POST" &&
			path.startsWith("/api/videos/video-1/anki-media/")
		)
			cutRequests++;
		if (path.endsWith("/opened")) opened++;
		if (path.endsWith("/player")) {
			playerStarted = true;
			if (scene === "cold") await playerGate.promise;
			const player: Schema["VideoPlayerResponse"] = await (
				await respond(request)
			).json();
			player.primary_cues = data;
			if (resynced)
				player.playback_position = {
					...player.playback_position,
					position_ms: 3200,
					revision: 9,
					playback_rate: 1.5,
				};
			return Response.json(player);
		}
		if (path.endsWith("/playback-position")) {
			writes.push(await request.clone().json());
			if (conflict) {
				conflict = false;
				resynced = true;
				return Response.json({ detail: "位置冲突" }, { status: 409 });
			}
		}
		if (path.endsWith("/binding") && request.method === "PUT") missing = false;
		if (
			(scene === "document" || scene === "missing") &&
			path.endsWith("/binding/preferences") &&
			(await request.clone().json()).preferred_audio_stream === 2
		) {
			audioPatchStarted = true;
			await audioGate.promise;
		}
		if (path.endsWith("/playback-plan")) {
			const plan = await (await respond(request)).json();
			if (missing)
				return Response.json({
					...plan,
					status: "subtitle_only",
					reason: "file_missing",
					message: "原视频文件不存在",
					file_exists: false,
				});
			if (pendingPlan) {
				pendingPlan = false;
				return Response.json({
					...plan,
					status: "preparing",
					profile: "transcode_h264_aac",
					job_id: "job-1",
					stage: "transcoding",
					progress: 0.4,
				});
			}
			return Response.json(plan);
		}
		if (path.endsWith("/playback-jobs/job-1")) {
			jobStarted = true;
			await jobGate.promise;
			return Response.json({ status: "ready" });
		}
		if (path.endsWith("/material-provenance")) {
			reads++;
			const id = path.split("/").at(-2) ?? "";
			if (id === "late") {
				staleStarted = true;
				await staleGate.promise;
			}
			if (id === "gone" || deleted)
				return Response.json({ detail: "片段已删除" }, { status: 404 });
			if (id === "invalid")
				return Response.json({ ...origin(id), status: "snapshot_mismatch" });
			return Response.json(origin(id));
		}
		if (path === "/api/segments/saved")
			return Response.json({
				...materialSegment,
				id: "saved",
				source_id: "src-1",
				material_provenance: origin("saved").material_provenance,
			});
		if (path === "/api/sources/src-1")
			return Response.json({
				id: "src-1",
				title: "动画合集",
				segment_count: 1,
			});
		if (
			path.endsWith("/translation-results") ||
			path.endsWith("/analyses") ||
			path.endsWith("/threads")
		)
			return Response.json([]);
		if (path === "/api/analyses/analysis")
			return Response.json({
				id: "analysis",
				segment_id: "saved",
				title: "讲解",
				current_revision_id: "new",
				revision_id: "old",
				parent_revision_id: null,
				origin: "manual",
				source_md: "历史讲解",
				warnings: [],
				sections: [],
			});
		if (path === "/api/settings/context-copy") {
			if (request.method === "PUT")
				copySettings = {
					...(await request.json()),
					revision: copySettings.revision + 1,
				};
			return Response.json(copySettings);
		}
		if (path === "/api/settings") return Response.json(settings);
		if (path === "/api/settings/segment-context")
			return Response.json({
				enabled: true,
				before_sentences: 1,
				after_sentences: 1,
				before_characters: 20,
				after_characters: 20,
				revision: 1,
			});
		return respond(request);
	});
	let navigate: ReturnType<typeof useNavigate> = () => {
			throw new Error("Router not mounted");
		},
		currentUrl = "";
	function Navigator() {
		navigate = useNavigate();
		const location = useLocation();
		currentUrl = location.pathname + location.search;
		return null;
	}
	const media = () =>
		container.querySelector<HTMLVideoElement>(".video-element");
	const marks = () => [...(CSS.highlights.get("folio-video-origin") ?? [])];
	const exact = async (id = "saved") => {
		const expected = origin(id).material_provenance?.ranges ?? [];
		await until(
			() =>
				marks().length === expected.length &&
				marks().every(
					(range, index) =>
						range.toString() === expected[index]?.exact &&
						range.startContainer.parentElement?.dataset.videoCueText ===
							expected[index]?.cue_id &&
						range.startOffset ===
							Array.from(
								data.find((c) => c.cue_id === expected[index]?.cue_id)?.text ??
									"",
							)
								.slice(0, expected[index]?.start)
								.join("").length,
				),
			`Exact glyphs on matching cue(s): ${id}`,
		);
		const first = marks()[0]?.startContainer.parentElement,
			row = first?.closest("article")?.getBoundingClientRect(),
			list = first?.closest("[data-video-surface]")?.getBoundingClientRect();
		check(
			row &&
				list &&
				row.top >= Math.max(0, list.top) - 1 &&
				row.bottom <= Math.min(innerHeight, list.bottom) + 1,
			`First cue must be visible inside list and viewport: row ${row?.top}/${row?.bottom}, list ${list?.top}/${list?.bottom}`,
		);
	};
	const sought = async (ms: number) => {
		await until(
			() =>
				!!media() &&
				!media()?.seeking &&
				Math.abs((media()?.currentTime ?? -1) * 1000 - ms) < 2 &&
				media()?.paused === true,
			`Paused media at ${ms}ms`,
		);
	};
	const dispose = await h.mount(
		<>
			<Navigator />
			<App />
		</>,
		"/",
		scene === "return" || scene === "missing-timestamp"
			? workspace
			: scene === "slash-settings"
				? `${workspace}/?segment=a`
				: link("saved"),
		appRoutes,
	);
	try {
		if (scene === "segment-settings") {
			await exact();
			await sought(7000);
			checkable(".video-stage-column").dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "ArrowLeft",
					bubbles: true,
					cancelable: true,
				}),
			);
			await sought(2000);
			const { selectSubtitle } = await import("./video-anki");
			await selectSubtitle(
				h,
				checkable('.video-sidebar-list [data-video-cue-text="cue-2"]'),
			);
			button("制卡（发送到 Anki）");
			const filenames = () =>
				[...container.querySelectorAll(".anki-media-drop[data-filename]")]
					.map((item) => item.getAttribute("data-filename") ?? "")
					.join("|");
			await until(
				() => filenames().includes(".mp3") && filenames().includes(".jpg"),
				"Generated both attachments before settings",
			);
			const snapshot = filenames(),
				before = reads;
			h.inputValue(
				checkable<HTMLInputElement>("#anki-f-selection"),
				"同一次往返：保留草稿",
			);
			click(".anki-target-summary");
			await until(
				() => !!container.querySelector(".anki-target-panel a"),
				"Card configuration link",
			);
			click(".anki-target-panel a");
			await until(
				() =>
					currentUrl.startsWith("/settings") &&
					!!container.querySelector("#settings-reading-return"),
				"Entered settings from composer",
			);
			click("#settings-reading-return");
			await until(
				() =>
					currentUrl === link("saved") &&
					!!container.querySelector(".anki-composer")?.checkVisibility(),
				"Same segment URL and open composer",
			);
			await sought(2000);
			await nextPaint();
			await until(
				() =>
					(container.querySelector<HTMLAudioElement>(".anki-media-audio")
						?.readyState ?? 0) >= 1 &&
					(container.querySelector<HTMLImageElement>(".anki-media-thumb")
						?.naturalWidth ?? 0) > 0,
				"Both attachments still decode after returning",
			);
			check(
				reads === before &&
					cutRequests === 2 &&
					checkable<HTMLInputElement>("#anki-f-selection").value ===
						"同一次往返：保留草稿" &&
					filenames() === snapshot,
				"One return preserves draft, media and user seek without a second origin lookup",
			);
		} else if (scene === "cold") {
			await until(() => playerStarted, "Delayed immutable track read");
			check(!media() && !writes.length, "Wait for exact validation");
			playerGate.release();
			await exact();
			const leaf = marks()[0]?.startContainer.parentElement;
			check(leaf, "Exact range must have a rendered source element");
			const alpha = () => {
				const color = getComputedStyle(
					leaf,
					"::highlight(folio-video-origin)",
				).backgroundColor;
				return Number(color.match(/[\d.]+/g)?.[3] ?? 1);
			};
			check(
				alpha() > 0.95,
				"Cue highlight must paint an opaque location color",
			);
			await until(() => jobStarted, "Preparation begins paused");
			jobGate.release();
			await until(() => !!delayedMedia, "Hold real metadata");
			check(
				!writes.length && !plays,
				"No initial zero/old save or play during preparation",
			);
			captureMetadata = false;
			delayedMedia?.dispatchEvent(new Event("loadedmetadata"));
			await sought(0);
			await until(() => writes.length > 0, "Clamped target saved");
			check(
				writes.every(
					(item) =>
						item.position_ms === 0 &&
						!item.display_prefs.show_primary &&
						!item.display_prefs.show_sidebar &&
						item.playback_rate === 1.25,
				) && writes[0]?.expected_revision === 1,
				"Only exact target written, preserving revision, rate and preferences",
			);
			check(
				container
					.querySelector('.video-cue-row[data-active="true"]')
					?.getAttribute("data-cue-id") === "cue-19",
				"Overlapping playback row remains independent of cue-17 target",
			);
			await exact();
			await until(
				() => marks().length > 0 && alpha() > 0.05 && alpha() < 0.95,
				"Timed cue hint paints intermediate opacity before expiration",
			);
			await until(
				() => !marks().length && !container.querySelector(".video-sidebar"),
				"Temporary list and highlight expire without modifying preferences",
			);
		} else if (scene === "return") {
			await sought(1700);
			const root = checkable(".video-player-root");
			button("单句循环 (L)");
			button("播放 (Space)");
			await until(
				() =>
					media()?.paused === false && !!container.querySelector("[data-loop]"),
				"Start playing a single cue loop",
			);
			const baseline = plays;
			const former = media();
			await navigate(link("late"));
			await until(
				() => staleStarted && former?.paused === true,
				"New navigation pauses before delayed origin resolves",
			);
			const writesBefore = writes.length;
			await navigate(link("second"));
			await exact("second");
			await sought(1500);
			staleGate.release();
			await nextPaint();
			check(
				plays === baseline &&
					!container.querySelector("[data-loop]") &&
					root === checkable(".video-player-root") &&
					writes.slice(writesBefore).every((item) => item.position_ms === 1500),
				`Late A cannot seek B, resume a loop, or remount: plays=${plays}/${baseline}, loop=${Boolean(container.querySelector("[data-loop]"))}, retained=${root === checkable(".video-player-root")}, writes=${writes.slice(writesBefore).map((item) => item.position_ms)}`,
			);
			await navigate(segmentUrl, {
				state: returnState(
					{ to: workspace, label: "视频" },
					{ to: "/materials?type=video", label: "原目录" },
				),
			});
			const originLink = `.segment-material-origin-link[href="${link("saved")}"]`;
			await until(
				() => !!container.querySelector(originLink),
				"Real Segment verifies timed origin",
			);
			click(originLink);
			await exact();
			await sought(7000);
			const back = checkable<HTMLAnchorElement>(".video-topbar-back");
			check(
				back.getAttribute("href") === segmentUrl,
				"All Segment query fields preserved",
			);
			back.click();
			await until(
				() =>
					currentUrl === segmentUrl && !!container.querySelector(originLink),
				"Back opens identical Segment",
			);
			check(
				container.querySelector(
					'.segment-tools a[href="/materials?type=video"]',
				),
				"Original catalog survives the video/segment cycle",
			);
			const priorReads = reads;
			click(originLink);
			await exact();
			await sought(7000);
			check(reads > priorReads, "Repeat click performs a fresh read");
			const current = media();
			if (!current) throw new Error("Missing media");
			current.currentTime = 3.2;
			await until(
				() => writes.some((item) => item.position_ms === 3200),
				"Persist new user position",
			);
			const beforeSettings = reads;
			click('a[aria-label="全局设置"]');
			await until(
				() => !!container.querySelector("#settings-reading-return"),
				"Settings return",
			);
			const copySwitch = '#context-copy-settings-form [role="switch"]';
			await until(
				() => !!container.querySelector(copySwitch),
				"Video opens copy preferences",
			);
			const top = checkable(copySwitch).getBoundingClientRect().top;
			check(
				top >= 0 &&
					top < innerHeight &&
					container.querySelector(".learning-group h2")?.textContent ===
						"带前后文复制",
				"Copy preferences visible on arrival",
			);
			click(copySwitch);
			await until(
				() => !copySettings.include_source,
				"Shared copy preference saved",
			);
			click("#settings-reading-return");
			await until(
				() => currentUrl === link("saved") && !!media()?.checkVisibility(),
				"Resume video without a new jump",
			);
			await sought(3200);
			check(
				!marks().length && reads === beforeSettings && plays === baseline,
				"Settings do not reselect old origin or resume playback",
			);
			await navigate(link("saved"));
			await exact();
			await sought(7000);
			check(
				reads > beforeSettings,
				"A new click at the same visible URL revalidates and repositions",
			);
			for (const [id, message] of [
				["gone", "片段已删除"],
				["invalid", "字幕与保存的出处不符"],
			] as const) {
				await navigate(link(id));
				await until(
					() =>
						container
							.querySelector('[role="alert"]')
							?.textContent?.includes(message) === true,
					"Explicit rejection of invalid origin",
				);
				check(!media()?.checkVisibility(), "No fallback to saved playback");
			}
			await navigate(link("saved"));
			await exact();
			await sought(7000);
			check(plays === baseline, "Returning after failure stays paused");
		} else if (scene === "controls") {
			await exact();
			await sought(7000);
			await pointerClick('button[aria-label="收起字幕侧栏"]');
			await until(
				() => !container.querySelector(".video-sidebar"),
				"Collapse temporary sidebar without pinning it",
			);
			await navigate(link("saved"));
			await exact();
			await sought(7000);
			await pointerClick('[data-cue-id="cue-2"] .video-cue-time');
			await until(
				() =>
					plays === 1 &&
					writes.some(
						(item) => item.position_ms >= 1500 && item.position_ms < 2000,
					),
				"Temporary timestamp receives click and starts selected cue",
			);
			check(
				writes.every((item) => !item.display_prefs.show_sidebar),
				"Transient sidebar never became a saved preference",
			);
		} else if (scene === "missing-inspect" || scene === "missing-timestamp") {
			if (scene === "missing-inspect") await exact();
			await until(
				() => container.textContent?.includes("原视频文件不存在") === true,
				"Missing media",
			);
			if (scene === "missing-timestamp") {
				await pointerClick('[data-cue-id="cue-2"] .video-cue-time');
				check(
					container.querySelector('[data-cue-id="cue-2"][data-interaction]'),
					"Missing media still permits inspecting the timestamp's cue",
				);
				check(
					!media() && writes.length === 0 && !plays,
					"A missing timestamp cannot advance progress or play",
				);
			} else {
				await pointerClick('[data-cue-id="cue-3"] .video-cue-body');
				pendingPlan = true;
			}
			captureMetadata = true;
			click(".manual-local-path summary");
			h.inputValue(
				checkable<HTMLInputElement>(".manual-local-path input"),
				"/alternate.mp4",
			);
			button("应用路径");
			if (scene === "missing-inspect") {
				await until(() => jobStarted, "Rebound stream needs transcoding");
				jobGate.release();
			}
			await until(() => !!delayedMedia, "Rebound stream metadata available");
			captureMetadata = false;
			delayedMedia?.dispatchEvent(new Event("loadedmetadata"));
			await sought(1700);
			check(
				!plays && !writes.length,
				"Inspection cancels the origin but never authorizes playback after rebind",
			);
		} else if (scene === "pending-settings" || scene === "slash-settings") {
			await exact(scene === "slash-settings" ? "a" : "saved");
			if (scene === "pending-settings") {
				await until(() => jobStarted, "Pending origin awaits transcode");
			} else {
				await sought(7000);
				checkable(".video-stage-column").dispatchEvent(
					new KeyboardEvent("keydown", {
						key: "ArrowLeft",
						bubbles: true,
						cancelable: true,
					}),
				);
				await sought(2000);
			}
			const before = reads;
			click('a[aria-label="全局设置"]');
			await until(
				() => !!container.querySelector("#settings-reading-return"),
				"Reached settings",
			);
			deleted = scene === "pending-settings";
			await navigate(-1);
			if (deleted) {
				await until(
					() =>
						container
							.querySelector('[role="alert"]')
							?.textContent?.includes("片段已删除") === true,
					"Deleted pending origin rejected on back",
				);
				jobGate.release();
				await nextPaint();
				check(
					reads > before && !media()?.checkVisibility() && !writes.length,
					"No stale pending seek or progress",
				);
			} else {
				await until(
					() =>
						currentUrl === `${workspace}/?segment=a` &&
						media()?.checkVisibility() === true,
					"Back to the trailing-slash URL",
				);
				await sought(2000);
				check(
					reads === before && !marks().length,
					"Back retained the user's position without new verification",
				);
			}
		} else if (scene === "takeover") {
			await exact();
			await until(
				() => !!delayedMedia,
				"Hold metadata before inspecting another subtitle",
			);
			const pressed = checkable(
				'.video-sidebar-list [data-video-cue-text="cue-2"]',
			);
			pressed.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
			await nextPaint();
			check(
				!marks().length,
				"Reduced motion removes the hint on pointer input without fading",
			);
			check(
				pressed.isConnected,
				"Expiring a cue hint cannot interrupt a subtitle text selection",
			);
			pressed.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
			captureMetadata = false;
			delayedMedia?.dispatchEvent(new Event("loadedmetadata"));
			await sought(1700);
			await nextPaint();
			check(
				!writes.length,
				"Inspecting another cue cancels the pending exact seek before metadata",
			);
		} else if (scene === "conflict") {
			await until(
				() => resynced && container.textContent?.includes("位置冲突") === true,
				"409 resync after exact seek",
			);
			await sought(3200);
			await nextPaint();
			check(
				writes.length === 1 &&
					writes[0]?.position_ms === 7000 &&
					media()?.playbackRate === 1.5,
				"409 winner keeps its rate and position without origin retry",
			);
		} else {
			await exact();
			await until(
				() =>
					container.textContent?.includes(
						scene === "document" ? "尚未关联视频文件" : "原视频文件不存在",
					) === true,
				"Playback availability remains visible",
			);
			check(
				!media() && writes.length === 0,
				"Unavailable media has no fictitious position",
			);
			captureMetadata = true;
			click(".manual-local-path summary");
			h.inputValue(
				checkable<HTMLInputElement>(".manual-local-path input"),
				"/alternate.mp4",
			);
			button("应用路径");
			await until(() => !!delayedMedia, "Pending return survives rebind");
			const firstStream = delayedMedia;
			button("字幕设置");
			await until(
				() => !!container.querySelector(".video-offset-steps"),
				"Open offset controls",
			);
			button("+100");
			button("字幕设置");
			button("更多播放选项");
			await until(
				() => !!container.querySelector(".video-more-menu"),
				"Open audio controls",
			);
			button("コメンタリー · aac · 2ch");
			await until(() => audioPatchStarted, "New audio preference is in flight");
			captureMetadata = false;
			firstStream?.dispatchEvent(new Event("loadedmetadata"));
			await nextPaint();
			check(
				firstStream?.currentTime === 0 && writes.length === 0,
				"Old audio stream cannot consume the pending return during PATCH",
			);
			captureMetadata = true;
			audioGate.release();
			await until(
				() =>
					!!delayedMedia &&
					delayedMedia !== firstStream &&
					delayedMedia.src.endsWith("track=2"),
				"New track owns delayed metadata",
			);
			firstStream?.dispatchEvent(new Event("loadedmetadata"));
			check(
				writes.length === 0,
				"Obsolete metadata never writes an offset or saved position",
			);
			captureMetadata = false;
			delayedMedia?.dispatchEvent(new Event("loadedmetadata"));
			await sought(7100);
			await until(
				() => writes.some((item) => item.position_ms === 7100),
				"Seek uses newly selected binding, track and offset",
			);
			check(
				writes.every((item) => item.position_ms === 7100),
				"No old or zero samples during reconfiguration",
			);
		}
		check(
			opened === 1 &&
				(scene === "return" || scene === "controls" || plays === 0),
			"Only one opened; explicit origin never calls play()",
		);
		return `Video origin ${scene}: exact glyphs, visibility, versioned playback and navigation`;
	} finally {
		playerGate.release();
		jobGate.release();
		audioGate.release();
		staleGate.release();
		dispose();
		HTMLMediaElement.prototype.play = originalPlay;
		document.removeEventListener("loadedmetadata", capture, true);
	}
}
