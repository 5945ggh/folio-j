import { api } from "../api/client.ts";
import { readSliceReceipt, type SliceRequest } from "./video-media.ts";

export async function extractVideoMedia(
	materialId: string,
	request: SliceRequest,
	signal: AbortSignal,
	client = api,
) {
	const options = {
		params: { path: { material_id: materialId } },
		parseAs: "blob" as const,
		signal,
	};
	const result =
		request.kind === "image"
			? await client.POST("/api/videos/{material_id}/anki-media/frame", {
					...options,
					body: request.body,
				})
			: await client.POST(
					request.kind === "audio"
						? "/api/videos/{material_id}/anki-media/audio"
						: "/api/videos/{material_id}/anki-media/clip",
					{ ...options, body: request.body },
				);
	signal.throwIfAborted();
	return readSliceReceipt(request, result);
}
