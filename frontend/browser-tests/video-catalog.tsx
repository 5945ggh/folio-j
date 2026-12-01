import { Outlet, useLocation } from "react-router";
import type { Book } from "../src/catalog/api";
import "../src/catalog/source-content.css";
import type { BrowserHarness } from "./harness";

function thumbnail(width: number, height: number, letterboxed = false) {
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	const paint = canvas.getContext("2d");
	if (!paint) throw new Error("Cannot create the thumbnail fixture");
	paint.fillStyle = "#88aaad";
	paint.fillRect(0, 0, width, height);
	paint.fillStyle = "#dcdab9";
	paint.beginPath();
	paint.arc(width * 0.72, height * 0.33, height * 0.11, 0, Math.PI * 2);
	paint.fill();
	paint.fillStyle = "#5f7b70";
	paint.beginPath();
	paint.moveTo(0, height * 0.7);
	paint.lineTo(width * 0.36, height * 0.3);
	paint.lineTo(width * 0.7, height * 0.65);
	paint.lineTo(width, height * 0.52);
	paint.lineTo(width, height);
	paint.lineTo(0, height);
	paint.closePath();
	paint.fill();
	if (letterboxed) {
		paint.fillStyle = "#171b1c";
		paint.fillRect(0, 0, width, height / 9);
		paint.fillRect(0, height * (8 / 9), width, height / 9);
	}
	return canvas.toDataURL();
}

function CatalogRoute() {
	const { search } = useLocation();
	return (
		<>
			<output data-catalog-route hidden>
				{search}
			</output>
			<Outlet />
		</>
	);
}

function OpenedVideo() {
	const location = useLocation();
	return (
		<div data-opened-video={location.pathname}>
			{location.state?.returnTo?.to}
		</div>
	);
}

export async function videoCatalogRegression(h: BrowserHarness) {
	const { MaterialsPage } = await import("../src/catalog/MaterialsPage");
	const { SourceContent } = await import("../src/catalog/SourceViews");
	const { SourceDetail } = await import("../src/SourcePages");
	const { container, until } = h;
	const check: BrowserHarness["check"] = h.check;
	const base: Book = {
		material_type: "video",
		id: "video-1",
		version_id: "catalog-video-version",
		contract_version: "timed-text-v1",
		type: "video",
		title: "夏の記録 — 01",
		source_id: "catalog-video-source",
		source_title: "夏の記録",
		cover_url: thumbnail(320, 180, true),
		created_at: "2026-10-25T00:00:00Z",
		last_opened_at: null,
		status: "not_started",
		usage_revision: 0,
		product_sha256: "a".repeat(64),
		source_sha256: "b".repeat(64),
		warnings: [],
	};
	const videos = [
		{
			...base,
			video: { duration_ms: 1422000, position_ms: 512000, subtitle_tracks: 2 },
		},
		{
			...base,
			id: "video-2",
			title: "夏の記録 — 02",
			cover_url: null,
			video: { duration_ms: null, position_ms: null, subtitle_tracks: 1 },
		},
		{
			...base,
			id: "video-3",
			title: "夏の記録 — 03",
			cover_url: "data:image/png;base64,AA==",
			video: { duration_ms: 1422000, position_ms: 0, subtitle_tracks: 2 },
		},
		{
			...base,
			id: "video-4",
			title: "夏の記録 — 04",
			cover_url: thumbnail(240, 180),
			video: { duration_ms: null, position_ms: null, subtitle_tracks: null },
		},
	];
	const book = {
		...base,
		id: "book-1",
		title: "日本文学",
		material_type: "book",
		type: "book",
		cover_url: null,
	};
	const source = {
		id: base.source_id,
		title: base.source_title,
		description: "",
		note: "",
		segment_count: 0,
		created_at: base.created_at,
		updated_at: base.created_at,
	};
	h.mock(async (request) => {
		const url = new URL(request.url);
		if (url.pathname === "/api/sources") return Response.json([source]);
		if (url.pathname === `/api/sources/${source.id}`)
			return Response.json(source);
		if (url.pathname === "/api/catalog/sources")
			return Response.json({
				items: [
					{ ...source, material_count: videos.length + 1, analysis_count: 0 },
				],
				page: 1,
				page_size: 50,
				total: 1,
			});
		if (/\/catalog\/(analyses|segments)$/.test(url.pathname))
			return Response.json({ items: [], page: 1, page_size: 2, total: 0 });
		if (url.pathname === "/api/materials") {
			const scoped = url.searchParams.get("source_id") === source.id;
			const isVideo = url.searchParams.get("type") === "video";
			const term = url.searchParams.get("q") ?? "";
			const page = Number(url.searchParams.get("page") ?? 1);
			const pageSize = Number(url.searchParams.get("page_size") ?? 50);
			const extra = { ...base, id: "video-last", title: "最終話", video: null };
			const items = (
				isVideo ? (scoped && page === 2 ? [extra] : videos) : [book]
			).filter((item) => item.title.includes(term));
			return Response.json({
				items: items.slice(0, pageSize),
				page,
				page_size: pageSize,
				total:
					scoped && isVideo && !term && pageSize === 50 ? 51 : items.length,
			});
		}
		throw new Error(
			`Unexpected video catalog request ${request.method} ${url.pathname}`,
		);
	});
	const params = new URLSearchParams(location.search);
	const capture = params.has("capture");
	const theme = params.get("theme") === "dark" ? "dark" : "light";
	localStorage.setItem("folio-appearance-v1", theme);
	document.documentElement.dataset.theme = theme;
	const routes = [
		{ path: "/materials", element: <MaterialsPage /> },
		{
			path: "/sources/:id",
			element:
				params.get("scene") === "overview" ? (
					<SourceDetail />
				) : (
					<SourceContent
						source={source}
						onAddSegment={() => {}}
						onShowInfo={() => {}}
					/>
				),
		},
		{ path: "/materials/:id", element: <OpenedVideo /> },
		{ path: "/materials/:id/details", element: <OpenedVideo /> },
	];
	const mount = (entry = "/materials?type=video") =>
		h.mount(<CatalogRoute />, "/", entry, routes);
	let dispose = await mount();
	const { browserKey: key, browserPointer: pointer } = window as Window & {
		browserKey?: (key: string) => Promise<void>;
		browserPointer?: (
			events: { type: string; x: number; y: number }[],
		) => Promise<void>;
	};
	async function cards() {
		await until(
			() => container.querySelectorAll(".video-card").length === videos.length,
			"The video library must render an independent card for each video",
		);
		const elements = Array.from(
			container.querySelectorAll<HTMLElement>(".video-card"),
		);
		return elements;
	}
	try {
		const [watched, missing, broken, classic] = await cards();
		check(
			watched && missing && broken && classic,
			"Four catalog states must render",
		);
		await until(
			() =>
				watched.querySelector("img")?.naturalWidth === 320 &&
				classic.querySelector("img")?.naturalWidth === 240 &&
				Boolean(broken.querySelector(".video-card-placeholder")) &&
				!broken.querySelector("img"),
			"Loaded frames preserve intrinsic dimensions and broken frames fall back",
		);
		for (const card of [watched, missing, broken, classic]) {
			const frame = card
				.querySelector(".video-card-thumbnail")
				?.getBoundingClientRect();
			check(
				frame &&
					Math.abs(frame.width / frame.height - 16 / 9) < 0.03 &&
					frame.right <= innerWidth + 1,
				"Each frame must be 16:9 and remain in the viewport",
			);
			check(
				card.querySelectorAll(".video-card-meta").length <= 1,
				"Cards should use at most one metadata line",
			);
		}
		for (const card of [watched, classic]) {
			const image = card.querySelector("img");
			check(
				image && getComputedStyle(image).objectFit === "contain",
				"Thumbnails must preserve the source framing",
			);
		}
		check(
			missing.querySelector(".video-card-placeholder"),
			"A missing image must show the film placeholder",
		);
		check(
			!missing.querySelector(".video-card-duration") &&
				!classic.querySelector(".video-card-duration"),
			"Unknown playback durations must have no label",
		);
		check(
			watched.querySelector(".video-card-duration")?.textContent === "23:42",
			"Known duration belongs on the thumbnail",
		);
		check(
			watched
				.querySelector(".video-card-meta")
				?.textContent?.includes("上次观看至"),
			"Watched cards should report playback position",
		);
		check(
			watched.querySelector(".video-card-progress") &&
				!broken.querySelector(".video-card-progress"),
			"A progress line needs a positive playback position",
		);
		check(
			missing
				.querySelector(".video-card-subtitles")
				?.textContent?.includes("单语字幕"),
			"Single-track metadata must say single-language subtitles",
		);
		check(
			broken
				.querySelector(".video-card-subtitles")
				?.textContent?.includes("双语字幕"),
			"Two tracks must say bilingual subtitles",
		);
		check(
			!classic.querySelector(".video-card-subtitles"),
			"Unknown track metadata must remain unspecified",
		);
		const progress = watched.querySelector(".video-card-progress");
		const track = progress?.getBoundingClientRect();
		const played = progress?.firstElementChild?.getBoundingClientRect();
		check(
			track &&
				played &&
				track.height >= 2 &&
				track.height <= 3 &&
				Math.abs(played.width / track.width - 512000 / 1422000) < 0.005,
			"The progress line must represent position as a fraction of duration",
		);
		const link = watched.querySelector<HTMLAnchorElement>(
			'a[href="/materials/video-1"]',
		);
		const menuTrigger =
			watched.querySelector<HTMLButtonElement>(".book-menu-trigger");
		check(
			link && menuTrigger && key,
			"Cards need accessible playback and menu actions",
		);
		check(
			!link.contains(menuTrigger),
			"The menu should be separate from playback",
		);
		check(
			!watched.querySelector("button.video-card-play"),
			"The hover play mark must not create a competing focus target",
		);
		const play = watched.querySelector(".video-card-play");
		check(play && pointer, "The thumbnail should offer pointer feedback");
		const isPlayVisible = () => {
			const style = getComputedStyle(play);
			return (
				style.visibility === "visible" &&
				style.display !== "none" &&
				Number(style.opacity) > 0
			);
		};
		check(!isPlayVisible(), "The play mark starts hidden");
		const frame = watched
			.querySelector(".video-card-thumbnail")
			?.getBoundingClientRect();
		check(frame, "Expected a measurable video frame");
		await pointer([
			{
				type: "mouseMoved",
				x: frame.x + frame.width / 2,
				y: frame.y + frame.height / 2,
			},
		]);
		await until(isPlayVisible, "Hovering a thumbnail reveals its play mark");
		await pointer([{ type: "mouseMoved", x: 1, y: 1 }]);
		await until(
			() => !isPlayVisible(),
			"Leaving the thumbnail hides its play mark",
		);
		const menuBox = menuTrigger.getBoundingClientRect();
		const menuIsOpen = () =>
			Boolean(watched.querySelector('[role="menu"]:popover-open'));
		const hoverDelay = () => new Promise((resolve) => setTimeout(resolve, 260));
		const leaveMenu = () => pointer([{ type: "mouseMoved", x: 1, y: 1 }]);
		const hoverTrigger = () =>
			pointer([
				{
					type: "mouseMoved",
					x: menuBox.x + menuBox.width / 2,
					y: menuBox.y + menuBox.height / 2,
				},
			]);
		link.focus();
		await hoverTrigger();
		await leaveMenu();
		await hoverDelay();
		check(!menuIsOpen(), "Quickly crossing the dots must not open a menu");
		menuTrigger.dispatchEvent(
			new PointerEvent("pointerover", {
				bubbles: true,
				pointerType: "touch",
			}),
		);
		await hoverDelay();
		check(!menuIsOpen(), "Touch entry must wait for a tap to open the menu");
		await hoverTrigger();
		await until(menuIsOpen, "Hovering the dots should open the material menu");
		check(
			document.activeElement === link,
			"Hover must preserve keyboard focus",
		);
		const panelBox = watched
			.querySelector('[role="menu"]')
			?.getBoundingClientRect();
		check(panelBox, "The hover menu needs a measurable panel");
		await pointer([
			{ type: "mouseMoved", x: panelBox.x + 20, y: panelBox.y + 20 },
		]);
		await hoverDelay();
		check(
			menuIsOpen(),
			"Moving from the trigger into the menu must keep it open",
		);
		await leaveMenu();
		await until(() => !menuIsOpen(), "Leaving a hover menu should close it");
		await hoverTrigger();
		await until(menuIsOpen, "The menu must reopen on a fresh hover");
		await key("Escape");
		await until(
			() => !menuIsOpen(),
			"Escape must dismiss an unfocused hover menu",
		);
		await hoverDelay();
		check(
			!menuIsOpen(),
			"Escape must not reopen the menu under a still pointer",
		);
		await leaveMenu();
		await hoverTrigger();
		await until(menuIsOpen, "A fresh hover should work after Escape");
		menuTrigger.click();
		await leaveMenu();
		await hoverDelay();
		check(menuIsOpen(), "Clicking an already hovered menu should pin it open");
		menuTrigger.click();
		await until(
			() =>
				!menuIsOpen() && menuTrigger.getAttribute("aria-expanded") === "false",
			"Clicking a pinned menu again should close it",
		);
		const otherTrigger =
			missing.querySelector<HTMLButtonElement>(".book-menu-trigger");
		check(otherTrigger, "The adjacent card needs its own menu trigger");
		const otherMenuIsOpen = () =>
			Boolean(missing.querySelector('[role="menu"]:popover-open'));
		menuTrigger.click();
		await until(
			() =>
				Boolean(
					watched.querySelector('[role="menu"]:popover-open:focus-within'),
				),
			"Click must move focus inside the pinned menu",
		);
		const pinnedFocus = document.activeElement;
		const otherBox = otherTrigger.getBoundingClientRect();
		await pointer([
			{
				type: "mouseMoved",
				x: otherBox.x + otherBox.width / 2,
				y: otherBox.y + otherBox.height / 2,
			},
		]);
		await hoverDelay();
		check(
			menuIsOpen() &&
				!otherMenuIsOpen() &&
				document.activeElement === pinnedFocus,
			"Hover over the adjacent card must preserve the pinned menu and its focus",
		);
		otherTrigger.click();
		await until(
			() =>
				!menuIsOpen() &&
				Boolean(
					missing.querySelector('[role="menu"]:popover-open:focus-within'),
				),
			"Click must still open the adjacent menu after its hover was blocked",
		);
		await key("Escape");
		await until(
			() =>
				!otherMenuIsOpen() &&
				otherTrigger.getAttribute("aria-expanded") === "false",
			"Escape must close the adjacent menu before reopening it",
		);
		await leaveMenu();
		otherTrigger.focus();
		await hoverTrigger();
		await key("Enter");
		await until(
			otherMenuIsOpen,
			"Keyboard activation should open the adjacent card menu",
		);
		await hoverDelay();
		check(
			!menuIsOpen() && otherMenuIsOpen(),
			"Pending hover must not replace the menu just opened with the keyboard",
		);
		await key("Escape");
		await leaveMenu();
		menuTrigger.focus();
		await key("Enter");
		await until(
			() => Boolean(watched.querySelector('[role="menu"]:popover-open')),
			"Enter should open the shared material menu",
		);
		await key("Escape");
		await until(
			() => document.activeElement === menuTrigger,
			"Escape must restore the menu trigger focus",
		);
		const { browserResize: resize } = window as Window & {
			browserResize?: (width: number, height: number) => Promise<void>;
		};
		check(resize, "The browser must support the bottom-edge layout check");
		const originalHeight = innerHeight;
		await resize(innerWidth, Math.ceil(menuBox.bottom + 70));
		const bottomTrigger = menuTrigger.getBoundingClientRect();
		await pointer([
			{
				type: "mouseMoved",
				x: bottomTrigger.x + bottomTrigger.width / 2,
				y: bottomTrigger.y + bottomTrigger.height / 2,
			},
		]);
		await until(menuIsOpen, "Hover should open near the viewport bottom");
		await until(() => {
			const box = watched
				.querySelector('[role="menu"]')
				?.getBoundingClientRect();
			return !!box && box.bottom <= bottomTrigger.top - 4;
		}, "The bottom-edge menu must open above its trigger without covering it");
		await leaveMenu();
		await until(
			() => !menuIsOpen(),
			"The flipped hover menu should close on leave",
		);
		await resize(innerWidth, originalHeight);
		link.focus();
		await key("Enter");
		await until(
			() =>
				Boolean(
					container.querySelector('[data-opened-video="/materials/video-1"]'),
				),
			"Enter on a video card should open the video, including its return route",
		);
		check(
			container
				.querySelector("[data-opened-video]")
				?.textContent?.includes("type=video"),
			"Playback must preserve the video catalog return target",
		);
		dispose();
		dispose = await mount();
		const [resized] = await cards();
		const sizeButton = container.querySelector<HTMLButtonElement>(
			'button[aria-label="卡片大小"]',
		);
		check(resized && sizeButton, "Video cards retain the shared size control");
		const originalWidth = resized.getBoundingClientRect().width;
		const bookSize = localStorage.getItem("folio-card-width");
		sizeButton.click();
		const slider = container.querySelector<HTMLInputElement>(
			'input[aria-label="卡片宽度"]',
		);
		check(slider, "The video size panel contains the width slider");
		const originalSize = slider.value;
		h.inputValue(slider, slider.min);
		await until(
			() => resized.getBoundingClientRect().width < originalWidth,
			"Smaller video cards must increase grid density on desktop and narrow screens",
		);
		check(
			localStorage.getItem("folio-card-width") === bookSize,
			"Video zoom must preserve the book preference",
		);
		h.inputValue(slider, originalSize);
		slider.closest<HTMLElement>("[popover]")?.hidePopover();
		const books = container.querySelector<HTMLButtonElement>(
			"#material-type-tab-book",
		);
		check(books, "The shared toolbar must still switch to books");
		books.click();
		await until(
			() =>
				Boolean(
					container.querySelector('.book-card a[href="/materials/book-1"]'),
				),
			"Books must still render their existing card",
		);
		dispose();
		dispose = await mount(`/sources/${source.id}`);
		const overview = () =>
			container.querySelector("#source-content-panel-overview");
		const rows = () => overview()?.querySelectorAll("a.source-material-row");
		await until(
			() => rows()?.length === 4,
			"The source overview must contain its compact book and video links",
		);
		const videoRow = overview()?.querySelector<HTMLAnchorElement>(
			'a.source-material-row[href="/materials/video-1"]',
		);
		check(videoRow, "The overview must link to its video workspace");
		check(
			videoRow.querySelector("img") &&
				!overview()?.querySelector(".video-card-thumbnail, .book-menu-trigger"),
			"Overview should show compact thumbnail links without full cards or management menus",
		);
		const importTrigger = Array.from(
			overview()?.querySelectorAll<HTMLButtonElement>("button") ?? [],
		).find(
			(button) =>
				button.textContent?.trim() === "导入素材" ||
				button.getAttribute("aria-label") === "导入素材",
		);
		check(importTrigger, "The overview must expose its unified import entry");
		importTrigger.focus();
		await key("Enter");
		const importVideo = () =>
			Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
				(button) =>
					button.textContent?.trim() === "导入视频" &&
					button.getClientRects().length > 0,
			);
		await until(
			() => Boolean(importVideo()),
			"The import menu should open from the keyboard and offer video",
		);
		importVideo()?.click();
		const videoDialog = () =>
			container.querySelector<HTMLDialogElement>(".video-import-dialog[open]");
		await until(() => {
			const sourceField = videoDialog()?.querySelector("select");
			return sourceField?.disabled === true && sourceField.value === source.id;
		}, "Video import from overview must be locked to its source");
		await key("Escape");
		await until(
			() => !videoDialog() && document.activeElement === importTrigger,
			"Canceling source video import must restore focus to the overview import trigger",
		);
		videoRow.click();
		await until(
			() =>
				Boolean(
					container.querySelector('[data-opened-video="/materials/video-1"]'),
				),
			"An overview row must open the material workspace",
		);
		check(
			container
				.querySelector("[data-opened-video]")
				?.textContent?.includes(`/sources/${source.id}`),
			"The material must retain the source overview as its return destination",
		);

		dispose();
		dispose = await mount(`/sources/${source.id}?view=materials`);
		const videoGroup = () =>
			container.querySelector('.source-material-group[data-type="video"]');
		const bookGroup = () =>
			container.querySelector('.source-material-group[data-type="book"]');
		await until(
			() =>
				videoGroup()?.querySelectorAll(".material-grid .video-card-thumbnail")
					.length === videos.length &&
				Boolean(bookGroup()?.querySelector(".material-grid .book-card")),
			"The source materials page must render independent thumbnail grids",
		);
		const next = Array.from(
			videoGroup()?.querySelectorAll("button") ?? [],
		).find((button) => button.textContent === "下一页");
		check(next, "The source video group must offer its own next page");
		next.click();
		await until(
			() =>
				Boolean(
					videoGroup()?.querySelector('a[href="/materials/video-last"]'),
				) &&
				Boolean(bookGroup()?.querySelector('a[href="/materials/book-1"]')) &&
				container
					.querySelector("[data-catalog-route]")
					?.textContent?.includes("videoPage=2") === true,
			"Paging video must preserve the book group and store its own page",
		);
		await until(
			() => document.activeElement === videoGroup()?.querySelector("h2"),
			"After paging the focus must return to the video group, below the books",
		);
		dispose();
		dispose = await mount(
			`/sources/${source.id}?view=materials&expanded=video&page=2`,
		);
		await until(
			() =>
				Boolean(videoGroup()?.querySelector('a[href="/materials/video-last"]')),
			"Old expanded URLs must open the equivalent video page in the source",
		);
		check(
			!container.querySelector(".scoped-material-dialog[open]") &&
				!container
					.querySelector("[data-catalog-route]")
					?.textContent?.includes("expanded"),
			"Legacy URLs must resolve without reviving the scoped dialog",
		);
		dispose();
		dispose = await mount(`/sources/${source.id}?view=materials&q=日本文学`);
		await until(
			() => Boolean(bookGroup()?.querySelector(".book-card")) && !videoGroup(),
			"Source filters must retain the matching book and omit the filtered-out video group",
		);
		if (capture && params.get("scene") === "overview") {
			dispose();
			dispose = await mount(`/sources/${source.id}`);
			await until(
				() =>
					rows()?.length === 4 &&
					overview()
						?.getAnimations()
						.every((animation) => animation.playState !== "running") === true,
				"Capture must include settled source material links after the view entrance animation",
			);
		}
		if (capture && params.get("scene") !== "overview") {
			dispose();
			dispose = await mount();
			await cards();
			await until(
				() =>
					container.querySelector("img")?.complete === true &&
					Boolean(
						container.querySelectorAll(".video-card-placeholder").length >= 2,
					),
				"Capture includes the loaded and failed image states",
			);
		}
		return `video catalog ${innerWidth}px: 16:9 frames, media metadata, cover fallback, keyboard navigation, shared toolbar and source views`;
	} finally {
		if (!capture) dispose();
	}
}
