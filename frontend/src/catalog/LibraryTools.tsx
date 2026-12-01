import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { NativeSelect } from "../NativeSelect";
import type { Book } from "./api";
import { statusLabels, Tabs, watchingLabels } from "./Controls";
import { videoCardSizes } from "./presentation";
import { SearchInput } from "./SearchInput";
import {
	type CatalogState,
	isDefaultCatalogSort,
	sortDirectionArrow,
	sortFieldLabel,
} from "./state";
import { useCatalogPopover } from "./useCatalogPopover";
export function Icon({
	name,
}: {
	name:
		| "search"
		| "filter"
		| "sort"
		| "size"
		| "plus"
		| "more"
		| "book"
		| "edit"
		| "film"
		| "file-text"
		| "close"
		| "captions"
		| "chevron-right";
}) {
	const paths = {
		"file-text":
			"M6 3h8l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z M9 10h5m-5 4h3",
		close: "m6 6 12 12M18 6 6 18",
		film: "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z M7 3v18m10-18v18M7 12h10M3 8h4m-4 8h4m10-8h4m-4 8h4",
		captions: "M3 5h18v14H3z M6 12h3m3 0h6M6 15h7m2 0h3",
		"chevron-right": "m9 5 7 7-7 7",
		search: "M21 21l-5-5M19 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0",
		filter: "M3 6h18M3 12h18M3 18h18M7 3v6M17 9v6M9 15v6",
		sort: "M7 21V3m-4 4 4-4 4 4M17 3v18m-4-4 4 4 4-4",
		size: "M9 3H3v6M15 3h6v6M3 15v6h6M21 15v6h-6M8 8h8v8H8z",
		plus: "M12 4v16M4 12h16",
		more: "M5 12h.01M12 12h.01M19 12h.01",
		book: "M12 5v16M12 5C8 2 4 3 2 4v16c4-2 7-1 10 1 3-2 6-3 10-1V4c-2-1-6-2-10 1",
		edit: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z",
	};
	return (
		<svg
			viewBox="0 0 24 24"
			aria-hidden="true"
			fill="none"
			stroke="currentColor"
			strokeWidth={name === "more" ? 3 : 1.6}
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<path d={paths[name]} />
		</svg>
	);
}
export function Tool({
	label,
	name,
	buttonTitle,
	active = false,
	children,
}: {
	label: string;
	name: "search" | "filter" | "sort" | "size";
	buttonTitle?: string;
	active?: boolean;
	children: ReactNode;
}) {
	const id = useId();
	const trigger = useRef<HTMLButtonElement>(null);
	const keyboardOpen = useRef(false);
	const panel = useRef<HTMLDivElement>(null);
	useCatalogPopover(trigger, panel);
	const [open, setOpen] = useState(false);
	return (
		<span className="library-tool">
			<button
				type="button"
				ref={trigger}
				className="library-icon"
				aria-label={label}
				title={buttonTitle ?? label}
				aria-expanded={open}
				aria-controls={id}
				popoverTarget={id}
				onPointerDown={() => {
					keyboardOpen.current = false;
				}}
				onKeyDown={(event) => {
					if (event.key === "Enter" || event.key === " ")
						keyboardOpen.current = true;
				}}
			>
				<Icon name={name} />
				{active && (
					<span className="library-tool-indicator" aria-hidden="true" />
				)}
			</button>
			<div
				ref={panel}
				id={id}
				popover="auto"
				className="library-popover library-panel popover-motion"
				role="dialog"
				aria-label={label}
				onToggle={(event) => {
					const opening = event.newState === "open";
					setOpen(opening);
					if (!opening) return;
					if (keyboardOpen.current)
						event.currentTarget
							.querySelector<HTMLElement>("select, input")
							?.focus({ preventScroll: true });
					keyboardOpen.current = false;
				}}
			>
				<strong>{label}</strong>
				{children}
			</div>
		</span>
	);
}
export function LibraryTools({
	type,
	onTypeChange,
	state,
	change,
	sources,
	size,
	setSize,
	empty,
	add,
}: {
	type: Book["type"];
	onTypeChange: (value: Book["type"]) => void;
	state: CatalogState;
	change: (patch: Partial<CatalogState>) => void;
	sources?: readonly { id: string; title: string }[];
	size: number;
	setSize: (value: number) => void;
	empty: boolean;
	add: () => void;
}) {
	const noun = type === "book" ? "书籍" : "视频";
	const searchLabel = type === "book" ? "搜索书名或来源" : "搜索视频或来源";
	const labels = type === "book" ? statusLabels : watchingLabels;
	const [searching, setSearching] = useState(false);
	const search = useRef<HTMLInputElement>(null);
	const searchButton = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (searching) search.current?.focus();
	}, [searching]);
	return (
		<>
			<header className="library-toolbar">
				<Tabs
					id="material-type"
					label="素材类型"
					items={[
						{ value: "book", label: "书籍" },
						{ value: "comic", label: "漫画", disabled: true },
						{ value: "audiobook", label: "有声书", disabled: true },
						{ value: "video", label: "视频" },
					]}
					value={type}
					onChange={(value) => {
						if (value === "book" || value === "video") onTypeChange(value);
					}}
				/>
				<div className="library-tools">
					{searching && (
						<SearchInput
							id="library-search"
							ref={search}
							className="library-search-input enter-motion"
							aria-label={searchLabel}
							placeholder={`${searchLabel}…`}
							value={state.q}
							onValueChange={(q) => change({ q })}
							onKeyDown={(event) => {
								if (event.key === "Escape" && !event.nativeEvent.isComposing) {
									setSearching(false);
									searchButton.current?.focus();
								}
							}}
						/>
					)}
					<div className="library-tool-group">
						<button
							className="library-icon"
							type="button"
							aria-label={searchLabel}
							title={searchLabel}
							aria-expanded={searching}
							aria-controls="library-search"
							ref={searchButton}
							onClick={() => setSearching(!searching)}
						>
							<Icon name="search" />
						</button>
						<Tool name="filter" label={`筛选${noun}`}>
							<label>
								所属来源
								<NativeSelect
									value={state.source_id}
									onChange={(e) => change({ source_id: e.target.value })}
								>
									<option value="">全部来源</option>
									{sources?.map((s) => (
										<option key={s.id} value={s.id}>
											{s.title}
										</option>
									))}
								</NativeSelect>
							</label>
							<label>
								{type === "book" ? "阅读状态" : "观看状态"}
								<NativeSelect
									value={state.status}
									onChange={(e) =>
										change({ status: e.target.value as CatalogState["status"] })
									}
								>
									<option value="">全部状态</option>
									{Object.entries(labels).map(([v, l]) => (
										<option key={v} value={v}>
											{l}
										</option>
									))}
								</NativeSelect>
							</label>
						</Tool>
						<Tool
							name="sort"
							label="排序"
							buttonTitle={`排序 · ${sortFieldLabel("books", state.sort)} ${sortDirectionArrow(state.order)}`}
							active={!isDefaultCatalogSort("books", state.sort, state.order)}
						>
							<label>
								排序依据
								<NativeSelect
									value={state.sort}
									onChange={(e) =>
										change({ sort: e.target.value as CatalogState["sort"] })
									}
								>
									<option value="title">标题</option>
									<option value="created_at">添加时间</option>

									<option value="last_opened_at">最近打开</option>
								</NativeSelect>
							</label>
							<div className="library-sort-direction-field">
								<span>排序方向</span>
								<fieldset className="library-sort-direction">
									{(["asc", "desc"] as const).map((order) => (
										<button
											key={order}
											type="button"
											aria-pressed={state.order === order}
											onClick={() => change({ order })}
										>
											{order === "asc" ? "升序" : "降序"}
										</button>
									))}
								</fieldset>
							</div>
						</Tool>
						<Tool name="size" label="卡片大小">
							<label className="library-size-field">
								<span className="library-size-row">
									宽度
									<span className="library-size-value">{size} px</span>
								</span>
								<input
									type="range"
									min={type === "video" ? videoCardSizes.min : 140}
									max={type === "video" ? videoCardSizes.max : 280}
									value={size}
									aria-label="卡片宽度"
									onChange={(e) => setSize(Number(e.target.value))}
								/>
							</label>
						</Tool>
					</div>
					{!empty && (
						<>
							<span className="library-divider" />
							<button
								id="library-add"
								type="button"
								className="library-icon"
								title={`导入${noun}`}
								aria-label={`导入${noun}`}
								onClick={(e) => {
									e.currentTarget.focus();
									add();
								}}
							>
								<Icon name="plus" />
							</button>
						</>
					)}
				</div>
			</header>
			{(state.q || state.status || state.source_id) && (
				<div className="library-chips">
					{state.q && (
						<button type="button" onClick={() => change({ q: "" })}>
							搜索：{state.q} ×
						</button>
					)}
					{state.source_id && (
						<button type="button" onClick={() => change({ source_id: "" })}>
							来源：
							{sources?.find((s) => s.id === state.source_id)?.title ??
								"所选来源"}{" "}
							×
						</button>
					)}
					{state.status && (
						<button type="button" onClick={() => change({ status: "" })}>
							{labels[state.status]} ×
						</button>
					)}
					<button
						type="button"
						className="library-clear"
						onClick={() => change({ q: "", status: "", source_id: "" })}
					>
						清空筛选
					</button>
				</div>
			)}
		</>
	);
}
