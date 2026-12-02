import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { translationActivityKey } from "../src/materials/chapter-translations-query";
import { translationReferenceKey } from "../src/materials/study-translation";
import { useVideoStudyTranslation } from "../src/materials/video-study-translations-query";
import type {
	TranslationInput,
	TranslationSettings,
	TranslationTask,
} from "../src/translation/api";
import { createTranslationSessions } from "../src/translation/session";
import { translationQueryAdapter } from "../src/translation/session-react";
import { targetIdentity } from "../src/translation/state";
import type { PrimaryPlayerCue } from "../src/video/api";
import { timedTextReference } from "../src/video/study-selection";
import { type BrowserHarness, readGate } from "./harness";

export async function videoTranslationSessionRaces(
	h: BrowserHarness,
	cues: PrimaryPlayerCue[],
	settings: TranslationSettings,
) {
	const check: BrowserHarness["check"] = h.check;
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const cueReference = (index: number) =>
		timedTextReference(
			"video-1",
			"ver-1",
			cues,
			{ index, offset: 0 },
			{ index, offset: 1 },
		);
	const target = { reference: cueReference(0), primaryCues: cues };
	const draftReference = cueReference(1);
	const identity = await targetIdentity(target.reference);
	const latePost = readGate(),
		firstPage = readGate();
	const requests: TranslationInput[] = [];
	let accepted: TranslationTask | null = null;
	let scans = 0,
		deletions = 0;
	h.mock(async (request) => {
		const url = new URL(request.url);
		if (url.pathname === "/api/settings/translation")
			return Response.json(settings);
		if (
			url.pathname === `/api/materials/video-1/translations/${identity}` &&
			request.method === "DELETE"
		) {
			if (++deletions === 1)
				return Response.json({ detail: "删除失败" }, { status: 503 });
			check(accepted, "The previous page's POST already reached the server");
			const taskId = accepted.id;
			accepted = null;
			return Response.json({
				identity_sha256: identity,
				task_ids: [taskId],
				cancelled_task_ids: [taskId],
				result_ids: [],
			});
		}
		check(
			url.pathname === "/api/materials/video-1/translations",
			`Unexpected ${url.pathname}`,
		);
		if (request.method === "POST") {
			const input: TranslationInput = await request.json();
			requests.push(input);
			accepted = {
				...input,
				id: `task-${requests.length}`,
				material_id: "video-1",
				status: "queued",
				run_id: null,
				result_id: null,
				error: null,
				created_at: "2026-12-02T00:00:00Z",
			};
			const receipt = Response.json(accepted);
			if (requests.length === 1) await latePost.promise;
			return receipt;
		}
		const page = Response.json({
			tasks: accepted ? [accepted] : [],
			results: [],
			next_offset: null,
		});
		if (!url.searchParams.has("identity_sha256") && ++scans === 1)
			await firstPage.promise;
		return page;
	});
	function OtherDraft() {
		const scan = useVideoStudyTranslation(
			"src-1",
			draftReference,
			translationReferenceKey(draftReference),
			null,
			true,
		);
		return <output>{scan.noMatch ? "已核对" : "核对中"}</output>;
	}
	const oldRegistry = createTranslationSessions(
		translationQueryAdapter(client),
	);
	const leave = oldRegistry.bindOwner();
	const old = oldRegistry.forTarget("src-1", target);
	let dispose: (() => void) | undefined,
		leaveReopened: (() => void) | undefined;
	try {
		await old.open({ kind: "history" });
		const late = old.execute({ kind: "translate" });
		await h.until(
			() => requests.length === 1,
			"Old video POST accepted, response held",
		);
		leave();
		const reopened = createTranslationSessions(translationQueryAdapter(client));
		leaveReopened = reopened.bindOwner();
		const current = reopened.forTarget("src-1", target);
		await current.open({ kind: "history" });
		dispose = await h.mount(
			<QueryClientProvider client={client}>
				<OtherDraft />
			</QueryClientProvider>,
		);
		await h.until(
			() => scans === 1,
			"Another draft is awaiting its first history page",
		);
		const failure = await current.remove().then(
			() => null,
			(error: Error) => error,
		);
		check(
			failure &&
				current.getSnapshot().error === failure &&
				failure.message.includes("删除失败"),
			"Deletion failure remains visible to the session",
		);
		await h.until(
			() =>
				scans === 2 &&
				h.container.querySelector("output")?.textContent === "已核对",
			"Failed deletion refetches the interrupted active candidate query",
		);
		firstPage.release();
		const removed = await current.remove();
		check(
			removed.task_ids.includes("task-1"),
			"Reopened registry removed the accepted task",
		);
		latePost.release();
		await late;
		const activity = client.getQueryData<{ tasks: TranslationTask[] }>(
			translationActivityKey("video-1"),
		);
		check(
			!client.getQueryData(["translation-task", "task-1"]) &&
				!activity?.tasks.some((task) => task.id === "task-1") &&
				!old.getSnapshot().acceptedTaskId,
			"Late queued receipt cannot revive the removed task",
		);
		const outcome = await current.execute({ kind: "translate" });
		check(
			outcome.kind === "accepted" &&
				outcome.taskId === "task-2" &&
				requests[0]?.request_id !== requests[1]?.request_id,
			"Explicit translation after deletion is not busy and uses a new request",
		);
		return "Cross-session deletion ignores a late POST and a failed deletion resumes the other draft's pending scan";
	} finally {
		firstPage.release();
		latePost.release();
		leave();
		leaveReopened?.();
		dispose?.();
		client.clear();
	}
}
