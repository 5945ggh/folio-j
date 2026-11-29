function lastSeparator(path: string) {
	const slash = path.lastIndexOf("/");
	if (/^[a-z]:[\\/]|^\\\\/i.test(path)) {
		return Math.max(slash, path.lastIndexOf("\\"));
	}
	return slash;
}

export function filenameFromPath(path: string) {
	return path.slice(lastSeparator(path) + 1);
}

export function directoryFromPath(path: string) {
	const separator = lastSeparator(path);
	const root = separator === 0 || (separator === 2 && path[1] === ":");
	return separator < 0 ? "" : path.slice(0, separator + Number(root));
}
