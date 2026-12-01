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
	await Promise.resolve();
	const p2 = queue.enqueue({ sync_offset_ms: 200 });
	const p3 = queue.enqueue({ sync_offset_ms: 300 });
	releaseFirst();
	assert.deepEqual(await Promise.all([p1, p2, p3]), [true, true, true]);
	await queue.flush();

	assert.deepEqual(requests, [
		{ expected: 10, offset: 100 },
		{ expected: 11, offset: 300 },
	]);
	assert.equal(queue.revision, 12);
});

test("BindingPreferencesQueue resyncs on 409 conflict and reports error", async () => {
	let capturedError: unknown = null;
	const conflicts: Array<VideoPlayerBinding | null> = [];
	const changedAudio: boolean[] = [];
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
		onConflict(binding, audioChanged) {
			conflicts.push(binding);
			changedAudio.push(audioChanged);
		},
		onError(error) {
			capturedError = error;
		},
	});

	assert.equal(await queue.enqueue({ sync_offset_ms: 100 }), false);
	assert.equal(queue.revision, 4);
	assert.equal(conflicts[0]?.sync_offset_ms, -200);
	assert.deepEqual(changedAudio, [true]);
	assert.ok(capturedError instanceof Error);
});

test("an acknowledged binding snapshot does not reset queued offset edits before changing audio", async () => {
	let releaseFirst = () => {};
	const first = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});
	let releaseSecond = () => {};
	const second = new Promise<void>((resolve) => {
		releaseSecond = resolve;
	});
	let markSecondStarted = () => {};
	const secondStarted = new Promise<void>((resolve) => {
		markSecondStarted = resolve;
	});
	const requests: Array<{
		revision: number;
		offset: number;
		audio: number | null | undefined;
	}> = [];
	const queue = new BindingPreferencesQueue({
		initialRevision: 0,
		initialValue: { sync_offset_ms: 0, preferred_audio_stream: 1 },
		async save(body) {
			requests.push({
				revision: body.expected_binding_revision,
				offset: body.sync_offset_ms,
				audio: body.preferred_audio_stream,
			});
			if (requests.length === 1) {
				await first;
			} else if (requests.length === 2) {
				markSecondStarted();
				await second;
			}
			return makeBinding(
				body.expected_binding_revision + 1,
				body.sync_offset_ms,
				body.preferred_audio_stream,
			);
		},
		async resync() {
			assert.fail("Unexpected conflict");
		},
	});
	void queue.enqueue({ sync_offset_ms: 100 });
	await Promise.resolve();
	void queue.enqueue({ sync_offset_ms: 200 });
	releaseFirst();
	await secondStarted;
	assert.equal(queue.acceptBinding(makeBinding(1, 100)), false);
	assert.equal(queue.acceptBinding(makeBinding(4, 300, 1)), false);
	const selected = queue.enqueue({ preferred_audio_stream: 2 });
	releaseSecond();
	assert.equal(await selected, true);
	assert.deepEqual(requests, [
		{ revision: 0, offset: 100, audio: 1 },
		{ revision: 1, offset: 200, audio: 1 },
		{ revision: 2, offset: 200, audio: 2 },
	]);
	assert.equal(queue.acceptBinding(makeBinding(4, 300, 2)), true);
	assert.equal(queue.acceptBinding(makeBinding(3, 200, 2)), false);
	assert.equal(queue.revision, 4);
});

test("disposing binding preferences finishes accepted writes without delivering receipts", async () => {
	let releaseFirst = () => {};
	const first = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});
	const writtenOffsets: number[] = [];
	const synced: VideoPlayerBinding[] = [];
	const queue = new BindingPreferencesQueue({
		initialRevision: 0,
		initialValue: { sync_offset_ms: 0, preferred_audio_stream: 1 },
		async save(body) {
			writtenOffsets.push(body.sync_offset_ms);
			if (writtenOffsets.length === 1) await first;
			return makeBinding(
				body.expected_binding_revision + 1,
				body.sync_offset_ms,
			);
		},
		async resync() {
			assert.fail("Unexpected conflict");
		},
		onSynced: (binding) => synced.push(binding),
	});
	void queue.enqueue({ sync_offset_ms: 100 });
	await Promise.resolve();
	const queued = queue.enqueue({ sync_offset_ms: 200 });
	const disposing = queue.dispose();
	assert.equal(await queue.enqueue({ sync_offset_ms: 300 }), false);
	releaseFirst();
	await disposing;

	assert.equal(await queued, false);
	assert.deepEqual(writtenOffsets, [100, 200]);
	assert.deepEqual(synced, []);
});
