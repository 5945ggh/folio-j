import {
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { InlineError } from "../Shared";
import { getSpeechController } from "../speech/browser";
import type { TranslationResult } from "../translation/api";
import {
	type AnchorPlacement,
	translationCardPosition,
} from "../translation/placement";
import type { TranslationSessions } from "../translation/session";
import { TranslationPanel } from "../translation/TranslationPanel";
import {
	TranslationRemoval,
	type TranslationRemoved,
} from "../translation/TranslationRemoval";
import type { Chapter } from "./api";
import type { ChapterTranslation } from "./chapter-translations-query";
import { useExpandFlipMotion } from "./motion";
import {
	clampReaderCardPosition,
	type ReaderCardBounds,
	type ReaderCardPosition,
} from "./reader-card-drag";
import type { ScreenAnchor } from "./reader-study";
import { StudyPreview, type StudyPreviewProps } from "./StudyPreview";
import { studySidebarPosition } from "./study-overlays";
import { useReaderCardDrag } from "./use-reader-card-drag";
import "./chapter-records.css";

type Props = Omit<
	StudyPreviewProps,
	"onEmphasize" | "actionSlots" | "relatedRecordCount"
> & {
	anchor: ScreenAnchor;
	onExpand: () => void;
	onCollapse: () => void;
	chapter: Chapter;
	sourceId: string;
	direction: "horizontal-tb" | "vertical-rl";
	anchorPlacement?: AnchorPlacement;
	translations: readonly ChapterTranslation[];
	searchPreview?: boolean;
	translationsLoading: boolean;
	translationsError: Error | null;
	segmentsError?: Error | null;
	onRetrySegments?: () => void;
	unavailable: number;
	onRetryTranslations: () => void;
	onEmphasize: (id: string | null, kind?: "segment" | "translation") => void;
	onResultSelected: (result: TranslationResult) => void;
	onBackToOrigin: (result: TranslationResult) => void;
	onSaveTranslation?: (result: TranslationResult) => void;
	onAnkiTranslation?: (result: TranslationResult) => void;
	translationSessions: TranslationSessions;
	onTranslationRemoved?: TranslationRemoved;
	manualPosition?: ReaderCardPosition | null;
	animateEntrance?: boolean;
	onManualPositionChange?: (value: ReaderCardPosition | null) => void;
};

export function ChapterRecords(props: Props) {
	const {
		anchor,
		animateEntrance = false,
		fixed,
		expanded,
		inactive,
		items,
		translations,
		chapter,
		direction,
		anchorPlacement = "text",
		marginEntry,
		onClose,
		onEmphasize,
	} = props;
	const [preferredTab, setPreferredTab] = useState<"segment" | "translation">(
		marginEntry
			? marginEntry.kind === "list"
				? marginEntry.tab
				: marginEntry.kind
			: !fixed && !items.length && translations.length
				? "translation"
				: "segment",
	);
	const showTabs = fixed || (items.length > 0 && translations.length > 0);
	const tab = showTabs
		? preferredTab
		: items.length > 0
			? "segment"
			: "translation";
	const [segmentBackSlot, setSegmentBackSlot] = useState<HTMLDivElement | null>(
		null,
	);
	const [selectedId, setSelectedId] = useState<string | null | undefined>();
	const automaticTranslationId =
		!fixed && marginEntry
			? marginEntry.kind === "translation"
				? marginEntry.id
				: null
			: !fixed && translations.length === 1
				? translations[0]?.identity_sha256
				: null;
	const selected = translations.find(
		(item) =>
			item.identity_sha256 ===
			(selectedId === undefined ? automaticTranslationId : selectedId),
	);
	const relatedRecordCount = items.length + translations.length;
	const segmentsChecking = props.searchPreview && props.loading;
	const translationsChecking = props.searchPreview && props.translationsLoading;
	const hideSegments = segmentsChecking || !!props.segmentsError;
	const hideTranslations = translationsChecking || !!props.translationsError;
	const hideTranslationEntries = props.searchPreview && hideTranslations;
	const returnToRecords =
		selectedId === undefined &&
		marginEntry?.kind === "translation" &&
		relatedRecordCount > 1;
	const canReturn = !!selected && (selectedId != null || returnToRecords);
	const element = useRef<HTMLDivElement>(null);
	const nextFocus = useRef<"detail" | string | null>(null);
	const revealReturnedItem = useRef(false);
	const body = useRef<HTMLDivElement>(null);
	const callbacks = useRef({ onEmphasize, onClose });
	callbacks.current = { onEmphasize, onClose };
	const id = useId();
	const speech = getSpeechController();
	const hasPlayback = useSyncExternalStore(speech.subscribe, () =>
		Boolean(speech.getSnapshot().target),
	);
	const [layout, setLayout] = useState<{
		position: ReturnType<typeof translationCardPosition>;
		expanded: boolean;
	}>();
	const position = layout?.position;
	const [localManualPosition, setLocalManualPosition] =
		useState<ReaderCardPosition | null>(null);
	const manualPosition =
		props.manualPosition === undefined
			? localManualPosition
			: props.manualPosition;
	const manual = useRef(manualPosition);
	manual.current = manualPosition;
	const measurePosition = useRef<(() => void) | null>(null);
	const manualBounds = useRef<{
		bounds: ReaderCardBounds;
		height: number;
	} | null>(null);
	const [wide, setWide] = useState(() => innerWidth > 600);
	const draggable = wide && !expanded && !inactive;
	const { dragging, handlers: dragHandlers } = useReaderCardDrag(
		element,
		draggable,
		(value) =>
			manualBounds.current
				? clampReaderCardPosition(
						value,
						manualBounds.current.bounds,
						manualBounds.current.height,
					)
				: value,
		(value) => {
			if (props.manualPosition === undefined) setLocalManualPosition(value);
			props.onManualPositionChange?.(value);
		},
	);
	const returnToList = () => {
		if (!selected || !canReturn) return;
		nextFocus.current = selected.identity_sha256;
		revealReturnedItem.current = returnToRecords;
		if (returnToRecords && body.current) body.current.scrollTop = 0;
		setSelectedId(null);
	};
	useLayoutEffect(() => {
		const destination = nextFocus.current;
		if (!destination) return;
		if (destination === "detail" && !selectedId) return;
		const button =
			destination === "detail"
				? element.current?.querySelector<HTMLButtonElement>(
						".reader-record-back",
					)
				: [
						...(element.current?.querySelectorAll<HTMLButtonElement>(
							"[data-translation-id]",
						) ?? []),
					].find((item) => item.dataset.translationId === destination);
		if (button) {
			button.focus({ preventScroll: true });
			if (revealReturnedItem.current) {
				button.scrollIntoView({ block: "nearest" });
				revealReturnedItem.current = false;
			}
			nextFocus.current = null;
		}
	}, [selectedId]);
	useLayoutEffect(() => {
		const node = element.current;
		if (!node || inactive) return;
		const playback = hasPlayback
			? node
					.closest(".reader-r1")
					?.querySelector<HTMLElement>(".device-speech-bar")
			: null;
		const measure = () => {
			const bottomInset = playback
				? Math.max(76, innerHeight - playback.getBoundingClientRect().top + 12)
				: 76;
			const headerHeight =
				node.offsetHeight - (body.current?.offsetHeight ?? 0);
			const viewport = { width: innerWidth, height: innerHeight };
			const size = {
				width: node.offsetWidth,
				height: headerHeight + (body.current?.scrollHeight ?? 0),
			};
			if (expanded) {
				setLayout({
					position: studySidebarPosition(viewport, size.width, bottomInset),
					expanded: true,
				});
				return;
			}
			const available = translationCardPosition(
				null,
				viewport,
				{ ...size, height: Number.MAX_SAFE_INTEGER },
				direction,
				bottomInset,
			);
			const renderedHeight = Math.min(size.height, available.maxHeight);
			manualBounds.current = {
				bounds: {
					left: 12,
					right: available.left,
					top: available.top,
					bottom: Math.max(available.top, viewport.height - bottomInset),
				},
				height: renderedHeight,
			};
			setWide(innerWidth > 600);
			setLayout({
				position:
					manual.current && innerWidth > 600
						? {
								...clampReaderCardPosition(
									manual.current,
									manualBounds.current.bounds,
									renderedHeight,
								),
								maxHeight: available.maxHeight,
							}
						: translationCardPosition(
								fixed ? null : anchor,
								viewport,
								size,
								direction,
								bottomInset,
								fixed ? "text" : anchorPlacement,
							),
				expanded: false,
			});
		};
		measurePosition.current = measure;
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		if (body.current) {
			observer.observe(body.current);
			for (const child of body.current.children) observer.observe(child);
		}
		if (playback) observer.observe(playback);
		window.addEventListener("resize", measure);
		return () => {
			measurePosition.current = null;
			observer.disconnect();
			window.removeEventListener("resize", measure);
		};
	}, [
		anchor,
		fixed,
		expanded,
		inactive,
		direction,
		anchorPlacement,
		hasPlayback,
	]);
	useLayoutEffect(() => {
		manual.current = manualPosition;
		measurePosition.current?.();
	}, [manualPosition]);
	useExpandFlipMotion(
		element,
		expanded,
		layout?.expanded === expanded,
		!inactive && !dragging,
	);
	useEffect(() => {
		if (tab !== "translation") return;
		callbacks.current.onEmphasize(
			inactive ? null : (selected?.identity_sha256 ?? null),
			"translation",
		);
		return () => callbacks.current.onEmphasize(null, "translation");
	}, [tab, inactive, selected?.identity_sha256]);
	const changeTab = (next: "segment" | "translation") => {
		setPreferredTab(next);
		if (body.current) body.current.scrollTop = 0;
	};
	useLayoutEffect(() => {
		if (!expanded && body.current) body.current.scrollTop = 0;
	}, [expanded]);
	return (
		<div
			ref={element}
			className={`reader-chapter-records reader-popover${animateEntrance ? " enter" : ""}${expanded ? " expanded" : ""}`}
			style={{
				...position,
				height: expanded ? position?.maxHeight : undefined,
				visibility: inactive ? "hidden" : undefined,
			}}
			role="dialog"
			aria-modal="false"
			aria-labelledby={`${id}-title`}
			data-reader-tool=""
			data-reader-panel-side={expanded ? "right" : undefined}
			data-reader-card-manual={manualPosition ? "true" : undefined}
			data-reader-card-dragging={dragging ? "true" : undefined}
			aria-hidden={inactive || undefined}
			inert={inactive || undefined}
			onKeyDown={(event) => {
				if (
					event.key === "Escape" &&
					(event.target as Element).closest("dialog")
				) {
					event.stopPropagation();
					return;
				}
				if (
					event.key === "Escape" &&
					!event.defaultPrevented &&
					!event.nativeEvent.isComposing
				) {
					event.preventDefault();
					event.stopPropagation();
					if (tab === "translation" && canReturn) returnToList();
					else onClose();
				}
			}}
		>
			<header
				className="reader-study-preview-header"
				data-reader-card-drag-handle=""
				data-reader-card-draggable={draggable ? "true" : "false"}
				tabIndex={draggable ? 0 : undefined}
				title={draggable ? "拖动可移动位置（聚焦后可用方向键微调）" : undefined}
				{...dragHandlers}
			>
				<div className="reader-record-title">
					<div
						ref={setSegmentBackSlot}
						className="reader-record-segment-back-slot"
						hidden={tab !== "segment"}
					/>
					{tab === "translation" && canReturn && (
						<button
							type="button"
							className="reader-record-back"
							aria-label={returnToRecords ? "返回此处记录" : "返回译文列表"}
							title={returnToRecords ? "返回此处记录" : "返回译文列表"}
							onClick={returnToList}
						>
							<span aria-hidden="true">←</span>
						</button>
					)}
					<span className="reader-popover-seal" aria-hidden="true">
						{fixed || relatedRecordCount > 1
							? "记"
							: tab === "translation"
								? "译"
								: "文"}
					</span>
					<strong id={`${id}-title`}>
						{fixed
							? "本章记录"
							: relatedRecordCount > 1
								? "此处记录"
								: tab === "segment"
									? "学习片段"
									: "译文"}
					</strong>
				</div>
				<div className="reader-study-preview-actions">
					{!fixed && (
						<button
							type="button"
							aria-expanded={expanded}
							onClick={expanded ? props.onCollapse : props.onExpand}
						>
							{expanded ? "收起" : "展开"}
						</button>
					)}
					<button
						type="button"
						className="reader-study-preview-close"
						aria-label="关闭阅读记录"
						onClick={onClose}
					>
						<svg
							viewBox="0 0 24 24"
							width="18"
							height="18"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.6"
							strokeLinecap="round"
							aria-hidden="true"
						>
							<path d="m6 6 12 12M18 6 6 18" />
						</svg>
					</button>
				</div>
			</header>
			{showTabs && (
				<div className="reader-record-tabs-row">
					<div
						className="reader-record-tabs"
						role="tablist"
						aria-label="记录类型"
					>
						{(["segment", "translation"] as const).map((kind) => (
							<button
								key={kind}
								id={`${id}-${kind}`}
								role="tab"
								type="button"
								aria-label={kind === "segment" ? "学习片段" : "译文"}
								aria-selected={tab === kind}
								aria-controls={`${id}-${kind}-panel`}
								onClick={() => changeTab(kind)}
								onKeyDown={(event) => {
									if (
										!["ArrowLeft", "ArrowRight", "Home", "End"].includes(
											event.key,
										)
									)
										return;
									event.preventDefault();
									const next =
										event.key === "Home"
											? "segment"
											: event.key === "End"
												? "translation"
												: kind === "segment"
													? "translation"
													: "segment";
									changeTab(next);
									element.current
										?.querySelector<HTMLElement>(`[id="${id}-${next}"]`)
										?.focus();
								}}
							>
								{kind === "segment" ? "学习片段" : "译文"}
								<span>
									{kind === "segment" ? items.length : translations.length}
								</span>
							</button>
						))}
					</div>
				</div>
			)}
			<div ref={body} className="reader-record-body">
				{/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: both tabpanel and the named single-type region support labels. */}
				<div
					id={`${id}-segment-panel`}
					role={showTabs ? "tabpanel" : "region"}
					aria-labelledby={showTabs ? `${id}-segment` : `${id}-title`}
					hidden={tab !== "segment"}
				>
					{props.segmentsError && (
						<div>
							<InlineError error={props.segmentsError} />
							<button type="button" onClick={props.onRetrySegments}>
								重试
							</button>
						</div>
					)}
					{segmentsChecking && <p role="status">正在加载本章片段…</p>}
					<div hidden={hideSegments}>
						<StudyPreview
							{...props}
							onLocateOriginal={fixed ? props.onLocateOriginal : undefined}
							relatedRecordCount={relatedRecordCount}
							actionSlots={{ back: segmentBackSlot }}
							inactive={inactive || tab !== "segment" || hideSegments}
							onEmphasize={(value) => onEmphasize(value, "segment")}
						/>
					</div>
				</div>
				{/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: both tabpanel and the named single-type region support labels. */}
				<div
					id={`${id}-translation-panel`}
					role={showTabs ? "tabpanel" : "region"}
					aria-labelledby={showTabs ? `${id}-translation` : `${id}-title`}
					hidden={tab !== "translation"}
				>
					{selected ? (
						<>
							{props.translationsError && (
								<div>
									<InlineError error={props.translationsError} />
									<button type="button" onClick={props.onRetryTranslations}>
										重试
									</button>
								</div>
							)}
							{translationsChecking && <p role="status">正在加载本章译文…</p>}
							<div hidden={hideTranslations}>
								<TranslationPanel
									key={selected.identity_sha256}
									embedded
									showDetails={fixed || expanded}
									initialResultId={selected.result_id}
									materialId={chapter.material_id}
									sourceId={props.sourceId}
									target={{ reference: selected.material_provenance, chapter }}
									visible={
										!inactive && tab === "translation" && !hideTranslations
									}
									translationSessions={props.translationSessions}
									onResultSelected={props.onResultSelected}
									onRemoved={props.onTranslationRemoved}
									onOpenSegment={props.onOpen}
									onSave={props.onSaveTranslation}
									onAnki={props.onAnkiTranslation}
									onBackToOrigin={fixed ? props.onBackToOrigin : undefined}
									onClose={onClose}
								/>
							</div>
						</>
					) : (
						<div className="reader-record-translations">
							{props.translationsLoading && (
								<p role="status">正在加载本章译文…</p>
							)}
							<InlineError error={props.translationsError} />
							{props.translationsError && (
								<button type="button" onClick={props.onRetryTranslations}>
									重试
								</button>
							)}
							{!props.translationsLoading &&
								!props.translationsError &&
								translations.length === 0 && (
									<p>本章暂无译文记录。划选原文并点击「翻译」即可保存。</p>
								)}
							{props.unavailable > 0 && (
								<p role="status">
									有 {props.unavailable} 条译文无法定位到当前正文。
								</p>
							)}
							{translations.map((item) => (
								<div
									className="reader-record-translation-entry"
									key={item.identity_sha256}
								>
									<button
										className="reader-record-translation"
										data-translation-id={item.identity_sha256}
										type="button"
										hidden={hideTranslationEntries}
										onClick={() => {
											nextFocus.current = "detail";
											setSelectedId(item.identity_sha256);
										}}
										onMouseEnter={() =>
											onEmphasize(item.identity_sha256, "translation")
										}
										onMouseLeave={() => onEmphasize(null, "translation")}
										onFocus={() =>
											onEmphasize(item.identity_sha256, "translation")
										}
										onBlur={() => onEmphasize(null, "translation")}
									>
										<span lang="ja">{item.excerpt}</span>
										<span>{item.translation_excerpt}</span>
										<time dateTime={item.created_at}>
											{new Date(item.created_at).toLocaleString(undefined, {
												year: "numeric",
												month: "2-digit",
												day: "2-digit",
												hour: "2-digit",
												minute: "2-digit",
											})}
										</time>
									</button>
									<TranslationRemoval
										session={props.translationSessions.forTarget(
											props.sourceId,
											{
												reference: item.material_provenance,
												chapter,
											},
										)}
										onRemoved={props.onTranslationRemoved}
										hideTrigger={hideTranslationEntries}
										label={`删除该处译文：${item.excerpt}`}
									/>
								</div>
							))}
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
