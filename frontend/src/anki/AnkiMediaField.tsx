import {
	type ClipboardEvent,
	type DragEvent,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Link } from "react-router";
import {
	AnkiFramePicker,
	type FrameSource,
	frameTime,
} from "./AnkiFramePicker";
import type { AnkiFieldDefinition } from "./api";
import { type AnkiMediaDraft, mediaExtensions } from "./draft";
import type { MediaControls } from "./use-video-media";
import { capturedFrameTime } from "./video-media";
export function MediaFieldControl({
	field,
	compact,
	media,
	controls,
	settingsState,
	active,
	onSelect,
	onRemove,
}: {
	field: AnkiFieldDefinition;
	compact: boolean;
	media: AnkiMediaDraft | undefined;
	controls: MediaControls | null;
	settingsState: unknown;
	active: boolean;
	onSelect: (file: File) => void;
	onRemove: () => void;
}) {
	const [frames, setFrames] = useState<FrameSource | null>(null);
	const [adjust, setAdjust] = useState(false);
	const [playing, setPlaying] = useState(false);
	const [duration, setDuration] = useState(0);
	const [playError, setPlayError] = useState(false);
	const menuId = useId();
	const busy = controls?.status === "generating";
	const showRetry =
		controls &&
		(controls.bindingChanged ||
			(field.type === "video"
				? media && controls.issue
				: !media || controls.issue || adjust || controls.changed));
	const canPick =
		field.type === "image" &&
		controls?.window &&
		!controls.disabled &&
		!controls.pending &&
		!controls.bindingChanged &&
		!busy;
	function openFrames() {
		if (canPick) setFrames(controls.openFrames());
	}
	const inputRef = useRef<HTMLInputElement>(null);
	const audio = useRef<HTMLAudioElement>(null);
	const video = useRef<HTMLVideoElement>(null);
	const image = useRef<HTMLImageElement>(null);
	useLayoutEffect(() => {
		setPlaying(false);
		setDuration(0);
		setPlayError(false);
		if (!active) setFrames(null);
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
			data-filename={media?.name}
			data-kind={field.type}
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
			{compact ? (
				<div className="anki-example-row">
					<span className="anki-example-label">
						{field.label}
						{field.required && " *"}
					</span>
					{media && field.type === "audio" && (
						<button
							type="button"
							className="anki-listen"
							aria-label={playing ? "暂停试听" : "试听音频"}
							onClick={() => {
								const node = audio.current;
								if (node?.paused)
									void node.play().catch(() => setPlayError(true));
								else node?.pause();
							}}
						>
							{playing ? "Ⅱ" : "▶"}{" "}
							{duration ? `${duration.toFixed(1)} 秒` : "试听"}
						</button>
					)}
					{media &&
						controls?.generated &&
						field.type === "image" &&
						controls.window &&
						!controls.bindingChanged && (
							<span className="anki-example-time">
								{frameTime(
									capturedFrameTime(media.file) ?? controls.window.timestamp,
								)}
							</span>
						)}
					{controls && field.type === "audio" && !controls.bindingChanged && (
						<button
							type="button"
							className="anki-link-btn"
							aria-expanded={adjust}
							onClick={() => setAdjust(!adjust)}
						>
							{adjust ? "收起" : "调整范围"}
						</button>
					)}
					{canPick && (
						<button
							className="anki-link-btn"
							type="button"
							onClick={openFrames}
						>
							换画面
						</button>
					)}
					{!media &&
						field.type === "video" &&
						controls &&
						!busy &&
						!controls.bindingChanged && (
							<button
								type="button"
								className="anki-link-btn"
								disabled={controls.pending || controls.disabled}
								onClick={controls.run}
							>
								生成短视频
							</button>
						)}
					{!media && !controls && (
						<button
							type="button"
							className="anki-link-btn"
							onClick={() => inputRef.current?.click()}
						>
							选择文件…
						</button>
					)}
					<button
						className="anki-media-more"
						type="button"
						aria-label={`${field.label}更多操作`}
						popoverTarget={menuId}
					>
						···
					</button>
					<div
						popover="auto"
						id={menuId}
						className="anki-media-menu"
						onToggle={(event) => {
							if (
								event.newState !== "open" ||
								CSS.supports("position-area", "bottom span-left")
							)
								return;
							const menu = event.currentTarget,
								box = menu.previousElementSibling?.getBoundingClientRect();
							if (box) {
								menu.style.left = `${Math.max(4, box.right - menu.offsetWidth)}px`;
								menu.style.top =
									Math.min(box.bottom, innerHeight - menu.offsetHeight - 4) +
									"px";
							}
						}}
					>
						<button
							type="button"
							popoverTarget={menuId}
							popoverTargetAction="hide"
							onClick={() => inputRef.current?.click()}
						>
							{media ? "替换文件" : "选择文件…"}
						</button>
						{media && controls && !showRetry && !busy && (
							<button
								type="button"
								disabled={controls.pending || controls.disabled}
								popoverTarget={menuId}
								popoverTargetAction="hide"
								onClick={controls.run}
							>
								重新截取
							</button>
						)}
						{media && (
							<button
								type="button"
								popoverTarget={menuId}
								popoverTargetAction="hide"
								onClick={onRemove}
							>
								移除
							</button>
						)}
					</div>
				</div>
			) : (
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
							<button
								type="button"
								className="anki-link-btn"
								onClick={onRemove}
							>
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
			)}
			{compact && media && !controls?.generated && (
				<span className="anki-media-filename">{media.name}</span>
			)}
			{playError && <small role="status">无法播放此音频，请检查附件。</small>}
			{controls && (
				<div className="anki-media-adjust">
					{field.type === "audio" &&
						adjust &&
						(
							[
								["before", "提前开始"],
								["after", "延后结束"],
							] as const
						).map(([key, label]) => (
							<label key={key}>
								{label}（秒）
								<input
									type="number"
									min={0}
									max={3}
									step={0.1}
									value={controls.timing[key] / 1000}
									onChange={(event) =>
										controls.edit({
											...controls.timing,
											[key]: Math.round(
												Math.max(
													0,
													Math.min(3000, Number(event.target.value) * 1000),
												),
											),
										})
									}
								/>
							</label>
						))}
					{controls.window && adjust && (
						<small>
							{frameTime(controls.window.start, true)} –{" "}
							{frameTime(controls.window.end, true)}
						</small>
					)}
					{controls.changed && !busy && <small>范围尚未应用</small>}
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
					{busy ? (
						<>
							<span role="status">{media ? "正在替换…" : "正在生成…"}</span>
							<button
								type="button"
								className="anki-link-btn"
								onClick={controls.cancel}
							>
								取消生成
							</button>
						</>
					) : (
						showRetry && (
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
										: "重新截取"}
							</button>
						)
					)}
				</div>
			)}
			{active && frames && (
				<AnkiFramePicker source={frames} onClose={() => setFrames(null)} />
			)}
			{active &&
				media &&
				field.type === "image" &&
				(compact ? (
					<button
						type="button"
						className="anki-image-open"
						disabled={!canPick}
						aria-label="更换例句画面"
						onClick={openFrames}
					>
						<img className="anki-media-thumb" ref={image} alt={field.label} />
					</button>
				) : (
					<img className="anki-media-thumb" ref={image} alt={media.name} />
				))}
			{active && media && field.type === "audio" && (
				// biome-ignore lint/a11y/useMediaCaption: local user-selected audio preview
				<audio
					ref={audio}
					className="anki-media-audio"
					controls={!compact || adjust}
					hidden={compact && !adjust}
					onPlay={() => setPlaying(true)}
					onPause={() => setPlaying(false)}
					onLoadedMetadata={(event) =>
						setDuration(event.currentTarget.duration)
					}
				/>
			)}
			{active && media && field.type === "video" && (
				// biome-ignore lint/a11y/useMediaCaption: local attachment preview
				<video ref={video} className="anki-media-video" controls playsInline />
			)}
		</div>
	);
}
