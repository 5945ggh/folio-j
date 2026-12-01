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
	onSynced?: (binding: VideoPlayerBinding, audioChanged: boolean) => void;
	onConflict?: (
		binding: VideoPlayerBinding | null,
		audioChanged: boolean,
	) => void;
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
	private closed = false;
	private flight: Promise<boolean> | null = null;
	private readonly saveFn: BindingPreferencesQueueOptions["save"];
	private readonly resyncFn: BindingPreferencesQueueOptions["resync"];
	private readonly onSynced: NonNullable<
		BindingPreferencesQueueOptions["onSynced"]
	>;
	private readonly onConflict: NonNullable<
		BindingPreferencesQueueOptions["onConflict"]
	>;
	private readonly onError: (error: unknown) => void;

	constructor(options: BindingPreferencesQueueOptions) {
		this.revision = options.initialRevision;
		this.latest = { ...options.initialValue };
		this.committed = { ...options.initialValue };
		this.saveFn = options.save;
		this.resyncFn = options.resync;
		this.onSynced = options.onSynced ?? (() => {});
		this.onConflict = options.onConflict ?? (() => {});
		this.onError = options.onError ?? (() => {});
	}

	/** Accept an external snapshot of this binding when there are no local edits. */
	acceptBinding(binding: VideoPlayerBinding): boolean {
		if (
			this.closed ||
			this.dirty ||
			this.flight ||
			binding.binding_revision <= this.revision
		) {
			return false;
		}
		this.acceptSaved(binding);
		this.latest = this.committed;
		return true;
	}

	enqueue(patch: Partial<BindingPreferencesSnapshot>): Promise<boolean> {
		if (this.closed) return Promise.resolve(false);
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
			return Promise.resolve(true);
		}
		this.dirty = true;
		return this.flush();
	}

	flush(): Promise<boolean> {
		if (this.flight) return this.flight;
		if (!this.dirty) return Promise.resolve(!this.closed);
		this.flight = Promise.resolve().then(() => this.drain());
		return this.flight;
	}

	/** Finish the accepted preference updates without notifying the old session. */
	async dispose(): Promise<void> {
		this.closed = true;
		await this.flush();
	}

	private async drain(): Promise<boolean> {
		try {
			while (this.dirty) {
				const snapshot = this.latest;
				this.dirty = false;
				try {
					const saved = await this.saveFn({
						expected_binding_revision: this.revision,
						sync_offset_ms: snapshot.sync_offset_ms,
						preferred_audio_stream: snapshot.preferred_audio_stream,
					});
					const audioChanged = this.acceptSaved(saved);
					if (!this.closed) this.onSynced(saved, audioChanged);
				} catch (error) {
					if (this.closed) {
						this.dirty = false;
					} else if (isConflictError(error)) {
						await this.resyncAfterConflict(error);
					} else {
						this.dirty = true;
						this.onError(error);
					}
					return false;
				}
			}
			return !this.closed;
		} finally {
			this.flight = null;
		}
	}

	private acceptSaved(binding: VideoPlayerBinding): boolean {
		const audioChanged =
			this.committed.preferred_audio_stream !== binding.preferred_audio_stream;
		this.revision = binding.binding_revision;
		this.committed = {
			sync_offset_ms: binding.sync_offset_ms,
			preferred_audio_stream: binding.preferred_audio_stream,
		};
		return audioChanged;
	}

	private async resyncAfterConflict(error: unknown): Promise<void> {
		try {
			const fresh = await this.resyncFn();
			this.dirty = false;
			if (this.closed) return;
			let audioChanged = false;
			if (fresh) {
				audioChanged = this.acceptSaved(fresh);
				this.latest = this.committed;
			} else {
				this.closed = true;
			}
			this.onConflict(fresh, audioChanged);
			this.onError(error);
		} catch (resyncError) {
			this.dirty = false;
			if (!this.closed) this.onError(resyncError);
		}
	}
}
