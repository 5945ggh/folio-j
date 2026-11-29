import type {
	BrowserPlaybackCapabilities,
	ContainerPlaybackCapabilities,
} from "./api.ts";

export type VideoTier = ContainerPlaybackCapabilities["video"][number];
export type AudioCodec = ContainerPlaybackCapabilities["audio"][number];

export type ProbeAdapter = {
	canPlayType: (mime: string) => "" | "maybe" | "probably";
	decodingInfo?: (
		configuration: MediaDecodingConfiguration,
	) => Promise<{ supported: boolean }>;
};

const CONTAINER_MIMES = {
	mp4: "video/mp4",
	webm: "video/webm",
	mkv: "video/x-matroska",
} as const;

const VIDEO_PROBES: ReadonlyArray<
	readonly [tier: VideoTier, codecs: readonly string[]]
> = [
	["h264_8bit", ["avc1.42E01E", "avc1.64001F"]],
	["h264_10bit", ["avc1.6E001F"]],
	["hevc_8bit", ["hvc1.1.6.L93.B0", "hev1.1.6.L93.B0"]],
	["hevc_10bit", ["hvc1.2.4.L120.B0", "hev1.2.4.L120.B0"]],
	["vp9", ["vp09.00.10.08", "vp9"]],
	["av1", ["av01.0.04M.08"]],
];

const AUDIO_PROBES: ReadonlyArray<
	readonly [codec: AudioCodec, codecs: readonly string[]]
> = [
	["aac", ["mp4a.40.2"]],
	["flac", ["flac"]],
	["opus", ["opus"]],
	["vorbis", ["vorbis"]],
	["mp3", ["mp3", "mp4a.40.34"]],
	["ac3", ["ac-3"]],
	["eac3", ["ec-3"]],
];

function createDefaultProbeAdapter(): ProbeAdapter {
	const video =
		typeof document !== "undefined" ? document.createElement("video") : null;
	const mediaCapabilities =
		typeof navigator !== "undefined" ? navigator.mediaCapabilities : undefined;
	return {
		canPlayType: (mime) =>
			video ? (video.canPlayType(mime) as "" | "maybe" | "probably") : "",
		decodingInfo:
			mediaCapabilities && typeof mediaCapabilities.decodingInfo === "function"
				? (config) => mediaCapabilities.decodingInfo(config)
				: undefined,
	};
}

async function probeCodec(
	adapter: ProbeAdapter,
	containerMime: string,
	codecString: string,
	kind: "video" | "audio",
): Promise<boolean> {
	const fullMime = `${containerMime}; codecs="${codecString}"`;
	const playability = adapter.canPlayType(fullMime);
	if (playability === "") return false;
	if (!adapter.decodingInfo) {
		return playability === "probably";
	}
	try {
		const info = await adapter.decodingInfo(
			kind === "video"
				? {
						type: "file",
						video: {
							contentType: fullMime,
							width: 1920,
							height: 1080,
							bitrate: 2_000_000,
							framerate: 30,
						},
					}
				: {
						type: "file",
						audio: {
							contentType: fullMime,
							channels: "2",
							bitrate: 192_000,
							samplerate: 48_000,
						},
					},
		);
		return info.supported;
	} catch {
		// Some browsers reject container aliases like x-matroska in MediaCapabilities.decodingInfo.
		return playability === "probably";
	}
}

async function probeContainer(
	adapter: ProbeAdapter,
	containerMime: string,
): Promise<ContainerPlaybackCapabilities> {
	if (adapter.canPlayType(containerMime) === "") {
		return { video: [], audio: [] };
	}
	const videoChecks = await Promise.all(
		VIDEO_PROBES.map(async ([tier, codecs]) => {
			for (const codec of codecs) {
				if (await probeCodec(adapter, containerMime, codec, "video")) {
					return tier;
				}
			}
			return null;
		}),
	);
	const audioChecks = await Promise.all(
		AUDIO_PROBES.map(async ([codec, codecStrings]) => {
			for (const candidate of codecStrings) {
				if (await probeCodec(adapter, containerMime, candidate, "audio")) {
					return codec;
				}
			}
			return null;
		}),
	);
	return {
		video: videoChecks.filter((tier): tier is VideoTier => tier !== null),
		audio: audioChecks.filter((codec): codec is AudioCodec => codec !== null),
	};
}

export async function detectBrowserCapabilities(
	adapter: ProbeAdapter = createDefaultProbeAdapter(),
): Promise<BrowserPlaybackCapabilities> {
	const [mp4, webm, mkv] = await Promise.all([
		probeContainer(adapter, CONTAINER_MIMES.mp4),
		probeContainer(adapter, CONTAINER_MIMES.webm),
		probeContainer(adapter, CONTAINER_MIMES.mkv),
	]);
	return { mp4, webm, mkv };
}
