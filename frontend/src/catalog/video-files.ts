import type { Book } from "./api";

export const subtitleExtensions = ["ass", "srt"];
export const videoExtensions = ["mp4", "mkv", "webm"];

export function filenameStem(name: string) {
	return name.replace(/\.[^.]+$/, "");
}

export function videoTime(ms: number) {
	const seconds = Math.floor(ms / 1000);
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	return `${hours ? `${hours}:${String(minutes).padStart(2, "0")}` : minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

export function videoCardMetadata(video: Book["video"]): string | null {
	if (video?.position_ms && video.position_ms > 0)
		return `上次观看至 ${videoTime(video.position_ms)}`;
	if (video?.subtitle_tracks === 2) return "双语字幕";
	if (video?.subtitle_tracks === 1) return "单语字幕";
	return null;
}
