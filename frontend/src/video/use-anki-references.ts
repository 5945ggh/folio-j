import { skipToken, useQuery } from "@tanstack/react-query";
import type { VideoAnkiContext } from "../anki/context";
import type { ReferenceRecords } from "../anki/reference-records";
import { matchMaterialSegments } from "../materials/study-api";
import { getTranslationHistory } from "../translation/api";
import { targetIdentity } from "../translation/state";

export function useVideoAnkiReferences(
	context: VideoAnkiContext | undefined,
	active: boolean,
) {
	const reference = context?.reference;
	const materialId = reference?.material_id;
	const identity = useQuery({
		queryKey: ["translation-identity", reference],
		queryFn: reference ? () => targetIdentity(reference) : skipToken,
		enabled: active && !!reference,
		staleTime: Infinity,
	});
	const digest = context?.initialTranslation?.identity_sha256 ?? identity.data;
	const history = useQuery({
		queryKey: ["translations", materialId, digest, 0],
		queryFn:
			materialId && digest
				? ({ signal }) => getTranslationHistory(materialId, 0, digest, signal)
				: skipToken,
		enabled: active && !!digest,
		retry: false,
	});
	const segments = useQuery({
		queryKey: ["material-segment-matches", context?.sourceId, reference],
		queryFn: context
			? ({ signal }) =>
					matchMaterialSegments(context.sourceId, context.reference, signal)
			: skipToken,
		enabled: active && !!context,
		retry: false,
	});
	const records: ReferenceRecords = {
		segments: (segments.data?.segments ?? []).map((segment) => ({
			segment_id: segment.id,
			excerpt: segment.text,
			created_at: segment.created_at,
		})),
		truncated: segments.data?.truncated,
		translations:
			digest && history.data?.results.length
				? [{ identity_sha256: digest, excerpt: context?.selection ?? "" }]
				: [],
	};
	const status =
		segments.isError || identity.isError || history.isError
			? "error"
			: segments.isPending || history.isPending
				? "loading"
				: "ready";
	return { records, status } as const;
}
