import { type RefObject, useEffect } from "react";
import { useLocation, useSearchParams } from "react-router";
import {
	type CatalogKind,
	type CatalogState,
	catalogScrollSearch,
	readCatalogState,
	readSourceContentLocation,
	type SourceView,
	sourceListSearch,
	sourceViewSearch,
	updateCatalogSearch,
} from "./state";
export function readPreference(key: string) {
	try {
		return localStorage.getItem(`folio-${key}`) ?? "";
	} catch {
		return "";
	}
}
export function savePreference(key: string, value: string) {
	try {
		localStorage.setItem(`folio-${key}`, value);
	} catch {
		/* Optional UI preference. */
	}
}
export function useCatalogState(kind: CatalogKind, scope: string, prefix = "") {
	const [params, setParams] = useSearchParams();
	const state = readCatalogState(
		params.toString(),
		kind,
		readPreference(`sort-${scope}`),
		prefix,
	);
	function change(patch: Partial<CatalogState>) {
		const next = { ...state, ...patch };
		if (patch.sort || patch.order)
			savePreference(
				`sort-${scope}`,
				new URLSearchParams({ sort: next.sort, order: next.order }).toString(),
			);
		setParams((prev) => updateCatalogSearch(prev.toString(), patch, prefix), {
			replace: true,
			// Search acknowledgements must not arrive after the next native input.
			flushSync: "q" in patch,
		});
	}
	return { state, change };
}
export function useSourceContentLocation(sourceId: string) {
	const [params, setParams] = useSearchParams();
	const search = params.toString();
	const location = readSourceContentLocation(search, sourceId, readPreference);
	const canonicalSearch = location.search;
	useEffect(() => {
		if (search !== canonicalSearch)
			setParams(canonicalSearch, { replace: true });
	}, [search, canonicalSearch, setParams]);
	function navigate(view: SourceView) {
		if (view === location.view) return;
		setParams(sourceViewSearch(search, view));
	}
	return { ...location, navigate };
}
export function useCatalogScroll(
	ready: boolean,
	scope: string,
	surface: "window" | "source-content" | RefObject<HTMLElement | null>,
) {
	const location = useLocation();
	const key =
		scope === "source-directory"
			? `folio-scroll:${scope}:${sourceListSearch(location.search, "s", "s")}`
			: `folio-scroll:${scope}:${location.pathname}?${catalogScrollSearch(location.search)}`;
	useEffect(() => {
		if (!ready) return;
		let target: HTMLElement | null = null;
		if (surface === "source-content") {
			target = document.querySelector<HTMLElement>(".source-detail-content");
		} else if (surface !== "window") {
			target = surface.current;
		}
		let position = 0;
		try {
			position = Number(sessionStorage.getItem(key)) || 0;
		} catch {
			/* Optional restoration. */
		}
		const frame = requestAnimationFrame(() => {
			if (target) target.scrollTop = position;
			else window.scrollTo(0, position);
		});
		const save = () => {
			try {
				sessionStorage.setItem(
					key,
					String(target ? target.scrollTop : window.scrollY),
				);
			} catch {
				/* Optional restoration. */
			}
		};
		const scrollContainer = target ?? window;
		scrollContainer.addEventListener("scroll", save, { passive: true });
		return () => {
			cancelAnimationFrame(frame);
			scrollContainer.removeEventListener("scroll", save);
		};
	}, [ready, key, surface]);
}
