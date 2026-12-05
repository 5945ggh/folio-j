import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useState } from "react";
import { RequestError } from "../content";
import { useNativePicker } from "../local-fs/native-picker";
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
import { SettingsPath } from "./SettingsPath";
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
	path: "自动查找",
	custom: "自定义",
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
				<p>视频播放和 Anki 制卡共用本机的 FFmpeg／FFprobe。</p>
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
	const [probeGeneration, setProbeGeneration] = useState(0);
	const [editing, setEditing] = useState<
		Partial<Record<keyof MediaToolPaths, boolean>>
	>({});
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
			setEditing({});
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
	const picker = useNativePicker<keyof MediaToolPaths>(
		String(settings.revision),
		change,
	);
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
		if (!diagnosis) return;
		for (const { name, field } of tools) {
			if (diagnosis[name].status !== "available") {
				setEditing((current) => ({ ...current, [field]: true }));
			}
		}
	}, [diagnosis]);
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
		picker.cancel();
		draft.reset();
		setEditing({});
		save.reset();
		invalidateProbe();
	}
	function rebase() {
		picker.cancel();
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
			picker.cancel();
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
				<div className="settings-group">
					{tools.map((tool) => {
						const { name, field } = tool;
						const result = diagnosis?.[name];
						const expanded = !!editing[field];
						const version = result?.version
							?.replace(/^ff(?:mpeg|probe)\s+version\s+/i, "")
							.split(/\s+Copyright\b/i)[0];
						const path = result?.path ?? draft.fields[field];
						const source =
							result?.source ?? (draft.fields[field] ? "custom" : "path");
						return (
							<section
								className="media-tool"
								key={name}
								aria-labelledby={`media-tool-${name}-heading`}
							>
								<header>
									<h3 id={`media-tool-${name}-heading`}>
										{name === "ffmpeg" ? "FFmpeg" : "FFprobe"}
									</h3>
									{version && (
										<span
											className="media-tool-version"
											title={result?.version ?? undefined}
										>
											{version}
										</span>
									)}
									{result && (
										<span
											className="media-tool-status"
											data-available={result.status === "available"}
										>
											{statusLabels[result.status]}
										</span>
									)}
									<button
										className="settings-button secondary"
										type="button"
										aria-label={`${expanded ? "取消" : "更改路径"}（${name}）`}
										aria-expanded={expanded}
										disabled={save.isPending}
										onClick={() => {
											if (expanded) {
												picker.cancel(field);
												change(field, draft.baseline[field]);
											}
											setEditing((current) => ({
												...current,
												[field]: !expanded,
											}));
										}}
									>
										{expanded ? "取消" : "更改路径"}
									</button>
								</header>
								{(!expanded ||
									(result?.path && result.path !== draft.fields[field])) && (
									<div className="media-tool-location">
										<span>{sourceLabels[source]}</span>
										{path && <SettingsPath path={path} />}
									</div>
								)}
								{expanded && (
									<>
										<div className="media-tool-field">
											<input
												className="settings-control"
												aria-label={`${name} 可执行文件路径`}
												dir="ltr"
												autoComplete="off"
												spellCheck={false}
												placeholder="可执行文件的绝对路径，留空自动查找"
												value={draft.fields[field] ?? ""}
												disabled={save.isPending}
												onChange={(event) => {
													picker.cancel(field);
													change(field, event.target.value || null);
												}}
											/>
											<button
												className="settings-button secondary"
												type="button"
												disabled={save.isPending || picker.pending}
												aria-label={`选择文件…（${name}）`}
												onClick={() =>
													void picker.pick(field, {
														mode: "file",
														title: `选择 ${name} 可执行文件`,
														initial_path: draft.fields[field],
													})
												}
											>
												选择文件…
											</button>
											{draft.fields[field] !== null && (
												<button
													className="settings-button secondary"
													type="button"
													disabled={save.isPending}
													aria-label={`恢复自动探测（${name}）`}
													onClick={() => {
														picker.cancel(field);
														change(field, null);
													}}
												>
													恢复自动探测
												</button>
											)}
										</div>
										<InlineError
											error={picker.errorFor(field)}
											hint="可在上方输入框粘贴完整路径。"
										/>
									</>
								)}
								{result?.message && (
									<div className="media-tool-diagnosis">{result.message}</div>
								)}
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
				{(draft.dirty || save.isPending || showSaved) && (
					<div className="settings-actions media-tool-actions">
						{(draft.dirty || save.isPending) && (
							<button
								className="settings-button primary"
								type="submit"
								disabled={!draft.dirty || save.isPending || blocked}
							>
								{save.isPending ? "保存中…" : "保存路径"}
							</button>
						)}
						<span className="settings-hint" role="status">
							{draft.dirty ? "有未保存的修改" : showSaved ? "路径已保存" : ""}
						</span>
					</div>
				)}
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
		</>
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
