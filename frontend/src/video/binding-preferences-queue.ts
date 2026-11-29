import type {
	VideoBindingPreferencesUpdate,
	VideoPlayerBinding,
} from "./api.ts";

export type BindingPreferencesSnapshot = {
	sync_offset_ms: number;
	preferred_audio_stream: number | null;
};

export type BindingPreferencesQueueOptions = {
	initialRevision: number;
	initialValue: BindingPreferencesSnapshot;
	save: (body: VideoBindingPreferencesUpdate) => Promise<VideoPlayerBinding>;
	resync: () => Promise<VideoPlayerBinding | null>;
	onSynced?: (binding: VideoPlayerBinding) => void;
	onError?: (error: unknown) => void;
};

function isConflictError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"status" in error &&
		(error as { status?: unknown }).status === 409
	);
}

/**
 * Serial CAS queue for `sync_offset_ms` and `preferred_audio_stream`.
 * Coalesces rapid +100ms clicks while in flight and submits strictly ordered CAS updates.
 */
export class BindingPreferencesQueue {
	revision: number;
	private latest: BindingPreferencesSnapshot;
	private committed: BindingPreferencesSnapshot;
	private dirty = false;
	private stopped = false;
	private flight: Promise<void> | null = null;
	private readonly saveFn: BindingPreferencesQueueOptions["save"];
	private readonly resyncFn: BindingPreferencesQueueOptions["resync"];
	private readonly onSynced: (binding: VideoPlayerBinding) => void;
	private readonly onError: (error: unknown) => void;

	constructor(options: BindingPreferencesQueueOptions) {
		this.revision = options.initialRevision;
		this.latest = { ...options.initialValue };
		this.committed = { ...options.initialValue };
		this.saveFn = options.save;
		this.resyncFn = options.resync;
		this.onSynced = options.onSynced ?? (() => {});
		this.onError = options.onError ?? (() => {});
	}

	reset(revision: number, value: BindingPreferencesSnapshot): void {
		this.revision = revision;
		this.latest = { ...value };
		this.committed = { ...value };
		this.dirty = false;
	}

	enqueue(patch: Partial<BindingPreferencesSnapshot>): Promise<void> {
		if (this.stopped) return Promise.resolve();
		const next: BindingPreferencesSnapshot = {
			sync_offset_ms:
				patch.sync_offset_ms !== undefined
					? Math.max(
							-600_000,
							Math.min(600_000, Math.round(patch.sync_offset_ms)),
						)
					: this.latest.sync_offset_ms,
			preferred_audio_stream:
				patch.preferred_audio_stream !== undefined
					? patch.preferred_audio_stream
					: this.latest.preferred_audio_stream,
		};
		this.latest = next;
		if (
			!this.dirty &&
			!this.flight &&
			next.sync_offset_ms === this.committed.sync_offset_ms &&
			next.preferred_audio_stream === this.committed.preferred_audio_stream
		) {
			return Promise.resolve();
		}
		this.dirty = true;
		return this.flush();
	}

	flush(): Promise<void> {
		if (this.flight) return this.flight;
		if (this.stopped || !this.dirty) return Promise.resolve();
		this.flight = this.drain();
		return this.flight;
	}

	stop(): void {
		this.stopped = true;
		this.dirty = false;
	}

	private async drain(): Promise<void> {
		try {
			while (this.dirty && !this.stopped) {
				const snapshot = { ...this.latest };
				this.dirty = false;
				try {
					const saved = await this.saveFn({
						expected_binding_revision: this.revision,
						sync_offset_ms: snapshot.sync_offset_ms,
						preferred_audio_stream: snapshot.preferred_audio_stream,
					});
					this.revision = saved.binding_revision;
					this.committed = {
						sync_offset_ms: saved.sync_offset_ms,
						preferred_audio_stream: saved.preferred_audio_stream,
					};
					this.onSynced(saved);
				} catch (error) {
					if (isConflictError(error)) {
						try {
							const fresh = await this.resyncFn();
							if (fresh) {
								this.revision = fresh.binding_revision;
								this.committed = {
									sync_offset_ms: fresh.sync_offset_ms,
									preferred_audio_stream: fresh.preferred_audio_stream,
								};
								this.onSynced(fresh);
							}
							this.onError(error);
							return;
						} catch (resyncError) {
							this.onError(resyncError);
							return;
						}
					}
					this.dirty = true;
					this.onError(error);
					return;
				}
			}
		} finally {
			this.flight = null;
		}
	}
}
