import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";
import { createAutosaveQueue } from "../settings/autosave-queue";
import {
	type ContextCopySettings,
	type ContextCopySettingsUpdate,
	saveContextCopySettings,
} from "../settings/context-copy-api";
import { commitContextCopyResponse } from "../settings/context-copy-cache";
import {
	type ContextCopyFields,
	copyFields,
	parseCopyFields,
} from "../settings/context-copy-draft";
import { useContextCopySettings } from "../settings/context-copy-query";
import {
	completeDraft,
	createDraft,
	type Draft,
	draftDirty,
	editDraft,
	receiveDraft,
} from "../settings/draft";
import { DEFAULT_CONTEXT_COPY } from "./context-copy";

// A newly activated editor starts from the latest submitted fields while the
// serial queue drains. The copy action itself still reads only saved preferences.
let latestSubmission: {
	client: QueryClient;
	fields: ContextCopyFields;
	done: Promise<void>;
} | null = null;
const enqueueCopySave = createAutosaveQueue<{
	client: QueryClient;
	body: ContextCopySettingsUpdate;
	accept: (saved: ContextCopySettings) => void;
}>(async ({ client, body, accept }) => {
	const saved = await saveContextCopySettings(body);
	const persisted = await commitContextCopyResponse(client, saved);
	accept(persisted ?? saved);
});

export function useReaderCopyEditor(active: boolean) {
	const client = useQueryClient();
	const query = useContextCopySettings(active);
	const [draft, setDraft] = useState<Draft<ContextCopyFields> | null>(() =>
		query.data ? createDraft(copyFields(query.data)) : null,
	);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState(false);
	useLayoutEffect(() => {
		if (!query.data) return;
		const incoming =
			active && !pending && latestSubmission?.client === client
				? latestSubmission
				: null;
		const fields = incoming?.fields ?? copyFields(query.data);
		setDraft((current) =>
			current ? receiveDraft(current, fields, pending) : createDraft(fields),
		);
		if (!incoming) return;
		let current = true;
		void incoming.done.catch(() => {
			if (current) setError(true);
		});
		return () => {
			current = false;
		};
	}, [query.data, pending, active, client]);
	async function save(value = draft?.value) {
		if (!active || !value) return false;
		const submitted = { ...value };
		const body = parseCopyFields(submitted);
		if (!body) return false;
		setPending(true);
		setError(false);
		try {
			const done = enqueueCopySave({
				client,
				body,
				accept: (saved) => {
					setDraft((current) =>
						current
							? completeDraft(current, submitted, copyFields(saved))
							: current,
					);
				},
			});
			latestSubmission = { client, fields: submitted, done };
			await done;
			return true;
		} catch {
			setError(true);
			return false;
		} finally {
			if (latestSubmission?.fields === submitted) latestSubmission = null;
			setPending(false);
		}
	}
	function change(value: ContextCopyFields, commit = false) {
		if (!active) return;
		setDraft((current) =>
			current ? editDraft(current, value, pending) : current,
		);
		setError(false);
		if (commit) void save(value);
	}
	const dirty = draft ? draftDirty(draft) : false;
	return {
		query,
		fields: draft?.value ?? null,
		dirty,
		valid: draft ? parseCopyFields(draft.value) !== null : false,
		pending,
		notice: error
			? "保存失败，请重试。"
			: draft?.saved && !dirty
				? "已自动保存"
				: "",
		noticeError: error,
		change,
		save,
		resetDefaults: () => change(copyFields(DEFAULT_CONTEXT_COPY), true),
	};
}

export type ReaderCopyEditor = ReturnType<typeof useReaderCopyEditor>;
