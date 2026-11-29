import startupPage from "../../backend/static/startup/index.html?raw";
import type { components } from "../src/api/schema";
import type { BrowserHarness } from "./harness";

type StartupState = components["schemas"]["StartupState"];
type PickRequest = components["schemas"]["PickRequest"];
type StartupSelection = components["schemas"]["StartupSelection"];

export async function startupPageRegression(harness: BrowserHarness) {
	const { container, until } = harness;
	const check: BrowserHarness["check"] = harness.check;
	const fixture = window as Window & { startupFetch?: typeof fetch };
	const path = "C:\\学习数据 📚\\资料库\\app.db";
	const databaseDirectory = "C:\\学习数据 📚\\资料库";

	const customDirectory = `${databaseDirectory}\\日本語`;
	const manualDirectory = `${databaseDirectory}\\手动目录`;
	const alternateDatabase = `${databaseDirectory}\\旧库.sqlite3`;
	const idle: StartupState = {
		ready: false,
		recovery: false,
		busy: false,
		stage: null,
		selected_path: null,
		configured_path: null,
		default_directory: databaseDirectory,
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
	const submissions: StartupSelection[] = [];
	const retries: string[] = [];
	const submissionCount = () => submissions.length;
	let stallSelection = false;
	const picks: PickRequest[] = [];
	let pending:
		| { signal: AbortSignal; resolve: (response: Response) => void }
		| undefined;
	let timedOut = false;
	let refreshedAfterTimeout = false;
	fixture.startupFetch = async (input, init) => {
		if (input === "/_startup/state") {
			if (timedOut) refreshedAfterTimeout = true;
			if (!available) throw new TypeError("offline");
			return Response.json(state);
		}
		if (input === "/_startup/fs/pick") {
			const criteria = JSON.parse(String(init?.body)) as PickRequest;
			picks.push(criteria);
			const signal = init?.signal;
			check(
				signal &&
					new Headers(init?.headers).get("X-Folio-Startup-Token") ===
						"test-nonce",
				"Picker uses abort signal and startup nonce",
			);
			return new Promise<Response>((resolve) => {
				pending = { signal, resolve };
			});
		}
		check(init?.signal, "Selection request should have a timeout signal");
		if (input === "/_startup/retry" || input === "/_startup/retry-current") {
			retries.push(input);
			check(init.body === undefined, "Retry acts on the stored location");
			return Response.json(state);
		}
		check(input === "/_startup/select", `Unexpected request ${input}`);
		submissions.push(JSON.parse(String(init.body)) as StartupSelection);
		if (!stallSelection) return Response.json(state);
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
	const visible = (id: string) => {
		const element = frame.contentDocument?.getElementById(id);
		return Boolean(element && !element.closest("[hidden]"));
	};
	const setPath = (value: string) => {
		const field = input("directory");
		check(field, "Path input is available");
		field.value = value;
		field.dispatchEvent(new Event("input"));
	};
	try {
		await until(
			() => text("status").includes("检查原配置"),
			"Automatic startup stage is shown",
		);
		check(!visible("new"), "Selection unavailable during automatic startup");
		state = idle;
		await until(() => visible("new"), "Welcome is shown when idle");
		check(
			text("new").includes("开始使用") &&
				button("new")?.disabled === false &&
				input("directory")?.value === databaseDirectory &&
				visible("show-existing") &&
				!visible("pick-file") &&
				!visible("existing") &&
				!visible("default"),
			"Welcome offers one primary action using the default path, with existing data as a separate view",
		);
		check(
			!submissionCount() && !picks.length,
			"Welcome does not create a library or open a system panel",
		);
		button("new")?.click();
		check(
			submissionCount() === 1 &&
				submissions.at(0)?.mode === "new" &&
				submissions.at(0)?.directory === databaseDirectory,
			"One click submits the default path for creation",
		);
		await until(
			() => visible("pick-directory"),
			"Welcome actions are available again in the fixture",
		);
		check(
			!frame.contentDocument?.querySelector("dialog"),
			"No web file browser is mounted",
		);

		button("pick-directory")?.click();
		check(
			picks.at(-1)?.mode === "directory" &&
				picks.at(-1)?.initial_path === databaseDirectory &&
				!picks.at(-1)?.extensions?.length,
			"Change directory starts at the current path, with no file filter",
		);
		pending?.resolve(
			Response.json({ status: "selected", path: customDirectory }),
		);
		await until(
			() => input("directory")?.value === customDirectory,
			"Directory fills the input",
		);
		check(
			submissionCount() === 1,
			"Choosing a directory does not create a library",
		);
		button("pick-directory")?.click();
		pending?.resolve(Response.json({ status: "cancelled", path: null }));
		await until(
			() => button("pick-directory")?.disabled === false,
			"System cancellation returns control",
		);
		check(
			input("directory")?.value === customDirectory,
			"System cancel preserves input",
		);

		button("pick-directory")?.click();
		const welcomePick = pending;
		button("show-existing")?.click();
		check(
			welcomePick?.signal.aborted,
			"Opening the existing library view aborts the picker",
		);
		welcomePick?.resolve(Response.json({ status: "selected", path: "stale" }));
		await until(
			() => visible("pick-file") && visible("existing"),
			"Existing library view is shown",
		);
		check(
			!visible("new") &&
				input("directory")?.value === "" &&
				button("existing")?.disabled,
			"Existing libraries have their own input and explicit submit action",
		);
		setPath(customDirectory);
		button("pick-file")?.click();
		check(
			picks.at(-1)?.initial_path === customDirectory &&
				picks.at(-1)?.extensions?.join(",") === ".db,.sqlite,.sqlite3",
			"File request uses the existing library draft and database types",
		);
		const originalPick = pending;
		setPath(manualDirectory);
		check(originalPick?.signal.aborted, "Editing the path aborts the picker");
		button("pick-file")?.click();
		pending?.resolve(
			Response.json({ status: "selected", path: alternateDatabase }),
		);
		await until(
			() => input("directory")?.value === alternateDatabase,
			"File fills the input",
		);
		originalPick?.resolve(Response.json({ status: "selected", path: "stale" }));
		await new Promise((resolve) => setTimeout(resolve, 0));
		check(
			input("directory")?.value === alternateDatabase &&
				submissionCount() === 1,
			"Late results cannot overwrite a later choice and choosing never opens a database",
		);
		button("back")?.click();
		check(
			input("directory")?.value === customDirectory,
			"Back restores the new library draft",
		);
		button("pick-directory")?.click();
		pending?.resolve(
			Response.json({ detail: "系统窗口不可用。" }, { status: 503 }),
		);
		await until(
			() => text("pick-error").includes("粘贴"),
			"Failure points to manual input",
		);
		check(
			input("directory")?.value === customDirectory,
			"Failed picker preserves input",
		);
		setPath(manualDirectory);
		button("new")?.click();
		check(
			submissionCount() === 2 &&
				submissions.at(1)?.mode === "new" &&
				submissions.at(1)?.directory === manualDirectory,
			"Start uses a pasted directory",
		);
		await until(
			() => visible("show-existing"),
			"Welcome is available after the fixture responds",
		);
		button("show-existing")?.click();
		check(
			input("directory")?.value === alternateDatabase,
			"Switching back restores the existing library draft",
		);
		button("pick-directory")?.click();
		frame.contentWindow?.dispatchEvent(new Event("pagehide"));
		check(pending?.signal.aborted, "Page exit aborts the picker");
		setPath(path);
		button("pick-file")?.click();
		stallSelection = true;
		button("existing")?.click();
		check(
			pending?.signal.aborted,
			"Submitting the existing library aborts the picker",
		);
		pending?.resolve(Response.json({ status: "selected", path: "stale" }));
		check(
			submissionCount() === 3 &&
				submissions.at(2)?.mode === "existing" &&
				submissions.at(2)?.directory === path,
			"Explicit open submits the pasted database path",
		);
		await until(
			() => refreshedAfterTimeout && text("status").includes("迁移学习数据库"),
			"Timed out submission checks state and displays the running migration",
		);
		check(
			text("target") === path && text("elapsed").includes("11 秒"),
			"Stage shows target and elapsed time",
		);
		check(
			!visible("existing") && button("existing")?.disabled,
			"Selection stays disabled while the server is busy",
		);
		button("existing")?.click();
		check(
			submissionCount() === 3,
			"A timed-out submission must not send another POST",
		);

		available = false;
		await until(
			() => button("reload-state")?.hidden === false,
			"A failed status check offers a reload",
		);
		check(
			!visible("new") && button("existing")?.disabled,
			"Unconfirmed state keeps selection disabled",
		);
		state = {
			...idle,
			recovery: true,
			selected_path: alternateDatabase,
			configured_path: path,
			retry_current_path: alternateDatabase,
			error: "无法访问学习库。",
		};
		available = true;
		button("reload-state")?.click();
		await until(
			() => visible("retry"),
			"Startup enters recovery without showing the welcome view",
		);
		check(
			text("configured-path") === path &&
				text("retry-current-path") === alternateDatabase &&
				text("error") === "无法访问学习库。" &&
				visible("default") &&
				!visible("show-existing") &&
				!visible("back"),
			"Recovery keeps the current and configured paths, diagnosis and alternate actions",
		);
		button("retry-current")?.click();
		await until(
			() => visible("retry"),
			"Retry current returns recovery in the fixture",
		);
		state = {
			...idle,
			ready: true,
			selected_path: path,
			warning: "下次启动时可能需要重新选择数据目录。",
		};
		button("retry")?.click();
		await until(
			() => text("title") === "应用已启动",
			"Retry displays actual ready state",
		);
		check(
			text("ready-path") === path && text("warning").includes("重新选择"),
			"Ready state keeps the selected path and warning",
		);
		check(
			submissionCount() === 3 &&
				retries.join(" ") === "/_startup/retry-current /_startup/retry",
			"Recovery uses the corresponding retry endpoints without resubmitting a selection",
		);
		return "PASS startup welcome, existing library, native selection, timeout and recovery";
	} finally {
		delete fixture.startupFetch;
		frame.remove();
	}
}
