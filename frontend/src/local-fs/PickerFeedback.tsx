import "./picker-feedback.css";

export function PickerFeedback({
	feedback,
	cancel,
	manualHint,
	buttonClass,
}: {
	feedback: { error: Error | null } | null;
	cancel: () => void;
	manualHint: string;
	buttonClass: string;
}) {
	if (!feedback) return null;
	if (feedback.error) {
		return (
			<p className="inline-error" role="alert">
				{feedback.error.message} {manualHint}
			</p>
		);
	}
	return (
		<div className="native-picker-feedback">
			<small role="status">请在系统窗口中选择…，如未弹出可切换窗口查看</small>{" "}
			<button
				type="button"
				className={buttonClass}
				aria-label="取消系统选择"
				onClick={cancel}
			>
				取消
			</button>
		</div>
	);
}
