import type { components } from "../api/schema";
import type { VideoPlayerBinding } from "../video/api.ts";
import type { AnkiFieldDefinition } from "./api.ts";
import {
	type AnkiDraftValues,
	fieldValueKey,
	mediaFileIssue,
} from "./draft.ts";

export type MediaKind = "audio" | "image" | "video";
export type MediaTiming = {
	before: number;
	after: number;
	frameMs: number | null;
};
export const defaultTiming: MediaTiming = {
	before: 0,
	after: 0,
	frameMs: null,
};
export type CheckedBinding = VideoPlayerBinding & { audioStreamIndex?: number };
export type BindingCheck =
	| { binding: CheckedBinding }
	| { issue: string; recovery?: "binding" };
export function resolveReadyStreamBinding(
	knownBindings: ReadonlyMap<number, VideoPlayerBinding>,
	plan: {
		status: string;
		binding_revision?: number | null;
		streamInstance?: number;
	},
	previous: { instance: number; binding: VideoPlayerBinding } | null,
) {
	if (plan.status !== "ready" || plan.streamInstance === undefined)
		return previous;
	if (previous?.instance === plan.streamInstance) return previous;
	const binding =
		plan.binding_revision == null
			? undefined
			: knownBindings.get(plan.binding_revision);
	return binding ? { instance: plan.streamInstance, binding } : previous;
}
export function matchesPlaybackStream(
	origin: VideoPlayerBinding | null,
	selected: number | null,
	binding: CheckedBinding | null,
) {
	if (
		!origin ||
		!binding ||
		origin.media_path !== binding.media_path ||
		origin.media_fingerprint !== binding.media_fingerprint
	)
		return false;
	const audio = binding.probe.streams?.filter(
		(stream) => stream.codec_type === "audio",
	);
	const track =
		binding.preferred_audio_stream ??
		binding.audioStreamIndex ??
		audio?.find((stream) => stream.is_default)?.index ??
		audio?.[0]?.index ??
		(binding.preferred_audio_stream === origin.preferred_audio_stream
			? selected
			: null);
	return track === selected;
}
export function checkedBinding(
	binding: VideoPlayerBinding | null,
	plan: {
		status: string;
		binding_revision?: number | null;
		selected_audio_stream?: number | null;
	},
): CheckedBinding | null {
	if (!binding) return null;
	const selected = plan.selected_audio_stream;
	if (
		plan.status === "ready" &&
		plan.binding_revision === binding.binding_revision &&
		selected != null &&
		(binding.preferred_audio_stream === null ||
			binding.preferred_audio_stream === selected)
	)
		return { ...binding, audioStreamIndex: selected };
	return binding;
}
export async function verifyVideoBinding(
	flush: () => Promise<boolean> | undefined,
	read: () => CheckedBinding | null | Promise<CheckedBinding | null>,
): Promise<BindingCheck> {
	try {
		if ((await flush()) === false)
			return {
				issue: "字幕同步或音轨偏好未保存，已暂停截取。请核对绑定后重试。",
				recovery: "binding",
			};
		const binding = await read();
		return binding
			? { binding }
			: {
					issue:
						"纯字幕模式无可截取的视频。可关联视频，或直接使用文本和手动附件。",
					recovery: "binding",
				};
	} catch {
		return {
			issue: "无法核验视频绑定，请刷新核验后重试。",
			recovery: "binding",
		};
	}
}

export function bindingSignature(binding: CheckedBinding) {
	const audio = binding.probe.streams?.filter(
		(stream) => stream.codec_type === "audio",
	);
	return JSON.stringify([
		binding.media_path,
		binding.media_fingerprint,
		binding.sync_offset_ms,
		binding.preferred_audio_stream,
		binding.audioStreamIndex ??
			binding.preferred_audio_stream ??
			audio?.find((stream) => stream.is_default)?.index ??
			audio?.[0]?.index ??
			null,
	]);
}

export function mediaWindow(
	kind: MediaKind,
	cue: { startMs: number; endMs: number },
	binding: VideoPlayerBinding,
	timing: MediaTiming,
) {
	const duration = binding.probe.duration_ms ?? null;
	const offset = binding.sync_offset_ms;
	const start = Math.max(
		0,
		cue.startMs + offset - (kind === "audio" ? timing.before : 0),
	);
	const end = Math.min(
		duration ?? Infinity,
		cue.endMs + offset + (kind === "audio" ? timing.after : 0),
	);
	const midpoint = Math.round((cue.startMs + cue.endMs) / 2) + offset;
	const timestamp = Math.max(
		0,
		Math.min(timing.frameMs ?? midpoint, duration ?? Infinity),
	);
	let issue: string | null = null;
	if (kind !== "image") {
		const seconds = kind === "audio" ? 60 : 30;
		if (end <= start) issue = "字幕区间位于有效媒体范围外，请调整同步偏移。";
		else if (end - start > seconds * 1000)
			issue = `有效区间超过 ${seconds} 秒，请缩小选区。`;
	}
	return { start, end, timestamp, issue };
}

export class SliceError extends Error {
	recovery: "tools" | "binding" | null;
	constructor(message: string, recovery: SliceError["recovery"] = null) {
		super(message);
		this.recovery = recovery;
	}
}

function mediaFailure(status: number, code: unknown): Error {
	if (status === 499 || code === "media_cancelled")
		return new DOMException("已取消", "AbortError");
	switch (code) {
		case "video_unbound":
			return new SliceError(
				"纯字幕模式未关联视频，可继续编辑文本或手动添加附件。",
				"binding",
			);
		case "video_file_missing":
		case "video_file_changed":
		case "binding_revision_conflict":
			return new SliceError(
				"视频文件或绑定已变化，请重新关联或刷新核验。草稿已保留。",
				"binding",
			);
		case "media_tool_unavailable":
		case "media_encoder_unavailable":
		case "media_probe_failed":
			return new SliceError(
				"媒体工具、编码器或探测不可用，请检查媒体工具设置。",
				"tools",
			);
		case "media_extract_busy":
			return new SliceError("媒体工具正忙，请稍后重试。");
		case "media_extract_timeout":
			return new SliceError("截取超时，请缩短区间后重试。");
		case "media_size_exceeded":
			return new SliceError("生成附件超过 11 MiB，请缩短截取区间。");
		case "media_duration_exceeded":
		case "media_range_invalid":
			return new SliceError("有效媒体区间为空或过长，请调整留白或缩小选区。");
		case "invalid_audio_stream":
		case "audio_stream_missing":
			return new SliceError(
				"缺少可用音轨，请核对音轨或手动添加附件。",
				"binding",
			);
		case "video_stream_missing":
			return new SliceError("绑定文件无可用画面，请检查视频。", "binding");
		default:
			return new SliceError(
				status === 422
					? "截取参数无效，请调整区间或时刻后重试。"
					: `媒体截取失败（${status}），草稿已保留，可重试或手动添加附件。`,
			);
	}
}

const formats = {
	audio: ["audio/mpeg", "mp3"],
	image: ["image/jpeg", "jpg"],
	video: ["video/mp4", "mp4"],
} as const;
export type SliceRequest =
	| { kind: "image"; body: components["schemas"]["VideoAnkiFrameInput"] }
	| {
			kind: "audio" | "video";
			body: components["schemas"]["VideoAnkiRangeInput"];
	  };
export function sliceRequest(
	kind: MediaKind,
	cue: { startMs: number; endMs: number },
	binding: CheckedBinding,
	timing: MediaTiming,
): SliceRequest {
	const { start, end, timestamp, issue } = mediaWindow(
		kind,
		cue,
		binding,
		timing,
	);
	if (issue) throw new SliceError(issue);
	const expected_binding_revision = binding.binding_revision;
	return kind === "image"
		? { kind, body: { expected_binding_revision, timestamp_ms: timestamp } }
		: {
				kind,
				body: {
					expected_binding_revision,
					start_ms: start,
					end_ms: end,
					...(binding.audioStreamIndex === undefined
						? {}
						: { audio_stream_index: binding.audioStreamIndex }),
				},
			};
}
const frameTimes = new WeakMap<File, number>();
export function capturedFrameTime(file: File) {
	return frameTimes.get(file);
}

export function readSliceReceipt(
	request: SliceRequest,
	result: { data?: unknown; error?: unknown; response: Response },
): File {
	const { data, error, response } = result;
	if (response.status !== 200)
		throw mediaFailure(
			response.status,
			typeof error === "object" && error && "code" in error ? error.code : null,
		);
	const invalid = () =>
		new SliceError("附件回执未通过校验，未替换当前附件。请刷新核验后重试。");
	const integer = (name: string) => {
		const raw = response.headers.get(name);
		if (!raw || !/^\d+$/u.test(raw) || !Number.isSafeInteger(Number(raw)))
			throw invalid();
		return Number(raw);
	};
	const [mime, extension] = formats[request.kind];
	if (
		!(data instanceof Blob) ||
		data.type !== mime ||
		response.headers.get("Content-Type")?.split(";")[0] !== mime ||
		!data.size ||
		data.size > 11 * 1024 * 1024 ||
		integer("X-Video-Binding-Revision") !==
			request.body.expected_binding_revision
	)
		throw invalid();
	const start = integer(
		request.kind === "image" ? "X-Media-Timestamp-Ms" : "X-Media-Start-Ms",
	);
	if (request.kind !== "image") {
		const end = integer("X-Media-End-Ms");
		if (
			start !== request.body.start_ms ||
			end <= start ||
			end > request.body.end_ms
		)
			throw invalid();
	}
	const file = new File([data], `subtitle-${start}.${extension}`, {
		type: mime,
	});
	if (request.kind === "image") frameTimes.set(file, start);
	return file;
}

type FieldState = {
	status: "idle" | "generating" | "ready" | "error";
	hasManualEdit: boolean;
	attempted: boolean;
	controller: AbortController | null;
	timing: MediaTiming;
	changed: boolean;
	error: SliceError | null;
};
export type MediaReplacement = { field: AnkiFieldDefinition; file: File };
export type StoreMedia = (files: MediaReplacement[], removed: string[]) => void;
export class MediaFieldJobs {
	private fields = new Map<string, FieldState>();
	private generated = new Set<string>();
	private switching: AbortController | null = null;
	private initialConsumed = false;
	private openedConfigId: string | null = null;
	private baseline: string | null = null;
	dirty = false;
	observeConfiguration(
		configId: string | null,
		hasTargets: boolean,
		ready: boolean,
	) {
		if (configId !== null && this.openedConfigId === null) {
			this.openedConfigId = configId;
		}
		if (
			(configId !== null &&
				this.openedConfigId !== null &&
				configId !== this.openedConfigId) ||
			(ready && !hasTargets)
		) {
			this.initialConsumed = true;
		}
	}
	configurationCheck(
		source: {
			initial: Promise<BindingCheck>;
			verify: () => Promise<BindingCheck>;
		},
		opening: boolean,
	) {
		const useInitial = opening && !this.initialConsumed;
		this.initialConsumed = true;
		return useInitial ? source.initial : source.verify();
	}
	initializeBinding(binding: CheckedBinding) {
		this.baseline ??= bindingSignature(binding);
	}
	bindingChanged(binding: CheckedBinding) {
		return (
			this.baseline !== null && this.baseline !== bindingSignature(binding)
		);
	}
	field(key: string) {
		let state = this.fields.get(key);
		if (!state) {
			state = {
				status: "idle",
				hasManualEdit: false,
				attempted: false,
				controller: null,
				timing: defaultTiming,
				changed: false,
				error: null,
			};
			this.fields.set(key, state);
		}
		return state;
	}
	cancel(key: string) {
		const state = this.field(key);
		const controller = state.controller;
		if (controller && controller === this.switching) {
			this.switching = null;
			for (const peer of this.fields.values()) {
				if (peer.controller !== controller) continue;
				peer.controller = null;
				peer.status = "error";
				peer.error = new SliceError("已取消重切，原绑定附件已保留。");
			}
			controller.abort();
			return;
		}
		controller?.abort();
		state.controller = null;
		state.status = "idle";
		state.error = null;
	}
	changeConfiguration() {
		const pending = [...this.fields].filter(([, state]) => state.controller);
		for (const [, state] of pending) state.attempted = false;
		for (const [key, state] of pending) if (state.controller) this.cancel(key);
	}
	isGenerated(key: string) {
		return this.generated.has(key);
	}
	manual(key: string) {
		this.cancel(key);
		this.generated.delete(key);
		Object.assign(this.field(key), {
			hasManualEdit: true,
			status: "idle",
			error: null,
		});
		this.dirty = true;
	}
	selectManual(field: AnkiFieldDefinition, file: File, store: StoreMedia) {
		if (field.type === "text") return "此字段不接受附件。";
		const issue = mediaFileIssue(field.type, file);
		if (issue) return issue;
		this.manual(fieldValueKey(field));
		store([{ field, file }], []);
		return null;
	}
	edit(key: string, timing: MediaTiming) {
		this.cancel(key);
		Object.assign(this.field(key), { timing, changed: true, attempted: true });
		this.dirty = true;
	}
	begin(key: string, automatic: boolean, switchKeys?: string[]) {
		const state = this.field(key);
		if (
			this.switching ||
			(automatic && (state.attempted || state.hasManualEdit))
		)
			return null;
		if (switchKeys) this.changeConfiguration();
		else this.cancel(key);
		if (!automatic) this.dirty = true;
		const controller = new AbortController();
		if (switchKeys) this.switching = controller;
		const states = (switchKeys ?? [key]).map((item) => this.field(item));
		for (const peer of states)
			Object.assign(peer, {
				controller,
				status: "generating",
				attempted: true,
				error: null,
			});
		const current = () =>
			!controller.signal.aborted && state.controller === controller;
		return {
			signal: controller.signal,
			current,
			finish: (error?: SliceError) => {
				if (!current()) return false;
				if (this.switching === controller) this.switching = null;
				for (const peer of states) {
					peer.controller = null;
					peer.error = error ?? null;
					peer.status = error ? "error" : "ready";
					if (!error) peer.changed = false;
				}
				return true;
			},
		};
	}
	async generate(options: {
		field: AnkiFieldDefinition;
		targets: AnkiFieldDefinition[];
		automatic: boolean;
		confirmed: string | null;
		verify: () => Promise<BindingCheck>;
		settle: () => Promise<BindingCheck>;
		extract: (
			field: AnkiFieldDefinition,
			binding: CheckedBinding,
			signal: AbortSignal,
		) => Promise<File>;
		observe: (check: BindingCheck) => void;
		store: StoreMedia;
	}) {
		const { field, confirmed } = options;
		const key = fieldValueKey(field);
		const fields = [field];
		if (confirmed) {
			for (const target of options.targets) {
				const targetKey = fieldValueKey(target);
				if (targetKey !== key && this.generated.has(targetKey))
					fields.push(target);
			}
		}
		const keys = fields.map(fieldValueKey);
		const ticket = this.begin(
			key,
			options.automatic,
			confirmed ? keys : undefined,
		);
		if (!ticket) return;
		try {
			const check = await options.verify();
			if (!ticket.current()) return;
			options.observe(check);
			if ("issue" in check) throw new SliceError(check.issue, check.recovery);
			const next = check.binding;
			const signature = bindingSignature(next);
			if ((confirmed || this.bindingChanged(next)) && confirmed !== signature)
				throw new SliceError("视频绑定已变化，请确认后重新截取自动附件。");
			const files: MediaReplacement[] = [];
			for (const target of fields) {
				const file = await options.extract(target, next, ticket.signal);
				if (!ticket.current()) return;
				files.push({ field: target, file });
			}
			const finalChecks = confirmed
				? [options.verify, options.settle]
				: [options.settle];
			for (const recheck of finalChecks) {
				const settled = await recheck();
				if (!ticket.current()) return;
				options.observe(settled);
				if ("issue" in settled)
					throw new SliceError(settled.issue, settled.recovery);
				if (
					settled.binding.binding_revision !== next.binding_revision ||
					bindingSignature(settled.binding) !== signature ||
					(!confirmed && this.bindingChanged(next))
				)
					throw new SliceError(
						"截取期间绑定已变化，旧附件未替换。请刷新核验后重试。",
						"binding",
					);
			}
			const removed = confirmed
				? [...this.generated].filter((old) => !keys.includes(old))
				: [];
			options.store(files, removed);
			for (const old of removed) {
				this.generated.delete(old);
				this.cancel(old);
				this.field(old).attempted = false;
			}
			for (const updated of keys) this.generated.add(updated);
			this.baseline = signature;
			ticket.finish();
		} catch (cause) {
			if (cause instanceof Error && cause.name === "AbortError") {
				if (ticket.current()) this.cancel(key);
			} else
				ticket.finish(
					cause instanceof SliceError
						? cause
						: new SliceError("未能截取媒体，请检查绑定后重试。"),
				);
		}
	}
	busy(mappedKeys: readonly string[]) {
		return mappedKeys.some(
			(key) => this.fields.get(key)?.status === "generating",
		);
	}
}

export function discardProtection(
	draft: AnkiDraftValues,
	userMediaEdit: boolean,
	unknown: boolean,
) {
	return (
		unknown ||
		userMediaEdit ||
		Object.keys(draft.text).length > 0 ||
		Object.keys(draft.sentenceFocus).length > 0
	);
}
