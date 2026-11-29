import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { api } from "../api/client";
import type { operations } from "../api/schema";
import { requireData } from "../content";
import { ConfirmDialog, InlineError } from "../Shared";
import "./local-file-picker.css";

const recentDirectoryKey = "folio-j:local-fs:last-directory";
type ListingParameters = NonNullable<
	operations["listLocalFiles"]["parameters"]["query"]
>;

function recentDirectory() {
	try {
		return localStorage.getItem(recentDirectoryKey) || undefined;
	} catch {
		return undefined;
	}
}

function breadcrumbs(path: string, roots: string[]) {
	const separator = path.startsWith("/") ? "/" : "\\";
	const root = roots.find((candidate) => path.startsWith(candidate));
	if (!root) return [{ label: path, path }];
	const items = [{ label: root, path: root }];
	let ancestor = root;
	for (const name of path.slice(root.length).split(separator).filter(Boolean)) {
		ancestor += `${ancestor.endsWith(separator) ? "" : separator}${name}`;
		items.push({ label: name, path: ancestor });
	}
	return items;
}

export function LocalFilePickerDialog({
	title,
	mode,
	extensions,
	initialPath,
	onSelect,
	onClose,
}: {
	title: string;
	mode: NonNullable<ListingParameters["mode"]>;
	extensions?: ListingParameters["extensions"];
	initialPath?: string;
	onSelect: (path: string) => void;
	onClose: () => void;
}) {
	const id = useId();
	const pathInput = useRef<HTMLInputElement>(null);
	const [directory, setDirectory] = useState(
		() => initialPath ?? recentDirectory(),
	);
	const [typedPath, setTypedPath] = useState<string | null>(null);
	const [selectedFile, setSelectedFile] = useState<string | null>(null);
	const listing = useQuery({
		queryKey: ["local-fs", directory, mode, extensions],
		queryFn: async ({ signal }) => {
			const { data, error, response } = await api.GET("/api/local-fs/list", {
				params: { query: { path: directory, mode, extensions } },
				signal,
			});
			return requireData(data, error, response.status);
		},
		retry: false,
		refetchOnWindowFocus: false,
	});
	const current = listing.isSuccess ? listing.data : null;
	const currentPath = current?.current_path;
	const inputPath = typedPath ?? currentPath ?? directory ?? "";
	useEffect(() => {
		if (!currentPath) return;
		try {
			localStorage.setItem(recentDirectoryKey, currentPath);
		} catch {
			// Browsing still works when the current browser cannot remember a directory.
		}
	}, [currentPath]);

	function openDirectory(path?: string) {
		setTypedPath(null);
		setSelectedFile(null);
		if (path === directory) void listing.refetch();
		else setDirectory(path);
		pathInput.current?.focus();
	}

	return (
		<ConfirmDialog
			titleId={`${id}-title`}
			className="local-file-picker"
			onClose={onClose}
		>
			<h2 id={`${id}-title`}>{title}</h2>
			<form
				className="local-file-picker-location"
				onSubmit={(event) => {
					event.preventDefault();
					if (inputPath) openDirectory(inputPath);
				}}
			>
				<label htmlFor={`${id}-path`}>目录路径</label>
				<div>
					<input
						id={`${id}-path`}
						ref={pathInput}
						dir="ltr"
						value={inputPath}
						autoComplete="off"
						spellCheck={false}
						onChange={(event) => setTypedPath(event.target.value)}
					/>
					<button type="submit" disabled={!inputPath}>
						前往
					</button>
				</div>
			</form>
			{listing.isPending && (
				<div className="local-file-picker-note" role="status">
					正在读取目录…
				</div>
			)}
			{listing.isError && (
				<div className="local-file-picker-error">
					<InlineError error={listing.error} />
					<div className="local-file-picker-actions">
						<button type="button" onClick={() => openDirectory(directory)}>
							重试
						</button>
						{directory && (
							<button type="button" onClick={() => openDirectory()}>
								返回起始目录
							</button>
						)}
					</div>
				</div>
			)}
			{current && (
				<>
					<nav className="local-file-picker-paths" aria-label="目录导航">
						{current.roots.length > 1 && (
							<fieldset
								className="local-file-picker-actions local-file-picker-roots"
								aria-label="可用驱动器"
							>
								{current.roots.map((root) => (
									<button
										type="button"
										key={root}
										disabled={root === currentPath}
										onClick={() => openDirectory(root)}
									>
										{root}
									</button>
								))}
							</fieldset>
						)}
						<div className="local-file-picker-ancestry">
							<button
								type="button"
								disabled={!current.parent_path}
								onClick={() => openDirectory(current.parent_path ?? undefined)}
							>
								上级目录
							</button>
							<ol aria-label="当前目录路径">
								{breadcrumbs(current.current_path, current.roots).map(
									(crumb) => (
										<li key={crumb.path}>
											{crumb.path === current.current_path ? (
												<span aria-current="location" title={crumb.path}>
													{crumb.label}
												</span>
											) : (
												<button
													type="button"
													title={crumb.path}
													onClick={() => openDirectory(crumb.path)}
												>
													{crumb.label}
												</button>
											)}
										</li>
									),
								)}
							</ol>
						</div>
					</nav>
					{current.truncated && (
						<div className="local-file-picker-note" role="status">
							仅显示部分项目。可输入完整目录路径前往未列出的子目录。
						</div>
					)}
					{current.entries.length > 0 ? (
						<ul className="local-file-picker-entries" aria-label="目录内容">
							{current.entries.map((entry) => (
								<li key={entry.path}>
									<button
										type="button"
										disabled={!entry.readable}
										aria-pressed={
											entry.kind === "file"
												? selectedFile === entry.path
												: undefined
										}
										aria-label={
											entry.kind === "directory"
												? `打开目录 ${entry.name}${entry.readable ? "" : "（无法访问）"}`
												: `${entry.name}${entry.readable ? "" : "（无法访问）"}`
										}
										title={entry.name}
										onClick={() => {
											if (entry.kind === "directory") openDirectory(entry.path);
											else {
												setTypedPath(null);
												setSelectedFile(entry.path);
											}
										}}
									>
										<span>{entry.name}</span>
										<small>
											{entry.kind === "directory" ? "目录" : "文件"}
										</small>
									</button>
								</li>
							))}
						</ul>
					) : (
						<div className="local-file-picker-note" role="status">
							此目录没有符合条件的项目。
						</div>
					)}
				</>
			)}
			<div className="local-file-picker-actions local-file-picker-footer">
				<button type="button" onClick={onClose}>
					取消
				</button>
				{mode !== "file" && (
					<button
						className="local-file-picker-primary"
						type="button"
						disabled={!currentPath || inputPath !== currentPath}
						onClick={() => currentPath && onSelect(currentPath)}
					>
						选择此目录
					</button>
				)}
				{mode !== "directory" && (
					<button
						className="local-file-picker-primary"
						type="button"
						disabled={
							!selectedFile ||
							!current?.entries.some(
								(entry) =>
									entry.path === selectedFile &&
									entry.kind === "file" &&
									entry.readable,
							) ||
							inputPath !== currentPath
						}
						onClick={() => selectedFile && onSelect(selectedFile)}
					>
						选择文件
					</button>
				)}
			</div>
		</ConfirmDialog>
	);
}
