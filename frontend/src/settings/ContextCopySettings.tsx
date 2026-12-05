import { useReaderCopyEditor } from "../materials/use-reader-copy-editor";
import { useSavedNotice } from "./AutosavingSettings";
import { ContextRanges } from "./ContextRanges";

export function ContextCopySettingsGroup() {
	const editor = useReaderCopyEditor(true);
	const { fields, query } = editor;
	const saved = useSavedNotice(
		!!editor.notice && !editor.noticeError && !editor.pending,
	);
	return (
		<section className="learning-group" aria-labelledby="context-copy-heading">
			<div className="settings-section-heading">
				<h2 className="learning-group-title" id="context-copy-heading">
					带前后文复制
				</h2>
				<button
					type="button"
					className="settings-button secondary"
					disabled={!fields}
					onClick={editor.resetDefaults}
				>
					恢复默认
				</button>
			</div>
			<p className="settings-hint settings-section-note">
				书籍和视频共用这组复制设置。保存学习片段的范围可单独调整。
			</p>
			{query.isPending && <p role="status">正在加载复制设置…</p>}
			{query.isError && (
				<div role="alert">
					复制设置加载失败。{" "}
					<button
						className="settings-button secondary"
						type="button"
						onClick={() => void query.refetch()}
					>
						重试
					</button>
				</div>
			)}
			{fields && (
				<form
					id="context-copy-settings-form"
					onSubmit={(event) => {
						event.preventDefault();
						void editor.save();
					}}
				>
					<div className="settings-group">
						<label className="settings-preference-row learning-switch-row">
							<span className="settings-row-copy">
								<strong>附带出处</strong>
								<small>
									书籍附书名和章节，视频附标题和首条所选字幕的时间。
								</small>
							</span>
							<input
								className="app-switch learning-context-switch"
								type="checkbox"
								role="switch"
								aria-checked={fields.include_source}
								checked={fields.include_source}
								onChange={(event) =>
									editor.change(
										{ ...fields, include_source: event.target.checked },
										true,
									)
								}
							/>
						</label>
					</div>
					<ContextRanges
						fields={fields}
						onChange={(key, input) =>
							editor.change({ ...fields, [key]: input.value })
						}
						onBlur={() => {
							if (editor.dirty || editor.pending) void editor.save();
						}}
					/>
					{!editor.valid && <p role="alert">请输入 0–100000 之间的整数。</p>}
					{editor.noticeError && (
						<div role="alert">
							{editor.notice}{" "}
							<button
								type="button"
								className="settings-button secondary"
								disabled={!editor.valid || editor.pending}
								onClick={() => void editor.save()}
							>
								重试保存
							</button>
						</div>
					)}
					<span className="settings-hint" role="status">
						{editor.pending
							? "正在保存…"
							: saved
								? editor.notice
								: editor.dirty && editor.valid && !editor.noticeError
									? "输入完成后自动保存"
									: ""}
					</span>
				</form>
			)}
		</section>
	);
}
