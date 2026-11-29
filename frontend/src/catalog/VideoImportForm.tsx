import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Link, useLocation } from "react-router";
import { api } from "../api/client";
import type { paths } from "../api/schema";
import { queries, requireData } from "../content";
import { useNativePicker } from "../local-fs/native-picker";
import { directoryFromPath, filenameFromPath } from "../local-fs/paths";
import { InlineError } from "../Shared";
import { catalogKeys } from "./api";
import {
	SubtitleEncodingConfirmation,
	SubtitleImportSettings,
} from "./SubtitleImportSettings";
import { VideoImportFileRow } from "./VideoImportFileRow";
import {
	filenameStem,
	subtitleExtensions,
	videoExtensions,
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

	function pickerError(target: Track | "video") {
		return (
			<InlineError
				error={picker.errorFor(target)}
				hint="可在「更多操作」中选择「粘贴路径」。"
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
			previous?.queryKey[1] === primary?.id &&
			previous?.queryKey[2] === secondary?.id
				? data
				: undefined,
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
	function changeEncoding(track: Track, value: Encoding) {
		setEncoding((previous) => ({ ...previous, [track]: value }));
	}
	function applyFile(target: Track | "video", choice: FileChoice | null) {
		picker.cancel(target);
		if (target === "video") setMediaPath(choice?.path ?? "");
		else selectSubtitle(target, choice);
	}
	const currentData = preview.isPlaceholderData ? undefined : data;
	return (
		<>
			<div className="import-dialog-body">
				<fieldset className="video-input-fields" disabled={imported.isPending}>
					<legend>素材文件</legend>
					<div className="video-file-group">
						{(["primary", "secondary"] as const).map((track) => {
							const subtitle = track === "primary" ? primary : secondary;
							const label = track === "primary" ? "主字幕" : "副字幕";
							const file =
								track === "primary"
									? currentData?.primary_file
									: currentData?.secondary_file;
							return (
								<VideoImportFileRow
									key={track}
									label={label}
									name={subtitle?.name}
									path={subtitle?.input.path}
									summary={
										file
											? `${file.encoding.toUpperCase()} · ${file.cue_count} 条字幕`
											: undefined
									}
									candidates={
										track === "primary" && !pairingVideo ? matches : undefined
									}
									picking={picker.pending}
									onPick={() =>
										void picker.pick(track, {
											mode: "file",
											title: `选择本机${label}`,
											initial_path: subtitle?.input.path,
											extensions: subtitleExtensions,
										})
									}
									onUpload={(file) => applyFile(track, { file })}
									onEditPath={() => picker.cancel(track)}
									onApplyPath={(path) => applyFile(track, { path })}
									onRemove={subtitle ? () => applyFile(track, null) : undefined}
									onAssociate={(path) => applyFile(track, { path })}
								>
									{pickerError(track)}
									{file?.requires_encoding_confirmation && currentData && (
										<SubtitleEncodingConfirmation
											track={track}
											value={encoding[track]}
											data={currentData}
											onEncodingChange={changeEncoding}
										/>
									)}
								</VideoImportFileRow>
							);
						})}
						<VideoImportFileRow
							label="本机视频"
							path={mediaPath}
							name={mediaPath ? filenameFromPath(mediaPath) : undefined}
							candidates={pairingVideo ? matches : undefined}
							picking={picker.pending}
							onPick={() =>
								void picker.pick("video", {
									mode: "file",
									title: "选择本机视频",
									initial_path: mediaPath || undefined,
									extensions: videoExtensions,
								})
							}
							onEditPath={() => picker.cancel("video")}
							onApplyPath={(path) => applyFile("video", { path })}
							onRemove={mediaPath ? () => applyFile("video", null) : undefined}
							onAssociate={(path) => applyFile("video", { path })}
						>
							{pickerError("video")}
						</VideoImportFileRow>
					</div>
					{primary && (
						<SubtitleImportSettings
							key={primary.id}
							data={data}
							updating={preview.isFetching}
							error={preview.error}
							hasSecondary={Boolean(secondary)}
							encoding={encoding}
							roles={roles}
							lineSplit={lineSplit}
							onEncodingChange={changeEncoding}
							onLineSplitChange={(value) => {
								setLineSplit(value);
								setRoles({});
							}}
							onRoleChange={(name, role) =>
								setRoles((previous) => ({ ...previous, [name]: role }))
							}
						/>
					)}
				</fieldset>
				<label className="field">
					视频标题
					<input
						value={title}
						maxLength={300}
						disabled={imported.isPending}
						placeholder="选择主字幕后自动填入"
						onChange={(e) => setTitle(e.target.value)}
					/>
				</label>
				{sourceField}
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
