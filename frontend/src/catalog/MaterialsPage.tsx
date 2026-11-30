import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { listSources, queries } from "../content";
import { InlineError, Shell } from "../Shared";
import { BookCatalog } from "./Books";
import { readPreference } from "./hooks";
import { ImportDialog } from "./ImportDialog";
import { readCatalogState } from "./state";
import { useVideoImportFeedback } from "./VideoImportFeedback";
export function MaterialsPage() {
	const [params, setParams] = useSearchParams();
	const type = params.get("type") === "video" ? "video" : "book";
	const state = readCatalogState(
		params.toString(),
		"books",
		readPreference("sort-books"),
	);
	useEffect(() => {
		if (
			params.get("type") !== type ||
			params.get("sort") !== state.sort ||
			params.get("order") !== state.order
		) {
			const next = new URLSearchParams(params);
			next.set("type", type);
			next.set("sort", state.sort);
			next.set("order", state.order);
			setParams(next, { replace: true });
		}
	}, [type, params, setParams, state.sort, state.order]);
	const { feedback, onVideoImported } = useVideoImportFeedback();
	const [adding, setAdding] = useState(false);
	const sources = useQuery({ queryKey: queries.sources, queryFn: listSources });
	return (
		<Shell className="library-a1">
			<h1 className="sr-only">素材库</h1>

			{sources.isError && <InlineError error={sources.error} />}
			<section
				role="tabpanel"
				id={`material-type-panel-${type}`}
				aria-labelledby={`material-type-tab-${type}`}
			>
				<BookCatalog
					type={type}
					onTypeChange={(type) => {
						const next = new URLSearchParams(params);
						next.set("type", type);
						next.delete("page");
						setParams(next);
					}}
					sources={sources.data}
					add={() => setAdding(true)}
				/>
			</section>
			{feedback}
			{adding && (
				<ImportDialog
					key={type}
					onVideoImported={onVideoImported}
					type={type}
					close={() => setAdding(false)}
				/>
			)}
		</Shell>
	);
}
