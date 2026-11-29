import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useState } from "react";
import { RequestError } from "../content";
import { LocalFilePickerDialog } from "../local-fs/LocalFilePickerDialog";
import { InlineError } from "../Shared";
import {
	getMediaTools,
	type MediaToolPaths,
	type MediaToolProbeResult,
	type MediaToolSettings,
	type MediaToolStatus,
	mediaToolsKey,
	probeMediaTools,
	saveMediaTools,
} from "./media-tools-api";
import { useSettingsDraft, useSettingsFields } from "./SettingsForms";
import { commitVersionedSettings } from "./versioned-settings";
import "./media-tools-settings.css";

const tools = [
	{ name: "ffmpeg", field: "ffmpeg_path" },
	{ name: "ffprobe", field: "ffprobe_path" },
] as const;

const statusLabels: Record<MediaToolStatus["status"], string> = {
	available: "可用",
	missing: "未找到",
	not_executable: "无法执行",
	failed: "检测失败",
	timed_out: "检测超时",
};

const sourceLabels: Record<NonNullable<MediaToolStatus["source"]>, string> = {
	path: "PATH",
	custom: "自定义路径",
	sibling: "FFmpeg 同目录",
};

const capabilities = [
	["mkv_remux_ready", "MKV 封装转换"],
	["video_transcode_ready", "视频转码"],
	["audio_clip_ready", "MP3 音频切片"],
	["frame_capture_ready", "JPEG 截图"],
] as const;

function toolFields({
	ffmpeg_path,
	ffprobe_path,
	revision,
}: MediaToolSettings) {
	return { ffmpeg_path, ffprobe_path, revision };
}

function executableDirectory(path: string | null | undefined) {
	if (!path) return undefined;
	if (path.startsWith("/")) return path.slice(0, path.lastIndexOf("/")) || "/";
	if (/^[A-Za-z]:[\\/]/u.test(path)) {
		const lastSeparator = Math.max(
			path.lastIndexOf("\\"),
			path.lastIndexOf("/"),
		);
		return path.slice(0, Math.max(3, lastSeparator));
	}
	return undefined;
}

export function MediaToolsSettings() {
	const query = useQuery({
		queryKey: mediaToolsKey,
		queryFn: ({ signal }) => getMediaTools(signal),
		retry: false,
	});
	return (
		<section aria-labelledby="media-tools-heading">
			<div className="settings-page-head">
				<h2 id="media-tools-heading">媒体工具</h2>
				<p>查找本机的 FFmpeg 工具，并检查可用的媒体处理能力。</p>
			</div>
			{query.isPending && (
				<p className="settings-loading" role="status">
					正在加载媒体工具设置…
				</p>
			)}
			{query.isError && (
				<div className="settings-state">
					<InlineError error={query.error} />
					<button
						className="settings-button secondary"
						type="button"
						disabled={query.isFetching}
						onClick={() => void query.refetch()}
					>
						重试读取
					</button>
				</div>
			)}
			{query.data && (
				<MediaToolForm settings={query.data} reload={query.refetch} />
			)}
		</section>
	);
}

function MediaToolForm({
	settings,
	reload,
}: {
	settings: MediaToolSettings;
	reload: () => Promise<unknown>;
}) {
	const client = useQueryClient();
	const probeSession = useId();
	const initial = useMemo(() => toolFields(settings), [settings]);
	const draft = useSettingsFields(initial);
	const [picker, setPicker] = useState<(typeof tools)[number] | null>(null);
	const [probeGeneration, setProbeGeneration] = useState(0);
	const [showSaved, setShowSaved] = useState(false);
	const save = useMutation({
		mutationFn: saveMediaTools,
		onSuccess: async (response, submitted) => {
			const persisted = await commitVersionedSettings(
				client,
				mediaToolsKey,
				response,
			);
			draft.accept(submitted, toolFields(persisted));
		},
		onError: async (error) => {
			if (error instanceof RequestError && error.status === 409) await reload();
		},
	});
	const saveConflict =
		save.error instanceof RequestError && save.error.status === 409;
	const conflict =
		saveConflict && save.variables?.revision === draft.baseline.revision;
	const newerSettings =
		draft.dirty && settings.revision !== draft.fields.revision;
	const blocked = conflict || newerSettings;
	const { revision, ...paths } = draft.fields;
	const probeTarget = draft.dirty ? paths : revision;
	const probe = useQuery({
		queryKey: [
			"media-tools",
			"probe",
			probeSession,
			settings.revision,
			revision,
			probeGeneration,
			probeTarget,
		],
		queryFn: async ({ signal }) => {
			try {
				return await probeMediaTools(probeTarget, signal);
			} catch (error) {
				if (
					typeof probeTarget === "number" &&
					!signal.aborted &&
					error instanceof RequestError &&
					error.status === 409
				)
					await reload();
				throw error;
			}
		},
		enabled: !draft.dirty && !save.isPending && revision === settings.revision,
		gcTime: 0,
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
	});
	const diagnosis = probe.isSuccess && !probe.isFetching ? probe.data : null;
	useEffect(() => {
		if (!draft.saved || draft.dirty || save.isPending) {
			setShowSaved(false);
			return;
		}
		setShowSaved(true);
		const timer = window.setTimeout(() => setShowSaved(false), 2500);
		return () => window.clearTimeout(timer);
	}, [draft.saved, draft.dirty, save.isPending]);

	function invalidateProbe() {
		setProbeGeneration((current) => current + 1);
	}
	function change(field: keyof MediaToolPaths, path: string | null) {
		if (draft.fields[field] === path) return;
		draft.change({ ...draft.fields, [field]: path });
		if (!conflict) save.reset();
		invalidateProbe();
	}
	function discard() {
		draft.reset();
		save.reset();
		invalidateProbe();
	}
	function rebase() {
		const fields = toolFields(settings);
		for (const { field } of tools) {
			if (draft.fields[field] !== draft.baseline[field]) {
				fields[field] = draft.fields[field];
			}
		}
		draft.change(fields, true);
		save.reset();
		invalidateProbe();
	}
	async function saveDraft() {
		if (!draft.dirty) return true;
		if (blocked || save.isPending) return false;
		try {
			await save.mutateAsync(draft.fields);
			return true;
		} catch {
			return false;
		}
	}
	useSettingsDraft({
		id: "media-tools",
		label: "媒体工具",
		dirty: draft.dirty,
		pending: save.isPending,
		save: saveDraft,
		discard,
	});

	return (
		<>
			<form
				className="settings-page-form"
				onSubmit={(event) => {
					event.preventDefault();
					void saveDraft();
				}}
			>
				<p className="settings-hint settings-section-note">
					留空时自动查找。自定义路径请填写可执行文件的绝对路径。
				</p>
				<div className="settings-group">
					{tools.map((tool) => {
						const { name, field } = tool;
						const result = diagnosis?.[name];
						return (
							<section
								className="media-tool"
								key={name}
								aria-labelledby={`media-tool-${name}-heading`}
							>
								<header>
									<h3 id={`media-tool-${name}-heading`}>{name}</h3>
									{result && (
										<span
											className="media-tool-status"
											data-available={result.status === "available"}
										>
											{statusLabels[result.status]}
										</span>
									)}
								</header>
								<div className="media-tool-field">
									<input
										className="settings-control"
										aria-label={`${name} 可执行文件路径`}
										dir="ltr"
										autoComplete="off"
										spellCheck={false}
										placeholder="自动查找"
										value={draft.fields[field] ?? ""}
										disabled={save.isPending}
										onChange={(event) =>
											change(field, event.target.value || null)
										}
									/>
									<button
										className="settings-button secondary"
										type="button"
										disabled={save.isPending}
										aria-label={`浏览本机…（${name}）`}
										onClick={() => setPicker(tool)}
									>
										浏览本机…
									</button>
									{draft.fields[field] !== null && (
										<button
											className="settings-button secondary"
											type="button"
											disabled={save.isPending}
											aria-label={`恢复自动探测（${name}）`}
											onClick={() => change(field, null)}
										>
											恢复自动探测
										</button>
									)}
								</div>
								{result && <ToolDiagnosis result={result} />}
							</section>
						);
					})}
				</div>
				{blocked && (
					<div className="settings-state media-tool-conflict">
						<p className="inline-error" role="alert">
							媒体工具设置已在其他页面更改，当前输入已保留。
						</p>
						<div className="settings-actions">
							{newerSettings ? (
								<>
									<button
										className="settings-button secondary"
										type="button"
										disabled={save.isPending}
										onClick={rebase}
									>
										保留输入并准备重新保存
									</button>
									<button
										className="settings-button secondary"
										type="button"
										disabled={save.isPending}
										onClick={discard}
									>
										放弃输入并使用最新设置
									</button>
								</>
							) : (
								<button
									className="settings-button secondary"
									type="button"
									disabled={save.isPending}
									onClick={() => void reload()}
								>
									重新读取设置
								</button>
							)}
						</div>
					</div>
				)}
				{!saveConflict && <InlineError error={save.error} />}
				<div className="settings-actions media-tool-actions">
					<button
						className="settings-button primary"
						type="submit"
						disabled={!draft.dirty || save.isPending || blocked}
					>
						{save.isPending ? "保存中…" : "保存路径"}
					</button>
					<span className="settings-hint" role="status">
						{draft.dirty ? "有未保存的修改" : showSaved ? "路径已保存" : ""}
					</span>
				</div>
			</form>
			<section
				className="settings-section media-capabilities"
				aria-labelledby="media-capabilities-heading"
			>
				<div className="settings-section-heading">
					<h3 id="media-capabilities-heading">媒体处理能力</h3>
					<button
						className="settings-button secondary"
						type="button"
						disabled={probe.isFetching || save.isPending}
						onClick={() => void probe.refetch()}
					>
						{draft.dirty ? "检测当前输入" : "重新检测"}
					</button>
				</div>
				{probe.isFetching && (
					<p className="settings-hint" role="status">
						正在检测媒体工具…
					</p>
				)}
				{!probe.isFetching && <InlineError error={probe.error} />}
				{diagnosis && <MediaCapabilities result={diagnosis} />}
			</section>
			{picker && (
				<LocalFilePickerDialog
					title={`选择 ${picker.name} 可执行文件`}
					mode="file"
					initialPath={executableDirectory(draft.fields[picker.field])}
					onClose={() => setPicker(null)}
					onSelect={(path) => {
						change(picker.field, path);
						setPicker(null);
					}}
				/>
			)}
		</>
	);
}

function ToolDiagnosis({ result }: { result: MediaToolStatus }) {
	return (
		<div className="media-tool-diagnosis">
			{result.path && (
				<div>
					{result.source && <span>{sourceLabels[result.source]} · </span>}
					<code dir="ltr">{result.path}</code>
				</div>
			)}
			{result.version && <div>{result.version}</div>}
			{result.message && <div>{result.message}</div>}
		</div>
	);
}

function MediaCapabilities({ result }: { result: MediaToolProbeResult }) {
	return (
		<div className="settings-group">
			<dl className="media-capability-list">
				{capabilities.map(([key, label]) => (
					<div key={key}>
						<dt>{label}</dt>
						<dd className="media-tool-status" data-available={result[key]}>
							{result[key] ? "可用" : "不可用"}
						</dd>
					</div>
				))}
			</dl>
			{result.encoder_status === "available" && result.encoders ? (
				<details className="media-tool-encoders">
					<summary>编码器（{result.encoders.length}）</summary>
					<ul aria-label="已检测到的编码器">
						{result.encoders.map((name) => (
							<li key={name}>
								<code>{name}</code>
							</li>
						))}
					</ul>
				</details>
			) : (
				<p className="settings-hint media-tool-encoder-note">
					{result.encoder_message || "未获取到编码器列表。"}
				</p>
			)}
		</div>
	);
}
