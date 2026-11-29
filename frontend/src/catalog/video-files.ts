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
