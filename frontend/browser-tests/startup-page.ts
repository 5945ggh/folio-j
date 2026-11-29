import startupPage from "../../backend/static/startup/index.html?raw";
import type { components } from "../src/api/schema";
import type { BrowserHarness } from "./harness";

type StartupState = components["schemas"]["StartupState"];
type DirectoryListing = components["schemas"]["LocalFsListing"];
type ListingRequest = components["schemas"]["LocalFsListRequest"];

export async function startupPageRegression(harness: BrowserHarness) {
	const { container, until } = harness;
	const check: BrowserHarness["check"] = harness.check;
	const fixture = window as Window & { startupFetch?: typeof fetch };
	const path = "C:\\学习数据 📚\\资料库\\app.db";
	const databaseDirectory = "C:\\学习数据 📚\\资料库";
	const archiveDirectory = `${databaseDirectory}\\备份`;
	const alternateDatabase = `${databaseDirectory}\\旧库.sqlite2`;
	const idle: StartupState = {
		ready: false,
		recovery: false,
		busy: false,
		stage: null,
		selected_path: null,
		configured_path: null,
		default_directory: "C:\\学习数据 📚\\资料库",
		retry_current_path: null,
		error: null,
		warning: null,
	};
	let state: StartupState = {
		...idle,
		busy: true,
		stage: { name: "检查原配置的数据位置", target: path, elapsed_ms: 3000 },
	};
	let available = true;
	const submissions: string[] = [];
	const browsePaths: (string | null | undefined)[] = [];
	let timedOut = false;
	let refreshedAfterTimeout = false;
	fixture.startupFetch = async (input, init) => {
		if (input === "/_startup/state") {
			if (timedOut) refreshedAfterTimeout = true;
			if (!available) throw new TypeError("offline");
			return Response.json(state);
		}
		if (input === "/_startup/fs/list") {
			const { path, extensions } = JSON.parse(
				String(init?.body),
			) as ListingRequest;
			browsePaths.push(path);
			check(
				extensions?.join(",") === "db,sqlite*" &&
					new Headers(init?.headers).get("X-Folio-Startup-Token") ===
						"test-nonce",
				"Startup browsing uses the database filter and nonce",
			);
			const browsingArchive = path === archiveDirectory;
			const listing: DirectoryListing = {
				current_path: browsingArchive ? archiveDirectory : databaseDirectory,
				parent_path: browsingArchive ? databaseDirectory : "C:\\学习数据 📚",
				roots: ["C:\\"],
				entries: browsingArchive
					? []
					: [
							{
								name: "备份",
								path: archiveDirectory,
								kind: "directory",
								size_bytes: null,
								modified_at: null,
								readable: true,
							},
							{
								name: "旧库.sqlite2",
								path: alternateDatabase,
								kind: "file",
								size_bytes: 32,
								modified_at: null,
								readable: true,
							},
						],
				truncated: false,
			};
			return Response.json(listing);
		}
		check(input === "/_startup/select", `Unexpected request ${input}`);
		check(init?.signal, "Selection request should have a timeout signal");
		submissions.push(String(init.body));
		state = {
			...idle,
			busy: true,
			stage: { name: "迁移学习数据库", target: path, elapsed_ms: 11000 },
		};
		const signal = init.signal;
		return new Promise<Response>((_resolve, reject) => {
			signal.addEventListener(
				"abort",
				() => {
					timedOut = true;
					reject(signal.reason);
				},
				{ once: true },
			);
		});
	};

	const frame = document.createElement("iframe");
	frame.style.cssText = "width:100%;height:680px;border:0";
	frame.srcdoc = startupPage
		.replaceAll("__FOLIO_STARTUP_NONCE__", "test-nonce")
		.replace(
			'<script nonce="test-nonce">',
			`<script>window.fetch = parent.startupFetch;
const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = duration => originalTimeout(duration === 10000 ? 200 : duration);
</script><script nonce="test-nonce">`,
		);
	container.append(frame);
	const button = (id: string) =>
		frame.contentDocument?.querySelector<HTMLButtonElement>(`#${id}`);
	const text = (id: string) =>
		frame.contentDocument?.getElementById(id)?.textContent ?? "";
	const input = (id: string) =>
		frame.contentDocument?.querySelector<HTMLInputElement>(`#${id}`);
	const matchingEntry = (name: string) =>
		[
			...(frame.contentDocument?.querySelectorAll<HTMLButtonElement>(
				"#browser-entries button",
			) ?? []),
		].find((entry) => entry.textContent.startsWith(name));
	try {
		await until(
			() => text("status").includes("检查原配置"),
			"Automatic startup stage is shown",
		);
		check(
			button("default")?.disabled,
			"Selection unavailable during automatic startup",
		);
		state = idle;
		await until(
			() => button("default")?.disabled === false,
			"Selection is available when idle",
		);
		button("browse")?.click();
		await until(
			() => input("browser-path")?.value === databaseDirectory,
			"Browse opens on the home listing",
		);
		matchingEntry("备份")?.click();
		await until(
			() =>
				input("browser-path")?.value === archiveDirectory &&
				button("browser-up")?.disabled === false,
			"Directory entry navigates into that directory",
		);
		button("browser-up")?.click();
		await until(
			() => !!matchingEntry("旧库.sqlite2"),
			"Parent navigation returns to its database listing",
		);
		matchingEntry("旧库.sqlite2")?.click();
		await until(
			() => frame.contentDocument?.activeElement === button("browse"),
			"Choosing a database restores focus to the browse button",
		);
		check(
			input("directory")?.value === alternateDatabase &&
				submissions.at(0) === undefined,
			"Choosing a database fills the path without opening the database",
		);
		check(
			browsePaths.join(",") ===
				[null, archiveDirectory, databaseDirectory].join(","),
			"Browsing requests only the directories in the user's navigation",
		);
		button("default")?.click();
		await until(
			() => refreshedAfterTimeout && text("status").includes("迁移学习数据库"),
			"Timed out submission checks state and displays the running migration",
		);
		check(
			text("target") === path && text("elapsed").includes("11 秒"),
			"Stage shows target and elapsed time",
		);
		check(
			button("default")?.disabled,
			"Selection stays disabled while the server is busy",
		);
		button("default")?.click();
		check(
			submissions.length === 1,
			"A timed-out submission must not send another POST",
		);
		available = false;
		await until(
			() => button("reload-state")?.hidden === false,
			"A failed status check offers a reload",
		);
		check(
			button("default")?.disabled,
			"Unconfirmed state keeps selection disabled",
		);
		state = {
			...idle,
			ready: true,
			selected_path: path,
			warning: "下次启动时可能需要重新选择数据目录。",
		};
		available = true;
		button("reload-state")?.click();
		await until(
			() => text("title") === "应用已启动",
			"Manual check displays actual ready state",
		);
		check(
			text("ready-path") === path && text("warning").includes("重新选择"),
			"Ready state keeps the selected path and warning",
		);
		check(
			submissions.length === 1,
			"Status recovery did not submit another operation",
		);
		return "PASS startup browsing, stage, timeout, state recovery, and duplicate submission guard";
	} finally {
		delete fixture.startupFetch;
		frame.remove();
	}
}
