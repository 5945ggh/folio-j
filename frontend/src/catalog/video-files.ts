export const subtitleExtensions = ["ass", "srt"];
export const videoExtensions = ["mp4", "mkv", "webm"];

export function filenameFromPath(path: string) {
	return path.split(/[\\/]/).at(-1) ?? "";
}

export function filenameStem(name: string) {
	return name.replace(/\.[^.]+$/, "");
}

export function directoryFromPath(path: string) {
	// Keep the separator so a file at a drive root still has an absolute directory.
	return path.slice(
		0,
		Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1,
	);
}

export function videoTime(ms: number) {
	const seconds = Math.floor(ms / 1000);
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	return `${hours ? `${hours}:${String(minutes).padStart(2, "0")}` : minutes}:${String(seconds % 60).padStart(2, "0")}`;
}
