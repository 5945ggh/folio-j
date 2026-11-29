import { api } from "../api/client";
import type { components } from "../api/schema";
import { requireData } from "../content";

export type MediaToolSettings = components["schemas"]["MediaToolSettings"];
export type MediaToolProbeResult =
	components["schemas"]["MediaToolProbeResult"];
export type MediaToolStatus = components["schemas"]["MediaToolStatus"];
export type MediaToolPaths = components["schemas"]["MediaToolPaths"];

export const mediaToolsKey = ["media-tools", "settings"] as const;

export async function getMediaTools(signal?: AbortSignal) {
	const { data, error, response } = await api.GET("/api/settings/media-tools", {
		signal,
	});
	return requireData(data, error, response.status);
}

export async function saveMediaTools(
	body: components["schemas"]["MediaToolSettingsUpdate"],
) {
	const { data, error, response } = await api.PUT("/api/settings/media-tools", {
		body,
	});
	return requireData(data, error, response.status);
}

export async function probeMediaTools(
	body: MediaToolPaths,
	signal: AbortSignal,
) {
	const { data, error, response } = await api.POST(
		"/api/settings/media-tools/probe",
		{
			body,
			signal,
		},
	);
	return requireData(data, error, response.status);
}
