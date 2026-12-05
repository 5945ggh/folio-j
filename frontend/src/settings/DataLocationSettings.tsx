import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { InlineError } from "../Shared";
import { getDataLocation } from "./data-location-api";
import { SettingsPath } from "./SettingsPath";

export function DataLocationSettings() {
	const location = useQuery({
		queryKey: ["data-location"],
		queryFn: ({ signal }) => getDataLocation(signal),
	});
	const [copyFailed, setCopyFailed] = useState(false);
	const [copying, setCopying] = useState(false);
	const [copied, setCopied] = useState("");
	useEffect(() => {
		if (!copied) return;
		const timer = window.setTimeout(() => setCopied(""), 2000);
		return () => window.clearTimeout(timer);
	}, [copied]);
	async function copyPath(path: string, label: string) {
		setCopyFailed(false);
		setCopied("");
		setCopying(true);
		try {
			await navigator.clipboard.writeText(path);
			setCopied(label);
		} catch {
			setCopyFailed(true);
		} finally {
			setCopying(false);
		}
	}
	return (
		<section aria-labelledby="data-location-heading">
			<div className="settings-page-head">
				<h2 id="data-location-heading">数据目录</h2>
				<p>书籍、学习记录和离线词典均保存在此处，升级应用不会移动这些文件。</p>
			</div>
			{location.isPending && (
				<p className="settings-loading" role="status">
					正在加载数据目录…
				</p>
			)}
			{location.isError ? (
				<div className="settings-state">
					<InlineError error={location.error} />
					<button
						className="settings-button secondary"
						type="button"
						disabled={location.isFetching}
						onClick={() => void location.refetch()}
					>
						重试
					</button>
				</div>
			) : location.data ? (
				<dl className="settings-group data-location-paths">
					{(
						[
							["数据目录", location.data.data_directory],
							["数据库文件", location.data.database_path],
						] as const
					).map(([label, path]) => (
						<div className="data-location-row" key={label}>
							<dt>{label}</dt>
							<dd>
								<SettingsPath path={path} />
								<button
									className="settings-button path-copy"
									title={copied === label ? "已复制" : "复制路径"}
									data-copied={copied === label}
									type="button"
									aria-label={`复制${label}路径`}
									disabled={copying}
									onClick={() => void copyPath(path, label)}
								>
									<svg
										aria-hidden="true"
										width="17"
										height="17"
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										strokeWidth="1.8"
										strokeLinecap="round"
										strokeLinejoin="round"
									>
										{copied === label ? (
											<path d="m5 12 4 4L19 6" />
										) : (
											<>
												<rect x="8" y="8" width="13" height="13" rx="2" />
												<path d="M16 4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2" />
											</>
										)}
									</svg>
								</button>
							</dd>
						</div>
					))}
				</dl>
			) : null}
			<p
				className={copyFailed ? "inline-error" : "sr-only"}
				role="status"
				aria-live="polite"
			>
				{copyFailed
					? "复制失败，请选择上方路径后手动复制。"
					: copied && `已复制${copied}路径`}
			</p>
		</section>
	);
}
