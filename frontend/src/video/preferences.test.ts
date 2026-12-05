import assert from "node:assert/strict";
import test from "node:test";
import {
	DEFAULT_VIDEO_LOCAL_PREFERENCES,
	MAX_SIDEBAR_WIDTH,
	MIN_SIDEBAR_WIDTH,
	readVideoLocalPreferences,
	VIDEO_LOCAL_PREFERENCES_KEY,
	writeVideoLocalPreferences,
} from "./preferences.ts";

test("preferences validate, clamp, and degrade safely when storage fails", () => {
	const backing = new Map<string, string>();
	const store = {
		getItem: (key: string) => backing.get(key) ?? null,
		setItem: (key: string, value: string) => {
			backing.set(key, value);
		},
	};

	assert.deepEqual(
		readVideoLocalPreferences(store),
		DEFAULT_VIDEO_LOCAL_PREFERENCES,
	);

	backing.set(
		VIDEO_LOCAL_PREFERENCES_KEY,
		JSON.stringify({
			subtitle_placement: "below",
			sidebar_width: 9999,
			focus_mode: true,
			volume: -3,
			muted: "yes",
			below_font: "serif",
		}),
	);
	assert.deepEqual(readVideoLocalPreferences(store), {
		subtitle_placement: "below",
		primary_ruby: false,
		list_ruby: false,
		sidebar_width: MAX_SIDEBAR_WIDTH,
		volume: 0,
		muted: false,
		below_font: "serif",
	});

	// Corrupted JSON falls back cleanly
	backing.set(VIDEO_LOCAL_PREFERENCES_KEY, "{broken");
	assert.deepEqual(
		readVideoLocalPreferences(store),
		DEFAULT_VIDEO_LOCAL_PREFERENCES,
	);

	assert.equal(
		writeVideoLocalPreferences(
			{
				subtitle_placement: "overlay",
				primary_ruby: true,
				list_ruby: false,
				sidebar_width: 100,
				volume: 0.75,
				muted: true,
				below_font: "sans",
			},
			store,
		),
		true,
	);
	assert.equal(
		readVideoLocalPreferences(store).sidebar_width,
		MIN_SIDEBAR_WIDTH,
	);

	assert.equal(readVideoLocalPreferences(store).primary_ruby, true);
	assert.equal(readVideoLocalPreferences(store).list_ruby, false);
	const failingStore = {
		getItem: () => {
			throw new Error("denied");
		},
		setItem: () => {
			throw new Error("quota");
		},
	};
	assert.deepEqual(
		readVideoLocalPreferences(failingStore),
		DEFAULT_VIDEO_LOCAL_PREFERENCES,
	);
	assert.equal(
		writeVideoLocalPreferences(DEFAULT_VIDEO_LOCAL_PREFERENCES, failingStore),
		false,
	);
});
