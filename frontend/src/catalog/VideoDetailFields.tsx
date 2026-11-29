import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { errorMessage, RequestError } from "../content";
import { ManualPath } from "../local-fs/ManualPath";
import { useNativePicker } from "../local-fs/native-picker";
import { PickerFeedback } from "../local-fs/PickerFeedback";
import { NativeSelect } from "../NativeSelect";
import { InlineError } from "../Shared";
import {
	type BookDetails,
	bookDetailsKey,
	catalogKeys,
	updateUsage,
} from "./api";
import { watchingLabels } from "./Controls";
import { videoExtensions, videoTime } from "./video-files";
import "./video.css";

export function VideoDetailFields({ book }: { book: BookDetails }) {
	const client = useQueryClient();
	async function refresh() {
		await Promise.all([
			client.invalidateQueries({ queryKey: bookDetailsKey(book.id) }),
			client.invalidateQueries({ queryKey: catalogKeys.all }),
		]);
	}
	const usage = useMutation({
		mutationFn: (status: BookDetails["status"]) =>
			updateUsage(book.id, status, book.usage_revision),
		onSuccess: refresh,
		onError: (error) => {
			if (error instanceof RequestError && error.status === 409) void refresh();
		},
	});
	const binding = useMutation({
		mutationFn: async (media_path: string | null) => {
			const { error, response } = await api.PUT(
				"/api/videos/{material_id}/binding",
				{ params: { path: { material_id: book.id } }, body: { media_path } },
			);
			if (!response.ok) throw errorMessage(error, response.status);
		},
		onSuccess: refresh,
	});
	const current = book.binding;
	const path = current?.media_path ?? "";
	const picker = useNativePicker<"video">(
		`${book.id}:${current?.binding_revision ?? ""}:${path}`,
		(_target, selected) => {
			binding.mutate(selected);
		},
	);
	const cancel = () => picker.cancel("video");
	const probe = current?.probe;
	return (
		<>
			<div>
				<dt>
					<label htmlFor="video-watch-state">观看状态</label>
				</dt>
				<dd>
					<NativeSelect
						id="video-watch-state"
						value={book.status}
						disabled={usage.isPending}
						onChange={(e) =>
							usage.mutate(e.target.value as BookDetails["status"])
						}
					>
						{Object.entries(watchingLabels).map(([v, label]) => (
							<option key={v} value={v}>
								{label}
							</option>
						))}
					</NativeSelect>
					<InlineError error={usage.error} />
				</dd>
			</div>
			<div>
				<dt>字幕时长</dt>
				<dd>{book.duration_ms != null ? videoTime(book.duration_ms) : "—"}</dd>
			</div>
			<div>
				<dt>本机视频</dt>
				<dd>
					{current ? <span dir="auto">{current.media_path}</span> : "未绑定"}
					<div className="video-binding-actions">
						<button
							type="button"
							className="book-details-action"
							disabled={binding.isPending || picker.pending}
							onClick={() =>
								void picker.pick("video", {
									mode: "file",
									title: current ? "重新绑定本机视频" : "绑定本机视频",
									initial_path: path,
									extensions: videoExtensions,
								})
							}
						>
							{current ? "重新绑定" : "绑定视频文件"}
						</button>
						{current && (
							<button
								type="button"
								className="book-details-action"
								disabled={binding.isPending}
								onClick={() => {
									cancel();
									binding.mutate(null);
								}}
							>
								解绑
							</button>
						)}
					</div>
					<PickerFeedback
						feedback={picker.feedback("video")}
						cancel={cancel}
						manualHint="可展开「粘贴路径」手动填写。"
						buttonClass="book-details-action"
					/>
					<ManualPath
						label="视频"
						value={path}
						disabled={binding.isPending}
						onEdit={cancel}
						onApply={(selected) => {
							cancel();
							binding.mutate(selected);
						}}
					/>
					{binding.isPending && <small role="status">正在更新绑定…</small>}
					<InlineError error={binding.error} />
				</dd>
			</div>
			{probe && (
				<div>
					<dt>媒体信息</dt>
					<dd>
						{probe.status === "available" ? (
							<>
								{[
									probe.format_name,
									probe.duration_ms != null
										? videoTime(probe.duration_ms)
										: null,
								]
									.filter(Boolean)
									.join(" · ")}
								{probe.streams?.map((stream) => (
									<div key={stream.index}>
										{stream.codec_type} · {stream.codec_name ?? "未知编码"}
										{stream.width && stream.height
											? ` · ${stream.width} × ${stream.height}`
											: ""}
										{stream.channels ? ` · ${stream.channels} 声道` : ""}
									</div>
								))}
							</>
						) : probe.status === "failed" ? (
							"无法读取媒体信息"
						) : (
							"ffprobe 不可用"
						)}
					</dd>
				</div>
			)}
		</>
	);
}
