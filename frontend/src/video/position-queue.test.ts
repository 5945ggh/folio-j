import assert from "node:assert/strict";
import test from "node:test";
import type { VideoDisplayPreferences, VideoPlaybackPosition } from "./api.ts";
import { VideoPositionQueue } from "./position-queue.ts";

const basePrefs: VideoDisplayPreferences = {
	show_primary: true,
	show_secondary: true,
	show_sidebar: true,
	pause_on_lookup: true,
	subtitle_scale: 1,
};

test("VideoPositionQueue serializes CAS writes, coalesces pending patches, and flushes immediately", async () => {
	const sent: Array<{
		expected_revision: number;
		position_ms: number;
		playback_rate: number;
	}> = [];
	let releaseFirst = () => {};
	const firstGate = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});

	const queue = new VideoPositionQueue({
		versionId: "v1",
		initialRevision: 1,
		initialValue: {
			position_ms: 0,
			playback_rate: 1,
			display_prefs: basePrefs,
		},
		debounceMs: 5000,
		async save(body) {
			sent.push({
				expected_revision: body.expected_revision,
				position_ms: body.position_ms,
				playback_rate: body.playback_rate,
			});
			if (sent.length === 1) await firstGate;
			return {
				position_ms: body.position_ms,
				playback_rate: body.playback_rate,
				display_prefs: body.display_prefs,
				revision: body.expected_revision + 1,
				updated_at: "2026-11-29T00:00:00Z",
			};
		},
		async resync() {
			throw new Error("Should not resync");
		},
	});

	queue.schedule({ position_ms: 1000 }, true);
	await new Promise((resolve) => setTimeout(resolve, 0));
	// While first write is in flight, multiple rapid updates coalesce
	queue.schedule({ position_ms: 2000 }, false);
	queue.schedule({ position_ms: 3500, playback_rate: 1.25 }, false);

	releaseFirst();
	await queue.flush();

	assert.deepEqual(sent, [
		{ expected_revision: 1, position_ms: 1000, playback_rate: 1 },
		{ expected_revision: 2, position_ms: 3500, playback_rate: 1.25 },
	]);
	assert.equal(queue.revision, 3);
	queue.stop();
});

test("VideoPositionQueue resyncs revision on 409 conflict and surfaces error without swallowing", async () => {
	const statuses: Array<{ status: string; hasError: boolean }> = [];
	const synced: VideoPlaybackPosition[] = [];
	const queue = new VideoPositionQueue({
		versionId: "v1",
		initialRevision: 1,
		initialValue: {
			position_ms: 0,
			playback_rate: 1,
			display_prefs: basePrefs,
		},
		async save() {
			const error = new Error("Conflict") as Error & { status: number };
			error.status = 409;
			throw error;
		},
		async resync() {
			return {
				versionId: "v1",
				position: {
					position_ms: 9000,
					playback_rate: 1.5,
					display_prefs: basePrefs,
					revision: 5,
					updated_at: "2026-11-29T00:00:00Z",
				},
			};
		},
		onStatus(status, error) {
			statuses.push({ status, hasError: Boolean(error) });
		},
		onSynced(pos) {
			synced.push(pos);
		},
	});

	queue.schedule({ position_ms: 1200 }, true);
	await queue.flush();

	assert.equal(queue.revision, 5);
	assert.equal(synced.length, 1);
	assert.equal(synced[0]?.position_ms, 9000);
	assert.deepEqual(statuses.at(-1), { status: "error", hasError: true });
	queue.stop();
});
