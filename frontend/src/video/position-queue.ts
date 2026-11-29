import type {
	VideoDisplayPreferences,
	VideoPlaybackPosition,
	VideoPlaybackPositionUpdate,
} from "./api.ts";

export type VideoPositionSnapshot = {
	position_ms: number;
	playback_rate: number;
	display_prefs: VideoDisplayPreferences;
};

export type VideoPositionQueueStatus = "idle" | "saving" | "saved" | "error";

export type VideoPositionQueueOptions = {
	versionId: string;
	initialRevision: number;
	initialValue: VideoPositionSnapshot;
	debounceMs?: number;
	save: (body: VideoPlaybackPositionUpdate) => Promise<VideoPlaybackPosition>;
	resync: () => Promise<{
		versionId: string;
		position: VideoPlaybackPosition;
	}>;
	onStatus?: (status: VideoPositionQueueStatus, error?: unknown) => void;
	onSynced?: (saved: VideoPlaybackPosition) => void;
};

function sameDisplayPrefs(
	a: VideoDisplayPreferences,
	b: VideoDisplayPreferences,
): boolean {
	return (
		a.show_primary === b.show_primary &&
		a.show_secondary === b.show_secondary &&
		a.show_sidebar === b.show_sidebar &&
		a.pause_on_lookup === b.pause_on_lookup &&
		a.subtitle_scale === b.subtitle_scale
	);
}

function sameSnapshot(
	a: VideoPositionSnapshot,
	b: VideoPositionSnapshot,
): boolean {
	return (
		a.position_ms === b.position_ms &&
		a.playback_rate === b.playback_rate &&
		sameDisplayPrefs(a.display_prefs, b.display_prefs)
	);
}

function isConflictError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"status" in error &&
		(error as { status?: unknown }).status === 409
	);
}

/**
 * Serial CAS queue for video playback position and synced display preferences.
 * Coalesces rapid time updates, flushes immediately on pause/leave, resyncs on 409,
 * and surfaces errors without swallowing them.
 */
export class VideoPositionQueue {
	revision: number;
	private versionId: string;
	private latestValue: VideoPositionSnapshot;
	private committedValue: VideoPositionSnapshot;
	private dirty = false;
	private stopped = false;
	private flight: Promise<void> | null = null;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private readonly debounceMs: number;
	private readonly saveFn: VideoPositionQueueOptions["save"];
	private readonly resyncFn: VideoPositionQueueOptions["resync"];
	private readonly onStatus: (
		status: VideoPositionQueueStatus,
		error?: unknown,
	) => void;
	private readonly onSynced: (saved: VideoPlaybackPosition) => void;

	constructor(options: VideoPositionQueueOptions) {
		this.versionId = options.versionId;
		this.revision = options.initialRevision;
		this.latestValue = {
			...options.initialValue,
			display_prefs: { ...options.initialValue.display_prefs },
		};
		this.committedValue = {
			...options.initialValue,
			display_prefs: { ...options.initialValue.display_prefs },
		};
		this.debounceMs = options.debounceMs ?? 800;
		this.saveFn = options.save;
		this.resyncFn = options.resync;
		this.onStatus = options.onStatus ?? (() => {});
		this.onSynced = options.onSynced ?? (() => {});
	}

	/** Queue a partial update. Use `immediate = true` for prefs/rate/seek/pause. */
	schedule(patch: Partial<VideoPositionSnapshot>, immediate = false): void {
		if (this.stopped) return;
		const next: VideoPositionSnapshot = {
			position_ms:
				patch.position_ms !== undefined
					? Math.max(0, Math.round(patch.position_ms))
					: this.latestValue.position_ms,
			playback_rate: patch.playback_rate ?? this.latestValue.playback_rate,
			display_prefs: patch.display_prefs
				? { ...patch.display_prefs }
				: { ...this.latestValue.display_prefs },
		};
		this.latestValue = next;
		if (
			!this.dirty &&
			sameSnapshot(next, this.committedValue) &&
			!this.flight
		) {
			return;
		}
		this.dirty = true;
		if (immediate) {
			this.clearTimer();
			void this.flush();
			return;
		}
		if (this.timer === null) {
			this.timer = setTimeout(() => {
				this.timer = null;
				void this.flush();
			}, this.debounceMs);
		}
	}

	flush(): Promise<void> {
		this.clearTimer();
		if (this.flight) return this.flight;
		if (this.stopped || !this.dirty) return Promise.resolve();
		this.flight = this.drain();
		return this.flight;
	}

	stop(): void {
		this.stopped = true;
		this.clearTimer();
		this.dirty = false;
	}

	private clearTimer(): void {
		if (this.timer !== null) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}

	private async drain(): Promise<void> {
		try {
			while (this.dirty && !this.stopped) {
				const snapshot: VideoPositionSnapshot = {
					...this.latestValue,
					display_prefs: { ...this.latestValue.display_prefs },
				};
				this.dirty = false;
				this.onStatus("saving");
				try {
					const saved = await this.saveFn({
						version_id: this.versionId,
						expected_revision: this.revision,
						position_ms: snapshot.position_ms,
						playback_rate: snapshot.playback_rate,
						display_prefs: snapshot.display_prefs,
					});
					this.revision = saved.revision;
					this.committedValue = {
						position_ms: saved.position_ms,
						playback_rate: saved.playback_rate,
						display_prefs: { ...saved.display_prefs },
					};
					this.onSynced(saved);
				} catch (error) {
					if (isConflictError(error)) {
						try {
							const fresh = await this.resyncFn();
							if (fresh.versionId !== this.versionId) {
								this.stopped = true;
								this.dirty = false;
								this.onStatus(
									"error",
									new Error("字幕版本已变化，请重新打开视频。"),
								);
								return;
							}
							this.revision = fresh.position.revision;
							this.committedValue = {
								position_ms: fresh.position.position_ms,
								playback_rate: fresh.position.playback_rate,
								display_prefs: { ...fresh.position.display_prefs },
							};
							this.onSynced(fresh.position);
							this.onStatus("error", error);
							return;
						} catch (resyncError) {
							this.onStatus("error", resyncError);
							return;
						}
					}
					// Keep latest dirty state so user can retry on next action, but stop automatic drain loop.
					this.dirty = true;
					this.onStatus("error", error);
					return;
				}
			}
			if (!this.stopped) this.onStatus("saved");
		} finally {
			this.flight = null;
		}
	}
}
