import { api } from "../api/client.ts";
import type { components } from "../api/schema.d.ts";
import { errorMessage, requireData } from "../content.ts";
import { waitForPositionWrites } from "../materials/persistence.ts";

export type VideoPlayerResponse = components["schemas"]["VideoPlayerResponse"];
export type VideoPlayerBinding = components["schemas"]["VideoPlayerBinding"];
export type VideoPlaybackPosition =
	components["schemas"]["VideoPlaybackPosition"];
export type VideoPlaybackPositionUpdate =
	components["schemas"]["VideoPlaybackPositionUpdate"];
export type VideoDisplayPreferences =
	components["schemas"]["VideoDisplayPreferences"];
export type VideoBindingPreferencesUpdate =
	components["schemas"]["VideoBindingPreferencesUpdate"];
export type TimedTextCue = components["schemas"]["TimedTextCue"];
export type BrowserPlaybackCapabilities =
	components["schemas"]["BrowserPlaybackCapabilities"];
export type ContainerPlaybackCapabilities =
	components["schemas"]["ContainerPlaybackCapabilities"];
export type PlaybackPlanRequest = components["schemas"]["PlaybackPlanRequest"];
export type PlaybackReady = components["schemas"]["PlaybackReady"];
export type PlaybackPreparing = components["schemas"]["PlaybackPreparing"];
export type PlaybackSubtitleOnly =
	components["schemas"]["PlaybackSubtitleOnly"];
export type PlaybackPlanResponse =
	| PlaybackReady
	| PlaybackPreparing
	| PlaybackSubtitleOnly;
export type PlaybackJobResponse = components["schemas"]["PlaybackJobResponse"];
export type PlaybackAudioStream = components["schemas"]["PlaybackAudioStream"];
export type MaterialReadingsResponse =
	components["schemas"]["MaterialReadingsResponse"];
export type MaterialResourceReadings =
	components["schemas"]["MaterialResourceReadings"];
export type MaterialReadingToken =
	components["schemas"]["MaterialReadingToken"];
export type DictionaryTokenHint = components["schemas"]["DictionaryTokenHint"];

export const videoKeys = {
	player: (id: string) => ["videos", id, "player"] as const,
	readings: (id: string, versionId: string, generationId: string | null) =>
		["videos", id, "readings", versionId, generationId] as const,
	playbackJob: (id: string, jobId: string) =>
		["videos", id, "playback-job", jobId] as const,
};

export async function getVideoPlayer(id: string, signal?: AbortSignal) {
	await waitForPositionWrites(id);
	return getVideoPlayerForResync(id, signal);
}

/** A writer handling a CAS conflict must read without waiting on its own write. */
export async function getVideoPlayerForResync(
	id: string,
	signal?: AbortSignal,
) {
	const { data, error, response } = await api.GET(
		"/api/videos/{material_id}/player",
		{
			params: { path: { material_id: id } },
			signal,
		},
	);
	return requireData(data, error, response.status);
}

export async function getVideoReadings(
	id: string,
	versionId: string,
	generationId?: string | null,
	signal?: AbortSignal,
) {
	const { data, error, response } = await api.GET(
		"/api/videos/{material_id}/readings",
		{
			params: {
				path: { material_id: id },
				query: {
					version_id: versionId,
					...(generationId ? { generation_id: generationId } : {}),
				},
			},
			signal,
		},
	);
	return requireData(data, error, response.status);
}

export async function createPlaybackPlan(
	id: string,
	body: PlaybackPlanRequest,
	signal?: AbortSignal,
) {
	const { data, error, response } = await api.POST(
		"/api/videos/{material_id}/playback-plan",
		{
			params: { path: { material_id: id } },
			body,
			signal,
		},
	);
	return requireData(data, error, response.status);
}

export async function getPlaybackJob(
	id: string,
	jobId: string,
	signal?: AbortSignal,
) {
	const { data, error, response } = await api.GET(
		"/api/videos/{material_id}/playback-jobs/{job_id}",
		{
			params: { path: { material_id: id, job_id: jobId } },
			signal,
		},
	);
	return requireData(data, error, response.status);
}

export async function cancelPlaybackJob(id: string, jobId: string) {
	const { data, error, response } = await api.DELETE(
		"/api/videos/{material_id}/playback-jobs/{job_id}",
		{
			params: { path: { material_id: id, job_id: jobId } },
		},
	);
	return requireData(data, error, response.status);
}

export async function setVideoBinding(id: string, mediaPath: string | null) {
	const { error, response } = await api.PUT(
		"/api/videos/{material_id}/binding",
		{
			params: { path: { material_id: id } },
			body: { media_path: mediaPath },
		},
	);
	if (!response.ok) throw errorMessage(error, response.status);
}

export async function updateVideoBindingPreferences(
	id: string,
	body: VideoBindingPreferencesUpdate,
) {
	const { data, error, response } = await api.PATCH(
		"/api/videos/{material_id}/binding/preferences",
		{
			params: { path: { material_id: id } },
			body,
		},
	);
	return requireData(data, error, response.status);
}

export async function saveVideoPlaybackPosition(
	id: string,
	body: VideoPlaybackPositionUpdate,
) {
	const { data, error, response } = await api.PUT(
		"/api/videos/{material_id}/playback-position",
		{
			params: { path: { material_id: id } },
			body,
		},
	);
	return requireData(data, error, response.status);
}
