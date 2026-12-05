import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MediaControls } from "./use-video-media";
import { capturedFrameTime } from "./video-media";

export type FrameSource = NonNullable<ReturnType<MediaControls["openFrames"]>>;

export function frameTime(ms: number, precise = false) {
	const ticks = Math.round(ms / (precise ? 100 : 1000));
	const seconds = precise ? Math.floor(ticks / 10) : ticks;
	const pad = (n: number) => String(n).padStart(2, "0");
	const hours = Math.floor(seconds / 3600);
	return (
		(hours ? `${hours}:` : "") +
		pad(Math.floor(seconds / 60) % 60) +
		":" +
		pad(seconds % 60) +
		(precise ? `.${ticks % 10}` : "")
	);
}

function drawFrame(video: HTMLVideoElement, canvas: HTMLCanvasElement) {
	const width = Math.min(1280, video.videoWidth);
	const height = Math.round((video.videoHeight * width) / video.videoWidth);
	if (canvas.width !== width || canvas.height !== height) {
		canvas.width = width;
		canvas.height = height;
	}
	const ctx = canvas.getContext("2d");
	if (!ctx || !width) return;
	ctx.drawImage(video, 0, 0, width, height);
}
export function AnkiFramePicker({
	source,
	onClose,
}: {
	source: FrameSource;
	onClose: () => void;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const preview = useRef<HTMLImageElement>(null);
	const canvas = useRef<HTMLCanvasElement>(null);
	const limit = Math.max(1, (source.duration ?? Number.MAX_SAFE_INTEGER) - 1);
	const clamp = (n: number) => Math.min(limit, Math.max(0, Math.round(n)));
	const [time, setTime] = useState(clamp(source.timestamp));
	const span = Math.min(
		limit,
		Math.max(6000, source.end - source.start + 6000),
	);
	const center = (n: number) =>
		Math.min(limit - span, Math.max(0, Math.round(n - span / 2)));
	const [start, setStart] = useState(center(time));
	const end = start + span;
	const percent = (n: number) =>
		Math.max(0, Math.min(100, ((n - start) * 100) / span));
	const [frame, setFrame] = useState<{ ms: number; file: File } | null>(null);
	const [error, setError] = useState("");

	const request = useRef<((ms: number) => void) | null>(null);
	const [retry, setRetry] = useState(0);
	const seek = (n: number, recenter = false) => {
		const next = clamp(n);
		if (recenter || next < start || next > end) setStart(center(next));
		setTime(next);
	};

	useLayoutEffect(() => {
		const node = dialog.current;
		node?.showModal();
		node?.querySelector("input")?.focus();
		return () => node?.close();
	}, []);

	// Scrubbing may use a playback proxy. Only the original-file JPEG is confirmable.
	useEffect(() => {
		const buffer = canvas.current;
		if (!buffer || !source.playback) return;
		const video = document.createElement("video");
		let desired: number | null = null;
		let seeking: number | null = null;
		const pump = () => {
			if (
				desired === null ||
				seeking !== null ||
				video.readyState < 2 ||
				!Number.isFinite(video.duration)
			)
				return;
			seeking = desired;
			video.currentTime = Math.min(
				desired / 1000,
				Math.max(0, video.duration - 0.001),
			);
		};
		video.onseeked = () => {
			if (video.readyState >= 2 && video.videoWidth) drawFrame(video, buffer);
			const finished = seeking;
			seeking = null;
			if (finished !== desired) pump();
		};
		request.current = (ms) => {
			desired = ms;
			pump();
		};
		video.onloadeddata = pump;
		video.muted = true;
		video.preload = "auto";
		video.src = source.playback.url;
		return () => {
			request.current = null;
			video.onloadeddata = video.onseeked = null;
			video.removeAttribute("src");
			video.load();
		};
	}, [source]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: retry repeats the current extraction.
	useEffect(() => {
		const img = preview.current;
		if (!img) return;
		request.current?.(time);
		const controller = new AbortController();
		const { signal } = controller;
		let url: string | undefined;
		setFrame(null);
		setError("");
		const timer = window.setTimeout(async () => {
			try {
				const file = await source.extract(time, signal);
				if (signal.aborted) return;
				url = URL.createObjectURL(file);
				img.src = url;
				await img.decode();
				if (!signal.aborted) setFrame({ ms: time, file });
			} catch (cause) {
				if (!signal.aborted)
					setError(cause instanceof Error ? cause.message : "无法读取画面");
			}
		}, 160);
		return () => {
			window.clearTimeout(timer);
			controller.abort();
			if (url) URL.revokeObjectURL(url);
		};
	}, [time, source, retry]);

	const ready = frame?.ms === time && !error;
	return (
		<dialog
			ref={dialog}
			className="anki-frame-picker"
			aria-label="换画面"
			onCancel={(event) => {
				event.preventDefault();
				onClose();
			}}
			onKeyDown={(event) => event.stopPropagation()}
		>
			<header>
				<strong>换画面</strong>
				<small>← → 微调 0.1 秒</small>
				<span>
					{frameTime(
						ready && frame ? (capturedFrameTime(frame.file) ?? time) : time,
						true,
					)}
				</span>
			</header>
			<div className="anki-frame-stage">
				<canvas ref={canvas} aria-label="拖动预览" />
				<img ref={preview} hidden={!ready} alt="待选画面" />
				{!ready && (
					<span role="status">
						{error || "正在截取预览…"}
						{error && (
							<button type="button" onClick={() => setRetry((n) => n + 1)}>
								重试
							</button>
						)}
					</span>
				)}
			</div>
			<div className="anki-frame-track">
				<input
					aria-label="截取时刻"
					aria-valuetext={frameTime(time, true)}
					type="range"
					min={start}
					max={end}
					step={1}
					value={time}
					onChange={(event) => seek(Number(event.target.value))}
					onKeyDown={(event) => {
						if (
							["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(
								event.key,
							)
						) {
							event.preventDefault();
							seek(
								time +
									(event.key === "ArrowLeft" || event.key === "ArrowDown"
										? -100
										: 100),
							);
						}
					}}
				/>
				<div className="anki-frame-range">
					<i
						style={{
							left: `${percent(source.start)}%`,
							width: `${Math.max(0, percent(source.end) - percent(source.start))}%`,
						}}
					/>
				</div>
			</div>
			<div className="anki-frame-scale">
				<button
					type="button"
					className="anki-link-btn"
					disabled={start === 0}
					onClick={() => seek(start - 1000, true)}
					aria-label="查看更早的画面"
				>
					‹ {frameTime(start, true)}
				</button>
				<span>字幕范围</span>
				<button
					type="button"
					className="anki-link-btn"
					disabled={end === limit}
					onClick={() => seek(end + 1000, true)}
					aria-label="查看更晚的画面"
				>
					{frameTime(end, true)} ›
				</button>
			</div>
			<footer>
				<button
					type="button"
					className="anki-link-btn"
					onClick={() => seek(source.midpoint, true)}
				>
					字幕中点
				</button>
				{source.playback && (
					<button
						type="button"
						className="anki-link-btn"
						onClick={() => seek(source.playback?.ms ?? time, true)}
					>
						播放器当前位置
					</button>
				)}
				<div className="anki-frame-actions">
					<button
						type="button"
						className="anki-btn-secondary"
						onClick={onClose}
					>
						取消
					</button>
					<button
						type="button"
						className="anki-btn-primary"
						disabled={!ready}
						onClick={() => {
							if (ready && frame) {
								source.apply(time, frame.file);
								onClose();
							}
						}}
					>
						用这张画面
					</button>
				</div>
			</footer>
		</dialog>
	);
}
