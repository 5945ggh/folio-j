import assert from "node:assert/strict";
import test from "node:test";
import { detectBrowserCapabilities } from "./browser-capabilities.ts";

test("detectBrowserCapabilities probes containers and codecs via canPlayType and decodingInfo", async () => {
	const capabilities = await detectBrowserCapabilities({
		canPlayType(mime) {
			if (mime === "video/mp4" || mime === "video/webm") return "maybe";
			if (mime === "video/x-matroska") return "";
			if (mime.startsWith("video/mp4;") && mime.includes("avc1.42E01E"))
				return "probably";
			if (mime.startsWith("video/mp4;") && mime.includes("avc1.6E001F"))
				return "probably";
			if (mime.startsWith("video/mp4;") && mime.includes("mp4a.40.2"))
				return "probably";
			if (mime.startsWith("video/webm;") && mime.includes("vp09"))
				return "probably";
			if (mime.startsWith("video/webm;") && mime.includes("opus"))
				return "probably";
			return "";
		},
		async decodingInfo(config) {
			const contentType =
				config.video?.contentType ?? config.audio?.contentType ?? "";
			// Reject 10-bit H.264 even if canPlayType returned probably
			if (contentType.includes("avc1.6E001F")) return { supported: false };
			return { supported: true };
		},
	});

	assert.deepEqual(capabilities, {
		mp4: {
			video: ["h264_8bit"],
			audio: ["aac"],
		},
		webm: {
			video: ["vp9"],
			audio: ["opus"],
		},
		mkv: {
			video: [],
			audio: [],
		},
	});
});

test("detectBrowserCapabilities falls back to canPlayType when decodingInfo rejects mkv MIME", async () => {
	const capabilities = await detectBrowserCapabilities({
		canPlayType(mime) {
			if (mime === "video/x-matroska") return "maybe";
			if (mime.startsWith("video/x-matroska;") && mime.includes("avc1.42E01E"))
				return "probably";
			if (mime.startsWith("video/x-matroska;") && mime.includes("flac"))
				return "probably";
			return "";
		},
		async decodingInfo() {
			throw new TypeError("Unsupported container");
		},
	});

	assert.deepEqual(capabilities.mkv, {
		video: ["h264_8bit"],
		audio: ["flac"],
	});
});
