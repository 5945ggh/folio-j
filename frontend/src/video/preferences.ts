export type SubtitlePlacement = "overlay" | "below";
export type BelowSubtitleFont = "sans" | "serif";

export type VideoLocalPreferences = {
	subtitle_placement: SubtitlePlacement;
	sidebar_width: number;
	primary_ruby: boolean;
	list_ruby: boolean;
	volume: number;
	muted: boolean;
	below_font: BelowSubtitleFont;
};

export const VIDEO_LOCAL_PREFERENCES_KEY = "folio-video-ui-v1";
export const MIN_SIDEBAR_WIDTH = 280;
export const MAX_SIDEBAR_WIDTH = 520;
export const DEFAULT_SIDEBAR_WIDTH = 360;

export const DEFAULT_VIDEO_LOCAL_PREFERENCES: VideoLocalPreferences = {
	subtitle_placement: "overlay",
	primary_ruby: false,
	list_ruby: false,
	sidebar_width: DEFAULT_SIDEBAR_WIDTH,
	volume: 1,
	muted: false,
	below_font: "sans",
};

type PreferenceStorage = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): PreferenceStorage | undefined {
	try {
		return globalThis.localStorage;
	} catch {
		return undefined;
	}
}

export function clampSidebarWidth(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return DEFAULT_SIDEBAR_WIDTH;
	}
	return Math.round(
		Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, value)),
	);
}

export function clampVolume(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return 1;
	}
	return Math.max(0, Math.min(1, value));
}

export function normalizeVideoLocalPreferences(
	value: unknown,
): VideoLocalPreferences {
	const input =
		value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	return {
		subtitle_placement:
			input.subtitle_placement === "below" ? "below" : "overlay",
		primary_ruby: input.primary_ruby === true,
		list_ruby: input.list_ruby === true,
		sidebar_width: clampSidebarWidth(input.sidebar_width),
		volume: clampVolume(input.volume),
		muted: input.muted === true,
		below_font: input.below_font === "serif" ? "serif" : "sans",
	};
}

export function readVideoLocalPreferences(
	store = browserStorage(),
): VideoLocalPreferences {
	try {
		const raw = store?.getItem(VIDEO_LOCAL_PREFERENCES_KEY);
		if (!raw) return { ...DEFAULT_VIDEO_LOCAL_PREFERENCES };
		return normalizeVideoLocalPreferences(JSON.parse(raw));
	} catch {
		return { ...DEFAULT_VIDEO_LOCAL_PREFERENCES };
	}
}

export function writeVideoLocalPreferences(
	prefs: VideoLocalPreferences,
	store = browserStorage(),
): boolean {
	try {
		if (!store) return false;
		store.setItem(
			VIDEO_LOCAL_PREFERENCES_KEY,
			JSON.stringify(normalizeVideoLocalPreferences(prefs)),
		);
		return true;
	} catch {
		return false;
	}
}
