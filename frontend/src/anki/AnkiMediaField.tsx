import {
	type ClipboardEvent,
	type DragEvent,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Link } from "react-router";
import type { AnkiFieldDefinition } from "./api";
import { type AnkiMediaDraft, mediaExtensions } from "./draft";
import type { MediaControls } from "./use-video-media";
export function MediaFieldControl({
	field,
	media,
	controls,
	settingsState,
	active,
	onSelect,
	onRemove,
}: {
	field: AnkiFieldDefinition;
	media: AnkiMediaDraft | undefined;
	controls: MediaControls | null;
	settingsState: unknown;
	active: boolean;
	onSelect: (file: File) => void;
	onRemove: () => void;
}) {
	const inputRef = useRef<HTMLInputElement>(null);
	const audio = useRef<HTMLAudioElement>(null);
	const video = useRef<HTMLVideoElement>(null);
	const image = useRef<HTMLImageElement>(null);
	useLayoutEffect(() => {
		const playback = audio.current ?? video.current;
		const node = playback ?? image.current;
		if (!active || !media || !node) return;
		const url = URL.createObjectURL(media.file);
		node.src = url;
		return () => {
			playback?.pause();
			node.removeAttribute("src");
			playback?.load();
			URL.revokeObjectURL(url);
		};
	}, [active, media]);
	const [dragOver, setDragOver] = useState(false);
	const accept =
		field.type === "text" ? undefined : mediaExtensions[field.type].join(",");

	const handleDrop = (event: DragEvent<HTMLDivElement>) => {
		event.preventDefault();
		setDragOver(false);
		const file = event.dataTransfer.files[0];
		if (file) onSelect(file);
	};

	const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
		if (field.type !== "image") return;
		const items = Array.from(event.clipboardData.items);
		const imageItem = items.find((item) => item.type.startsWith("image/"));
		const file = imageItem?.getAsFile();
		if (file) {
			event.preventDefault();
			const ext = file.type.split("/")[1] || "png";
			const named =
				file.name && file.name !== "image.png"
					? file
					: new File([file], `pasted-${Date.now()}.${ext}`, {
							type: file.type,
						});
			onSelect(named);
		}
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: supports file drag-drop and clipboard image paste
		<div
			className="anki-media-drop"
			data-dragover={dragOver || undefined}
			onDragOver={(event) => {
				event.preventDefault();
				setDragOver(true);
			}}
			onDragLeave={() => setDragOver(false)}
			onDrop={handleDrop}
			onPaste={handlePaste}
		>
			<input
				ref={inputRef}
				type="file"
				accept={accept}
				hidden
				onChange={(event) => {
					const file = event.target.files?.[0];
					if (file) onSelect(file);
					event.target.value = "";
				}}
			/>
			<div className="anki-media-row">
				<button
					type="button"
					className="anki-btn-secondary"
					style={{ padding: "4px 10px", fontSize: 12 }}
					onClick={() => inputRef.current?.click()}
				>
					{media ? "替换文件" : "选择文件…"}
				</button>
				{media ? (
					<>
						<span className="anki-media-filename" title={media.name}>
							{media.name}
						</span>
						<button type="button" className="anki-link-btn" onClick={onRemove}>
							移除
						</button>
					</>
				) : (
					<span className="anki-media-placeholder">
						{field.type === "image"
							? "可拖入文件，或在此粘贴截图"
							: "未选择文件，可拖入或点击左侧按钮选择"}
					</span>
				)}
			</div>
			{controls && (
				<div className="anki-media-adjust">
					{field.type === "audio" &&
						(
							[
								["before", "前留白"],
								["after", "后留白"],
							] as const
						).map(([key, label]) => (
							<label key={key}>
								{label}（ms）
								<input
									type="number"
									min={0}
									max={3000}
									step={100}
									value={controls.timing[key]}
									onChange={(event) =>
										controls.edit({
											...controls.timing,
											[key]: Math.round(
												Math.max(0, Math.min(3000, Number(event.target.value))),
											),
										})
									}
								/>
							</label>
						))}
					{field.type === "image" && (
						<>
							<label>
								截帧时刻（ms）
								<input
									type="number"
									min={0}
									step={1}
									value={
										controls.timing.frameMs ?? controls.window?.timestamp ?? ""
									}
									onChange={(event) =>
										controls.edit({
											...controls.timing,
											frameMs: event.target.value
												? Math.max(0, Math.round(Number(event.target.value)))
												: null,
										})
									}
								/>
							</label>
							<button
								type="button"
								className="anki-link-btn"
								onClick={controls.capture}
							>
								取当前播放画面
							</button>
							<button
								type="button"
								className="anki-link-btn"
								onClick={() =>
									controls.edit({ ...controls.timing, frameMs: null })
								}
							>
								回到中点
							</button>
						</>
					)}
					{controls.window && field.type !== "image" && (
						<small>
							{controls.window.start}–{controls.window.end} ms ·{" "}
							{Math.max(0, controls.window.end - controls.window.start) / 1000}{" "}
							秒
						</small>
					)}
					{controls.changed && <small>参数已变更</small>}
					{controls.bindingChanged && (
						<small>
							视频绑定已变化。确认后重切本字段和当前映射的自动附件。全部成功后才替换，并移除未映射的旧自动附件；其他手动附件不变。
						</small>
					)}
					{controls.issue && <small role="status">{controls.issue}</small>}
					{controls.recovery === "tools" && (
						<Link
							className="anki-link-btn"
							to="/settings?section=media-tools"
							state={settingsState}
						>
							媒体工具设置
						</Link>
					)}
					{controls.recovery === "binding" && (
						<button
							type="button"
							className="anki-link-btn"
							onClick={controls.associate}
						>
							关联视频
						</button>
					)}
					{controls.recovery && (
						<button
							type="button"
							className="anki-link-btn"
							onClick={controls.refresh}
						>
							刷新核验
						</button>
					)}
					{controls.status === "generating" ? (
						<button
							type="button"
							className="anki-link-btn"
							onClick={controls.cancel}
						>
							取消生成
						</button>
					) : (
						<button
							type="button"
							className="anki-link-btn"
							disabled={controls.pending || controls.disabled}
							onClick={controls.run}
						>
							{controls.pending
								? "正在核验…"
								: controls.bindingChanged
									? "确认更换绑定并重切"
									: field.type === "video" && !media
										? "生成短视频"
										: "重新截取"}
						</button>
					)}
				</div>
			)}
			{active && media && field.type === "image" && (
				<img className="anki-media-thumb" ref={image} alt={media.name} />
			)}
			{active && media && field.type === "audio" && (
				// biome-ignore lint/a11y/useMediaCaption: local user-selected audio preview
				<audio ref={audio} className="anki-media-audio" controls />
			)}
			{active && media && field.type === "video" && (
				// biome-ignore lint/a11y/useMediaCaption: local attachment preview
				<video ref={video} className="anki-media-video" controls playsInline />
			)}
		</div>
	);
}
