import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { api } from "../api/client";
import { queries, requireData } from "../content";
import { useNativePicker } from "../local-fs/native-picker";
import { filenameFromPath } from "../local-fs/paths";
import { InlineError } from "../Shared";
import { catalogKeys } from "./api";
import { Icon } from "./LibraryTools";
import { saveScheme } from "./subtitle-selection";
import type { VideoImportResult } from "./VideoImportFeedback";
import {
	type ConfirmedSubtitles,
	VideoSubtitleEditor,
} from "./VideoSubtitleEditor";
import { filenameStem, videoExtensions } from "./video-files";
import "./video.css";

export function VideoImportForm({
	active,
	sourceId,
	sourceField,
	fromSource,
	editing,
	setEditing,
	setBusy,
	close,
	onImported,
}: {
	active: boolean;
	sourceId: string;
	sourceField: ReactNode;
	fromSource: boolean;
	editing: boolean;
	setEditing: (value: boolean) => void;
	setBusy: (busy: boolean) => void;
	close: () => void;
	onImported?: (result: VideoImportResult) => void;
}) {
	const client = useQueryClient();
	const [mediaPath, setMediaPath] = useState("");
	const [title, setTitle] = useState("");
	const [subtitles, setSubtitles] = useState<ConfirmedSubtitles | null>(null);
	const filename = filenameFromPath(mediaPath);
	const configure = useRef<HTMLButtonElement>(null);
	const wasEditing = useRef(false);
	useLayoutEffect(() => {
		if (!editing && wasEditing.current) configure.current?.focus();
		wasEditing.current = editing;
	}, [editing]);
	const picker = useNativePicker<"video">(active && !editing, (_, path) => {
		if (mediaPath === path) return;
		if (!title.trim() || title === filenameStem(filename))
			setTitle(filenameStem(filenameFromPath(path)).slice(0, 300));
		setMediaPath(path);
		setSubtitles(null);
		imported.reset();
	});
	const imported = useMutation({
		gcTime: 0,
		mutationFn: async (config: ConfirmedSubtitles) => {
			const { data, error, response } = await api.POST(
				"/api/sources/{source_id}/videos",
				{
					params: { path: { source_id: sourceId } },
					body: { ...config.input, title: title.trim(), media_path: mediaPath },
				},
			);
			return requireData(data, error, response.status);
		},
		onSuccess: async (receipt, config) => {
			if (!receipt.reused && config.preference) {
				saveScheme(
					`video-subtitles-v1:${sourceId}:${config.preference.extension}`,
					config.preference.scheme,
				);
			}
			await Promise.all([
				client.invalidateQueries({ queryKey: catalogKeys.all }),
				client.invalidateQueries({ queryKey: queries.sources }),
				client.invalidateQueries({ queryKey: queries.source(sourceId) }),
			]);
		},
		onSettled: () => setBusy(false),
	});
	const ready = Boolean(
		mediaPath &&
			subtitles &&
			title.trim() &&
			sourceId &&
			!picker.pending &&
			!imported.isPending,
	);
	return (
		<>
			<header className="import-dialog-heading video-import-heading">
				<small>
					{editing
						? `导入视频 / ${filenameStem(filename)}`
						: fromSource
							? "来源 / 视频"
							: "素材库 / 视频"}
				</small>
				<h2 id="import-title">{editing ? "配置字幕" : "导入视频"}</h2>
			</header>
			{editing ? (
				<fieldset
					className="import-view video-config-view"
					aria-label="字幕配置"
					onKeyDown={(event) => {
						if (
							event.key !== "Escape" ||
							event.defaultPrevented ||
							event.nativeEvent.isComposing
						)
							return;
						event.preventDefault();
						event.stopPropagation();
						setEditing(false);
					}}
				>
					<VideoSubtitleEditor
						mediaPath={mediaPath}
						sourceId={sourceId}
						initial={subtitles}
						onApply={(config) => {
							setSubtitles(config);
							imported.reset();
							setEditing(false);
						}}
						onCancel={() => setEditing(false)}
					/>
				</fieldset>
			) : (
				<>
					<div className="import-dialog-body">
						<div className="video-file-group">
							<button
								type="button"
								data-dialog-initial
								className="video-import-entry"
								aria-label={mediaPath ? "更换视频文件" : "选择视频文件"}
								disabled={picker.pending || imported.isPending}
								onClick={() =>
									void picker.pick("video", {
										mode: "file",
										title: "选择本机视频",
										extensions: videoExtensions,
										initial_path: mediaPath || undefined,
									})
								}
							>
								<Icon name="film" />
								<span>
									{mediaPath ? (
										<>
											<small>视频文件</small>
											<strong title={mediaPath}>{filename}</strong>
										</>
									) : (
										<>
											<strong>选择视频文件</strong>
											<small>MKV、MP4、WebM</small>
										</>
									)}
								</span>
								{mediaPath ? (
									<small>更换</small>
								) : (
									<Icon name="chevron-right" />
								)}
							</button>
							<button
								type="button"
								className="video-import-entry"
								ref={configure}
								disabled={!mediaPath || picker.pending || imported.isPending}
								aria-label="配置字幕"
								onClick={() => setEditing(true)}
							>
								<Icon name="captions" />
								<span>
									<strong>{subtitles ? "字幕已配置" : "配置字幕"}</strong>
									<small>
										{subtitles
											? `${subtitles.fileCount} 份字幕 · 学习原文${subtitles.hasTranslation ? "＋参考译文" : ""}`
											: "添加字幕文件并选择学习原文"}
									</small>
								</span>
								<Icon name="chevron-right" />
							</button>
						</div>
						<InlineError error={picker.errorFor("video")} />
						<div className="video-import-metadata">
							<label className="field">
								视频标题
								<input
									value={title}
									maxLength={300}
									disabled={imported.isPending}
									placeholder="选择视频后自动填入"
									onChange={(e) => setTitle(e.target.value)}
								/>
							</label>
							{sourceField}
						</div>
						<InlineError error={imported.error} />
					</div>
					<div className="actions">
						<button
							type="button"
							className="button secondary"
							data-dialog-cancel
							disabled={imported.isPending}
							onClick={close}
						>
							取消
						</button>
						<button
							type="button"
							className="button primary"
							disabled={!ready}
							onClick={() => {
								if (!ready || !subtitles) return;
								setBusy(true);
								imported.mutate(subtitles, {
									onSuccess: (receipt) => {
										onImported?.({
											materialId: receipt.material_id,
											title: title.trim(),
											reused: receipt.reused,
										});
										close();
									},
								});
							}}
						>
							{imported.isPending ? "正在导入…" : "导入"}
						</button>
					</div>
				</>
			)}
		</>
	);
}
