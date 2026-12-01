import assert from "node:assert/strict";
import test from "node:test";
import {
	catalogScrollSearch,
	readSourceContentLocation,
	sourceEntrySearch,
	sourceOverviewDestination,
	sourceViewSearch,
	updateCatalogSearch,
} from "./state.ts";

const sourceSearch = "sq=架构&ssort=updated_at&sorder=desc&spage=2";
const preferences = (scope: string) =>
	scope === "sort-source-books-source-a"
		? "sort=created_at&order=desc"
		: "sort=updated_at&order=asc";

test("switching Source tabs clears both material pages and content filters but preserves directory state", () => {
	const search = `${sourceSearch}&view=materials&q=本&status=completed&page=3&videoPage=2&extra=keep`;
	const next = new URLSearchParams(sourceViewSearch(search, "segments"));
	assert.equal(next.get("view"), "segments");
	for (const key of ["page", "videoPage", "q", "status"])
		assert.equal(next.has(key), false);
	for (const [key, value] of new URLSearchParams(sourceSearch))
		assert.equal(next.get(key), value);
	assert.equal(next.get("extra"), "keep");
	const filtered = new URLSearchParams(
		updateCatalogSearch(search, { q: "雨" }),
	);
	assert.equal(filtered.has("page"), false);
	assert.equal(filtered.has("videoPage"), false);
	assert.equal(filtered.get("spage"), "2");
});
test("source content normalization preserves explicit URLs and is idempotent", () => {
	const explicit = `${sourceSearch}&view=segments&q=雨&page=2&sort=created_at&order=desc`;
	const first = readSourceContentLocation(explicit, "source-a", preferences);
	assert.equal(first.view, "segments");
	assert.equal(new URLSearchParams(first.search).get("sort"), "created_at");
	assert.equal(new URLSearchParams(first.search).get("order"), "desc");
	assert.deepEqual(
		readSourceContentLocation(first.search, "source-a", preferences),
		first,
	);
	const invalid = readSourceContentLocation(
		"view=segments&sort=title&order=bad",
		"source-a",
		preferences,
	);
	assert.equal(new URLSearchParams(invalid.search).get("sort"), "created_at");
	assert.equal(new URLSearchParams(invalid.search).get("order"), "asc");
});

test("legacy entry and book windows keep their meaning while switching Source clears content state", () => {
	const entry = sourceEntrySearch("q=旧&sq=&page=2&spage=3");
	const destination = sourceOverviewDestination(
		"source-b",
		`${entry}&view=analyses&q=正文&expanded=book`,
	);
	const location = readSourceContentLocation(
		destination.split("?")[1] ?? "",
		"source-b",
		() => {
			assert.fail("overview must not consult a content sort preference");
		},
	);
	assert.equal(location.view, "overview");
	assert.equal(new URLSearchParams(location.search).has("expanded"), false);
	assert.equal(new URLSearchParams(location.search).get("spage"), "3");
	assert.equal(new URLSearchParams(location.search).has("q"), false);
	const legacy = readSourceContentLocation(
		"expanded=book&q=本",
		"source-a",
		preferences,
	);
	assert.equal(legacy.view, "materials");
	assert.equal(new URLSearchParams(legacy.search).has("expanded"), false);
	assert.equal(new URLSearchParams(legacy.search).get("q"), "本");
	const explicit = readSourceContentLocation(
		"view=analyses&expanded=book",
		"source-a",
		preferences,
	);
	assert.equal(explicit.view, "analyses");
	assert.equal(new URLSearchParams(explicit.search).has("expanded"), false);
});

test("legacy video links restore the correct group page and keep explicit sort and directory filters", () => {
	const legacy = `${sourceSearch}&expanded=video&q=雨&page=4&sort=created_at&order=asc`;
	const location = readSourceContentLocation(legacy, "source-a", preferences);
	const params = new URLSearchParams(location.search);
	assert.equal(location.view, "materials");
	assert.equal(params.get("videoPage"), "4");
	assert.equal(params.has("page"), false);
	assert.equal(params.has("expanded"), false);
	assert.equal(params.get("spage"), "2");
	assert.equal(params.get("q"), "雨");
	assert.equal(params.get("order"), "asc");
	assert.deepEqual(
		readSourceContentLocation(location.search, "source-a", preferences),
		location,
	);
	assert.equal(
		catalogScrollSearch(location.search),
		catalogScrollSearch(`${location.search}&sq=別`),
	);
});
