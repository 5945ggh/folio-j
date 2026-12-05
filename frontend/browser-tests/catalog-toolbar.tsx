import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router";
import type { Book } from "../src/catalog/api";
import { type BrowserHarness, readGate } from "./harness";

export async function catalogToolbarRegression(
	h: BrowserHarness,
	preview = false,
): Promise<string> {
	const { MaterialsPage } = await import("../src/catalog/MaterialsPage");
	const { container, until, inputValue } = h;
	const check: BrowserHarness["check"] = h.check;
	const book: Book = {
		material_type: "book",
		id: "toolbar-book",
		version_id: "toolbar-version",
		contract_version: "1",
		type: "book",
		title: "夏目漱石作品集",
		source_id: "toolbar-source",
		source_title: "日本文学",
		cover_url: null,
		created_at: "2026-10-25T00:00:00Z",
		last_opened_at: null,
		status: "not_started",
		usage_revision: 0,
		product_sha256: "a".repeat(64),
		source_sha256: "b".repeat(64),
		warnings: [],
	};
	const video = {
		...book,
		id: "toolbar-video",
		title: "夏の記録",
		type: "video",
		material_type: "video",
	} as const;
	const requests: URL[] = [];
	const directReads: string[] = [];
	const videoPath = `/materials/${video.id}`;
	const videoDetailsPath = `/materials/${video.id}/details`;
	let deletion = readGate();
	let deleteStarted = false;
	let videoDeleted = false;
	h.mock(async (request) => {
		const url = new URL(request.url);
		if (request.method === "GET" && url.pathname === "/api/sources")
			return Response.json([
				{
					id: book.source_id,
					title: book.source_title,
					description: "",
					note: "",
					segment_count: 0,
					created_at: book.created_at,
					updated_at: book.created_at,
				},
			]);
		if (request.method === "GET" && url.pathname === "/api/materials") {
			requests.push(url);
			if (url.searchParams.get("type") === "video") {
				return Response.json({
					items: videoDeleted ? [] : [video],
					page: 1,
					page_size: 50,
					total: videoDeleted ? 0 : 1,
				});
			}
			return Response.json({ items: [book], page: 1, page_size: 50, total: 1 });
		}
		directReads.push(url.pathname);
		if (
			request.method === "DELETE" &&
			url.pathname === `/api/materials/${video.id}`
		) {
			deleteStarted = true;
			await deletion.promise;
			videoDeleted = true;
			return new Response(null, { status: 204 });
		}
		if (url.pathname === `/api/materials/${video.id}/delete-impact`)
			return Response.json({
				material_id: video.id,
				segment_count: 0,
				analysis_count: 0,
				thread_count: 0,
				message_count: 0,
				active_job_count: 0,
				active_task_count: 0,
				hidden_result_count: 0,
				retained_result_count: 0,
			});
		if (url.pathname === "/api/materials/toolbar-video")
			return Response.json({ ...video, chapters: [], reading_position: null });
		if (url.pathname === "/api/videos/toolbar-video/player")
			return Response.json({
				material_id: video.id,
				title: video.title,
				source_id: video.source_id,
				source_title: video.source_title,
				version_id: video.version_id,
				duration_ms: 3100,
				warnings: [],
				usage: { status: "not_started", revision: 0, last_opened_at: null },
				binding: null,
				playback_position: {
					position_ms: 0,
					playback_rate: 1,
					display_prefs: {
						show_primary: true,
						show_secondary: true,
						show_sidebar: true,
						pause_on_lookup: true,
						subtitle_scale: 1,
					},
					revision: 0,
					updated_at: null,
				},
				readings_generation_id: null,
				primary_cues: [],
				secondary_cues: [],
			});
		if (url.pathname === "/api/videos/toolbar-video/readings")
			return Response.json({ detail: "字幕注音不可用" }, { status: 404 });
		if (url.pathname === "/api/videos/toolbar-video/playback-plan")
			return Response.json({
				status: "subtitle_only",
				reason: "unbound",
				message: "尚未绑定本机视频",
				file_exists: false,
				audio_streams: [],
				selected_audio_stream: null,
				binding_revision: null,
			});
		if (url.pathname === "/api/materials/toolbar-video/opened")
			return Response.json({
				status: "in_progress",
				revision: 1,
				last_opened_at: book.created_at,
			});
		if (url.pathname === "/api/materials/toolbar-video/translations")
			return Response.json({ tasks: [], results: [], next_offset: null });
		if (request.method === "POST" && url.pathname === "/api/anki/probe")
			return Response.json({ detail: "未连接 Anki" }, { status: 502 });
		if (url.pathname === "/api/dictionary")
			return Response.json({
				title: null,
				dictionary_id: null,
				revision: null,
				entry_count: 0,
				ready: false,
			});
		if (url.pathname === `/api${videoDetailsPath}`) {
			if (videoDeleted)
				return Response.json({ detail: "素材不存在" }, { status: 404 });
			return Response.json({
				...video,
				original_title: null,
				chapter_count: 0,
				metadata_revision: 1,
				custom_cover: false,
				duration_ms: 3100,
				primary_cue_count: 2,
				secondary_cue_count: 2,
				binding: null,
			});
		}
		throw new Error(
			`Unexpected toolbar request ${request.method} ${url.pathname}`,
		);
	});
	function element<T extends HTMLElement>(selector: string): T {
		const node = container.querySelector<T>(selector);
		check(node, `Missing toolbar element ${selector}`);
		return node;
	}
	const action = (label: string) =>
		element<HTMLButtonElement>(
			`.library-toolbar button[aria-label="${label}"]`,
		);
	function inViewport(node: HTMLElement, label: string) {
		const bounds = node.getBoundingClientRect();
		check(
			bounds.width > 0 && bounds.left >= 0 && bounds.right <= innerWidth + 1,
			`${label} must fit ${innerWidth}px viewport: left=${bounds.left}, right=${bounds.right}`,
		);
	}
	function layout() {
		for (const label of [
			"搜索书名或来源",
			"筛选书籍",
			"排序",
			"卡片大小",
			"导入书籍",
		]) {
			const button = action(label);
			check(!button.disabled, `${label} must remain enabled`);
			inViewport(button, label);
			const bounds = button.getBoundingClientRect();
			const hit = document.elementFromPoint(
				bounds.left + bounds.width / 2,
				bounds.top + bounds.height / 2,
			);
			check(
				hit && button.contains(hit),
				`${label} must be reachable by pointer`,
			);
		}
		for (const selector of [".library-toolbar", ".library-tools"]) {
			const node = element(selector);
			inViewport(node, selector);
			check(
				node.scrollWidth <= node.clientWidth + 1,
				`${selector} must not overflow horizontally`,
			);
		}
		check(
			document.documentElement.scrollWidth <= innerWidth + 1,
			"Expanded catalog search must not cause document horizontal overflow",
		);
	}
	async function panel(label: string) {
		action(label).click();
		await until(
			() =>
				!!container.querySelector(
					`.library-popover[aria-label="${label}"]:popover-open`,
				),
			`${label} must open its panel`,
		);
		const node = element<HTMLDivElement>(
			`.library-popover[aria-label="${label}"]`,
		);
		inViewport(node, `${label} panel`);
		return node;
	}
	async function queryValue(name: string, value: string) {
		await until(
			() => requests.some((url) => url.searchParams.get(name) === value),
			`Toolbar must apply ${name}=${value} to catalog requests`,
		);
	}
	localStorage.clear();
	sessionStorage.clear();
	let dispose = await h.mount(<MaterialsPage />, "/materials", "/materials");
	try {
		await until(
			() => !!container.querySelector(".book-card"),
			"Catalog must load",
		);
		layout();
		element<HTMLButtonElement>("#material-type-tab-video").click();
		await until(
			() =>
				!!container.querySelector(
					'.video-card-link[href="/materials/toolbar-video"]',
				),
			"Video cards open the video player",
		);
		await queryValue("type", "video");
		check(
			!container.querySelector(
				'.video-card-link[href="/materials/toolbar-video/details"]',
			),
			"Video cards must link to /materials/:id directly",
		);
		action("导入视频").click();
		await until(
			() => !!container.querySelector(".video-import-dialog[open]"),
			"Video tab opens its subtitle import dialog",
		);
		element<HTMLButtonElement>(
			".video-import-dialog [data-dialog-cancel]",
		).click();
		element<HTMLButtonElement>("#material-type-tab-book").click();
		await until(
			() =>
				!!container.querySelector(
					'.book-main-link[href="/materials/toolbar-book"]',
				),
			"Books still open the reader",
		);
		for (const hint of container.querySelectorAll<HTMLElement>(
			".catalog-tab-hint",
		)) {
			inViewport(hint, "Unavailable media hint");
		}
		const searchButton = action("搜索书名或来源");
		searchButton.click();
		await until(
			() => !!container.querySelector("#library-search"),
			"Search must expand",
		);
		const search = element<HTMLInputElement>("#library-search");
		await until(
			() => document.activeElement === search,
			"Expanded search must receive focus",
		);
		for (const value of ["a", "ab", "abc"]) {
			inputValue(search, value);
			check(
				search.value === value,
				"Search must preserve each keystroke before URL navigation settles",
			);
		}
		await queryValue("q", "abc");
		await new Promise<void>((resolve) =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
		);
		const beforeComposition = requests.length;
		search.dispatchEvent(
			new CompositionEvent("compositionstart", { bubbles: true }),
		);
		for (const value of ["z", "zhong", "zhongwen"]) {
			inputValue(search, value);
			check(search.value === value, "Search must retain the IME draft");
		}
		search.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
				isComposing: false,
			}),
		);
		await new Promise<void>((resolve) =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
		);
		check(
			container.querySelector("#library-search") === search &&
				document.activeElement === search &&
				String(search.value) === "zhongwen",
			"Escape during composition must preserve the search field, focus and IME draft",
		);
		check(
			requests.length === beforeComposition,
			"IME drafts must not trigger catalog requests",
		);
		const setter = Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set;
		check(setter, "Search must expose the native input value setter");
		setter.call(search, "中文");
		search.dispatchEvent(
			new CompositionEvent("compositionend", { bubbles: true, data: "文" }),
		);
		await queryValue("q", "中文");
		inputValue(search, "中文");
		await new Promise<void>((resolve) =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
		);
		check(
			requests.filter((url) => url.searchParams.get("q") === "中文").length ===
				1,
			"Composition end and its follow-up input must submit the final DOM value once",
		);
		check(
			document.activeElement === search && search.value === "中文",
			"Committed IME search must preserve its value and focus",
		);
		layout();
		inViewport(search, "Expanded search field");
		inputValue(search, "夏目");
		await queryValue("q", "夏目");

		const filter = await panel("筛选书籍");
		const source = filter.querySelector("select");
		check(source, "Filter must expose source selection");
		source.value = book.source_id;
		source.dispatchEvent(new Event("change", { bubbles: true }));
		await queryValue("source_id", book.source_id);
		filter.hidePopover();

		const sort = await panel("排序");
		const order = sort.querySelector<HTMLButtonElement>(
			'button[aria-pressed="false"]',
		);
		check(order, "Sort must expose the opposite direction");
		const expectedOrder = order.textContent === "升序" ? "asc" : "desc";
		order.click();
		await queryValue("order", expectedOrder);
		sort.hidePopover();

		const size = await panel("卡片大小");
		const slider = size.querySelector<HTMLInputElement>('input[type="range"]');
		check(slider, "Card size must expose its slider");
		inputValue(slider, "140");
		await until(
			() =>
				Math.abs(element(".book-card").getBoundingClientRect().width - 140) < 1,
			"Card width control must update rendered card width",
		);
		size.hidePopover();

		action("导入书籍").click();
		await until(
			() => !!container.querySelector(".import-dialog[open]"),
			"Add book must open import",
		);
		const cancel = element<HTMLButtonElement>(
			".import-dialog [data-dialog-cancel]",
		);
		cancel.click();
		await until(
			() => !container.querySelector(".import-dialog[open]"),
			"Import must close",
		);
		search.focus();
		search.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
		);
		await until(
			() => !container.querySelector("#library-search"),
			"Escape must collapse search",
		);
		check(
			document.activeElement === searchButton,
			"Escape must return focus to search trigger",
		);
		check(
			searchButton.getAttribute("aria-expanded") === "false",
			"Collapsed search must announce state",
		);
		layout();
		if (preview) {
			searchButton.click();
			await until(
				() => !!container.querySelector("#library-search"),
				"Preview must retain expanded search",
			);
			layout();
		}
		if (!preview) {
			dispose();
			const { App, appRoutes } = await import("../src/App");
			dispose = await h.mount(
				<App />,
				"/",
				"/materials/toolbar-video",
				appRoutes,
			);
			await until(
				() => !!h.container.querySelector(".video-player-root"),
				"Direct video URL must resolve to the video player",
			);
			check(
				!directReads.some((path) =>
					/chapters|material-provenance|readings\/prepare/.test(path),
				),
				"Opening a video must not fetch EPUB reading data",
			);
			let navigate!: ReturnType<typeof useNavigate>;
			let currentUrl = "";
			let queryClient!: QueryClient;
			function DeletionApp() {
				const location = useLocation();
				currentUrl = location.pathname + location.search;
				navigate = useNavigate();
				queryClient = useQueryClient();
				return <App />;
			}
			const videoList = "/materials?type=video";
			const videoCard = `.video-card-link[href="${videoPath}"]`;
			const confirmDelete = "dialog.book-delete-dialog[open] button.danger";
			for (const scenario of ["stay", "leave", "return"] as const) {
				dispose();
				videoDeleted = false;
				deletion = readGate();
				deleteStarted = false;
				dispose = await h.mount(<DeletionApp />, "/", videoList, appRoutes);
				await until(
					() => !!container.querySelector(videoCard),
					"Load video card",
				);
				const returnUrl = currentUrl;
				element<HTMLButtonElement>(
					`button[aria-label="《${video.title}》的更多操作"]`,
				).click();
				await until(
					() => !!container.querySelector(".book-menu:popover-open"),
					"Open video card menu",
				);
				const detailsButton = [
					...container.querySelectorAll<HTMLButtonElement>(
						".book-menu:popover-open button",
					),
				].find((item) => item.textContent?.trim() === "视频详情");
				check(detailsButton, "Missing 视频详情 menu item");
				detailsButton.click();
				await until(
					() => !!container.querySelector("#video-delete"),
					"Load video details",
				);
				element<HTMLButtonElement>("#video-delete").click();
				await until(
					() => !!container.querySelector(`${confirmDelete}:enabled`),
					"Load video deletion impact",
				);
				element<HTMLButtonElement>(confirmDelete).click();
				await until(() => deleteStarted, "Start video deletion");
				if (scenario !== "stay") {
					await navigate(-1);
					await until(
						() =>
							currentUrl === returnUrl &&
							!container.querySelector(confirmDelete),
						"Leave the deletion view via browser history",
					);
					if (scenario === "return") {
						await navigate(1);
						await until(
							() =>
								currentUrl === videoDetailsPath &&
								!!container.querySelector("#video-delete"),
							"Reopen the same video detail before deletion settles",
						);
					} else {
						await navigate("/materials?type=book");
						await until(
							() => currentUrl.startsWith("/materials?type=book"),
							"Move to the book catalog",
						);
					}
				}
				deletion.release();
				await until(
					() => queryClient.isMutating() === 0,
					"Settle video deletion and cache refresh",
				);
				if (scenario === "stay") {
					await until(
						() =>
							currentUrl === returnUrl && !container.querySelector(videoCard),
						"Confirmed deletion must return to the refreshed video catalog",
					);
				} else if (scenario === "return") {
					await until(
						() =>
							currentUrl === videoDetailsPath &&
							!!container.querySelector(".book-details-page .state-card"),
						"Late deletion must keep the reopened detail and clear the deleted video's data",
					);
				} else {
					check(
						currentUrl.startsWith("/materials?type=book"),
						"Late deletion must keep the new catalog location",
					);
				}
			}
		}
		return `catalog toolbar: video tab, video import, direct video route, EPUB isolation and video deletion navigation; search expansion, immediate typing, IME commit and Escape protection, viewport geometry, pointer reachability, mocked search/filter/sort, card width, add import and Escape focus verified at ${innerWidth}px`;
	} finally {
		if (!preview) dispose();
	}
}
