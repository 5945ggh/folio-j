type KeyStroke = Pick<
	KeyboardEvent,
	"key" | "code" | "shiftKey" | "ctrlKey" | "metaKey" | "altKey" | "repeat"
>;

export function playbackShortcut(event: KeyStroke, focusedControl: boolean) {
	if (event.ctrlKey || event.metaKey || event.altKey) return null;
	if (event.key.startsWith("Arrow")) {
		if (focusedControl) return null;
		switch (event.key) {
			case "ArrowLeft":
				return event.shiftKey ? "previous" : "rewind";
			case "ArrowRight":
				return event.shiftKey ? "next" : "forward";
			case "ArrowUp":
				return event.shiftKey ? null : "louder";
			case "ArrowDown":
				return event.shiftKey ? null : "quieter";
		}
	}
	if (event.shiftKey) return null;
	if (event.code === "Space")
		return focusedControl ? null : event.repeat ? "ignore" : "play";
	const commands = {
		r: "replay",
		l: "loop",
		z: "primaryRuby",
		x: "listRuby",
		c: "primary",
		v: "secondary",
		f: "fullscreen",
		m: "mute",
	} as const;
	const key = event.key.toLowerCase();
	if (!Object.hasOwn(commands, key)) return null;
	return event.repeat ? "ignore" : commands[key as keyof typeof commands];
}
