import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { api } from "../api/client";
import {
	listSources,
	queries,
	requireData,
	type Source,
	type SourceFields,
} from "../content";
import { SourceForm } from "../Forms";
import { NativeSelect } from "../NativeSelect";
import { ConfirmDialog, InlineError } from "../Shared";
import type { Book } from "./api";
import { catalogKeys } from "./api";
import { useMaterialImport } from "./ImportCards";
import { Icon } from "./LibraryTools";
import type { VideoImportResult } from "./VideoImportFeedback";
import { VideoImportForm } from "./VideoImportForm";

const restoreFocusIds = ["library-add", "library-empty-import"];

export function ImportDialog({
	type = "book",
	sourceId,
	onVideoImported,
	close,
}: {
	type?: Book["type"];
	sourceId?: string;
	onVideoImported?: (result: VideoImportResult) => void;
	close: () => void;
}) {
	const client = useQueryClient();
	const sourceSelectId = useId();
	const sourceSelect = useRef<HTMLSelectElement>(null);
	const sourceEmptyAction = useRef<HTMLButtonElement>(null);
	const sourceView = useRef<HTMLDivElement>(null);
	const initialView = useRef(true);
	const mounted = useRef(true);
	const dismissed = useRef(false);
	const [videoBusy, setVideoBusy] = useState(false);
	const [editingSubtitles, setEditingSubtitles] = useState(false);
	const noun = type === "video" ? "视频" : "书籍";
	const dismiss = () => {
		if (create.isPending || videoBusy) return;
		dismissed.current = true;
		close();
	};
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	const [selected, setSelected] = useState(sourceId ?? "");
	const [newSource, setNewSource] = useState(false);
	const [file, setFile] = useState<File | null>(null);
	useEffect(() => {
		if (initialView.current) {
			initialView.current = false;
			return;
		}
		if (newSource) sourceView.current?.querySelector("input")?.focus();
		else (sourceSelect.current ?? sourceEmptyAction.current)?.focus();
	}, [newSource]);
	const sources = useQuery({ queryKey: queries.sources, queryFn: listSources });
	const noSources = !sourceId && sources.data?.length === 0;
	const create = useMutation({
		mutationFn: async (fields: SourceFields) => {
			const { data, error, response } = await api.POST("/api/sources", {
				body: fields,
			});
			return requireData(data, error, response.status);
		},
		onSuccess: (source) => {
			client.setQueryData<Source[]>(queries.sources, (current) => [
				source,
				...(current ?? []).filter((item) => item.id !== source.id),
			]);
			void client.invalidateQueries({ queryKey: queries.sources });
			void client.invalidateQueries({ queryKey: catalogKeys.all });
			if (mounted.current && !dismissed.current) {
				setSelected(source.id);
				setNewSource(false);
			}
		},
	});
	const upload = useMaterialImport();
	const importing = upload.isPending || videoBusy;
	const submitted = useRef(false);
	const startNewSource = () => {
		create.reset();
		upload.reset();
		setNewSource(true);
	};
	const returnToImport = () => {
		if (!create.isPending) setNewSource(false);
	};
	const sourceField = (
		<>
			<div className="field">
				{type === "video" && noSources && <span>所属来源</span>}
				{noSources ? (
					<button
						ref={sourceEmptyAction}
						className="import-source-empty"
						type="button"
						aria-label="新建来源"
						aria-describedby={`${sourceSelectId}-empty-note`}
						disabled={importing}
						onClick={startNewSource}
					>
						<Icon name="plus" />
						<span className="import-source-empty-copy">
							<span>新建来源</span>
							<span
								id={`${sourceSelectId}-empty-note`}
								className="import-source-empty-note"
							>
								还没有来源，创建后继续导入{noun}。
							</span>
						</span>
					</button>
				) : (
					<>
						<div className="import-field-heading">
							<label htmlFor={sourceSelectId}>所属来源</label>
							{!sourceId && (
								<button
									className="import-text-button"
									type="button"
									disabled={importing}
									onClick={startNewSource}
								>
									<Icon name="plus" />
									新建来源
								</button>
							)}
						</div>
						<NativeSelect
							id={sourceSelectId}
							ref={sourceSelect}
							required
							value={selected}
							disabled={importing || Boolean(sourceId)}
							onChange={(event) => {
								setSelected(event.target.value);
								upload.reset();
							}}
						>
							<option value="">
								{sources.isPending ? "正在加载来源…" : "请选择来源"}
							</option>
							{sources.data?.map((source) => (
								<option key={source.id} value={source.id}>
									{source.title}
								</option>
							))}
						</NativeSelect>
					</>
				)}
			</div>
			{sources.isError && <InlineError error={sources.error} />}
		</>
	);
	return (
		<ConfirmDialog
			className={`import-dialog${type === "video" ? " video-import-dialog" : ""}`}
			titleId={newSource ? "import-source-title" : "import-title"}
			onClose={
				editingSubtitles
					? () => setEditingSubtitles(false)
					: newSource
						? returnToImport
						: dismiss
			}
			restoreFocusId={restoreFocusIds}
		>
			{(newSource || type !== "video") && (
				<header className="import-dialog-heading">
					<h2 id={newSource ? "import-source-title" : "import-title"}>
						{newSource ? "新建来源" : `导入${noun}`}
					</h2>
					<p>
						{newSource
							? `填写来源信息，创建后继续导入${noun}。`
							: sourceId
								? "选择要导入的 EPUB 文件。"
								: "选择 EPUB 文件，并设置所属来源。"}
					</p>
				</header>
			)}
			<div className="import-view" hidden={newSource}>
				{type === "video" ? (
					<VideoImportForm
						active={!newSource}
						fromSource={Boolean(sourceId)}
						editing={editingSubtitles}
						setEditing={setEditingSubtitles}
						sourceId={selected}
						sourceField={sourceField}
						setBusy={setVideoBusy}
						onImported={onVideoImported}
						close={close}
					/>
				) : (
					<>
						{" "}
						<div className="import-dialog-body">
							<div className="field">
								<span>书籍文件</span>
								<label className="import-file-picker">
									<input
										type="file"
										className="sr-only"
										aria-label="EPUB 文件"
										accept=".epub,application/epub+zip"
										disabled={importing}
										onChange={(event) => {
											setFile(event.target.files?.[0] ?? null);
											upload.reset();
										}}
									/>
									<span className="import-file-icon">
										<Icon name="book" />
									</span>
									<span className="import-file-copy">
										<strong>{file?.name ?? "选择 EPUB 文件"}</strong>
										<span>{file ? "EPUB 电子书" : "每次导入一本书"}</span>
									</span>
									<span className="import-file-action">
										{file ? "更换" : "选择文件"}
									</span>
								</label>
							</div>
							{sourceField}
						</div>
						<div className="actions">
							<button
								className="button primary"
								type="button"
								disabled={!file || !selected || importing}
								onClick={() => {
									if (!file || !selected || submitted.current) return;
									submitted.current = true;
									upload.mutate({ sourceId: selected, file });
									dismiss();
								}}
							>
								导入
							</button>
							<button
								type="button"
								className="button secondary"
								data-dialog-cancel
								onClick={dismiss}
							>
								{importing ? "关闭" : "取消"}
							</button>
						</div>
					</>
				)}
			</div>
			{newSource && (
				<div className="import-source-view" ref={sourceView}>
					<SourceForm
						className="import-source-form"
						onSave={(fields) => create.mutate(fields)}
						onCancel={returnToImport}
						pending={create.isPending}
						error={create.error}
						submitLabel="创建来源"
						cancelLabel={`返回导入${noun}`}
					/>
				</div>
			)}
		</ConfirmDialog>
	);
}
