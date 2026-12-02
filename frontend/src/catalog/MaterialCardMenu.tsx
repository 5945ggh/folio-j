import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { useLocation, useNavigate } from "react-router";
import { RequestError } from "../content";
import { setUsage } from "../materials/api";
import { InlineError } from "../Shared";
import { useHoverMenu } from "../use-hover-menu";
import { type Book, catalogKeys } from "./api";
import {
	type BookMenuPage,
	bookMenuPageForKey,
	nextBookMenuIndex,
} from "./book-menu";
import "./book-menu.css";
import { statusLabels, watchingLabels } from "./Controls";
import { Icon } from "./LibraryTools";

export type MaterialCardProps = {
	book: Book;
	returnLabel: string;
	onEdit: (id: string) => void;
	onDelete: (book: Book) => void;
};

export function useMaterialCardReturnTo(label: string) {
	const location = useLocation();
	return { to: `${location.pathname}${location.search}`, label };
}

export function useMaterialCardCover(coverUrl: string | null | undefined) {
	const [failedUrl, setFailedUrl] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const failed = Boolean(coverUrl && failedUrl === coverUrl);
	return {
		src: failed
			? null
			: coverUrl && attempt
				? `${coverUrl}${coverUrl.includes("?") ? "&" : "?"}retry=${attempt}`
				: coverUrl,
		onError: () => setFailedUrl(coverUrl ?? null),
		onRetryCover: failed
			? () => {
					setFailedUrl(null);
					setAttempt((value) => value + 1);
				}
			: undefined,
	};
}

export function MaterialCardMenu({
	book,
	returnLabel,
	onEdit,
	onDelete,
	onRetryCover,
	actionsClassName,
}: MaterialCardProps & {
	onRetryCover?: () => void;
	actionsClassName: string;
}) {
	const navigate = useNavigate();
	const trigger = useRef<HTMLButtonElement>(null);
	const client = useQueryClient();
	const menuId = useId();
	const menu = useRef<HTMLDivElement>(null);
	const [menuOpen, setMenuOpen] = useState(false);
	const [menuPage, setMenuPage] = useState<BookMenuPage>("main");
	const returnToStatus = useRef(false);
	const hover = useHoverMenu({
		open: menuOpen,
		onOpen: () => {
			if (document.querySelector(".book-menu:popover-open:focus-within"))
				return hover.interact();
			menu.current?.showPopover();
		},
		onClose: () => menu.current?.hidePopover(),
	});
	const positionMenu = useCallback(() => {
		const element = menu.current;
		const box = trigger.current?.getBoundingClientRect();
		if (!element || !box) return;
		// Keep the trigger exposed so a hover preview can still be clicked.
		element.style.maxHeight = `${Math.max(0, Math.max(box.top - 18, window.innerHeight - box.bottom - 18))}px`;
		const bounds = element.getBoundingClientRect();
		const fitsBelow = box.bottom + 6 + bounds.height <= window.innerHeight - 12;
		const top = fitsBelow ? box.bottom + 6 : box.top - 6 - bounds.height;
		element.style.top = `${Math.max(12, top)}px`;
		element.style.right = `${Math.max(12, Math.min(window.innerWidth - bounds.width - 12, window.innerWidth - box.right))}px`;
	}, []);
	useLayoutEffect(() => {
		if (!menuOpen) return;
		positionMenu();
		if (hover.openedByHover.current) return;
		const element = menu.current;
		const selector =
			menuPage === "status"
				? '[aria-checked="true"]:not(:disabled)'
				: returnToStatus.current
					? "[data-status-trigger]"
					: "button:not(:disabled)";
		(
			element?.querySelector<HTMLButtonElement>(selector) ??
			element?.querySelector<HTMLButtonElement>("button:not(:disabled)")
		)?.focus();
	}, [menuOpen, menuPage, positionMenu, hover.openedByHover]);
	useEffect(() => {
		if (!menuOpen) return;
		const pane = trigger.current?.closest(".source-detail-content");
		const onScroll = () => {
			const box = trigger.current?.getBoundingClientRect();
			const bounds = pane?.getBoundingClientRect();
			if (
				box &&
				bounds &&
				(box.bottom <= bounds.top || box.top >= bounds.bottom)
			) {
				menu.current?.hidePopover();
			} else {
				positionMenu();
			}
		};
		pane?.addEventListener("scroll", onScroll, { passive: true });
		window.addEventListener("resize", positionMenu);
		return () => {
			pane?.removeEventListener("scroll", onScroll);
			window.removeEventListener("resize", positionMenu);
		};
	}, [menuOpen, positionMenu]);
	const usage = useMutation({
		mutationFn: (status: Book["status"]) =>
			setUsage(book.id, status, book.usage_revision),
		onSuccess: () => {
			void client.invalidateQueries({ queryKey: catalogKeys.all });
		},
		onError: (error) => {
			if (error instanceof RequestError && error.status === 409)
				void client.invalidateQueries({ queryKey: catalogKeys.all });
		},
	});
	const video = book.material_type === "video";
	const noun = video ? "视频" : "书籍";
	const statusLabel = video ? "观看状态" : "阅读状态";
	const labels = video ? watchingLabels : statusLabels;
	const returnTo = useMaterialCardReturnTo(returnLabel);
	return (
		<>
			<div className={actionsClassName}>
				<button
					type="button"
					ref={trigger}
					className="library-icon book-menu-trigger"
					aria-label={`《${book.title}》的更多操作`}
					title="更多操作"
					aria-haspopup="menu"
					aria-expanded={menuOpen}
					popoverTarget={menuId}
					{...hover.triggerProps}
					onClick={(event) => {
						const keepOpen = hover.openedByHover.current;
						hover.interact();
						if (keepOpen) {
							event.preventDefault();
							menu.current
								?.querySelector<HTMLButtonElement>("button:not(:disabled)")
								?.focus();
						}
					}}
				>
					<Icon name="more" />
				</button>
			</div>
			<div
				ref={menu}
				id={menuId}
				popover="auto"
				{...hover.panelProps}
				onToggle={(event) => {
					setMenuOpen(event.newState === "open");
					if (event.newState === "open") {
						returnToStatus.current = false;
						setMenuPage("main");
					}
				}}
				className="library-popover book-menu popover-motion"
				role="menu"
				aria-label={
					menuPage === "status" ? statusLabel : `《${book.title}》的更多操作`
				}
				onKeyDown={(event) => {
					const page = bookMenuPageForKey(
						menuPage,
						event.key,
						document.activeElement?.hasAttribute("data-status-trigger") ??
							false,
					);
					if (page !== menuPage) {
						event.preventDefault();
						event.stopPropagation();
						returnToStatus.current = page === "main";
						setMenuPage(page);
						return;
					}
					if (event.key === "Escape" || event.key === "Tab") {
						if (event.key === "Escape") event.preventDefault();
						menu.current?.hidePopover();
						trigger.current?.focus();
						return;
					}
					const controls = Array.from(
						event.currentTarget.querySelectorAll<HTMLButtonElement>("button"),
					);
					const current = controls.indexOf(
						document.activeElement as HTMLButtonElement,
					);
					const next = nextBookMenuIndex(
						controls.map((control) => control.disabled),
						current,
						event.key,
					);
					if (next !== null) {
						event.preventDefault();
						controls[next]?.focus();
					}
				}}
			>
				{menuPage === "main" ? (
					<>
						<button
							type="button"
							role="menuitem"
							tabIndex={-1}
							onClick={() => {
								menu.current?.hidePopover();
								navigate(`/materials/${book.id}/details`, {
									state: { returnTo },
								});
							}}
						>
							{noun}详情
						</button>
						<button
							type="button"
							role="menuitem"
							tabIndex={-1}
							onClick={() => {
								menu.current?.hidePopover();
								trigger.current?.focus();
								onEdit(book.id);
							}}
						>
							编辑{noun}信息
						</button>
						<button type="button" role="menuitem" tabIndex={-1} disabled>
							移动到其他来源… <small>暂未开放</small>
						</button>
						<button
							type="button"
							role="menuitem"
							tabIndex={-1}
							aria-haspopup="menu"
							data-status-trigger
							onClick={() => setMenuPage("status")}
						>
							{statusLabel}
							<span className="book-menu-meta">
								<small>{labels[book.status]}</small>
								<span className="book-menu-arrow" aria-hidden="true">
									›
								</span>
							</span>
						</button>
						{onRetryCover && (
							<button
								type="button"
								role="menuitem"
								tabIndex={-1}
								onClick={() => {
									onRetryCover();
									menu.current?.hidePopover();
									trigger.current?.focus();
								}}
							>
								重新加载封面
							</button>
						)}
						<hr />
						<button
							type="button"
							role="menuitem"
							className="text-danger"
							tabIndex={-1}
							onClick={() => {
								menu.current?.hidePopover();
								trigger.current?.focus();
								onDelete(book);
							}}
						>
							删除{noun}…
						</button>
					</>
				) : (
					<>
						<button
							type="button"
							role="menuitem"
							tabIndex={-1}
							aria-label="返回更多操作"
							onClick={() => {
								returnToStatus.current = true;
								setMenuPage("main");
							}}
						>
							<span className="book-menu-arrow" aria-hidden="true">
								←
							</span>
							返回更多操作
						</button>
						<hr />
						{Object.entries(labels).map(([value, label]) => (
							<button
								key={value}
								type="button"
								role="menuitemradio"
								tabIndex={-1}
								aria-checked={book.status === value}
								disabled={usage.isPending}
								onClick={() => {
									usage.mutate(value as Book["status"]);
									menu.current?.hidePopover();
								}}
							>
								{label}
								{book.status === value && <span aria-hidden="true">✓</span>}
							</button>
						))}
					</>
				)}
			</div>
			<InlineError error={usage.error} />
		</>
	);
}
