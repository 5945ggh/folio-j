import { useState } from "react";
import type { components } from "../api/schema";
import { NativeSelect } from "../NativeSelect";
import { InlineError } from "../Shared";
import { Icon } from "./LibraryTools";
import { videoTime } from "./video-files";

type Preview = components["schemas"]["SubtitlePreview"];
type Encoding = NonNullable<components["schemas"]["LocalSubtitle"]["encoding"]>;
type Track = "primary" | "secondary";
type TrackSelection = components["schemas"]["TrackSelection"];
type Roles = NonNullable<TrackSelection["style_roles"]>;
type LineSplit = TrackSelection["line_split"];

const labels = { primary: "主字幕", secondary: "副字幕" };

function EncodingField({
	track,
	value,
	detected,
	onChange,
}: {
	track: Track;
	value: Encoding;
	detected?: Preview["primary_file"]["encoding"];
	onChange: (track: Track, value: Encoding) => void;
}) {
	return (
		<label className="video-setting-row">
			{labels[track]}编码
			<NativeSelect
				value={value}
				onChange={(event) => onChange(track, event.target.value as Encoding)}
			>
				<option value="auto">
					{value === "auto" && detected
						? `自动 · ${detected.toUpperCase()}`
						: "自动识别"}
				</option>
				<option value="utf-8">UTF-8</option>
				<option value="utf-16">UTF-16</option>
				<option value="cp932">CP932</option>
			</NativeSelect>
		</label>
	);
}

export function SubtitleEncodingConfirmation({
	track,
	value,
	data,
	onEncodingChange,
}: {
	track: Track;
	value: Encoding;
	data: Preview | undefined;
	onEncodingChange: (track: Track, value: Encoding) => void;
}) {
	const file = track === "primary" ? data?.primary_file : data?.secondary_file;
	if (!file?.requires_encoding_confirmation) return null;
	const cue =
		track === "primary" ? data?.primary_cues[0] : data?.secondary_cues[0];
	const sample = cue?.text || file.styles[0]?.samples[0];
	return (
		<div className="video-encoding-confirmation">
			<p className="video-warning" role="alert">
				{sample
					? "请核对下方文字，再选择 CP932 编码。"
					: "检测到可能的 CP932 编码。请选择 CP932，或更换字幕文件。"}
			</p>
			{sample && <p lang={track === "primary" ? "ja" : undefined}>{sample}</p>}
			<EncodingField track={track} value={value} onChange={onEncodingChange} />
		</div>
	);
}

function SubtitleSample({ data }: { data: Preview }) {
	const [page, setPage] = useState(0);
	const cues = data.primary_cues;
	const index = Math.min(page, Math.max(0, cues.length - 1));
	const cue = cues[index];
	if (!cue) return null;
	const references = data.secondary_cues.filter(
		(other) => other.start_ms < cue.end_ms && other.end_ms > cue.start_ms,
	);
	return (
		<section className="video-preview" aria-label="字幕预览">
			<div className="video-section-heading">
				<h3>字幕预览</h3>
				<nav className="video-preview-navigation" aria-label="字幕预览翻页">
					{cues.length > 1 && (
						<button
							type="button"
							className="video-subtitle-action video-preview-previous"
							aria-label="上一组字幕"
							disabled={index === 0}
							onClick={() => setPage(index - 1)}
						>
							<Icon name="chevron-right" />
						</button>
					)}
					<span aria-live="polite" aria-atomic="true">
						{index + 1} / {cues.length}
					</span>
					{cues.length > 1 && (
						<button
							type="button"
							className="video-subtitle-action"
							aria-label="下一组字幕"
							disabled={index + 1 === cues.length}
							onClick={() => setPage(index + 1)}
						>
							<Icon name="chevron-right" />
						</button>
					)}
				</nav>
			</div>
			<div className="video-sample">
				<small className="video-sample-time">
					{videoTime(cue.start_ms)} – {videoTime(cue.end_ms)}
				</small>
				<p lang="ja">{cue.text}</p>
				{references.map((other) => (
					<p className="video-sample-reference" key={other.cue_id}>
						{other.text}
					</p>
				))}
			</div>
		</section>
	);
}

export function SubtitleImportSettings({
	data,
	updating,
	error,
	hasSecondary,
	encoding,
	roles,
	lineSplit,
	missing,
	inherited,
	ambiguous,
	needsLineChoice,
	onEncodingChange,
	onLineSplitChange,
	onRoleChange,
}: {
	data: Preview | undefined;
	updating: boolean;
	error: Error | null;
	hasSecondary: boolean;
	encoding: Record<Track, Encoding>;
	roles: Roles;
	lineSplit: LineSplit;
	missing: string[];
	inherited: boolean;
	ambiguous: boolean;
	needsLineChoice: boolean;
	onEncodingChange: (track: Track, value: Encoding) => void;
	onLineSplitChange: (value: LineSplit) => void;
	onRoleChange: (style: string, role: Roles[string]) => void;
}) {
	const styles =
		lineSplit === "none"
			? (data?.primary_file.styles.filter(
					(style) => style.cue_count > 0 && style.samples.length > 0,
				) ?? [])
			: [];
	function roleRow(style: Preview["primary_file"]["styles"][number]) {
		const requested = missing.includes(style.name)
			? ""
			: Object.hasOwn(roles, style.name)
				? roles[style.name]
				: style.default_role;
		const value =
			hasSecondary && requested === "secondary" ? "ignore" : requested;
		return (
			<label className="video-style" key={style.name}>
				<span>
					<span className="video-style-sample">{style.samples[0]}</span>
					<small>
						{style.name} · {style.cue_count} 条
					</small>
				</span>
				<NativeSelect
					aria-label={`${style.name} 分轨`}
					value={value}
					onChange={(e) =>
						onRoleChange(style.name, e.target.value as Roles[string])
					}
				>
					{!value && (
						<option value="" disabled>
							请选择用途
						</option>
					)}
					<option value="primary">学习原文</option>
					{!hasSecondary && <option value="secondary">参考译文</option>}
					<option value="ignore">忽略</option>
				</NativeSelect>
			</label>
		);
	}
	const normalStyles = styles.filter(
		(style) =>
			style.default_role !== "ignore" ||
			(Object.hasOwn(roles, style.name) && roles[style.name] !== "ignore"),
	);
	const ignored = styles.filter(
		(style) =>
			style.default_role === "ignore" &&
			(!Object.hasOwn(roles, style.name) || roles[style.name] === "ignore"),
	);
	const showLine = Boolean(
		data?.primary_file.bilingual_line_sample || lineSplit !== "none",
	);
	const lineField = (
		<label className="video-setting-row">
			双语行拆分
			<NativeSelect
				value={needsLineChoice ? "" : lineSplit}
				onChange={(e) => onLineSplitChange(e.target.value as LineSplit)}
			>
				{needsLineChoice && (
					<option value="" disabled>
						选择行序
					</option>
				)}
				<option value="none">不拆分</option>
				<option value="first_primary_second_secondary">
					{hasSecondary ? "取上行原文" : "原文在上"}
				</option>
				<option value="first_secondary_second_primary">
					{hasSecondary ? "取下行原文" : "译文在上"}
				</option>
			</NativeSelect>
		</label>
	);
	const warnings = (data?.warnings ?? []).filter(
		(w) => !w.endsWith("已尝试用 CP932 解码，请在预览中核对文字并选择 CP932"),
	);
	const expandAdvanced = Boolean(
		error ||
			(!ambiguous &&
				data &&
				!hasSecondary &&
				!data.primary_count &&
				styles.length),
	);
	const roleRows = (
		<>
			{normalStyles.map(roleRow)}
			{ignored.length > 0 && (
				<details className="video-disclosure">
					<summary>
						<Icon name="chevron-right" />
						已忽略 {ignored.length} 种样式
					</summary>
					{ignored.map(roleRow)}
				</details>
			)}
		</>
	);
	return (
		<section className="video-parse-settings">
			{ambiguous && (
				<section aria-label="字幕分轨" className="video-track-review">
					<h3>{hasSecondary ? "原文文件内的字幕" : "字幕用途"}</h3>
					{inherited && (
						<p className="video-scheme-note">已沿用此来源上次的分轨</p>
					)}
					{showLine && (
						<>
							{data?.primary_file.bilingual_line_sample && (
								<p className="video-line-sample">
									{data.primary_file.bilingual_line_sample.join("\n")}
								</p>
							)}
							{lineField}
						</>
					)}
					{roleRows}
				</section>
			)}
			<InlineError error={error} />
			{updating && <small role="status">正在解析字幕…</small>}
			{warnings.map((w) => (
				<p className="video-warning" role="status" key={w}>
					{w === "副字幕文件没有可用条目"
						? "副字幕文件没有可用条目。请更换或移除副字幕。"
						: w}
				</p>
			))}
			{data && !updating && !error && <SubtitleSample data={data} />}
			<details
				className="video-advanced video-disclosure"
				key={expandAdvanced ? "attention" : "ready"}
				open={expandAdvanced ? true : undefined}
			>
				<summary>
					<Icon name="chevron-right" />
					高级设置
				</summary>
				{(!showLine || !ambiguous) && lineField}
				{!ambiguous && roleRows}
				{!data?.primary_file.requires_encoding_confirmation && (
					<EncodingField
						track="primary"
						value={encoding.primary}
						detected={
							updating || error ? undefined : data?.primary_file.encoding
						}
						onChange={onEncodingChange}
					/>
				)}
				{hasSecondary &&
					!data?.secondary_file?.requires_encoding_confirmation && (
						<EncodingField
							track="secondary"
							value={encoding.secondary}
							detected={
								updating || error ? undefined : data?.secondary_file?.encoding
							}
							onChange={onEncodingChange}
						/>
					)}
			</details>
		</section>
	);
}
