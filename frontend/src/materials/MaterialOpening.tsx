import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Link, type Location, useNavigate } from "react-router";
import { returnDestination } from "../navigation";
import {
	useViewActivity,
	ViewActivityProvider,
} from "../navigation/view-activity";
import { InlineError } from "../Shared";
import { getMaterial, type Material, materialKeys } from "./api";
import type {
	EpubReaderSession,
	PreparedEpubSession,
	prepareEpubReaderSession,
} from "./MaterialReader";
import { waitForPositionWrites } from "./persistence";
import { readReaderUiPreferences, resolveReaderTheme } from "./preferences";
import { ReaderLeaveProvider } from "./ReaderLeaveProvider";
import { cancelReaderSessionReads } from "./reader-session";
import "./reader-opening.css";

const VideoPlayerSession = lazy(() =>
	import("../video/VideoPlayerSession").then((page) => ({
		default: page.VideoPlayerSession,
	})),
);

export type MaterialSessionEntry = { materialId: string; location: Location };
export type MaterialImportNotice = "imported" | "reused" | null;

type EpubModule = {
	prepareEpubReaderSession: typeof prepareEpubReaderSession;
	EpubReaderSession: typeof EpubReaderSession;
};

type MaterialView =
	| { kind: "video"; material: Material; token: string }
	| {
			kind: "epub";
			session: PreparedEpubSession | null;
			View: typeof EpubReaderSession;
			token: string;
	  };

export function MaterialOpening({
	entry,
	loadEpub,
}: {
	entry: MaterialSessionEntry;
	loadEpub: () => Promise<EpubModule>;
}) {
	const { materialId: id, location } = entry;
	const host = useViewActivity();
	const client = useQueryClient();
	const navigate = useNavigate();
	const [retry, setRetry] = useState(0);
	const token = `${host.activation}:${location.search}:${retry}`;
	const [view, setView] = useState<MaterialView | null>(null);
	const currentView = useRef(view);
	currentView.current = view;
	const [failure, setFailure] = useState<{
		error: Error;
		loadingModule: boolean;
	} | null>(null);
	const [notice] = useState<MaterialImportNotice>(() => {
		if (location.state?.materialReused === true) return "reused";
		return location.state?.materialImported === true ||
			location.state?.materialReused === false
			? "imported"
			: null;
	});
	useEffect(() => {
		if (
			!notice ||
			!host.active ||
			!location.state ||
			!(
				"materialReused" in location.state ||
				"materialImported" in location.state
			)
		)
			return;
		const state = { ...location.state };
		delete state.materialReused;
		delete state.materialImported;
		navigate(`${location.pathname}${location.search}`, {
			replace: true,
			state,
		});
	}, [
		host.active,
		notice,
		location.pathname,
		location.search,
		location.state,
		navigate,
	]);
	useEffect(() => {
		if (!host.active) return;
		let current = true;
		let loadingModule = false;
		setFailure(null);
		void (async () => {
			await waitForPositionWrites(id);
			if (!current) return;
			const queryKey = materialKeys.book(id);
			const segmentId = new URLSearchParams(location.search).get("segment");
			const originKey = ["segments", segmentId, "material-provenance"] as const;
			if (
				!(await cancelReaderSessionReads(
					client,
					[queryKey, ...(segmentId ? [originKey] : [])],
					() => current,
				))
			)
				return;
			const material = await client.fetchQuery({
				queryKey,
				queryFn: () => getMaterial(id),
				staleTime: 0,
			});
			if (!current) return;
			const previous = currentView.current;
			const previousEpub = previous?.kind === "epub" ? previous.session : null;
			if (material.material_type === "video") {
				previousEpub?.markForDiscard();
				setView({ kind: "video", material, token });
				return;
			}
			loadingModule = true;
			const epub = await loadEpub();
			loadingModule = false;
			if (!current) return;
			const session = await epub.prepareEpubReaderSession({
				id,
				book: material,
				segmentId,
				search: location.search,
				client,
				previous: previousEpub,
				current: () => current,
			});
			if (current && session) {
				setView({ kind: "epub", session, View: epub.EpubReaderSession, token });
			}
		})().catch((error: unknown) => {
			if (!current) return;
			const previous = currentView.current;
			if (previous?.kind === "epub") {
				previous.session?.markForDiscard();
				setView({ ...previous, session: null });
			} else setView(null);
			setFailure({
				error: error instanceof Error ? error : new Error(String(error)),
				loadingModule,
			});
		});
		return () => {
			current = false;
		};
	}, [host.active, id, token, client, location.search, loadEpub]);

	if (failure?.loadingModule) throw failure.error;

	const ready = host.active && view?.token === token && !failure;
	const back = returnDestination(location.state, {
		to: view?.kind === "video" ? "/materials?type=video" : "/materials",
		label: "素材库",
	});
	if (view?.kind === "video")
		return (
			<ReaderLeaveProvider active={host.active}>
				<ViewActivityProvider
					value={{ active: ready, activation: host.activation }}
				>
					<div
						hidden={!ready}
						inert={!ready}
						style={!ready ? { display: "none" } : undefined}
					>
						<Suspense
							fallback={
								<main className="reader-opening">
									<p className="reader-pending-message" role="status">
										正在打开视频…
									</p>
								</main>
							}
						>
							<VideoPlayerSession
								key={`${id}:${view.material.version_id}`}
								id={id}
								initialMaterial={view.material}
								returnTo={back}
								location={location}
							/>
						</Suspense>
					</div>
					{host.active && !ready && (
						<main className="reader-opening">
							<p className="reader-pending-message" role="status">
								正在核验视频…
							</p>
						</main>
					)}
				</ViewActivityProvider>
			</ReaderLeaveProvider>
		);
	return (
		<>
			{view?.kind === "epub" && (
				<view.View
					session={view.session}
					token={view.token}
					ready={ready}
					returnTo={back}
					notice={notice}
				/>
			)}
			{!ready && host.active && (
				<main
					className="reader-r1 reader-opening"
					data-theme={resolveReaderTheme(
						readReaderUiPreferences().theme,
						matchMedia("(prefers-color-scheme: dark)").matches,
					)}
				>
					<Link to={back.to} state={back.state}>
						← {back.label}
					</Link>
					<div className="reader-loading">
						{failure ? (
							<>
								<InlineError error={failure.error} />
								<button
									type="button"
									onClick={() => setRetry((value) => value + 1)}
								>
									重试打开
								</button>
							</>
						) : (
							<p className="reader-pending-message" role="status">
								正在打开书籍…
							</p>
						)}
					</div>
				</main>
			)}
		</>
	);
}
