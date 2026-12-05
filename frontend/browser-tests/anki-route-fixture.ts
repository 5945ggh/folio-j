import type { components } from "../src/api/schema";
import { builtins } from "./anki-builtins";
import fixtureMp4Url from "./video-player-fixture.mp4?url";

type Schema = components["schemas"];

export function readBrowserBlob(url: string): Promise<Blob> {
	return new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		xhr.open("GET", url);
		xhr.responseType = "blob";
		xhr.onload = () =>
			xhr.status === 200
				? resolve(xhr.response)
				: reject(Error(`Local media HTTP ${xhr.status}`));
		xhr.onerror = () => reject(Error("Could not load local browser media"));
		xhr.send();
	});
}

export function ankiRouteFixture() {
	const collection = {
		endpoint: "http://localhost:8765",
		profile: "学習",
		protocol: "v1",
	} as const;
	const deck = {
		id: "1",
		name: "日语",
		scope: { url: collection.endpoint, profile: collection.profile },
	};
	const configurations = builtins.export_presets.map(
		(preset) =>
			({
				id: `personal-${preset.id}`,
				name: preset.name,
				fields: preset.fields,
				deck,
				note_type: { kind: "builtin", ...preset.note_type_ref },
			}) satisfies Schema["AnkiConfigurationResponse"],
	);
	const exports: Schema["AnkiExportInput"][] = [];
	const result: Schema["AnkiExportResponse"] = {
		status: "created",
		note_id: "42",
		type_created: false,
		media_may_remain: false,
	};
	return {
		exports,
		result,
		async respond(request: Request) {
			switch (`${request.method} ${new URL(request.url).pathname}`) {
				case "POST /api/anki/probe":
					return Response.json(collection);
				case "GET /api/settings/anki/connection":
					return Response.json({
						url: collection.endpoint,
						has_api_key: false,
						revision: 1,
					});
				case "GET /api/anki/builtins":
					return Response.json({
						...builtins,
						export_presets: builtins.export_presets.map((preset) => ({
							...preset,
							deck,
						})),
					});
				case "GET /api/settings/anki/configurations":
					return Response.json(configurations);
				case "GET /api/anki/catalog":
					return Response.json({
						...collection,
						decks: [deck],
						note_types: [],
					});
				case "POST /api/anki/export":
					exports.push(await request.json());
					return Response.json(result);
			}
		},
	};
}

type Slice =
	| { kind: "audio"; body: Schema["VideoAnkiRangeInput"] }
	| { kind: "clip"; body: Schema["VideoAnkiRangeInput"] }
	| { kind: "frame"; body: Schema["VideoAnkiFrameInput"] };
export function sliceFixture() {
	const calls: Slice[] = [];
	const references: Schema["TimedTextProvenance"][] = [];
	let clip: Promise<Blob> | undefined;
	let frameBlob: Promise<Blob> | undefined;
	const encodeFrame = () => {
		const canvas = document.createElement("canvas");
		canvas.width = 160;
		canvas.height = 90;
		const playback = document.querySelector<HTMLVideoElement>(
			"video.video-element",
		);
		if (playback && playback.readyState >= 2)
			canvas.getContext("2d")?.drawImage(playback, 0, 0, 160, 90);
		return new Promise<Blob>((resolve, reject) =>
			canvas.toBlob(
				(blob) =>
					blob ? resolve(blob) : reject(Error("JPEG encoding failed")),
				"image/jpeg",
			),
		);
	};
	const control = {
		before: async (_slice: Slice): Promise<Response | undefined> => undefined,
	};
	return {
		calls,
		references,
		control,
		async respond(request: Request) {
			const path = new URL(request.url).pathname;
			if (request.method !== "POST") return;
			if (path === "/api/sources/src-1/segments/material-provenance/matches") {
				references.push(await request.json());
				return Response.json({ segments: [], truncated: false });
			}
			const kind = path.split("/").at(-1);
			if (
				path !== `/api/videos/video-1/anki-media/${kind}` ||
				(kind !== "audio" && kind !== "clip" && kind !== "frame")
			)
				return;
			const body = await request.json();
			const call = { kind, body } satisfies Slice;
			calls.push(call);
			let prebuiltFrame: Blob | undefined;
			if (kind === "frame") {
				frameBlob ??= encodeFrame();
				prebuiltFrame = await frameBlob;
			}
			const failure = await control.before(call);
			if (failure) return failure;
			const headers = new Headers({
				"X-Video-Binding-Revision": String(body.expected_binding_revision),
			});
			if (kind === "frame") {
				headers.set("X-Media-Timestamp-Ms", String(body.timestamp_ms));
				return new Response(prebuiltFrame, { headers });
			}
			headers.set("X-Media-Start-Ms", String(body.start_ms));
			headers.set("X-Media-End-Ms", String(body.end_ms));
			if (kind === "audio") {
				const frame = new Uint8Array(417);
				frame.set([0xff, 0xfb, 0x90, 0xc0]);
				const frameCount = Math.max(
					1,
					Math.ceil(((body.end_ms - body.start_ms) * 44.1) / 1152),
				);
				return new Response(
					new Blob(Array(frameCount).fill(frame), { type: "audio/mpeg" }),
					{ headers },
				);
			}
			clip ??= readBrowserBlob(fixtureMp4Url);
			return new Response(await clip, { headers });
		},
	};
}
