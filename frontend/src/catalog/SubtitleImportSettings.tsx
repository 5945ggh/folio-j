import { useId, useState } from "react";
import type { components } from "../api/schema";
import { NativeSelect } from "../NativeSelect";
import { InlineError } from "../Shared";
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
	onChange,
}: {
	track: Track;
	value: Encoding;
	onChange: (track: Track, value: Encoding) => void;
}) {
	return (
		<label className="video-encoding">
			{labels[track]}编码
			<NativeSelect
				value={value}
				onChange={(event) => onChange(track, event.target.value as Encoding)}
			>
				<option value="auto">自动识别</option>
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

export function SubtitleImportSettings({
	data,
	updating,
	error,
	hasSecondary,
	encoding,
	roles,
	lineSplit,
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
	onEncodingChange: (track: Track, value: Encoding) => void;
	onLineSplitChange: (value: LineSplit) => void;
	onRoleChange: (style: string, role: Roles[string]) => void;
}) {
	const panelId = useId();
	const [showSettings, setShowSettings] = useState(false);
	const needsEncoding = Boolean(
		data?.primary_file.requires_encoding_confirmation ||
			data?.secondary_file?.requires_encoding_confirmation,
	);
	const emptyTrack =
		data && (!data.primary_count || (hasSecondary && !data.secondary_count));
	// Encoding confirmation sits next to the affected file. Other blockers
	// open this panel so the options needed to resolve them are available.
	const blocked = Boolean(
		error || (data && !data.can_import && (!needsEncoding || emptyTrack)),
	);
	const splitNeedsReview = Boolean(
		data && !hasSecondary && lineSplit !== "none" && !data.secondary_count,
	);
	const needsReview = blocked || splitNeedsReview;
	const open = showSettings || needsReview;
	const styles =
		!hasSecondary && lineSplit === "none"
			? data?.primary_file.styles
			: undefined;
	const warnings = [...new Set(data?.warnings)].filter(
		(warning) =>
			!(
				needsEncoding &&
				warning.endsWith("已尝试用 CP932 解码，请在预览中核对文字并选择 CP932")
			),
	);
	return (
		<section className="video-parse-settings">
			<button
				className="video-parse-toggle"
				type="button"
				aria-controls={panelId}
				aria-expanded={open}
				aria-disabled={needsReview}
				onClick={() => {
					if (!needsReview) setShowSettings((value) => !value);
				}}
			>
				预览与解析设置
				<span aria-hidden="true">{open ? "⌄" : "›"}</span>
			</button>
			{updating && (
				<p className="video-parse-status" role="status">
					正在解析字幕…
				</p>
			)}
			{!updating && warnings.length > 0 && (
				<div role={blocked ? "alert" : "status"}>
					{warnings.map((warning) => (
						<p className="video-warning" key={warning}>
							{warning === "副字幕文件没有可用条目"
								? "副字幕文件没有可用条目。请更换或移除副字幕。"
								: warning}
						</p>
					))}
				</div>
			)}
			<div
				className="video-parse-body"
				id={panelId}
				hidden={!open}
				onChange={() => setShowSettings(true)}
			>
				<InlineError error={error} />
				{blocked && !updating && !error && warnings.length === 0 && (
					<p className="video-warning" role="alert">
						当前字幕无法导入。请检查文件或解析设置。
					</p>
				)}
				{!data?.primary_file.requires_encoding_confirmation && (
					<EncodingField
						track="primary"
						value={encoding.primary}
						onChange={onEncodingChange}
					/>
				)}
				{hasSecondary &&
					!data?.secondary_file?.requires_encoding_confirmation && (
						<EncodingField
							track="secondary"
							value={encoding.secondary}
							onChange={onEncodingChange}
						/>
					)}
				{!hasSecondary && (
					<label className="field">
						双语行拆分
						<NativeSelect
							value={lineSplit}
							onChange={(event) =>
								onLineSplitChange(event.target.value as LineSplit)
							}
						>
							<option value="none">保留原行</option>
							<option value="first_primary_second_secondary">
								首行为主字幕，次行为副字幕
							</option>
							<option value="first_secondary_second_primary">
								首行为副字幕，次行为主字幕
							</option>
						</NativeSelect>
					</label>
				)}
				{styles && styles.length > 0 && (
					<section className="video-input-group" aria-label="ASS Style 分轨">
						<strong>ASS Style 分轨</strong>
						{styles.map((style) => (
							<label className="video-style" key={style.name}>
								<span>
									{style.name} · {style.cue_count} 条
									<small>{style.samples.join(" ／ ")}</small>
								</span>
								<NativeSelect
									aria-label={`${style.name} 分轨`}
									value={
										Object.hasOwn(roles, style.name)
											? roles[style.name]
											: style.default_role
									}
									onChange={(event) =>
										onRoleChange(
											style.name,
											event.target.value as Roles[string],
										)
									}
								>
									<option value="primary">主字幕</option>
									<option value="secondary">副字幕</option>
									<option value="ignore">忽略</option>
								</NativeSelect>
							</label>
						))}
					</section>
				)}
				{data && !updating && (
					<section className="video-preview" aria-label="字幕预览">
						<h3>字幕预览</h3>
						<p>
							主字幕 {data.primary_count} 条 · 副字幕 {data.secondary_count} 条
						</p>
						<div className="video-preview-tracks">
							{(["primary", "secondary"] as const).map((track) => {
								const cues =
									track === "primary" ? data.primary_cues : data.secondary_cues;
								if (!cues.length) return null;
								return (
									<div key={track}>
										<strong>{labels[track]}</strong>
										{cues.map((cue) => (
											<p key={cue.cue_id}>
												<small>
													{videoTime(cue.start_ms)} – {videoTime(cue.end_ms)}
												</small>
												<span lang={track === "primary" ? "ja" : undefined}>
													{cue.text}
												</span>
											</p>
										))}
									</div>
								);
							})}
						</div>
					</section>
				)}
			</div>
		</section>
	);
}
