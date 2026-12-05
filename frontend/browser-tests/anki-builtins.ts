import builtinAsset from "../../backend/src/app/anki_builtin_types.json";
import type { AnkiBuiltins, AnkiFieldDefinition } from "../src/anki/api";

export const builtins: AnkiBuiltins = {
	shared_css: builtinAsset.sharedCss,
	note_types: builtinAsset.noteTypes.map(({ cardTemplates, ...noteType }) => ({
		...noteType,
		card_templates: cardTemplates,
	})),
	export_presets: builtinAsset.exportPresets.map(
		({ noteTypeRef, fields, ...preset }) => ({
			...preset,
			note_type_ref: noteTypeRef,
			fields: fields.map(({ targetField, ...field }) => ({
				...field,
				target_field: targetField,
			})) as AnkiFieldDefinition[],
		}),
	),
};
