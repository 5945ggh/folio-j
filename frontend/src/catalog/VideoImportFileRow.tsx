import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Icon } from "./LibraryTools";

type FileCandidate = { name: string; path: string };
type FileLabel = "主字幕" | "副字幕" | "本机视频";

const emptyHint: Record<FileLabel, string> = {
	主字幕: "ASS、SRT",
	副字幕: "可选 · 参考译文",
	本机视频: "可选 · 关联本机视频",
};

export function VideoImportFileRow({
	label,
	path = "",
	name,
	summary,
	candidates = [],
	picking,
	onPick,
	onUpload,
	onEditPath,
	onApplyPath,
	onRemove,
	onAssociate,
	children,
}: {
	label: FileLabel;
	path?: string;
	name?: string;
	summary?: string;
	candidates?: readonly FileCandidate[];
	picking?: boolean;
	onPick: () => void;
	onUpload?: (file: File) => void;
	onEditPath: () => void;
	onApplyPath: (path: string) => void;
	onRemove?: () => void;
	onAssociate: (path: string) => void;
	children?: ReactNode;
}) {
	const isVideo = label === "本机视频";
	const fileLabel = isVideo ? "视频" : label;
	const menuLabel = `${label}更多操作`;
	const uploadLabel = `上传${label}`;
	const pickLabel = isVideo
		? name
			? "更换视频文件"
			: "选择视频文件"
		: `选择本机${label}`;
	const sameName = isVideo ? "同名视频" : "同名字幕";
	const singleCandidate =
		!name && candidates.length === 1 ? candidates[0] : undefined;
	const visibleName = name || singleCandidate?.name;
	const candidateLabel = (candidate: FileCandidate) =>
		`使用${sameName} · ${candidate.name}`;

	const menuId = useId();
	const copyId = useId();
	const main = useRef<HTMLButtonElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const menu = useRef<HTMLDivElement>(null);
	const upload = useRef<HTMLInputElement>(null);
	const pathField = useRef<HTMLInputElement>(null);
	const [menuOpen, setMenuOpen] = useState(false);
	const [manualOpen, setManualOpen] = useState(false);
	const [draft, setDraft] = useState({ base: path, value: path });
	if (draft.base !== path) {
		setDraft({ base: path, value: path });
		setManualOpen(false);
	}
	const manualPath = draft.base === path ? draft.value : path;
	const canApply = Boolean(manualPath.trim() && manualPath !== path);

	useEffect(() => {
		if (manualOpen) pathField.current?.focus();
	}, [manualOpen]);

	function closeMenu() {
		menu.current?.hidePopover();
		trigger.current?.focus();
	}

	function applyPath() {
		if (!canApply) return;
		onApplyPath(manualPath);
		setManualOpen(false);
		trigger.current?.focus();
	}

	return (
		<section
			className="video-file-row"
			aria-label={label}
			data-state={name ? "selected" : singleCandidate ? "candidate" : "empty"}
		>
			<button
				type="button"
				className="video-file-main"
				ref={main}
				aria-label={pickLabel}
				aria-describedby={copyId}
				disabled={picking}
				onClick={onPick}
			>
				<svg
					className="video-file-icon"
					viewBox="0 0 24 24"
					aria-hidden="true"
					fill="none"
					stroke="currentColor"
					strokeWidth={1.6}
					strokeLinecap="round"
					strokeLinejoin="round"
				>
					{isVideo ? (
						<path d="M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm3 0v18m10-18v18M3 8h4m-4 8h4m10-8h4m-4 8h4M7 12h10" />
					) : (
						<path d="M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm2 9h2m4 0h4M7 16h6m3 0h1" />
					)}
				</svg>
				<span className="video-file-copy" id={copyId}>
					<span className="video-file-label">
						{isVideo ? "视频文件" : label}
					</span>
					{visibleName && (
						<span
							className="video-file-name"
							title={path || singleCandidate?.path}
							dir="auto"
						>
							{visibleName}
						</span>
					)}
					<span className="video-file-meta">
						{singleCandidate
							? `发现${sameName}`
							: name
								? summary
								: emptyHint[label]}
					</span>
				</span>
				{!singleCandidate && (
					<span className="video-file-action">
						{name ? "更换" : label === "主字幕" ? "选择文件" : "添加"}
					</span>
				)}
			</button>
			{singleCandidate && (
				<button
					type="button"
					className="video-file-associate"
					aria-label={candidateLabel(singleCandidate)}
					disabled={picking}
					onClick={() => {
						main.current?.focus();
						onAssociate(singleCandidate.path);
					}}
				>
					关联
				</button>
			)}
			<button
				type="button"
				className="video-file-more"
				ref={trigger}
				aria-label={menuLabel}
				title={menuLabel}
				aria-haspopup="menu"
				aria-expanded={menuOpen}
				aria-controls={menuId}
				popoverTarget={menuId}
			>
				<Icon name="more" />
			</button>
			<div
				ref={menu}
				id={menuId}
				popover="auto"
				role="menu"
				aria-label={menuLabel}
				className="library-popover video-file-menu"
				onToggle={(event) => {
					const open = event.newState === "open";
					setMenuOpen(open);
					if (!open) return;
					const box = trigger.current?.getBoundingClientRect();
					if (!box) return;
					const panel = event.currentTarget;
					const below = box.bottom + 6;
					const above = box.top - panel.offsetHeight - 6;
					panel.style.top = `${Math.max(12, below + panel.offsetHeight + 12 <= innerHeight ? below : above)}px`;
					panel.style.right = `${Math.max(12, Math.min(innerWidth - box.right, innerWidth - panel.offsetWidth - 12))}px`;
					panel
						.querySelector<HTMLButtonElement>("button:not(:disabled)")
						?.focus();
				}}
				onKeyDown={(event) => {
					if (event.key === "Escape" || event.key === "Tab") {
						if (event.key === "Escape") {
							event.preventDefault();
							event.stopPropagation();
						}
						closeMenu();
						return;
					}
					if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key))
						return;
					const items = [
						...event.currentTarget.querySelectorAll<HTMLButtonElement>(
							"button:not(:disabled)",
						),
					];
					const active = document.activeElement;
					const index =
						active instanceof HTMLButtonElement ? items.indexOf(active) : -1;
					const next =
						event.key === "Home"
							? 0
							: event.key === "End"
								? items.length - 1
								: (index +
										(event.key === "ArrowDown" ? 1 : -1) +
										items.length) %
									items.length;
					event.preventDefault();
					items[next]?.focus();
				}}
			>
				{onUpload && (
					<button
						type="button"
						role="menuitem"
						tabIndex={-1}
						onClick={() => {
							closeMenu();
							upload.current?.click();
						}}
					>
						{uploadLabel}
					</button>
				)}
				<button
					type="button"
					role="menuitem"
					tabIndex={-1}
					onClick={() => {
						closeMenu();
						setManualOpen(!manualOpen);
					}}
				>
					{manualOpen ? "收起路径输入" : "粘贴路径"}
				</button>
				{onRemove && name && (
					<button
						type="button"
						role="menuitem"
						tabIndex={-1}
						onClick={() => {
							closeMenu();
							setManualOpen(false);
							onRemove();
						}}
					>
						移除{isVideo ? "视频文件" : label}
					</button>
				)}
			</div>
			{onUpload && (
				<input
					ref={upload}
					type="file"
					hidden
					aria-label={uploadLabel}
					accept=".ass,.srt"
					onChange={(event) => {
						const file = event.currentTarget.files?.[0];
						if (file) {
							setManualOpen(false);
							onUpload(file);
						}
						event.currentTarget.value = "";
					}}
				/>
			)}
			{!name && candidates.length > 1 && (
				<div className="video-file-alternatives">
					{candidates.map((candidate) => (
						<button
							type="button"
							className="import-text-button"
							key={candidate.path}
							onClick={() => {
								main.current?.focus();
								onAssociate(candidate.path);
							}}
						>
							{candidateLabel(candidate)}
						</button>
					))}
				</div>
			)}
			{(manualOpen || children) && (
				<div className="video-file-extra">
					{manualOpen && (
						<div className="video-input-controls">
							<label className="field">
								{fileLabel}完整路径
								<input
									ref={pathField}
									dir="ltr"
									autoComplete="off"
									spellCheck={false}
									value={manualPath}
									onChange={(event) => {
										onEditPath();
										setDraft({ base: path, value: event.currentTarget.value });
									}}
									onKeyDown={(event) => {
										if (
											event.key === "Enter" &&
											!event.nativeEvent.isComposing
										) {
											event.preventDefault();
											applyPath();
										} else if (
											event.key === "Escape" &&
											!event.nativeEvent.isComposing
										) {
											event.preventDefault();
											event.stopPropagation();
											setManualOpen(false);
											trigger.current?.focus();
										}
									}}
								/>
							</label>
							<button
								type="button"
								className="button secondary"
								disabled={!canApply}
								onClick={applyPath}
							>
								应用路径
							</button>
						</div>
					)}
					{children}
				</div>
			)}
		</section>
	);
}
