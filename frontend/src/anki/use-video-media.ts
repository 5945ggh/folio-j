import {
	useEffectEvent,
	useLayoutEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
} from "react";
import {
	getMediaTools,
	type MediaToolProbeResult,
	probeMediaTools,
} from "../settings/media-tools-api";
import type { VideoPlayerBinding } from "../video/api";
import type { AnkiFieldDefinition } from "./api";
import type { VideoAnkiContext } from "./context";
import {
	type AnkiConfigOption,
	automaticMediaTargets,
	fieldValueKey,
} from "./draft";
import {
	type BindingCheck,
	bindingSignature,
	MediaFieldJobs,
	type MediaKind,
	type MediaTiming,
	mediaWindow,
	SliceError,
	type StoreMedia,
	sliceRequest,
} from "./video-media";
import { extractVideoMedia } from "./video-media-api";

export type VideoMediaSource = {
	context: VideoAnkiContext;
	initial: Promise<BindingCheck>;
	verify: () => Promise<BindingCheck>;
	settle: () => Promise<BindingCheck>;
	currentFrame: (binding: VideoPlayerBinding) => number | null;
	associate: () => void;
};

function toolIssue(
	kind: MediaKind,
	tools: MediaToolProbeResult,
	binding: VideoPlayerBinding,
) {
	const encoders = tools.encoders ?? [];
	const audio = binding.probe.streams?.some(
		(stream) => stream.codec_type === "audio",
	);
	const available =
		kind === "audio"
			? tools.audio_clip_ready
			: kind === "image"
				? tools.frame_capture_ready
				: encoders.includes("libx264") && (!audio || encoders.includes("aac"));
	return available
		? null
		: new SliceError(
				"此附件所需的媒体工具或编码器不可用，可检查设置或手动添加文件。",
				"tools",
			);
}

async function checkTools(signal: AbortSignal) {
	try {
		const settings = await getMediaTools(signal);
		return await probeMediaTools(settings.revision, signal);
	} catch {
		return new SliceError(
			"未能探测已保存的媒体工具配置，请检查设置后重试。",
			"tools",
		);
	}
}
type Preparation = Promise<[BindingCheck, MediaToolProbeResult | SliceError]>;

export function useVideoMedia(
	source: VideoMediaSource | null,
	config: AnkiConfigOption | null,
	verified: string[] | null,
	active: boolean,
	activation: number,
	store: StoreMedia,
) {
	const [jobs] = useState(() => new MediaFieldJobs());
	const [, redraw] = useReducer((value) => value + 1, 0);
	const [checked, setChecked] = useState<BindingCheck | null>(null);
	const targets = useMemo(
		() =>
			automaticMediaTargets(
				config?.fields ?? [],
				verified,
				config?.noteType?.kind,
			),
		[config, verified],
	);
	const scope = JSON.stringify([
		config?.id,
		config?.noteType,
		targets.map((field) => [fieldValueKey(field), field.target_field]),
	]);
	const firstActivation = useRef(activation);
	const [tools, setTools] = useState<MediaToolProbeResult | SliceError | null>(
		null,
	);
	const [refresh, refreshProbe] = useReducer((value) => value + 1, 0);
	const hasTargets = targets.length > 0;
	const configId = config?.id ?? null;
	const configReady = config !== null && verified !== null;
	useLayoutEffect(() => {
		if (!active || !source) return;
		jobs.observeConfiguration(configId, hasTargets, configReady);
		if (!hasTargets) return;
		const controller = new AbortController();
		setTools(null);
		setChecked(null);
		const check = jobs.configurationCheck(
			source,
			activation === firstActivation.current && !refresh,
		);
		void check.then((result) => {
			if (controller.signal.aborted) return;
			if ("binding" in result) jobs.initializeBinding(result.binding);
			setChecked(result);
		});
		const probe = checkTools(controller.signal);
		void probe.then((result) => {
			if (!controller.signal.aborted) setTools(result);
		});
		prefill(scope, Promise.all([check, probe]));
		return () => {
			controller.abort();
			jobs.changeConfiguration();
		};
	}, [
		source,
		active,
		activation,
		refresh,
		configId,
		configReady,
		hasTargets,
		scope,
		jobs,
	]);
	const binding = checked && "binding" in checked ? checked.binding : null;
	const bindingChanged = binding && jobs.bindingChanged(binding);
	async function generate(
		field: AnkiFieldDefinition,
		preparation: Preparation | null,
		confirmChange = false,
	) {
		const kind = field.type;
		if (
			!active ||
			!source ||
			kind === "text" ||
			(!preparation && !tools) ||
			!targets.includes(field)
		)
			return;
		let availableTools = tools;
		const work = jobs.generate({
			field,
			targets,
			automatic: !!preparation,
			confirmed: confirmChange && binding ? bindingSignature(binding) : null,
			observe: setChecked,
			store,
			settle: source.settle,
			verify: async () => {
				if (preparation) {
					const [initial, probe] = await preparation;
					if ("issue" in initial) return initial;
					availableTools = probe;
				}
				return preparation ? source.settle() : source.verify();
			},
			extract: async (target, next, signal) => {
				const kind = target.type;
				if (kind === "text") throw new SliceError("此字段不接受附件。");
				if (!availableTools)
					throw new SliceError("请先核验媒体工具。", "tools");
				const issue =
					availableTools instanceof SliceError
						? availableTools
						: toolIssue(kind, availableTools, next);
				if (issue) throw issue;
				const request = sliceRequest(
					kind,
					source.context,
					next,
					jobs.field(fieldValueKey(target)).timing,
				);
				return extractVideoMedia(
					source.context.reference.material_id,
					request,
					signal,
				);
			},
		});
		redraw();
		await work;
		redraw();
	}
	const prefill = useEffectEvent(
		(targetScope: string, preparation: Preparation) => {
			if (!active || scope !== targetScope) return;
			for (const field of targets)
				if (field.type === "audio" || field.type === "image")
					void generate(field, preparation);
		},
	);
	function controls(field: AnkiFieldDefinition) {
		if (!source || field.type === "text" || !targets.includes(field))
			return null;
		const key = fieldValueKey(field),
			state = jobs.field(key);
		const window =
			binding && mediaWindow(field.type, source.context, binding, state.timing);
		const unavailable =
			tools instanceof SliceError
				? tools
				: tools && binding
					? toolIssue(field.type, tools, binding)
					: null;
		const bindingIssue = checked && "issue" in checked ? checked : null;
		return {
			window,
			timing: state.timing,
			status: state.status,
			changed: state.changed,
			bindingChanged: Boolean(bindingChanged),
			issue:
				bindingIssue?.issue ??
				unavailable?.message ??
				window?.issue ??
				state.error?.message,
			recovery:
				bindingIssue?.recovery ??
				unavailable?.recovery ??
				state.error?.recovery,
			pending: !checked || !tools,
			disabled: !tools || !!unavailable || !!window?.issue,
			edit: (timing: MediaTiming) => {
				jobs.edit(key, timing);
				redraw();
			},
			capture: () => {
				const ms = binding && source.currentFrame(binding);
				if (ms == null) {
					state.error = new SliceError("当前没有已核验的播放画面。");
					redraw();
				} else {
					jobs.edit(key, { ...state.timing, frameMs: ms });
					redraw();
				}
			},
			run: () => void generate(field, null, Boolean(bindingChanged)),
			cancel: () => {
				jobs.cancel(key);
				state.attempted = true;
				redraw();
			},
			refresh: refreshProbe,
			associate: source.associate,
		};
	}
	return { controls, jobs, targets };
}

export type MediaControls = NonNullable<
	ReturnType<ReturnType<typeof useVideoMedia>["controls"]>
>;
