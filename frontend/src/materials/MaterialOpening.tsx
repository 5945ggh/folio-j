import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
	Link,
	type Location,
	useNavigate,
	useNavigationType,
} from "react-router";
import { returnDestination } from "../navigation";
import {
	useViewActivity,
	ViewActivityProvider,
} from "../navigation/view-activity";
import { InlineError } from "../Shared";
import { type VideoOrigin, VideoOriginSeek } from "../video/segment-origin";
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

export type MaterialSessionEntry = {
	materialId: string;
	location: Location;
	resumeFromSettings?: boolean;
};
export type MaterialImportNotice = "imported" | "reused" | null;

type EpubModule = {
	prepareEpubReaderSession: typeof prepareEpubReaderSession;
	EpubReaderSession: typeof EpubReaderSession;
};

type MaterialView =
	| {
			kind: "video";
			material: Material;
			token: string;
			origin: VideoOrigin | null;
			freshPlayer: boolean;
	  }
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
	const navigationType = useNavigationType();
	const [retry, setRetry] = useState(0);
	const segmentId = new URLSearchParams(location.search).get("segment");
	const visitRef = useRef({ key: location.key, search: location.search });
	if (
		host.active &&
		(location.search !== visitRef.current.search ||
			(segmentId !== null && navigationType === "PUSH"))
	) {
		visitRef.current = { key: location.key, search: location.search };
	}
	const token = `${host.activation}:${segmentId !== null ? visitRef.current.key : ""}:${location.search}:${retry}`;
	const resumeFromSettingsRef = useRef(entry.resumeFromSettings);
	resumeFromSettingsRef.current = entry.resumeFromSettings;
	const [view, setView] = useState<MaterialView | null>(null);
	const [originSeek] = useState(() => new VideoOriginSeek());
	const currentView = useRef(view);
	currentView.current = view;
	const [failure, setFailure] = useState<{
		error: Error;
		loadingModule: boolean;
		video: boolean;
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
		const controller = new AbortController();
		let loadingModule = false;
		let verifiedVideo: Material | null = null;
		setFailure(null);
		void (async () => {
			await waitForPositionWrites(id);
			if (!current) return;
			const queryKey = materialKeys.book(id);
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
				verifiedVideo = material;
				previousEpub?.markForDiscard();
				let origin: VideoOrigin | null = null;
				let freshPlayer = false;
				if (segmentId !== null) {
					if (
						resumeFromSettingsRef.current &&
						previous?.kind === "video" &&
						previous.material.version_id === material.version_id &&
						previous.origin?.segmentId === segmentId &&
						originSeek.isCurrent(previous.origin) &&
						originSeek.pending !== previous.origin
					) {
						origin = previous.origin;
					} else {
						const { readVideoOrigin } = await import(
							"../video/read-video-origin"
						);
						if (!current) return;
						origin = await readVideoOrigin(
							segmentId,
							id,
							material.version_id,
							client,
							controller.signal,
						);
						if (!current) return;
						freshPlayer = true;
					}
				}
				setView({ kind: "video", material, token, origin, freshPlayer });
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
			} else if (
				!verifiedVideo ||
				previous?.material.version_id !== verifiedVideo.version_id
			)
				setView(null);
			setFailure({
				error: error instanceof Error ? error : new Error(String(error)),
				loadingModule,
				video: verifiedVideo !== null,
			});
		});
		return () => {
			current = false;
			controller.abort();
		};
	}, [
		host.active,
		id,
		token,
		client,
		location.search,
		loadEpub,
		segmentId,
		originSeek,
	]);

	if (failure?.loadingModule) throw failure.error;

	const ready = host.active && view?.token === token && !failure;
	const back = returnDestination(location.state, {
		to:
			view?.kind === "video" || failure?.video
				? "/materials?type=video"
				: "/materials",
		label: "素材库",
	});
	const openingError = failure && (
		<>
			<Link to={back.to} state={back.state}>
				← {back.label}
			</Link>
			<InlineError error={failure.error} />
			<button type="button" onClick={() => setRetry((value) => value + 1)}>
				重试打开
			</button>
		</>
	);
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
								origin={view.origin}
								originSeek={originSeek}
								freshPlayer={view.freshPlayer}
								checkingOrigin={host.active && !ready && segmentId !== null}
							/>
						</Suspense>
					</div>
					{host.active && !ready && (
						<main className="reader-opening">
							{openingError ?? (
								<p className="reader-pending-message" role="status">
									正在核验视频…
								</p>
							)}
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
					{!failure && (
						<Link to={back.to} state={back.state}>
							← {back.label}
						</Link>
					)}
					<div className="reader-loading">
						{openingError ?? (
							<p className="reader-pending-message" role="status">
								正在打开素材…
							</p>
						)}
					</div>
				</main>
			)}
		</>
	);
}
