import { rubyLabel } from "../materials/ruby.ts";
import type { MaterialReadingToken } from "./api.ts";

export function cueRuby(
	points: readonly string[],
	tokens: readonly MaterialReadingToken[],
) {
	const ruby: { start: number; end: number; reading: string }[] = [];
	for (const token of tokens) {
		if (
			!Number.isInteger(token.start) ||
			!Number.isInteger(token.end) ||
			token.start < 0 ||
			token.end <= token.start ||
			token.end > points.length ||
			points.slice(token.start, token.end).join("") !== token.surface
		)
			continue;
		const label = rubyLabel(token.surface, token.reading);
		if (
			!label ||
			/[\r\n]/u.test(label.surface) ||
			label.reading.length > 32_768
		)
			continue;
		const start = token.start + label.start;
		const end = start + Array.from(label.surface).length;
		if (start >= (ruby.at(-1)?.end ?? 0))
			ruby.push({ start, end, reading: label.reading });
	}
	return ruby;
}
