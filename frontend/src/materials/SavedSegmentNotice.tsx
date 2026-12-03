import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import "./study-notice.css";

type OpenAction = { onOpen: () => void } | { to: string; state: unknown };

export function SavedSegmentNotice({
	id,
	kind,
	openAction,
	onClose,
	autoDismiss = false,
}: {
	id: string;
	kind: "created" | "existing";
	openAction: OpenAction;
	onClose: () => void;
	autoDismiss?: boolean;
}) {
	const [hovered, setHovered] = useState(false);
	const [focused, setFocused] = useState(false);
	const close = useRef(onClose);
	close.current = onClose;
	useEffect(() => {
		if (!autoDismiss || hovered || focused) return;
		const timer = setTimeout(() => close.current(), 12000);
		return () => clearTimeout(timer);
	}, [autoDismiss, hovered, focused]);
	return (
		<div
			className="study-notice"
			data-segment-id={id}
			role="status"
			aria-live="polite"
			data-reader-tool=""
			onMouseEnter={() => setHovered(true)}
			onMouseLeave={() => setHovered(false)}
			onFocus={() => setFocused(true)}
			onBlur={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget))
					setFocused(false);
			}}
		>
			<span>{kind === "created" ? "已保存为学习片段" : "已关联已有片段"}</span>
			{"onOpen" in openAction ? (
				<button
					type="button"
					className="study-notice-open"
					onClick={openAction.onOpen}
				>
					打开片段 →
				</button>
			) : (
				<Link
					className="study-notice-open"
					to={openAction.to}
					state={openAction.state}
				>
					打开片段 →
				</Link>
			)}
			<button type="button" aria-label="关闭保存提示" onClick={onClose}>
				×
			</button>
		</div>
	);
}
