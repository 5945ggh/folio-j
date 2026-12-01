import { useId, useRef, useState } from "react";
import type { Book } from "./api";
import { ImportDialog } from "./ImportDialog";
import { Icon } from "./LibraryTools";
import { useCatalogPopover } from "./useCatalogPopover";
import { useVideoImportFeedback } from "./VideoImportFeedback";

export function SourceImportAction({
	sourceId,
	toolbar = false,
}: {
	sourceId: string;
	toolbar?: boolean;
}) {
	const [type, setType] = useState<Book["type"] | null>(null);
	const { feedback, onVideoImported } = useVideoImportFeedback();
	const trigger = useRef<HTMLButtonElement>(null);
	const choices = useRef<HTMLDivElement>(null);
	const id = useId();
	useCatalogPopover(trigger, choices, toolbar ? "end" : "start");
	function choose(value: Book["type"]) {
		choices.current?.hidePopover();
		trigger.current?.focus();
		setType(value);
	}
	return (
		<>
			<button
				ref={trigger}
				type="button"
				className="source-import-trigger"
				popoverTarget={id}
				aria-haspopup="dialog"
			>
				<Icon name="plus" />
				导入素材
				{toolbar && (
					<span className="source-import-chevron" aria-hidden="true">
						<Icon name="chevron-right" />
					</span>
				)}
			</button>
			<div
				ref={choices}
				id={id}
				popover="auto"
				className="library-popover source-import-choices popover-motion"
				role="dialog"
				aria-label="选择导入类型"
				onToggle={(event) => {
					if (event.currentTarget.matches(":popover-open"))
						event.currentTarget
							.querySelector("button")
							?.focus({ preventScroll: true });
				}}
			>
				<button type="button" onClick={() => choose("book")}>
					<Icon name="book" />
					导入书籍
				</button>
				<button type="button" onClick={() => choose("video")}>
					<Icon name="film" />
					导入视频
				</button>
			</div>
			{type && (
				<ImportDialog
					sourceId={sourceId}
					type={type}
					onVideoImported={onVideoImported}
					close={() => setType(null)}
				/>
			)}
			{feedback}
		</>
	);
}
