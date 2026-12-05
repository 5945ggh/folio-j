import assert from "node:assert/strict";
import test from "node:test";
import createClient from "openapi-fetch";
import type { paths } from "../api/schema";
import type { VideoPlayerBinding } from "../video/api.ts";
import { BindingPreferencesQueue } from "../video/binding-preferences-queue.ts";
import type { AnkiFieldDefinition } from "./api.ts";
import {
	automaticMediaTargets,
	createInitialDraft,
	fieldValueKey,
	mappedMediaBytes,
} from "./draft.ts";
import {
	bindingSignature,
	checkedBinding,
	defaultTiming,
	discardProtection,
	MediaFieldJobs,
	matchesPlaybackStream,
	mediaWindow,
	readSliceReceipt,
	resolveReadyStreamBinding,
	SliceError,
	type SliceRequest,
	type StoreMedia,
	sliceRequest,
	verifyVideoBinding,
} from "./video-media.ts";
import { extractVideoMedia } from "./video-media-api.ts";

const binding: VideoPlayerBinding = {
	binding_revision: 7,
	media_path: "video.mkv",
	media_fingerprint: "original",
	sync_offset_ms: -1000,
	preferred_audio_stream: 1,
	probe: { status: "available", duration_ms: 30_000 },
};
const ready = {
	status: "ready",
	binding_revision: 7,
	selected_audio_stream: 1,
};

test("pending preference writes settle before taking the binding snapshot; 409 cannot fall through to extraction", async () => {
	for (const conflict of [false, true]) {
		let latest = binding;
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const saved = {
			...binding,
			binding_revision: 8,
			preferred_audio_stream: 3,
			sync_offset_ms: 400,
		};
		const queue = new BindingPreferencesQueue({
			initialRevision: 7,
			initialValue: binding,
			async save() {
				await gate;
				if (conflict)
					throw Object.assign(new Error("conflict"), { status: 409 });
				return saved;
			},
			async resync() {
				return saved;
			},
			onSynced(value) {
				latest = value;
			},
		});
		void queue.enqueue({ sync_offset_ms: 400, preferred_audio_stream: 3 });
		let reads = 0;
		const verification = verifyVideoBinding(
			() => queue.flush(),
			() => {
				reads++;
				return checkedBinding(latest, ready);
			},
		);
		await Promise.resolve();
		assert.equal(reads, 0);
		release();
		const result = await verification;
		if (conflict) {
			assert.equal(reads, 0);
			assert.ok("issue" in result && /未保存/.test(result.issue));
		} else {
			assert.ok("binding" in result);
			assert.deepEqual(
				sliceRequest(
					"audio",
					{ startMs: 200, endMs: 1200 },
					result.binding,
					defaultTiming,
				).body,
				{ expected_binding_revision: 8, start_ms: 600, end_ms: 1600 },
			);
			const confirmed = checkedBinding(saved, {
				...ready,
				binding_revision: 8,
				selected_audio_stream: 3,
			});
			assert.equal(confirmed?.audioStreamIndex, 3);
			assert.equal(
				checkedBinding(saved, { ...ready, binding_revision: 8 })
					?.audioStreamIndex,
				undefined,
			);
			assert.equal(
				bindingSignature(result.binding),
				bindingSignature({ ...saved, binding_revision: 9 }),
			);
			for (const change of [
				{ media_fingerprint: "other" },
				{ sync_offset_ms: 300 },
				{ preferred_audio_stream: 2 },
			])
				assert.notEqual(
					bindingSignature(result.binding),
					bindingSignature({ ...saved, ...change }),
				);
		}
	}
});

test("range budgets apply after clipping; current playback frame is already in media coordinates", () => {
	const cue = { startMs: 100, endMs: 61_100 };
	assert.deepEqual(mediaWindow("video", cue, binding, defaultTiming), {
		start: 0,
		end: 30_000,
		timestamp: 29_600,
		issue: null,
	});
	const unknown = {
		...binding,
		probe: { ...binding.probe, duration_ms: null },
	};
	assert.match(
		mediaWindow("audio", cue, unknown, defaultTiming).issue ?? "",
		/60 秒/,
	);
	assert.match(
		mediaWindow("video", cue, unknown, defaultTiming).issue ?? "",
		/30 秒/,
	);
	assert.match(
		mediaWindow(
			"video",
			{ startMs: 31_100, endMs: 32_000 },
			binding,
			defaultTiming,
		).issue ?? "",
		/范围外/,
	);
	const timed = { before: 200, after: 300, frameMs: 8_999 };
	assert.deepEqual(
		sliceRequest("audio", { startMs: 4_000, endMs: 6_000 }, binding, timed)
			.body,
		{ expected_binding_revision: 7, start_ms: 2_800, end_ms: 5_300 },
	);
	assert.deepEqual(sliceRequest("image", cue, binding, timed).body, {
		expected_binding_revision: 7,
		timestamp_ms: 8_999,
	});
});

function mediaField(
	id: string,
	type: AnkiFieldDefinition["type"],
	target_field: string | null,
): AnkiFieldDefinition {
	return {
		id,
		type,
		target_field,
		label: id,
		required: false,
		presentation: "common",
		source: "manual",
		multiline: false,
	};
}
test("auto fields resolve by verified target and type, not field ID; only mapped raw bytes count", () => {
	const audio = mediaField("local-a", "audio", "SentenceAudio"),
		image = mediaField("local-i", "image", "Picture"),
		unmapped = mediaField("Video", "video", null),
		invalid = mediaField("Picture", "image", "Old");
	const fields = [audio, image, unmapped, invalid];
	const known = ["SentenceAudio", "Picture", "Video"];
	assert.deepEqual(automaticMediaTargets(fields, known, "builtin"), [
		audio,
		image,
	]);
	assert.deepEqual(
		automaticMediaTargets(
			[...fields, mediaField("shadow", "text", "Picture")],
			known,
			"builtin",
		),
		[audio],
	);
	assert.deepEqual(automaticMediaTargets(fields, null, "external"), []);
	const custom = mediaField("aux", "audio", "Media");
	assert.deepEqual(automaticMediaTargets([custom], ["Media"], "external"), [
		custom,
	]);
	assert.deepEqual(
		automaticMediaTargets([audio, custom], [...known, "Media"], "external"),
		[],
	);
	const draft = createInitialDraft();
	for (const [index, field] of fields.entries()) {
		const file = new File([new Uint8Array(10 + index)], field.id);
		draft.media[fieldValueKey(field)] = {
			file,
			name: file.name,
		};
	}
	assert.equal(mappedMediaBytes([audio, image, unmapped], draft), 21);
});

test("independent field tickets cannot replace manual edits, removed files, or a new configuration's attachments", () => {
	const jobs = new MediaFieldJobs(),
		draft = createInitialDraft();
	const audio = jobs.begin("audio", true),
		frame = jobs.begin("picture", true);
	assert.ok(audio && frame);
	assert.equal(jobs.busy(["video"]), false);
	assert.ok(jobs.busy(["audio", "picture"]));
	const file = new File(["audio"], "old.mp3");
	assert.ok(audio.finish());
	draft.media.audio = { file, name: file.name };
	assert.equal(discardProtection(draft, jobs.dirty, false), false);
	assert.equal(discardProtection(draft, jobs.dirty, true), true);
	assert.equal(
		discardProtection({ ...draft, text: { word: "edited" } }, false, false),
		true,
	);
	assert.equal(
		discardProtection(
			{ ...draft, sentenceFocus: { sentence: null } },
			false,
			false,
		),
		true,
	);
	jobs.manual("picture");
	assert.ok(frame.signal.aborted);
	assert.equal(frame.finish(), false);
	assert.equal(jobs.busy(["audio", "picture"]), false);
	const failed = jobs.begin("audio", false);
	assert.ok(failed?.finish(new SliceError("失败")));
	assert.equal(jobs.field("audio").status, "error");
	assert.equal(draft.media.audio.file, file);
	const late = jobs.begin("audio", false);
	jobs.changeConfiguration();
	const other = jobs.begin("other", true);
	jobs.changeConfiguration();
	assert.equal(other?.finish(), false);
	assert.equal(late?.finish(), false);
	assert.equal(jobs.begin("picture", true), null);
	const run = jobs.begin("audio", false);
	jobs.edit("audio", { ...defaultTiming, before: 300 });
	assert.ok(run?.signal.aborted);
	assert.ok(jobs.field("audio").changed);
	assert.ok(discardProtection(draft, jobs.dirty, false));
	const video = new MediaFieldJobs();
	video.begin("clip", false);
	assert.ok(video.dirty && video.busy(["clip"]));
});

const rangeRequest: SliceRequest = {
	kind: "audio",
	body: { expected_binding_revision: 7, start_ms: 100, end_ms: 500 },
};
const frameRequest: SliceRequest = {
	kind: "image",
	body: { expected_binding_revision: 7, timestamp_ms: 500 },
};

test("a ready frame survives an offset-only revision, never a different file or audio track", () => {
	const offset = { ...binding, sync_offset_ms: 300, binding_revision: 8 };
	assert.ok(matchesPlaybackStream(binding, 1, offset));
	for (const value of [
		null,
		{ ...offset, media_path: "other.mkv" },
		{ ...offset, media_fingerprint: "new" },
		{ ...offset, preferred_audio_stream: 2 },
	]) {
		assert.equal(matchesPlaybackStream(binding, 1, value), false);
	}
});

async function generatedDraft() {
	const jobs = new MediaFieldJobs();
	const audio = mediaField("sound", "audio", "SentenceAudio");
	const image = mediaField("frame", "image", "Picture");
	const files = new Map<string, File>();
	let commits = 0;
	const store: StoreMedia = (updates, removed) => {
		commits++;
		for (const key of removed) files.delete(key);
		for (const { field, file } of updates)
			files.set(fieldValueKey(field), file);
	};
	const next = { ...binding, media_path: "new.mkv", binding_revision: 8 };
	const options = {
		field: audio,
		targets: [audio, image],
		automatic: true,
		confirmed: null,
		verify: async () => ({ binding }),
		settle: async () => ({ binding }),
		observe: () => {},
		store,
		extract: async (field: AnkiFieldDefinition, source: VideoPlayerBinding) =>
			new File(
				[source.media_path],
				`${source.binding_revision}.${field.type === "image" ? "jpg" : "mp3"}`,
			),
	};
	const source = {
		initial: Promise.resolve({ binding }),
		verify: async () => ({ binding: next }),
	};
	const initial = await jobs.configurationCheck(source, true);
	assert.ok("binding" in initial);
	jobs.initializeBinding(initial.binding);
	await jobs.generate(options);
	await jobs.generate({ ...options, field: image });
	const switchOptions = {
		...options,
		automatic: false,
		confirmed: bindingSignature(next),
		verify: source.verify,
		settle: source.verify,
	};
	return {
		jobs,
		audio,
		image,
		files,
		next,
		store,
		source,
		switchOptions,
		commits: () => commits,
	};
}

test("invalid manual replacements keep pending work and provenance; a confirmed rebind commits both files once", async () => {
	const {
		jobs,
		audio,
		image,
		files,
		next,
		store,
		source,
		switchOptions,
		commits,
	} = await generatedDraft();
	const frame = fieldValueKey(image);
	const oldFrame = files.get(frame);
	const progress = jobs.begin(frame, false);
	assert.ok(progress);
	for (const invalid of [
		new File(["bad"], "fake.svg"),
		new File([new Uint8Array(11 * 1024 * 1024 + 1)], "big.jpg"),
	]) {
		assert.ok(jobs.selectManual(image, invalid, store));
		assert.ok(progress.current());
		assert.equal(files.get(frame), oldFrame);
	}
	assert.equal(commits(), 2);
	await jobs.generate(switchOptions);
	assert.equal(commits(), 3);
	assert.equal(files.get(frame)?.name, "8.jpg");
	assert.equal(files.get(fieldValueKey(audio))?.name, "8.mp3");
	for (const _config of ["other", "original"]) {
		const checked = await jobs.configurationCheck(source, true);
		assert.deepEqual(checked, { binding: next });
		assert.ok("binding" in checked && !jobs.bindingChanged(checked.binding));
	}
});

test("a switch evicts unmapped old automatic media only at commit and preserves unrelated manual media", async () => {
	const { jobs, audio, image, files, store, switchOptions } =
		await generatedDraft();
	const clip = mediaField("clip", "video", "Video");
	const manual = new File(["my clip"], "local.mp4");
	jobs.selectManual(clip, manual, store);
	const oldFrame = files.get(fieldValueKey(image));
	await jobs.generate({
		...switchOptions,
		targets: [audio, clip],
		settle: async () => {
			assert.equal(files.get(fieldValueKey(image)), oldFrame);
			return { issue: "无法核验" };
		},
	});
	assert.equal(files.get(fieldValueKey(image)), oldFrame);
	await jobs.generate({ ...switchOptions, targets: [audio, clip] });
	assert.equal(files.has(fieldValueKey(image)), false);
	assert.equal(files.get(fieldValueKey(clip)), manual);
	assert.equal(files.get(fieldValueKey(audio))?.name, "8.mp3");
});

test("busy tools, a timeout, cancellation, manual takeover and final binding drift never publish a half-recut card", async () => {
	for (const failure of [
		"tools",
		"busy",
		"timeout",
		"cancel",
		"manual",
		"configuration",
		"stale",
		"server-rebound",
	]) {
		const { jobs, audio, image, files, next, store, switchOptions, commits } =
			await generatedDraft();
		const frame = fieldValueKey(image);
		const old = new Map(files);
		const manual = new File(["manual"], "kept.png");
		let verified = false;
		let aborted = false;
		await jobs.generate({
			...switchOptions,
			verify: async () => {
				const changed = verified && failure === "server-rebound";
				verified = true;
				return {
					binding: changed
						? { ...next, media_fingerprint: "changed again" }
						: next,
				};
			},
			extract: async (field, source, signal) => {
				if (
					failure === "tools" ||
					(field === image && ["busy", "timeout"].includes(failure))
				)
					throw new SliceError(failure);
				if (field === image) {
					assert.deepEqual(files, old);
					if (failure === "cancel") jobs.cancel(fieldValueKey(audio));
					if (failure === "configuration") jobs.changeConfiguration();
					if (failure === "manual")
						assert.equal(jobs.selectManual(image, manual, store), null);
					aborted = signal.aborted;
				}
				return switchOptions.extract(field, source);
			},
			settle: async () => ({
				binding: failure === "stale" ? { ...next, binding_revision: 9 } : next,
			}),
		});
		assert.equal(
			aborted,
			["cancel", "manual", "configuration"].includes(failure),
		);
		assert.ok(jobs.bindingChanged(next));
		assert.equal(jobs.bindingChanged(binding), false);
		assert.equal(jobs.busy([...files.keys()]), false);
		if (failure === "manual") old.set(frame, manual);
		assert.deepEqual(files, old);
		assert.equal(commits(), failure === "manual" ? 3 : 2);
		assert.ok(jobs.field(fieldValueKey(audio)).error);
		await jobs.generate(switchOptions);
		assert.equal(jobs.bindingChanged(next), false);
		assert.equal(
			files.get(frame)?.name,
			failure === "manual" ? "kept.png" : "8.jpg",
		);
	}
});
const receiptHeaders = {
	"Content-Type": "audio/mpeg",
	"X-Video-Binding-Revision": "7",
	"X-Media-Start-Ms": "100",
	"X-Media-End-Ms": "500",
};

test("actual openapi-fetch reads each of the three routes as binary; EOF can shorten the window or move the frame", async () => {
	for (const request of [
		rangeRequest,
		frameRequest,
		{ ...rangeRequest, kind: "video" } as const,
	]) {
		const mime =
			request.kind === "audio"
				? "audio/mpeg"
				: request.kind === "image"
					? "image/jpeg"
					: "video/mp4";
		const controller = new AbortController();
		let sent: Request | undefined;
		const client = createClient<paths>({
			baseUrl: "http://fixture.invalid",
			fetch: async (message) => {
				sent = message;
				assert.equal(message.method, "POST");
				assert.deepEqual(await message.json(), request.body);
				return new Response(new Uint8Array([255, 0, 128]), {
					headers: {
						...receiptHeaders,
						"Content-Type": mime,
						"X-Media-End-Ms": "480",
						"X-Media-Timestamp-Ms": "250",
					},
				});
			},
		});
		const file = await extractVideoMedia(
			"item",
			request,
			controller.signal,
			client,
		);
		assert.ok(sent);
		assert.equal(
			new URL(sent.url).pathname,
			`/api/videos/item/anki-media/${request.kind === "image" ? "frame" : request.kind === "audio" ? "audio" : "clip"}`,
		);
		assert.equal(file.type, mime);
		assert.deepEqual(
			new Uint8Array(await file.arrayBuffer()),
			new Uint8Array([255, 0, 128]),
		);
		controller.abort();
		assert.ok(sent.signal.aborted);
	}
});

test("invalid content and incomplete or stale receipt headers never become files", () => {
	const blob = new Blob(["media"], { type: "audio/mpeg" });
	for (const header of Object.keys(receiptHeaders)) {
		const headers = new Headers(receiptHeaders);
		headers.delete(header);
		assert.throws(
			() =>
				readSliceReceipt(rangeRequest, {
					data: blob,
					response: new Response(null, { headers }),
				}),
			SliceError,
		);
	}
	for (const patch of [
		{ "X-Video-Binding-Revision": "8" },
		{ "X-Media-Start-Ms": "1.5" },
		{ "X-Media-End-Ms": "99" },
		{ "X-Media-End-Ms": "600" },
	]) {
		const headers = new Headers(receiptHeaders);
		for (const [key, value] of Object.entries(patch)) headers.set(key, value);
		assert.throws(
			() =>
				readSliceReceipt(rangeRequest, {
					data: blob,
					response: new Response(null, { headers }),
				}),
			SliceError,
		);
	}
	const response = new Response(null, { headers: receiptHeaders });
	for (const invalid of [
		new Blob([], { type: blob.type }),
		new Blob(["abc"], { type: "audio/wav" }),
		new Blob([new Uint8Array(11 * 1024 * 1024 + 1)], { type: blob.type }),
	])
		assert.throws(
			() => readSliceReceipt(rangeRequest, { data: invalid, response }),
			SliceError,
		);
});

test("JSON failures and plain text gateways offer safe per-code recovery without retrying; cancellation stays silent", async () => {
	const cases = [
		[409, "video_unbound", "binding", /纯字幕/],
		[409, "video_file_missing", "binding", /绑定/],
		[409, "video_file_changed", "binding", /绑定/],
		[409, "binding_revision_conflict", "binding", /绑定/],
		...[
			"media_tool_unavailable",
			"media_encoder_unavailable",
			"media_probe_failed",
		].map((code) => [503, code, "tools", /工具设置/] as const),
		[503, "media_extract_busy", null, /正忙/],
		[504, "media_extract_timeout", null, /超时/],
		[422, "media_duration_exceeded", null, /区间/],
		[502, "", null, /502/],
	] as const;
	for (const [status, code, recovery, message] of cases) {
		let calls = 0;
		const client = createClient<paths>({
			baseUrl: "http://fixture.invalid",
			fetch: async () => {
				calls++;
				return code
					? Response.json({ code, message: "SECRET" }, { status })
					: new Response("SECRET", { status });
			},
		});
		await assert.rejects(
			extractVideoMedia(
				"item",
				rangeRequest,
				new AbortController().signal,
				client,
			),
			(error) =>
				error instanceof SliceError &&
				error.recovery === recovery &&
				message.test(error.message) &&
				!error.message.includes("SECRET"),
		);
		assert.equal(calls, 1);
	}
	for (const clientAbort of [true, false]) {
		const controller = new AbortController();
		const client = createClient<paths>({
			baseUrl: "http://fixture.invalid",
			fetch: async () => {
				if (clientAbort) controller.abort();
				return new Response(null, { status: clientAbort ? 200 : 499 });
			},
		});
		await assert.rejects(
			extractVideoMedia("item", rangeRequest, controller.signal, client),
			{ name: "AbortError" },
		);
	}
});

test("a playback plan returning after an offset-only save still resolves its verified stream identity", () => {
	const offsetSaved: VideoPlayerBinding = {
		...binding,
		sync_offset_ms: 250,
		binding_revision: 8,
	};
	const known = new Map<number, VideoPlayerBinding>([
		[binding.binding_revision, binding],
		[offsetSaved.binding_revision, offsetSaved],
	]);
	const ready = resolveReadyStreamBinding(
		known,
		{ status: "ready", binding_revision: 7, streamInstance: 3 },
		null,
	);
	assert.equal(ready?.instance, 3);
	assert.equal(ready?.binding, binding);
	assert.ok(matchesPlaybackStream(ready?.binding ?? null, 1, offsetSaved));
	assert.equal(
		matchesPlaybackStream(ready?.binding ?? null, 1, {
			...offsetSaved,
			media_fingerprint: "replaced",
		}),
		false,
	);
	assert.equal(
		matchesPlaybackStream(ready?.binding ?? null, 1, {
			...offsetSaved,
			preferred_audio_stream: 2,
		}),
		false,
	);
	// An unobserved revision must never be trusted by relaxing revision checks.
	assert.equal(
		resolveReadyStreamBinding(
			known,
			{ status: "ready", binding_revision: 99, streamInstance: 4 },
			null,
		),
		null,
	);
});

test("opening with a text-only config consumes the initial snapshot so switching to a media config re-verifies", async () => {
	const jobs = new MediaFieldJobs();
	let verifyCalls = 0;
	const source = {
		initial: Promise.resolve<
			{ binding: VideoPlayerBinding } | { issue: string; recovery: "binding" }
		>({ issue: "纯字幕模式", recovery: "binding" }),
		verify: async () => {
			verifyCalls++;
			return { binding };
		},
	};
	// Open on text-only config A while unbound.
	jobs.observeConfiguration("text-only-a", false, true);
	// User associates a video and switches to media-enabled config B.
	jobs.observeConfiguration("media-b", true, true);
	const checked = await jobs.configurationCheck(source, true);
	assert.equal(verifyCalls, 1);
	assert.deepEqual(checked, { binding });

	// External text-only config A whose fields are still unverified still consumes initial upon switching to config B.
	const jobsUnverified = new MediaFieldJobs();
	let unverifiedCalls = 0;
	jobsUnverified.observeConfiguration("ext-a", false, false);
	jobsUnverified.observeConfiguration("media-b", true, true);
	const checkedAfterSwitch = await jobsUnverified.configurationCheck(
		{
			initial: source.initial,
			verify: async () => {
				unverifiedCalls++;
				return { binding };
			},
		},
		true,
	);
	assert.equal(unverifiedCalls, 1);
	assert.deepEqual(checkedAfterSwitch, { binding });

	// Opening directly on an external media config still consumes initial once fields finish verifying.
	const jobsExternalMedia = new MediaFieldJobs();
	let externalVerifyCalls = 0;
	jobsExternalMedia.observeConfiguration("ext-media", false, false);
	jobsExternalMedia.observeConfiguration("ext-media", true, true);
	const checkedInitial = await jobsExternalMedia.configurationCheck(
		{
			initial: Promise.resolve({ binding }),
			verify: async () => {
				externalVerifyCalls++;
				return { binding: { ...binding, binding_revision: 9 } };
			},
		},
		true,
	);
	assert.equal(externalVerifyCalls, 0);
	assert.deepEqual(checkedInitial, { binding });
});
