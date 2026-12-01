import assert from "node:assert/strict";
import test from "node:test";
import {
	returnDestination,
	returnState,
	settingsPageReturn,
	settingsReturnState,
} from "../navigation.ts";

test("video settings preserve the default video catalog and exact playback URL", () => {
	const state = settingsReturnState(
		{
			pathname: "/materials/video/",
			search: "?entry=playlist",
			hash: "#subtitles",
			state: undefined,
		},
		"video",
	);
	const mediaTools = settingsReturnState({
		pathname: "/settings",
		search: "?section=media-tools",
		hash: "",
		state,
	});
	assert.deepEqual(mediaTools, state);
	const video = settingsPageReturn(mediaTools);
	assert.equal(video?.to, "/materials/video?entry=playlist#subtitles");
	assert.equal(video.label, "观看");
	assert.deepEqual(returnDestination(video.state), {
		to: "/materials?type=video",
		label: "素材库",
	});
});

test("video details round trips keep the originating filtered catalog", () => {
	const catalog = {
		to: "/materials?type=video&sort=title&page=3",
		label: "素材库",
	};
	const video = { to: "/materials/video", label: "观看" };
	const details = { to: `${video.to}/details`, label: "视频详情" };
	const fromVideo = returnDestination(returnState(video, catalog, details.to));
	const fromDetails = returnDestination(
		returnState(details, fromVideo, video.to),
	);
	assert.equal(fromDetails.to, details.to);
	assert.deepEqual(returnDestination(fromDetails.state), catalog);
	const reenteredDetails = returnDestination(
		returnState(video, fromDetails, details.to),
	);
	assert.equal(reenteredDetails.to, video.to);
	assert.deepEqual(returnDestination(reenteredDetails.state), catalog);
});
