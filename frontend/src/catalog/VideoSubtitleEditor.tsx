import { useQueries, useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";
import type { paths } from "../api/schema";
import { requireData } from "../content";
import { directoryFromPath, filenameFromPath } from "../local-fs/paths";
import { NativeSelect } from "../NativeSelect";
import { InlineError } from "../Shared";
import {
	SubtitleEncodingConfirmation,
	SubtitleImportSettings,
} from "./SubtitleImportSettings";
import {
	type LineSplit,
	type Roles,
	readScheme,
	resolveScheme,
	type Scheme,
} from "./subtitle-selection";
import { filenameStem, subtitleExtensions } from "./video-files";
import "./video-subtitle-editor.css";

type PreviewInput =
	paths["/api/videos/subtitle-preview"]["post"]["requestBody"]["content"]["application/json"];
type Encoding = NonNullable<PreviewInput["primary"]["encoding"]>;
type FileRole = "primary" | "secondary" | "ignore";
type SubtitleFile = {
	id: string;
	name: string;
	item: PreviewInput["primary"];
	role: FileRole;
};
type Draft = {
	files: SubtitleFile[];
	roles: Roles;
	split: LineSplit | undefined;
};
export type ConfirmedSubtitles = {
	input: PreviewInput;
	fileCount: number;
	hasTranslation: boolean;
	preference?: { extension: string; scheme: Scheme };
	draft: Draft;
};

const maxSize = 16 * 1024 * 1024;

function readSubtitle(file: File) {
	return new Promise<SubtitleFile>((resolve, reject) => {
		const reader = new FileReader();
		reader.onerror = () => reject(new Error(`无法读取 ${file.name}。`));
		reader.onload = () => {
			if (typeof reader.result !== "string") {
				reject(new Error(`无法读取 ${file.name}。`));
				return;
			}
			resolve({
				id: crypto.randomUUID(),
				name: file.name,
				item: {
					filename: file.name,
					data_base64: reader.result.split(",")[1] ?? "",
					encoding: "auto",
				},
				role: "ignore",
			});
		};
		reader.readAsDataURL(file);
	});
}

function previewOptions(key: unknown[], input: PreviewInput | undefined) {
	return {
		queryKey: ["video-subtitle-preview", ...key],
		queryFn: async ({ signal }: { signal: AbortSignal }) => {
			if (!input) throw new Error("请选择学习原文。");
			const { data, error, response } = await api.POST(
				"/api/videos/subtitle-preview",
				{ body: input, signal },
			);
			return requireData(data, error, response.status);
		},
		enabled: Boolean(input),
		retry: false,
		staleTime: Infinity,
		gcTime: 0,
		refetchOnWindowFocus: false,
	};
}

export function VideoSubtitleEditor({
	mediaPath,
	sourceId,
	initial,
	onApply,
	onCancel,
}: {
	mediaPath: string;
	sourceId: string;
	initial: ConfirmedSubtitles | null;
	onApply: (value: ConfirmedSubtitles) => void;
	onCancel: () => void;
}) {
	const [draft, setDraft] = useState<Draft>(
		() => initial?.draft ?? { files: [], roles: {}, split: undefined },
	);
	const [reading, setReading] = useState(false);
	const [readError, setReadError] = useState<Error | null>(null);
	const [dismissed, setDismissed] = useState(false);
	const choose = useRef<HTMLInputElement>(null);
	const fileList = useRef<HTMLElement>(null);
	const focusFiles = useRef(true);
	useLayoutEffect(() => {
		if (!focusFiles.current) return;
		focusFiles.current = false;
		(choose.current ?? fileList.current?.querySelector("button"))?.focus();
	});
	const primary = draft.files.find((file) => file.role === "primary");
	const secondary = draft.files.find((file) => file.role === "secondary");
	const originalPreviews = useQueries({
		queries: draft.files.map((file) =>
			previewOptions([file.id, file.item.encoding], { primary: file.item }),
		),
	});
	const primaryPreview =
		originalPreviews[draft.files.findIndex((file) => file.id === primary?.id)];
	const extension = primary?.name.split(".").pop()?.toLowerCase();
	const schemeKey =
		sourceId && extension ? `video-subtitles-v1:${sourceId}:${extension}` : "";
	const saved = useMemo(() => readScheme(schemeKey), [schemeKey]);
	const scheme = resolveScheme(
		primaryPreview?.data?.primary_file,
		saved,
		draft.roles,
		draft.split,
	);
	const selection: NonNullable<PreviewInput["selection"]> = {
		line_split: scheme.lineSplit,
	};
	if (scheme.lineSplit === "none") {
		const roles =
			secondary && scheme.styles.length
				? Object.fromEntries(
						scheme.styles.map((style) => [
							style.name,
							scheme.roles[style.name] ?? style.default_role,
						]),
					)
				: scheme.roles;
		if (Object.keys(roles).length) selection.style_roles = roles;
	}
	const input = primary
		? { primary: primary.item, secondary: secondary?.item, selection }
		: undefined;
	const customized = Boolean(
		secondary || selection.style_roles || selection.line_split !== "none",
	);
	const adjusted = useQuery(
		previewOptions(
			[
				primary?.id,
				primary?.item.encoding,
				secondary?.id,
				secondary?.item.encoding,
				selection,
			],
			customized ? input : undefined,
		),
	);
	const preview = customized ? adjusted : primaryPreview;
	const directory = directoryFromPath(mediaPath);
	const matches = useQuery({
		queryKey: ["local-fs", directory, "file", subtitleExtensions],
		queryFn: async ({ signal }) => {
			const { data, error, response } = await api.GET("/api/local-fs/list", {
				params: {
					query: {
						path: directory,
						mode: "file",
						extensions: subtitleExtensions,
					},
				},
				signal,
			});
			return requireData(data, error, response.status);
		},
		enabled: Boolean(directory) && !dismissed && !draft.files.length,
		retry: false,
	});
	const stem = filenameStem(filenameFromPath(mediaPath)).toLowerCase();
	const candidates =
		matches.data?.entries.filter(
			(entry) =>
				entry.kind === "file" &&
				entry.readable &&
				filenameStem(entry.name).toLowerCase() === stem,
		) ?? [];
	const data = preview?.data;
	const ready = Boolean(
		input &&
			data?.can_import &&
			preview?.isSuccess &&
			primaryPreview?.isSuccess &&
			!preview?.isFetching &&
			!primaryPreview?.isFetching &&
			!reading &&
			!readError &&
			!scheme.missing.length &&
			!scheme.needsLineChoice,
	);

	function replaceFiles(files: SubtitleFile[]) {
		setDraft((previous) =>
			files.find((file) => file.role === "primary")?.id === primary?.id
				? { ...previous, files }
				: { files, roles: {}, split: undefined },
		);
	}
	async function chooseFiles(files: File[], append: boolean) {
		if (!files.length) return;
		const previous = append ? draft.files : [];
		if (files.length + previous.length > 2) {
			setReadError(new Error("最多可选择两份字幕。"));
			return;
		}
		if (files.some((file) => file.size > maxSize)) {
			setReadError(new Error("单份字幕不能超过 16 MiB。"));
			return;
		}
		setReading(true);
		setReadError(null);
		try {
			const selected = await Promise.all(files.map(readSubtitle));
			replaceFiles([
				...previous,
				...selected.map(
					(file, index): SubtitleFile => ({
						...file,
						role:
							previous.length + index === 0
								? "primary"
								: previous.some((item) => item.role === "secondary")
									? "primary"
									: "secondary",
					}),
				),
			]);
		} catch (error) {
			setReadError(
				error instanceof Error ? error : new Error("无法读取字幕文件。"),
			);
		} finally {
			setReading(false);
		}
	}

	function remove(file: SubtitleFile) {
		const files = draft.files.filter((item) => item !== file);
		focusFiles.current = true;
		setDismissed(true);
		setReadError(null);
		replaceFiles(
			files.map((item) =>
				files.length === 1 ? { ...item, role: "primary" } : item,
			),
		);
	}

	function assign(file: SubtitleFile, role: FileRole) {
		replaceFiles(
			draft.files.map((item) => {
				if (item === file) return { ...item, role };
				return role !== "ignore" && item.role === role
					? { ...item, role: file.role }
					: item;
			}),
		);
	}

	function encoding(role: "primary" | "secondary", value: Encoding) {
		setDraft((previous) => ({
			...previous,
			files: previous.files.map((file) =>
				file.role === role
					? { ...file, item: { ...file.item, encoding: value } }
					: file,
			),
		}));
	}

	function apply() {
		if (!ready || !input || !data) return;
		const remember =
			scheme.ambiguous ||
			draft.split !== undefined ||
			Object.keys(draft.roles).length > 0;
		const confirmedScheme: Scheme = {
			roles:
				remember && scheme.lineSplit === "none"
					? Object.fromEntries(
							scheme.styles.map((style) => [
								style.name,
								scheme.roles[style.name] ?? style.default_role,
							]),
						)
					: {},
			lineSplit:
				primaryPreview?.data?.primary_file.bilingual_line_sample ||
				draft.split !== undefined
					? scheme.lineSplit
					: null,
		};
		const preference =
			extension && !secondary && remember
				? { extension, scheme: confirmedScheme }
				: undefined;
		onApply({
			input,
			draft: {
				files: draft.files,
				roles: confirmedScheme.roles,
				split: confirmedScheme.lineSplit ?? undefined,
			},
			fileCount: draft.files.filter((file) => file.role !== "ignore").length,
			hasTranslation: data.secondary_count > 0,
			preference,
		});
	}

	return (
		<>
			<div className="import-dialog-body video-subtitle-editor">
				<section aria-label="字幕文件" ref={fileList}>
					<div className="video-subtitle-heading">
						<h3>字幕文件</h3>
						<div className="video-subtitle-choices">
							<label className="video-subtitle-pick">
								<input
									ref={choose}
									type="file"
									className="sr-only"
									aria-label="选择字幕文件"
									multiple
									accept=".ass,.srt"
									disabled={reading}
									onChange={(event) => {
										const files = Array.from(event.currentTarget.files ?? []);
										event.currentTarget.value = "";
										void chooseFiles(files, false);
									}}
								/>
								{reading
									? "正在读取…"
									: draft.files.length
										? "重新选择"
										: "选择文件"}
							</label>
							{draft.files.length === 1 && (
								<label className="video-subtitle-pick">
									<input
										type="file"
										className="sr-only"
										aria-label="添加译文文件"
										accept=".ass,.srt"
										disabled={reading}
										onChange={(event) => {
											const files = Array.from(event.currentTarget.files ?? []);
											event.currentTarget.value = "";
											void chooseFiles(files, true);
										}}
									/>
									添加译文文件
								</label>
							)}
						</div>
					</div>
					{!draft.files.length &&
						!dismissed &&
						candidates.map((candidate) => (
							<div
								className="video-subtitle-file video-subtitle-candidate"
								key={candidate.path}
							>
								<span>
									<small>同目录 · 同名字幕</small>
									{candidate.name}
								</span>
								<button
									type="button"
									className="button secondary"
									disabled={reading}
									aria-label={`使用同名字幕 · ${candidate.name}`}
									onClick={() => {
										setReadError(null);
										replaceFiles([
											{
												id: crypto.randomUUID(),
												name: candidate.name,
												item: { path: candidate.path, encoding: "auto" },
												role: "primary",
											},
										]);
									}}
								>
									使用
								</button>
							</div>
						))}
					{!draft.files.length && (dismissed || !candidates.length) && (
						<p className="video-subtitle-hint">
							选择一至两份 ASS 或 SRT 字幕。
						</p>
					)}
					{draft.files.map((file) => (
						<div className="video-subtitle-file" key={file.id}>
							<span>{file.name}</span>
							<button
								className="button secondary"
								type="button"
								disabled={reading}
								aria-label={`移除 ${file.name}`}
								onClick={() => remove(file)}
							>
								移除
							</button>
						</div>
					))}
					<InlineError error={readError} />
				</section>
				{draft.files.length === 2 && (
					<section aria-label="字幕用途">
						<h3>字幕用途</h3>
						{draft.files.map((file, index) => {
							const sample = originalPreviews[index]?.data;
							return (
								<label className="video-style" key={file.id}>
									<span>
										<small>{file.name}</small>
										<span className="video-style-sample">
											{sample?.primary_cues[0]?.text ??
												sample?.secondary_cues[0]?.text ??
												sample?.primary_file.styles.find(
													(style) => style.samples.length,
												)?.samples[0]}
										</span>
									</span>
									<NativeSelect
										aria-label={`${file.name} 用途`}
										disabled={reading}
										value={file.role}
										onChange={(event) =>
											assign(file, event.target.value as FileRole)
										}
									>
										<option value="primary">学习原文</option>
										<option value="secondary">参考译文</option>
										<option value="ignore">忽略</option>
									</NativeSelect>
								</label>
							);
						})}
						{!primary && <p role="status">请选择一份学习原文。</p>}
					</section>
				)}
				{primary && (
					<>
						{(["primary", "secondary"] as const).map((role) => (
							<SubtitleEncodingConfirmation
								key={role}
								track={role}
								value={
									(role === "primary" ? primary : secondary)?.item.encoding ??
									"auto"
								}
								data={data}
								onEncodingChange={encoding}
							/>
						))}
						<SubtitleImportSettings
							key={primary.id}
							data={data ?? primaryPreview?.data}
							updating={
								preview?.isFetching || Boolean(primaryPreview?.isFetching)
							}
							error={preview?.error ?? primaryPreview?.error ?? null}
							hasSecondary={Boolean(secondary)}
							encoding={{
								primary: primary.item.encoding ?? "auto",
								secondary: secondary?.item.encoding ?? "auto",
							}}
							roles={scheme.roles}
							missing={scheme.missing}
							needsLineChoice={scheme.needsLineChoice}
							inherited={scheme.inherited}
							ambiguous={scheme.ambiguous}
							lineSplit={scheme.lineSplit}
							onEncodingChange={encoding}
							onLineSplitChange={(split) =>
								setDraft((previous) => ({ ...previous, split }))
							}
							onRoleChange={(name, role) =>
								setDraft((previous) => ({
									...previous,
									roles: { ...previous.roles, [name]: role },
								}))
							}
						/>
					</>
				)}
			</div>
			<div className="actions">
				<button type="button" className="button secondary" onClick={onCancel}>
					取消
				</button>
				<button
					type="button"
					className="button primary"
					disabled={!ready}
					onClick={apply}
				>
					使用此配置
				</button>
			</div>
		</>
	);
}
