import { useState } from "react";

export function ManualPath({
	label,
	value,
	onEdit,
	onApply,
	disabled,
}: {
	label: string;
	value: string;
	onEdit: () => void;
	onApply: (path: string) => void;
	disabled?: boolean;
}) {
	const [draft, setDraft] = useState({ base: value, input: value });
	if (draft.base !== value) setDraft({ base: value, input: value });
	const path = draft.base === value ? draft.input : value;
	return (
		<details className="manual-local-path">
			<summary>粘贴路径</summary>
			<div className="video-input-controls">
				<label className="field">
					{label}完整路径
					<input
						dir="ltr"
						autoComplete="off"
						spellCheck={false}
						value={path}
						disabled={disabled}
						onChange={(event) => {
							onEdit();
							setDraft({ base: value, input: event.target.value });
						}}
					/>
				</label>
				<button
					type="button"
					className="button secondary"
					disabled={disabled || !path.trim() || path === value}
					onClick={() => onApply(path)}
				>
					应用路径
				</button>
			</div>
		</details>
	);
}
