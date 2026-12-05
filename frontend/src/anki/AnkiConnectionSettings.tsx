import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { InlineError } from "../Shared";
import { useSettingsDraft, useSettingsFields } from "../settings/SettingsForms";
import {
	type AnkiConnectionInput,
	ankiKeys,
	getAnkiConnection,
	probeAnkiConnection,
	saveAnkiConnection,
} from "./api";

type Fields = { url: string; key: string; clear: boolean };
function connectionPayload(fields: Fields): AnkiConnectionInput {
	const body: AnkiConnectionInput = { url: fields.url.trim() };
	if (fields.key) body.api_key = fields.key;
	else if (fields.clear) body.api_key = null;
	return body;
}

export function AnkiConnectionSettings() {
	const queryClient = useQueryClient();
	const connectionQuery = useQuery({
		queryKey: ankiKeys.connection,
		queryFn: ({ signal }) => getAnkiConnection(signal),
	});
	const initial = useMemo(
		() => ({
			url: connectionQuery.data?.url ?? "http://127.0.0.1:8765",
			key: "",
			clear: false,
		}),
		[connectionQuery.data?.url],
	);
	const form = useSettingsFields(initial);
	const { url: urlInput, key: apiKeyInput, clear: clearApiKey } = form.fields;
	const connectionDirty = form.dirty;
	const [editingKey, setEditingKey] = useState(false);
	const hasKey = connectionQuery.data?.has_api_key;
	const addressChanged = urlInput.trim() !== initial.url;
	const showKey = editingKey || !!apiKeyInput || clearApiKey;
	const saveConnectionMutation = useMutation({
		mutationFn: (fields: Fields) =>
			saveAnkiConnection(connectionPayload(fields)),
		onSuccess: (saved, submitted) => {
			setEditingKey(false);
			form.accept(submitted, { url: saved.url, key: "", clear: false });
			queryClient.setQueryData(ankiKeys.connection, saved);
			void queryClient.invalidateQueries({ queryKey: ankiKeys.catalog });
		},
	});
	const handleSaveConnection = async () => {
		try {
			await saveConnectionMutation.mutateAsync(form.fields);
			return true;
		} catch {
			return false;
		}
	};
	useSettingsDraft({
		id: "anki-connection",
		label: "Anki 连接设置",
		dirty: connectionDirty,
		pending: saveConnectionMutation.isPending,
		save: handleSaveConnection,
		discard: form.reset,
	});
	const [probeGeneration, setProbeGeneration] = useState(0);
	const probeMutation = useMutation({
		mutationFn: ({
			body,
		}: {
			body: AnkiConnectionInput | undefined;
			generation: number;
			revision: number | undefined;
		}) => probeAnkiConnection(body),
	});
	const handleProbe = () =>
		probeMutation.mutate({
			body: connectionDirty ? connectionPayload(form.fields) : undefined,
			generation: probeGeneration,
			revision: connectionQuery.data?.revision,
		});
	const currentProbe =
		probeMutation.variables?.generation === probeGeneration &&
		probeMutation.variables?.revision === connectionQuery.data?.revision;
	const probeState =
		currentProbe && probeMutation.isSuccess
			? { status: "connected" as const, info: probeMutation.data }
			: currentProbe && probeMutation.isError
				? { status: "error" as const, message: probeMutation.error.message }
				: {
						status:
							currentProbe && probeMutation.isPending
								? ("checking" as const)
								: ("idle" as const),
					};

	function change(patch: Partial<Fields>) {
		form.change({ ...form.fields, ...patch });
		setProbeGeneration((n) => n + 1);
	}
	return (
		<>
			{connectionQuery.isError && (
				<section className="settings-state">
					<InlineError error={connectionQuery.error} />
					<button
						type="button"
						className="settings-button secondary"
						onClick={() => void connectionQuery.refetch()}
					>
						重试
					</button>
				</section>
			)}

			<section className="settings-section">
				<div className="settings-section-heading">
					<h3>连接</h3>
				</div>
				<p className="anki-section-intro">
					请打开 Anki 桌面端，并确认已安装 AnkiConnect 插件。
				</p>
				<div className="anki-card">
					<div className="anki-connect-body">
						<div className="anki-connect-label">
							<label className="anki-row-title" htmlFor="anki-connect-url">
								AnkiConnect 地址
							</label>
							<span role="status" className="anki-probe-result">
								{probeState.status === "connected" && (
									<>测试通过 · {probeState.info.profile}</>
								)}
							</span>
						</div>
						<div className="anki-row-control">
							<input
								id="anki-connect-url"
								className="settings-control"
								type="url"
								value={urlInput}
								placeholder="http://127.0.0.1:8765"
								onChange={(event) => change({ url: event.target.value })}
							/>
							<button
								type="button"
								className="settings-button secondary"
								disabled={probeMutation.isPending}
								onClick={handleProbe}
							>
								{probeMutation.isPending ? "正在测试…" : "测试连接"}
							</button>
						</div>
						{probeState.status === "error" && (
							<p
								className="anki-connection-note"
								role="alert"
								data-tone="error"
							>
								{probeState.message}
							</p>
						)}
						<div className="anki-connect-label">
							{showKey ? (
								<>
									<label className="anki-row-title" htmlFor="anki-connect-key">
										API 密钥
									</label>
									<button
										className="anki-text-action"
										type="button"
										disabled={saveConnectionMutation.isPending}
										onClick={() => {
											if (apiKeyInput || clearApiKey)
												change({ key: "", clear: false });
											setEditingKey(false);
										}}
									>
										取消
									</button>
								</>
							) : (
								<>
									<div className="anki-key-summary">
										{hasKey && !addressChanged && <span>密钥已设置 · </span>}
										<button
											className="anki-text-action"
											type="button"
											onClick={() => setEditingKey(true)}
										>
											{hasKey && !addressChanged ? "更改" : "设置 API 密钥"}
										</button>
									</div>
									{form.saved && !connectionDirty && (
										<span role="status" className="anki-probe-result">
											连接设置已保存
										</span>
									)}
								</>
							)}
						</div>
						{showKey && (
							<div className="anki-row-control">
								<input
									className="settings-control"
									id="anki-connect-key"
									type="password"
									autoComplete="off"
									value={apiKeyInput}
									placeholder={
										hasKey && !addressChanged && !clearApiKey
											? "留空保留已保存的密钥"
											: "仅在 AnkiConnect 要求时填写"
									}
									onChange={(event) =>
										change({ key: event.target.value, clear: false })
									}
								/>
								{hasKey && !addressChanged && !clearApiKey && (
									<button
										className="anki-text-action"
										type="button"
										data-tone="danger"
										onClick={() => change({ key: "", clear: true })}
									>
										清除
									</button>
								)}
							</div>
						)}
						{hasKey && !apiKeyInput && (clearApiKey || addressChanged) && (
							<p className="anki-connection-note" role="status">
								{addressChanged
									? "保存新地址将清除原密钥。如需密钥，请重新填写。"
									: "保存后将清除密钥。"}
							</p>
						)}
					</div>
					{(connectionDirty || saveConnectionMutation.isPending) && (
						<div className="anki-connection-footer">
							<p className="anki-connection-note" role="status">
								有未保存的修改
							</p>
							<button
								type="button"
								className="settings-button primary"
								disabled={saveConnectionMutation.isPending}
								onClick={() => void handleSaveConnection()}
							>
								{saveConnectionMutation.isPending ? "保存中…" : "保存连接"}
							</button>
						</div>
					)}
				</div>
				{saveConnectionMutation.isError && (
					<div style={{ marginTop: 10 }}>
						<InlineError error={saveConnectionMutation.error} />
					</div>
				)}
			</section>
		</>
	);
}
