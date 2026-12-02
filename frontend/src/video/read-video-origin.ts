import type { QueryClient } from "@tanstack/react-query";
import { getSegmentProvenance } from "../materials/study-api";
import { getVideoPlayer, videoKeys } from "./api";
import { projectVideoOrigin } from "./segment-origin";

export async function readVideoOrigin(
	segmentId: string,
	materialId: string,
	versionId: string,
	client: QueryClient,
	signal: AbortSignal,
) {
	await client.cancelQueries({
		queryKey: videoKeys.player(materialId),
		exact: true,
	});
	signal.throwIfAborted();
	const [origin, player] = await Promise.all([
		getSegmentProvenance(segmentId, signal),
		getVideoPlayer(materialId, signal),
	]);
	signal.throwIfAborted();
	const target = projectVideoOrigin(
		segmentId,
		materialId,
		versionId,
		origin,
		player,
	);
	client.setQueryData(videoKeys.player(materialId), player);
	return target;
}
