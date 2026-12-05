import assert from "node:assert/strict";
import test from "node:test";
import { playbackShortcut } from "./shortcuts.ts";

const stroke = {
	code: "",
	shiftKey: false,
	metaKey: false,
	ctrlKey: false,
	altKey: false,
	repeat: false,
};

test("timeline and volume arrows repeat, but leave native controls and modifiers alone", () => {
	for (const [key, normal, shifted] of [
		["ArrowLeft", "rewind", "previous"],
		["ArrowRight", "forward", "next"],
		["ArrowUp", "louder", null],
		["ArrowDown", "quieter", null],
	] as const) {
		const event = { ...stroke, key, repeat: true };
		assert.equal(playbackShortcut(event, false), normal);
		assert.equal(
			playbackShortcut({ ...event, shiftKey: true }, false),
			shifted,
		);
		assert.equal(playbackShortcut(event, true), null);
		for (const modifier of ["ctrlKey", "metaKey", "altKey"])
			assert.equal(
				playbackShortcut({ ...event, [modifier]: true }, false),
				null,
			);
	}
});

test("toggle shortcuts fire only on the initial keydown", () => {
	for (const [key, command] of Object.entries({
		" ": "play",
		L: "loop",
		Z: "primaryRuby",
		X: "listRuby",
		C: "primary",
		V: "secondary",
		F: "fullscreen",
		M: "mute",
	})) {
		const event = { ...stroke, key, code: key === " " ? "Space" : `Key${key}` };
		assert.equal(playbackShortcut(event, false), command);
		assert.equal(playbackShortcut({ ...event, repeat: true }, false), "ignore");
	}
});
