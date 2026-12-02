import { useQueryClient } from "@tanstack/react-query";
import type { Message } from "../src/chat/api";
import type { BrowserHarness } from "./harness";
import { materialSegment } from "./segment-materials";
import { makeThread, provider, settings } from "./workbench";

export async function workbenchHistory(h: BrowserHarness) {
	const { Workbench } = await import("../src/chat/Workbench");
	const { chatKeys } = await import("../src/chat/api");
	const { container, mount, until, inputValue, mock } = h;
	const check: BrowserHarness["check"] = h.check;
	const thread = makeThread();
	const timestamp = thread.created_at;
	const firstPageSize = 50;
	const historySize = 57;
	const olderCount = historySize - firstPageSize;
	const failedIndex = historySize - 1;
	const messages: Message[] = Array.from(
		{ length: historySize },
		(_, index) => ({
			id: `history-${index}`,
			thread_id: thread.id,
			job_id: `job-${index}`,
			ordinal: 100 + 2 * index,
			role: "assistant",
			status: index === failedIndex ? "failed" : "complete",
			content: `## 历史回复 ${index}\n\n日语的**离线讲解**。`,
			created_at: timestamp,
			updated_at: timestamp,
			job_summary: {
				artifacts:
					index === olderCount
						? [{ analysis_id: "saved", revision_id: "old-revision" }]
						: [],
				error: index === failedIndex ? "历史失败原因" : null,
				retry:
					index === failedIndex ? { question: "历史原问题\n\n旧补充" } : null,
			},
		}),
	);
	const historyRequests: URLSearchParams[] = [];
	let jobGets = 0;
	let opened = "";
	mock(async (request) => {
		const url = new URL(request.url);
		if (url.pathname === "/api/settings") return Response.json(settings);
		if (url.pathname === "/api/providers") return Response.json([provider]);
		if (url.pathname === "/api/segments/segment/threads")
			return Response.json({ items: [thread], next_cursor: null });
		if (url.pathname === "/api/threads/thread") return Response.json(thread);
		if (
			request.method === "GET" &&
			url.pathname === "/api/threads/thread/messages"
		) {
			const query = url.searchParams;
			historyRequests.push(query);
			const limit = Number(query.get("limit") ?? 50);
			const before = Number(query.get("before_ordinal") ?? Infinity);
			const after = Number(query.get("after_ordinal") ?? 0);
			const backwards = query.get("direction") === "backward";
			const eligible = messages.filter(({ ordinal }) =>
				backwards ? ordinal < before : ordinal > after,
			);
			const page = backwards
				? eligible.slice(-limit)
				: eligible.slice(0, limit);
			return Response.json({
				items: page,
				next_cursor:
					eligible.length > limit
						? (backwards ? page[0] : page.at(-1))?.ordinal
						: null,
			});
		}
		if (request.method === "GET" && url.pathname.startsWith("/api/jobs/")) {
			jobGets++;
			return Response.json({ detail: "历史不应查询完整任务" }, { status: 404 });
		}
		throw new Error(`Unexpected history request ${request.url}`);
	});
	function Screen() {
		const client = useQueryClient();
		return (
			<div style={{ height: "700px" }}>
				<button
					type="button"
					onClick={() => {
						const sample = messages[0];
						check(sample, "Missing sample message");
						for (let index = historySize; index < historySize + 2; index++)
							messages.push({
								...sample,
								id: `new-${index}`,
								job_id: `new-job-${index}`,
								ordinal: sample.ordinal + 2 * index,
								content: `## 新回复 ${index}`,
							});
						void client.invalidateQueries({
							queryKey: chatKeys.messages(thread.id),
						});
					}}
				>
					刷新新增消息
				</button>
				<Workbench
					segment={materialSegment}
					explainToken={null}
					selectedThreadId="thread"
					onSelectThread={() => {}}
					onSubmissionStarted={() => {}}
					onJobAccepted={() => {}}
					onOpenArtifact={(analysis, revision) => {
						opened = `${analysis}/${revision}`;
					}}
				/>
			</div>
		);
	}
	const dispose = await mount(<Screen />);
	const headings = () =>
		[...container.querySelectorAll(".chat-message.assistant h2")].map(
			(node) => node.textContent,
		);
	const expectedHeadings = Array.from(
		{ length: historySize + 2 },
		(_, index) => `${index < historySize ? "历史回复" : "新回复"} ${index}`,
	);
	const moreHistory = () =>
		[...container.querySelectorAll("button")].find(
			(button) => button.textContent === "加载更早消息",
		);
	function checkHistoryRequest(index: number, before: number | undefined) {
		const query = historyRequests[index];
		check(query, `Missing history GET ${index + 1}`);
		check(
			query.get("limit") === String(firstPageSize),
			`History GET ${index + 1} must request limit=${firstPageSize}, got ${query.get("limit")}`,
		);
		check(
			query.get("direction") === "backward" &&
				query.get("before_ordinal") ===
					(before === undefined ? null : String(before)),
			`History GET ${index + 1} must read backward from ${before ?? "the newest message"}, got ${query}`,
		);
	}
	async function checkHeadings(expected: string[], stage: string) {
		await until(
			() => {
				const actual = headings();
				return (
					actual.length === expected.length && actual.at(-1) === expected.at(-1)
				);
			},
			`${stage} must display ${expected.length} replies ending at ${expected.at(-1)}`,
		);
		const actual = headings();
		check(
			expected.every((heading, index) => actual[index] === heading),
			`${stage} must show each expected reply once, in chronological order: ${actual.join(", ")}`,
		);
	}
	try {
		await until(
			() => historyRequests.length > 0,
			"Opening a thread must request message history",
		);
		checkHistoryRequest(0, undefined);
		await checkHeadings(
			expectedHeadings.slice(olderCount, historySize),
			"First page",
		);
		check(
			jobGets === 0,
			`Opening the latest ${firstPageSize} replies made ${jobGets} extra Job GETs`,
		);
		check(
			historyRequests.length === 1,
			"History must wait for explicit pagination",
		);
		const artifact = container.querySelector<HTMLButtonElement>(
			".chat-artifact-button",
		);
		check(artifact, "Old saved artifact must remain available");
		artifact.click();
		check(
			opened === "saved/old-revision",
			"Artifact must preserve exact historic revision",
		);
		check(
			container.textContent?.includes("历史失败原因"),
			"Historic failure reason must remain visible",
		);
		const retry = [...container.querySelectorAll("button")].find((button) =>
			button.textContent?.includes("把原问题放回输入框"),
		);
		check(retry, "Historic retry must remain available");
		retry.click();
		await until(
			() =>
				container.querySelector<HTMLTextAreaElement>("#chat-question")
					?.value === "历史原问题\n\n旧补充",
			"Retry must visibly restore original question and instructions",
		);
		const more = moreHistory();
		check(more, "Older history must have explicit pagination");
		more.click();
		await checkHeadings(
			expectedHeadings.slice(0, historySize),
			"Loaded history",
		);
		check(
			Number(historyRequests.length) === 2,
			"Explicit pagination must request one older page",
		);
		checkHistoryRequest(1, messages[olderCount]?.ordinal);
		check(!moreHistory(), "The oldest page must end pagination");
		const refresh = [...container.querySelectorAll("button")].find(
			(button) => button.textContent === "刷新新增消息",
		);
		check(refresh, "Missing refresh control");
		refresh.click();
		await checkHeadings(expectedHeadings, "Refreshed history");
		check(
			jobGets === 0,
			`Loading or refreshing history made ${jobGets} extra Job GETs`,
		);
		const input =
			container.querySelector<HTMLTextAreaElement>("#chat-question");
		check(input, "Missing question input");
		inputValue(input, "仍可输入新问题");
		return "workbench history: latest 50 replies; explicit older page and ordered refresh without duplicates; exact artifact revision; failure retry; zero Job GETs";
	} finally {
		dispose();
	}
}
