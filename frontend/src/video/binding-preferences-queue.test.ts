import assert from "node:assert/strict";
import test from "node:test";
import type { VideoPlayerBinding } from "./api.ts";
import { BindingPreferencesQueue } from "./binding-preferences-queue.ts";

function makeBinding(
	revision: number,
	sync_offset_ms: number,
	preferred_audio_stream: number | null = 1,
): VideoPlayerBinding {
	return {
		media_path: "/tmp/video.mkv",
		media_fingerprint: "fp-1",
		binding_revision: revision,
		sync_offset_ms,
		preferred_audio_stream,
		probe: {
			status: "available",
			duration_ms: 10000,
			format_name: "matroska",
			streams: [],
		},
	};
}

test("BindingPreferencesQueue coalesces rapid +100ms clicks serially with CAS revision", async () => {
	const requests: Array<{ expected: number; offset: number }> = [];
	let releaseFirst = () => {};
	const firstGate = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});

	const queue = new BindingPreferencesQueue({
		initialRevision: 10,
		initialValue: { sync_offset_ms: 0, preferred_audio_stream: 1 },
		async save(body) {
			requests.push({
				expected: body.expected_binding_revision,
				offset: body.sync_offset_ms,
			});
			if (requests.length === 1) await firstGate;
			return makeBinding(
				body.expected_binding_revision + 1,
				body.sync_offset_ms,
			);
		},
		async resync() {
			return null;
		},
	});

	const p1 = queue.enqueue({ sync_offset_ms: 100 });
	const p2 = queue.enqueue({ sync_offset_ms: 200 });
	const p3 = queue.enqueue({ sync_offset_ms: 300 });
	releaseFirst();
	await Promise.all([p1, p2, p3]);
	await queue.flush();

	assert.deepEqual(requests, [
		{ expected: 10, offset: 100 },
		{ expected: 11, offset: 300 },
	]);
	assert.equal(queue.revision, 12);
});

test("BindingPreferencesQueue resyncs on 409 conflict and reports error", async () => {
	let capturedError: unknown = null;
	const synced: VideoPlayerBinding[] = [];
	const queue = new BindingPreferencesQueue({
		initialRevision: 1,
		initialValue: { sync_offset_ms: 0, preferred_audio_stream: null },
		async save() {
			const error = new Error("Conflict") as Error & { status: number };
			error.status = 409;
			throw error;
		},
		async resync() {
			return makeBinding(4, -200, 2);
		},
		onSynced(binding) {
			synced.push(binding);
		},
		onError(error) {
			capturedError = error;
		},
	});

	await queue.enqueue({ sync_offset_ms: 100 });
	assert.equal(queue.revision, 4);
	assert.equal(synced[0]?.sync_offset_ms, -200);
	assert.ok(capturedError instanceof Error);
});
