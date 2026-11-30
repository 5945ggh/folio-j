import type { components } from "../api/schema";
import { readPreference, savePreference } from "./hooks";

export type SubtitleFile = components["schemas"]["SubtitleFilePreview"];
export type Role =
	components["schemas"]["SubtitleStylePreview"]["default_role"];
export type Roles = Record<string, Role>;
export type LineSplit = NonNullable<
	components["schemas"]["TrackSelection"]["line_split"]
>;
export type Scheme = { roles: Roles; lineSplit: LineSplit | null };

export function readScheme(key: string): Scheme | null {
	if (!key) return null;
	try {
		const item: unknown = JSON.parse(readPreference(key));
		if (
			!item ||
			typeof item !== "object" ||
			!("roles" in item) ||
			!item.roles ||
			typeof item.roles !== "object" ||
			Array.isArray(item.roles) ||
			!("lineSplit" in item)
		)
			return null;
		const split = item.lineSplit;
		if (
			split !== null &&
			split !== "none" &&
			split !== "first_primary_second_secondary" &&
			split !== "first_secondary_second_primary"
		)
			return null;
		const roles: Roles = Object.create(null);
		for (const [name, value] of Object.entries(item.roles)) {
			if (value !== "primary" && value !== "secondary" && value !== "ignore")
				return null;
			roles[name] = value;
		}
		return { roles, lineSplit: split };
	} catch {
		return null;
	}
}

export function saveScheme(key: string, scheme: Scheme) {
	if (key) savePreference(key, JSON.stringify(scheme));
}

export function resolveScheme(
	file: SubtitleFile | undefined,
	saved: Scheme | null,
	edited: Roles,
	split: LineSplit | undefined,
) {
	const styles =
		file?.styles.filter(
			(style) => style.cue_count > 0 && style.samples.length > 0,
		) ?? [];
	const active = styles.filter((s) => s.default_role !== "ignore");
	const multiline = Boolean(file?.bilingual_line_sample);
	const ambiguous = active.length > 1 || multiline;
	const conflicting =
		active.filter((s) => s.default_role === "primary").length > 1;
	const inheritedSplit = multiline
		? (saved?.lineSplit ?? undefined)
		: undefined;
	const lineSplit = split ?? inheritedSplit ?? "none";
	const roles: Roles = Object.create(null);
	const missing: string[] = [];
	let inherited = split === undefined && inheritedSplit !== undefined;
	for (const style of styles) {
		const name = style.name;
		const edit = Object.hasOwn(edited, name) ? edited[name] : undefined;
		const remembered =
			ambiguous && saved && Object.hasOwn(saved.roles, name)
				? saved.roles[name]
				: undefined;
		if (edit) roles[name] = edit;
		else if (remembered) {
			roles[name] = remembered;
			inherited = true;
		} else if (
			ambiguous &&
			((conflicting && style.default_role === "primary") ||
				(saved && style.default_role !== "ignore"))
		)
			missing.push(name);
	}
	const needsLineChoice =
		multiline && split === undefined && inheritedSplit === undefined;
	return {
		styles,
		roles,
		lineSplit,
		ambiguous,
		inherited,
		needsLineChoice,
		missing: lineSplit === "none" ? missing : [],
	};
}
