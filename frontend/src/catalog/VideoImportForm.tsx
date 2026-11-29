import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link, useLocation } from "react-router";
import { api } from "../api/client";
import type { paths } from "../api/schema";
import { queries, requireData } from "../content";
import { ManualPath } from "../local-fs/ManualPath";
import { useNativePicker } from "../local-fs/native-picker";
import { PickerFeedback } from "../local-fs/PickerFeedback";
import { directoryFromPath, filenameFromPath } from "../local-fs/paths";
import { NativeSelect } from "../NativeSelect";
import { InlineError } from "../Shared";
import { catalogKeys } from "./api";
import {
	filenameStem,
	subtitleExtensions,
	videoExtensions,
	videoTime,
} from "./video-files";
import "./video.css";

type PreviewInput =
	paths["/api/videos/subtitle-preview"]["post"]["requestBody"]["content"]["application/json"];
type Encoding = NonNullable<PreviewInput["primary"]["encoding"]>;
type Selection = NonNullable<PreviewInput["selection"]>;
type Roles = NonNullable<Selection["style_roles"]>;
type FileChoice = { path: string; file?: never } | { file: File; path?: never };
type Subtitle = { id: string; input: FileChoice; name: string };
type Track = "primary" | "secondary";

async function subtitleInput(
	choice: Subtitle,
	encoding: Encoding,
): Promise<PreviewInput["primary"]> {
	if (choice.input.path !== undefined)
		return { path: choice.input.path, encoding };
	const file = choice.input.file;
	if (file.size > 16 * 1024 * 1024)
		throw new Error("字幕超过 16 MiB，请选择较小的文件。");
	const contents = await new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
		reader.onerror = () => reject(new Error("无法读取字幕，请重新选择。"));
		reader.readAsDataURL(file);
	});
	return { filename: file.name, data_base64: contents, encoding };
}

export function VideoImportForm({
	active,
	sourceId,
	sourceField,
	setBusy,
	close,
}: {
	active: boolean;
	sourceId: string;
	sourceField: ReactNode;
	setBusy: (busy: boolean) => void;
	close: () => void;
}) {
	const client = useQueryClient();
	const location = useLocation();
	const [title, setTitle] = useState("");
	const [primary, setPrimary] = useState<Subtitle | null>(null);
	const [secondary, setSecondary] = useState<Subtitle | null>(null);
	const [mediaPath, setMediaPath] = useState("");
	const [encoding, setEncoding] = useState<Record<Track, Encoding>>({
		primary: "auto",
		secondary: "auto",
	});
	const [roles, setRoles] = useState<Roles>({});
	const [lineSplit, setLineSplit] =
		useState<NonNullable<Selection["line_split"]>>("none");

	const picker = useNativePicker<Track | "video">(
		active ? sourceId : false,
		(target, path) => {
			if (target === "video") setMediaPath(path);
			else selectSubtitle(target, { path });
		},
	);

	function pickerFeedback(target: Track | "video") {
		return (
			<PickerFeedback
				feedback={picker.feedback(target)}
				cancel={() => picker.cancel(target)}
				manualHint="可展开「粘贴路径」手动填写。"
				buttonClass="import-text-button"
			/>
		);
	}

	function selectSubtitle(track: Track, choice: FileChoice | null) {
		const name = choice?.file?.name ?? filenameFromPath(choice?.path ?? "");
		const setFile = track === "primary" ? setPrimary : setSecondary;
		setFile(choice ? { id: crypto.randomUUID(), input: choice, name } : null);
		setEncoding((prev) => ({ ...prev, [track]: "auto" }));
		if (track === "primary") {
			if (!title || title === filenameStem(primary?.name ?? ""))
				setTitle(filenameStem(name));
			setRoles({});
		} else if (choice) {
			setLineSplit("none");
			setRoles({});
		}
	}
	async function input(): Promise<PreviewInput> {
		if (!primary) throw new Error("请选择主字幕。");
		return {
			primary: await subtitleInput(primary, encoding.primary),
			secondary: secondary
				? await subtitleInput(secondary, encoding.secondary)
				: undefined,
			selection: { style_roles: roles, line_split: lineSplit },
		};
	}
	const preview = useQuery({
		queryKey: [
			"video-subtitle-preview",
			primary?.id,
			secondary?.id,
			encoding,
			roles,
			lineSplit,
		],
		queryFn: async ({ signal }) => {
			const { data, error, response } = await api.POST(
				"/api/videos/subtitle-preview",
				{ body: await input(), signal },
			);
			return requireData(data, error, response.status);
		},
		enabled: Boolean(primary),
		retry: false,
		gcTime: 0,
		refetchOnWindowFocus: false,
		placeholderData: (data, previous) =>
			previous?.queryKey[1] === primary?.id ? data : undefined,
	});

	// Pair only actual readable siblings and leave each candidate for explicit selection.
	const pairAnchor = !mediaPath
		? primary?.input.path
		: !primary
			? mediaPath
			: undefined;
	const pairingVideo = !mediaPath;
	const pairDirectory = pairAnchor && directoryFromPath(pairAnchor);
	const pairExtensions = pairingVideo ? videoExtensions : subtitleExtensions;
	const siblings = useQuery({
		queryKey: ["local-fs", pairDirectory, "file", pairExtensions],
		queryFn: async ({ signal }) => {
			const { data, error, response } = await api.GET("/api/local-fs/list", {
				params: {
					query: {
						path: pairDirectory,
						mode: "file",
						extensions: pairExtensions,
					},
				},
				signal,
			});
			return requireData(data, error, response.status);
		},
		enabled: Boolean(pairDirectory),
		retry: false,
	});
	const pairStem = filenameStem(
		filenameFromPath(pairAnchor ?? ""),
	).toLowerCase();
	const matches = pairAnchor
		? siblings.data?.entries.filter(
				(entry) =>
					entry.kind === "file" &&
					entry.readable &&
					filenameStem(entry.name).toLowerCase() === pairStem,
			)
		: [];
	const imported = useMutation({
		mutationFn: async () => {
			const { data, error, response } = await api.POST(
				"/api/sources/{source_id}/videos",
				{
					params: { path: { source_id: sourceId } },
					body: {
						...(await input()),
						title: title.trim(),
						media_path: mediaPath || undefined,
					},
				},
			);
			return requireData(data, error, response.status);
		},
		onSuccess: async () => {
			await Promise.all([
				client.invalidateQueries({ queryKey: catalogKeys.all }),
				client.invalidateQueries({ queryKey: queries.sources }),
				client.invalidateQueries({ queryKey: queries.source(sourceId) }),
			]);
		},
		onSettled: () => setBusy(false),
	});
	if (imported.data)
		return (
			<>
				<div className="import-dialog-body">
					<p role="status">
						{imported.data.reused ? "此字幕已导入该来源。" : "视频已导入。"}
					</p>
				</div>
				<div className="actions">
					<button type="button" className="button secondary" onClick={close}>
						完成
					</button>
					<Link
						className="button primary"
						to={`/materials/${imported.data.material_id}/details`}
						state={{
							returnTo: {
								to: location.pathname + location.search,
								label: location.pathname === "/materials" ? "素材库" : "来源",
							},
						}}
						onClick={close}
					>
						查看视频详情
					</Link>
				</div>
			</>
		);
	const data = preview.data;
	const ready =
		sourceId &&
		title.trim() &&
		data?.can_import &&
		preview.isSuccess &&
		!preview.isPlaceholderData &&
		!preview.isFetching &&
		!imported.isPending;
	return (
		<>
			<div className="import-dialog-body">
				{sourceField}
				<fieldset className="video-input-fields" disabled={imported.isPending}>
					{(["primary", "secondary"] as const).map((track) => {
						const subtitle = track === "primary" ? primary : secondary;
						const label = track === "primary" ? "主字幕" : "副字幕";
						return (
							<section
								className="video-input-group"
								key={track}
								aria-label={label}
							>
								<strong>
									{label}
									{track === "secondary" ? "（可选）" : ""}
								</strong>
								<div className="video-input-controls">
									<button
										type="button"
										className="button secondary"
										disabled={picker.pending}
										onClick={() =>
											void picker.pick(track, {
												mode: "file",
												title: `选择本机${label}`,
												initial_path: subtitle?.input.path,
												extensions: subtitleExtensions,
											})
										}
									>
										选择本机{label}
									</button>
									<label className="button secondary video-upload">
										上传{label}
										<input
											type="file"
											className="sr-only"
											accept=".ass,.srt"
											onChange={(event) => {
												const file = event.target.files?.[0];
												if (file) {
													picker.cancel(track);
													selectSubtitle(track, { file });
												}
												event.target.value = "";
											}}
										/>
									</label>
									{subtitle && (
										<button
											type="button"
											className="import-text-button"
											onClick={() => {
												picker.cancel(track);
												selectSubtitle(track, null);
											}}
										>
											移除{label}
										</button>
									)}
								</div>
								{pickerFeedback(track)}
								<ManualPath
									label={label}
									value={subtitle?.input.path ?? ""}
									onEdit={() => picker.cancel(track)}
									onApply={(path) => {
										picker.cancel(track);
										selectSubtitle(track, { path });
									}}
								/>
								{subtitle && (
									<>
										<small title={subtitle.input.path}>
											{subtitle.input.path ?? subtitle.name}
										</small>
										<label className="video-encoding">
											{label}编码
											<NativeSelect
												value={encoding[track]}
												onChange={(e) =>
													setEncoding({
														...encoding,
														[track]: e.target.value as Encoding,
													})
												}
											>
												<option value="auto">自动识别</option>
												<option value="utf-8">UTF-8</option>
												<option value="utf-16">UTF-16</option>
												<option value="cp932">CP932</option>
											</NativeSelect>
										</label>
									</>
								)}
							</section>
						);
					})}
					<section className="video-input-group" aria-label="本机视频">
						<strong>本机视频（可选）</strong>
						<div className="video-input-controls">
							<button
								type="button"
								className="button secondary"
								disabled={picker.pending}
								onClick={() =>
									void picker.pick("video", {
										mode: "file",
										title: "选择本机视频",
										initial_path: mediaPath,
										extensions: videoExtensions,
									})
								}
							>
								{mediaPath ? "更换视频文件" : "选择视频文件"}
							</button>
							{mediaPath && (
								<button
									type="button"
									className="import-text-button"
									onClick={() => {
										picker.cancel("video");
										setMediaPath("");
									}}
								>
									移除视频文件
								</button>
							)}
						</div>
						{pickerFeedback("video")}
						<ManualPath
							label="视频"
							value={mediaPath}
							onEdit={() => picker.cancel("video")}
							onApply={(path) => {
								picker.cancel("video");
								setMediaPath(path);
							}}
						/>
						{mediaPath && <small>{mediaPath}</small>}
						{matches?.map((match) => (
							<button
								type="button"
								key={match.path}
								className="import-text-button"
								onClick={() => {
									if (pairingVideo) {
										picker.cancel("video");
										setMediaPath(match.path);
									} else {
										picker.cancel("primary");
										selectSubtitle("primary", { path: match.path });
									}
								}}
							>
								使用同名{pairingVideo ? "视频" : "字幕"} · {match.name}
							</button>
						))}
					</section>
					<label className="field">
						视频标题
						<input
							value={title}
							maxLength={300}
							onChange={(e) => setTitle(e.target.value)}
						/>
					</label>
					{primary && !secondary && (
						<label className="field">
							双语行拆分
							<NativeSelect
								value={lineSplit}
								onChange={(e) => {
									setLineSplit(e.target.value as typeof lineSplit);
									setRoles({});
								}}
							>
								<option value="none">保留原行</option>
								<option value="first_primary_second_secondary">
									首行为主字幕，次行为副字幕
								</option>
								<option value="first_secondary_second_primary">
									首行为副字幕，次行为主字幕
								</option>
							</NativeSelect>
						</label>
					)}
					{data &&
						!secondary &&
						lineSplit === "none" &&
						data.primary_file.styles.length > 0 && (
							<section
								className="video-input-group"
								aria-label="ASS Style 分轨"
							>
								<strong>ASS Style 分轨</strong>
								{data.primary_file.styles.map((style) => (
									<label className="video-style" key={style.name}>
										<span>
											{style.name} · {style.cue_count} 条
											<small>{style.samples.join(" ／ ")}</small>
										</span>
										<NativeSelect
											aria-label={`${style.name} 分轨`}
											value={
												Object.hasOwn(roles, style.name)
													? roles[style.name]
													: style.default_role
											}
											onChange={(e) =>
												setRoles({
													...roles,
													[style.name]: e.target.value as Roles[string],
												})
											}
										>
											<option value="primary">主字幕</option>
											<option value="secondary">副字幕</option>
											<option value="ignore">忽略</option>
										</NativeSelect>
									</label>
								))}
							</section>
						)}
				</fieldset>
				{primary && (
					<section className="video-preview" aria-label="字幕预览">
						<h3>字幕预览</h3>
						{preview.isFetching && <p role="status">正在解析字幕…</p>}
						<InlineError error={preview.error} />
						{data && !preview.isPlaceholderData && (
							<>
								<p>
									主字幕 {data.primary_count} 条 · 副字幕 {data.secondary_count}{" "}
									条
								</p>
								{[...new Set(data.warnings)].map((warning) => (
									<p className="video-warning" key={warning}>
										{warning}
									</p>
								))}
								{[data.primary_file, data.secondary_file].some(
									(file) => file?.requires_encoding_confirmation,
								) && (
									<p>
										识别到 CP932 字幕。请核对文字，并将对应字幕编码切换为 CP932
										后导入。
									</p>
								)}
								<div className="video-preview-tracks">
									{(["primary", "secondary"] as const).map((track) => (
										<div key={track}>
											<strong>
												{track === "primary" ? "主字幕" : "副字幕"}
											</strong>
											{(track === "primary"
												? data.primary_cues
												: data.secondary_cues
											).map((cue) => (
												<p key={cue.cue_id}>
													<small>
														{videoTime(cue.start_ms)} – {videoTime(cue.end_ms)}
													</small>
													<span lang={track === "primary" ? "ja" : undefined}>
														{cue.text}
													</span>
												</p>
											))}
										</div>
									))}
								</div>
							</>
						)}
					</section>
				)}
				<InlineError error={imported.error} />
			</div>
			<div className="actions">
				<button
					className="button primary"
					type="button"
					disabled={!ready}
					onClick={() => {
						if (ready) {
							picker.cancel();
							setBusy(true);
							imported.mutate();
						}
					}}
				>
					{imported.isPending ? "正在导入…" : "导入"}
				</button>
				<button
					className="button secondary"
					type="button"
					data-dialog-cancel
					disabled={imported.isPending}
					onClick={close}
				>
					取消
				</button>
			</div>
		</>
	);
}
