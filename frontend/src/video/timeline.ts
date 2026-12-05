import type {
	DictionaryTokenHint,
	MaterialReadingToken,
	TimedTextCue,
} from "./api.ts";

export const LOOP_PADDING_BEFORE_MS = 250;
export const LOOP_PADDING_AFTER_MS = 350;

export type LoopWindow = {
	cueId: string;
	startMs: number;
	endMs: number;
};

const maximumEndByTrack = new WeakMap<readonly TimedTextCue[], number[]>();

function maximumCueEnds(cues: readonly TimedTextCue[]): number[] {
	const cached = maximumEndByTrack.get(cues);
	if (cached) return cached;
	let maximumEnd = 0;
	const ends = cues.map((cue) => {
		maximumEnd = Math.max(maximumEnd, cue.end_ms);
		return maximumEnd;
	});
	maximumEndByTrack.set(cues, ends);
	return ends;
}

function lastCueStartingBefore(
	cues: readonly TimedTextCue[],
	timeMs: number,
	includeEqual: boolean,
): number {
	let low = 0;
	let high = cues.length - 1;
	let candidate = -1;
	while (low <= high) {
		const mid = (low + high) >> 1;
		const cue = cues[mid];
		if (!cue) break;
		if (cue.start_ms < timeMs || (includeEqual && cue.start_ms === timeMs)) {
			candidate = mid;
			low = mid + 1;
		} else {
			high = mid - 1;
		}
	}
	return candidate;
}

/**
 * Find the latest-starting primary cue covering `mediaTimeMs - syncOffsetMs`.
 * Track arrays are immutable and sorted by start time.
 */
export function findActiveCueIndex(
	cues: readonly TimedTextCue[],
	subtitleTimeMs: number,
): number | null {
	const candidate = lastCueStartingBefore(cues, subtitleTimeMs, true);
	if (candidate < 0) return null;
	const exact = cues[candidate];
	if (exact && subtitleTimeMs < exact.end_ms) {
		return candidate;
	}
	const ends = maximumCueEnds(cues);
	for (let i = candidate - 1; i >= 0; i--) {
		const maximumEnd = ends[i];
		if (maximumEnd === undefined || maximumEnd <= subtitleTimeMs) break;
		const cue = cues[i];
		if (cue && subtitleTimeMs < cue.end_ms) return i;
	}
	return null;
}

/** Return all cues active at `subtitleTimeMs` in original order. */
export function findActiveCues(
	cues: readonly TimedTextCue[],
	subtitleTimeMs: number,
): TimedTextCue[] {
	const upper = lastCueStartingBefore(cues, subtitleTimeMs, true);
	return cuesEndingAfter(cues, upper, subtitleTimeMs);
}

export function followCueIndex(
	cues: readonly TimedTextCue[],
	subtitleTimeMs: number,
	active: number | null,
): number | null {
	if (active !== null || cues.length === 0) return active;
	let previous = lastCueStartingBefore(cues, subtitleTimeMs, true);
	if (previous < 0) return 0;
	const lastEnd = maximumCueEnds(cues)[previous];
	if (lastEnd === undefined) return null;
	const next = cues[previous + 1];
	if (next && subtitleTimeMs - lastEnd >= next.start_ms - subtitleTimeMs)
		return previous + 1;
	while (previous > 0 && cues[previous]?.end_ms !== lastEnd) previous--;
	return previous;
}

export function nextCueBoundaryMs(
	cues: readonly TimedTextCue[],
	timeMs: number,
	includeFollowAnchor = false,
): number {
	const last = lastCueStartingBefore(cues, timeMs, true);
	let next = cues[last + 1]?.start_ms ?? Infinity;
	const lastEnd = maximumCueEnds(cues)[last];
	if (lastEnd !== undefined && lastEnd <= timeMs) {
		const midpoint = Math.ceil((lastEnd + next) / 2);
		return includeFollowAnchor && timeMs < midpoint ? midpoint : next;
	}
	for (const cue of cuesEndingAfter(cues, last, timeMs))
		next = Math.min(next, cue.end_ms);
	return next;
}

/** Map all secondary cues overlapping a primary cue's [start_ms, end_ms) interval. */
export function findOverlappingSecondaryCues(
	secondaryCues: readonly TimedTextCue[],
	primaryCue: TimedTextCue,
): TimedTextCue[] {
	if (primaryCue.end_ms <= primaryCue.start_ms) {
		return findActiveCues(secondaryCues, primaryCue.start_ms);
	}
	const upper = lastCueStartingBefore(secondaryCues, primaryCue.end_ms, false);
	return cuesEndingAfter(secondaryCues, upper, primaryCue.start_ms);
}

function cuesEndingAfter(
	cues: readonly TimedTextCue[],
	upper: number,
	timeMs: number,
): TimedTextCue[] {
	if (upper < 0) return [];
	const ends = maximumCueEnds(cues);
	const matches: TimedTextCue[] = [];
	for (let i = upper; i >= 0; i--) {
		const maximumEnd = ends[i];
		if (maximumEnd === undefined || maximumEnd <= timeMs) break;
		const cue = cues[i];
		if (cue && cue.end_ms > timeMs) matches.push(cue);
	}
	return matches.reverse();
}

export function cueSeekMediaTimeMs(
	cue: Pick<TimedTextCue, "start_ms">,
	syncOffsetMs: number,
	mediaDurationMs?: number | null,
): number {
	const raw = cue.start_ms + syncOffsetMs;
	const max =
		mediaDurationMs !== null &&
		mediaDurationMs !== undefined &&
		Number.isFinite(mediaDurationMs) &&
		mediaDurationMs > 0
			? mediaDurationMs
			: Number.POSITIVE_INFINITY;
	return Math.max(0, Math.min(max, raw));
}

export function cuePreviewWindow(
	cue: TimedTextCue,
	offsetMs: number,
	durationMs: number,
) {
	const startMs = Math.max(0, cue.start_ms + offsetMs);
	const endMs = Math.min(durationMs, cue.end_ms + offsetMs);
	return endMs > startMs ? { startMs, endMs } : null;
}

export function computeLoopWindow(
	cue: TimedTextCue,
	syncOffsetMs: number,
	mediaDurationMs?: number | null,
): LoopWindow | null {
	const max =
		mediaDurationMs !== null &&
		mediaDurationMs !== undefined &&
		Number.isFinite(mediaDurationMs) &&
		mediaDurationMs > 0
			? mediaDurationMs
			: Number.POSITIVE_INFINITY;
	const startMs = Math.max(
		0,
		Math.min(max, cue.start_ms + syncOffsetMs - LOOP_PADDING_BEFORE_MS),
	);
	const endMs = Math.min(
		max,
		cue.end_ms + syncOffsetMs + LOOP_PADDING_AFTER_MS,
	);
	if (endMs <= startMs) return null;
	return {
		cueId: cue.cue_id,
		startMs,
		endMs,
	};
}

export function shouldWrapLoop(
	window: LoopWindow,
	mediaTimeMs: number,
): boolean {
	return mediaTimeMs >= window.endMs;
}

export function shouldClearLoopOnSeek(
	window: LoopWindow,
	targetMediaTimeMs: number,
	toleranceMs = 500,
): boolean {
	return (
		targetMediaTimeMs < window.startMs - toleranceMs ||
		targetMediaTimeMs > window.endMs + toleranceMs
	);
}

/**
 * Determine the target cue index for previous-cue navigation.
 * When `loopCueIndex` is active, stepping moves relative to the locked loop target
 * rather than an `activeCueIndex` that might have drifted into post-padding.
 */
export function previousCueIndex(
	cues: readonly TimedTextCue[],
	subtitleTimeMs: number,
	activeIndex: number | null,
	loopCueIndex: number | null,
): number | null {
	if (cues.length === 0) return null;
	if (loopCueIndex !== null) {
		return Math.max(0, loopCueIndex - 1);
	}
	if (activeIndex !== null) {
		return Math.max(0, activeIndex - 1);
	}
	for (let i = cues.length - 1; i >= 0; i--) {
		const cue = cues[i];
		if (cue && cue.start_ms < subtitleTimeMs) {
			return i;
		}
	}
	return 0;
}

/** Determine the target cue index for next-cue navigation. */
export function nextCueIndex(
	cues: readonly TimedTextCue[],
	subtitleTimeMs: number,
	activeIndex: number | null,
	loopCueIndex: number | null,
): number | null {
	if (cues.length === 0) return null;
	if (loopCueIndex !== null) {
		return Math.min(cues.length - 1, loopCueIndex + 1);
	}
	if (activeIndex !== null) {
		return Math.min(cues.length - 1, activeIndex + 1);
	}
	for (let i = 0; i < cues.length; i++) {
		const cue = cues[i];
		if (cue && cue.start_ms > subtitleTimeMs) {
			return i;
		}
	}
	return cues.length - 1;
}

/** Find the cue index to lock when toggling single-cue loop on. */
export function resolveLoopTargetIndex(
	cues: readonly TimedTextCue[],
	subtitleTimeMs: number,
	activeIndex: number | null,
	interactionCueId: string | null,
): number | null {
	if (cues.length === 0) return null;
	if (activeIndex !== null) return activeIndex;
	if (interactionCueId) {
		const idx = cues.findIndex((c) => c.cue_id === interactionCueId);
		if (idx >= 0) return idx;
	}
	for (let i = cues.length - 1; i >= 0; i--) {
		const cue = cues[i];
		if (cue && cue.start_ms <= subtitleTimeMs) return i;
	}
	return 0;
}

/**
 * Gentle auto-follow predicate: only scroll when the active row leaves the
 * middle comfort zone of the sidebar viewport (20%..80% of viewport height).
 */
export function needsGentleFollowScroll(
	viewportTop: number,
	viewportHeight: number,
	itemTop: number,
	itemHeight: number,
): boolean {
	if (viewportHeight <= 0) return false;
	const comfortTop = viewportTop + viewportHeight * 0.2;
	const comfortBottom = viewportTop + viewportHeight * 0.8;
	return itemTop < comfortTop || itemTop + itemHeight > comfortBottom;
}

/**
 * Slice and rebase cue-level Sudachi reading tokens so their codepoint offsets
 * match a DOM passage slice inside the cue text (e.g., when a multi-line cue
 * splits on line breaks inside `dictionaryPassage`).
 */
export function tokenHintsForCuePassage(
	tokens: readonly MaterialReadingToken[] | undefined,
	cueText: string,
	passageText: string,
	passageOffset: number,
	verifiedStart?: number,
): DictionaryTokenHint[] | undefined {
	if (!tokens || tokens.length === 0) return undefined;
	const normalizedCue = cueText.normalize("NFC");
	if (normalizedCue === passageText) {
		return tokens.map((token) => ({
			start: token.start,
			end: token.end,
			surface: token.surface,
			reading: token.reading,
			dictionary_form: token.dictionary_form,
			normalized_form: token.normalized_form,
			pos: token.pos,
			is_oov: token.is_oov,
		}));
	}
	const cueChars = Array.from(normalizedCue);
	const passageChars = Array.from(passageText);
	if (passageChars.length === 0 || passageChars.length > cueChars.length) {
		return undefined;
	}
	const targetChar = passageChars[passageOffset];
	let sliceStart = -1;
	// Find occurrence where passageText matches cueChars and covers a plausible position.
	for (
		let i = verifiedStart ?? 0;
		i <= (verifiedStart ?? cueChars.length - passageChars.length);
		i++
	) {
		if (cueChars[i] !== passageChars[0]) continue;
		if (
			targetChar !== undefined &&
			cueChars[i + passageOffset] !== targetChar
		) {
			continue;
		}
		let match = true;
		for (let j = 1; j < passageChars.length; j++) {
			if (cueChars[i + j] !== passageChars[j]) {
				match = false;
				break;
			}
		}
		if (match) {
			sliceStart = i;
			break;
		}
	}
	if (sliceStart < 0) return undefined;
	const sliceEnd = sliceStart + passageChars.length;
	const hints: DictionaryTokenHint[] = [];
	for (const token of tokens) {
		if (token.start >= sliceStart && token.end <= sliceEnd) {
			hints.push({
				start: token.start - sliceStart,
				end: token.end - sliceStart,
				surface: token.surface,
				reading: token.reading,
				dictionary_form: token.dictionary_form,
				normalized_form: token.normalized_form,
				pos: token.pos,
				is_oov: token.is_oov,
			});
		}
	}
	return hints.length > 0 ? hints : undefined;
}
