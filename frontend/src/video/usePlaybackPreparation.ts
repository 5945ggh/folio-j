import {
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { RequestError } from "../content";
import {
	cancelPlaybackJob,
	createPlaybackPlan,
	getPlaybackJob,
	type PlaybackJobResponse,
	type PlaybackPlanResponse,
	type PlaybackPreparing,
	type PlaybackReady,
} from "./api";
import { detectBrowserCapabilities } from "./browser-capabilities";

export type PlaybackPreparation =
	| Exclude<PlaybackPlanResponse, PlaybackReady>
	| (PlaybackReady & { streamInstance: number })
	| { status: "idle" | "checking" }
	| { status: "error"; error: Error }
	| (Omit<PlaybackPreparing, "status"> & {
			status: "cancelled" | "failed";
			error: string | null;
	  });

type PlanOptions = {
	mode?: "keep" | "automatic" | "compatible";
	play?: "paused" | "after-preparation" | "resume";
};

function jobPreparation(
	plan: PlaybackPreparing,
	job: PlaybackJobResponse,
): PlaybackPreparation {
	if (job.status === "failed" || job.status === "cancelled") {
		return { ...plan, status: job.status, error: job.error };
	}
	return {
		...plan,
		stage: job.stage ?? plan.stage,
		progress: job.progress ?? plan.progress,
	};
}

const pollIntervalMs = 650;

export function usePlaybackPreparation({
	id,
	active,
	activation,
	isViewActive,
	flushBindingPreferences,
	refetchPlayer,
	freshPlayer,
	shouldStayPaused,
	resumeIntent,
	pauseForReplacement,
	resetStream,
	clearMediaError,
}: {
	id: string;
	active: boolean;
	activation: number;
	isViewActive: () => boolean;
	flushBindingPreferences: () => Promise<unknown> | undefined;
	refetchPlayer: () => Promise<
		{ isError: true; error: Error } | { isError: false }
	>;
	freshPlayer: boolean;
	shouldStayPaused: () => boolean;
	resumeIntent: RefObject<boolean>;
	pauseForReplacement: () => void;
	resetStream: () => void;
	clearMediaError: () => void;
}) {
	const [preparation, setPreparation] = useState<PlaybackPreparation>({
		status: "idle",
	});
	const work = useRef<{
		request?: AbortController;
		timer?: ReturnType<typeof setTimeout>;
		autoPlayAfterPreparation?: boolean;
		readyStream?: string;
	}>({});
	const compatible = useRef(false);
	const streamInstance = useRef(0);
	const cancelResume = useCallback(() => {
		work.current.autoPlayAfterPreparation = false;
		resumeIntent.current = false;
	}, [resumeIntent]);

	const captureCurrent = useCallback(() => {
		const captured = work.current;
		return () => isViewActive() && work.current === captured;
	}, [isViewActive]);

	const interrupt = useCallback(() => {
		const previous = work.current;
		work.current = {};
		previous.request?.abort();
		clearTimeout(previous.timer);
		resumeIntent.current = false;
		pauseForReplacement();
		return captureCurrent();
	}, [captureCurrent, pauseForReplacement, resumeIntent]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: A visibility or activation change retires all work from the previous visible session.
	useLayoutEffect(() => {
		return () => {
			interrupt();
		};
	}, [active, activation, interrupt]);

	const prepare = useCallback(
		async function prepare({
			mode = "keep",
			play = "after-preparation",
		}: PlanOptions = {}): Promise<void> {
			if (!isViewActive()) return;
			const current = interrupt();
			if (shouldStayPaused()) play = "paused";
			const requestWork = work.current;
			const controller = new AbortController();
			requestWork.request = controller;
			if (mode !== "keep") compatible.current = mode === "compatible";
			resumeIntent.current = play === "resume";
			requestWork.autoPlayAfterPreparation = play === "after-preparation";
			resetStream();
			clearMediaError();
			setPreparation({ status: "checking" });

			try {
				const capabilities = await detectBrowserCapabilities();
				if (!current()) return;
				const plan = await createPlaybackPlan(
					id,
					{ capabilities, force_transcode: compatible.current },
					controller.signal,
				);
				if (!current()) return;
				if (plan.status === "ready") {
					requestWork.readyStream = plan.stream_url;
					setPreparation({ ...plan, streamInstance: ++streamInstance.current });
					return;
				}
				if (plan.status === "preparing" && requestWork.autoPlayAfterPreparation)
					resumeIntent.current = true;
				clearMediaError();
				setPreparation(plan);
				if (plan.status !== "preparing") return;

				const poll = async () => {
					if (!current()) return;
					try {
						const job = await getPlaybackJob(
							id,
							plan.job_id,
							controller.signal,
						);
						if (!current()) return;
						if (job.status === "ready") {
							// Resolve the stream again with the same force setting and current play intent.
							void prepare({
								play: resumeIntent.current ? "resume" : "paused",
							});
							return;
						}
						setPreparation(jobPreparation(plan, job));
						if (job.status !== "preparing") return;
					} catch (error) {
						if (!current()) return;
						if (
							error instanceof RequestError &&
							(error.status === 404 || error.status === 409)
						) {
							setPreparation({ status: "error", error });
							return;
						}
					}
					requestWork.timer = setTimeout(() => void poll(), pollIntervalMs);
				};
				void poll();
			} catch (cause) {
				if (!current()) return;
				setPreparation({
					status: "error",
					error:
						cause instanceof Error ? cause : new Error("获取播放计划失败。"),
				});
			}
		},
		[
			id,
			isViewActive,
			interrupt,
			resumeIntent,
			resetStream,
			clearMediaError,
			shouldStayPaused,
		],
	);

	const activated = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: A new host activation revalidates playback even if the view stayed mounted.
	useEffect(() => {
		if (!active) return;
		const returning = activated.current;
		activated.current = true;
		const current = captureCurrent();
		const activationWork = work.current;
		activationWork.autoPlayAfterPreparation = !returning && !shouldStayPaused();
		void (async () => {
			await flushBindingPreferences();
			if (!current()) return;
			if (returning && !freshPlayer) {
				const fresh = await refetchPlayer();
				if (!current()) return;
				if (fresh.isError) {
					setPreparation({ status: "error", error: fresh.error });
					return;
				}
			}
			void prepare({
				play: activationWork.autoPlayAfterPreparation
					? "after-preparation"
					: "paused",
			});
		})();
	}, [
		active,
		activation,
		captureCurrent,
		flushBindingPreferences,
		prepare,
		refetchPlayer,
		freshPlayer,
		shouldStayPaused,
	]);

	async function cancelJob() {
		if (!isViewActive() || preparation.status !== "preparing") return;
		const current = interrupt();
		try {
			// A cancellation already sent may finish after the view or job changes.
			const job = await cancelPlaybackJob(id, preparation.job_id);
			if (!current()) return;
			if (job.status === "ready") void prepare({ play: "paused" });
			else setPreparation(jobPreparation(preparation, job));
		} catch (cause) {
			if (!current()) return;
			setPreparation({
				status: "error",
				error: cause instanceof Error ? cause : new Error("取消准备失败。"),
			});
		}
	}

	const isCurrentStream = useCallback(
		(url: string) => work.current.readyStream === url && isViewActive(),
		[isViewActive],
	);
	return {
		preparation,
		prepare,
		cancelJob,
		cancelResume,
		beginBindingChange: interrupt,
		isCurrentStream,
	};
}
