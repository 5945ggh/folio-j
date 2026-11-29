"""Playback plans use the selected streams and declared container capabilities."""

import pytest
from pydantic import ValidationError

from app.services.playback_decision import build_playback_arguments, decide_playback
from app.video_schemas import (
    AudioCodec,
    BrowserPlaybackCapabilities,
    ContainerPlaybackCapabilities,
    PlaybackPlanRequest,
    VideoCodecTier,
    VideoProbeInfo,
    VideoStreamInfo,
)


def _container(
    video: list[VideoCodecTier] | None = None, audio: list[AudioCodec] | None = None
) -> ContainerPlaybackCapabilities:
    return ContainerPlaybackCapabilities(video=video or [], audio=audio or [])


def _browser(
    *,
    mp4: ContainerPlaybackCapabilities | None = None,
    webm: ContainerPlaybackCapabilities | None = None,
    mkv: ContainerPlaybackCapabilities | None = None,
) -> BrowserPlaybackCapabilities:
    return BrowserPlaybackCapabilities(
        mp4=mp4 or _container(), webm=webm or _container(), mkv=mkv or _container()
    )


def _probe(format_name: str, *streams: VideoStreamInfo) -> VideoProbeInfo:
    return VideoProbeInfo(status="available", format_name=format_name, streams=list(streams))


def _video(codec: str, pix_fmt: str | None = None, profile: str | None = None) -> VideoStreamInfo:
    return VideoStreamInfo(
        index=4, codec_type="video", codec_name=codec, pix_fmt=pix_fmt, profile=profile
    )


@pytest.mark.parametrize(
    ("suffix", "format_name", "source_video", "source_audio", "content_type", "browser"),
    [
        (
            ".MP4",
            "mov,mp4,m4a,3gp,3g2,mj2",
            _video("h264", "yuv420p"),
            "aac",
            "video/mp4",
            _browser(mp4=_container(["h264_8bit"], ["aac"])),
        ),
        (
            ".webm",
            "matroska,webm",
            _video("vp9"),
            "opus",
            "video/webm",
            _browser(webm=_container(["vp9"], ["opus"])),
        ),
        (
            ".mkv",
            "matroska,webm",
            _video("hevc", profile="Main 10"),
            "flac",
            "video/x-matroska",
            _browser(mkv=_container(["hevc_10bit"], ["flac"])),
        ),
    ],
)
def test_direct_uses_container_and_codec_pair_without_ffmpeg(
    suffix: str,
    format_name: str,
    source_video: VideoStreamInfo,
    source_audio: str,
    content_type: str,
    browser: BrowserPlaybackCapabilities,
) -> None:
    audio = VideoStreamInfo(index=5, codec_type="audio", codec_name=source_audio)
    decision = decide_playback(
        _probe(format_name, source_video, audio), suffix, None, browser, ffmpeg_available=False
    )
    assert (decision.mode, decision.content_type, decision.profile) == (
        "direct",
        content_type,
        None,
    )
    assert decision.selected_audio_stream == 5


def test_selected_audio_and_main_video_control_remux_maps() -> None:
    cover = VideoStreamInfo(index=0, codec_type="video", codec_name="mjpeg", attached_pic=True)
    foreign = VideoStreamInfo(index=2, codec_type="audio", codec_name="aac", language="eng")
    japanese = VideoStreamInfo(
        index=8,
        codec_type="audio",
        codec_name="flac",
        channels=6,
        language="jpn",
        title="日本語",
        is_default=True,
    )
    later_video = VideoStreamInfo(index=9, codec_type="video", codec_name="av1", is_default=True)
    probe = _probe("matroska,webm", cover, foreign, _video("hevc", "p010le"), japanese, later_video)
    browser = _browser(
        mp4=_container(["hevc_10bit"], ["aac"]), mkv=_container(["hevc_10bit"], ["flac", "aac"])
    )
    default = decide_playback(probe, ".mkv", 91, browser)
    assert (default.mode, default.selected_audio_stream, default.video_stream_index) == (
        "direct",
        8,
        4,
    )
    assert default.audio_streams[1].model_dump() == {
        "index": 8,
        "codec_name": "flac",
        "channels": 6,
        "language": "jpn",
        "title": "日本語",
        "is_default": True,
    }

    alternate = decide_playback(probe, ".mkv", 2, browser, encoders={"aac"})
    assert (alternate.mode, alternate.profile, alternate.selected_audio_stream) == (
        "proxy",
        "remux_aac",
        2,
    )
    assert build_playback_arguments(alternate) == [
        "-map",
        "0:4",
        "-map",
        "0:2",
        "-c:a",
        "aac",
        "-b:a",
        "160k",
        "-ac",
        "2",
        "-c:v",
        "copy",
        "-tag:v",
        "hvc1",
        "-sn",
        "-dn",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
    ]


def test_unsupported_container_or_audio_uses_mp4_proxy_when_video_can_be_copied() -> None:
    video = _video("h264", profile="High")
    audio = VideoStreamInfo(index=6, codec_type="audio", codec_name="dts")
    browser = _browser(mp4=_container(["h264_8bit"], ["aac"]))

    for suffix, format_name in [(".mp4", "mov,mp4"), (".mkv", "matroska,webm")]:
        decision = decide_playback(
            _probe(format_name, video, audio), suffix, None, browser, encoders={"aac"}
        )
        assert (decision.mode, decision.profile, decision.content_type) == (
            "proxy",
            "remux_aac",
            "video/mp4",
        )


def test_silent_video_remux_does_not_require_an_audio_encoder() -> None:
    decision = decide_playback(
        _probe("matroska,webm", _video("h264", "yuv420p")),
        ".mkv",
        None,
        _browser(mp4=_container(["h264_8bit"])),
    )
    assert (decision.mode, decision.profile, decision.selected_audio_stream) == (
        "proxy",
        "remux_aac",
        None,
    )
    arguments = build_playback_arguments(decision)
    assert "-an" in arguments and "-c:a" not in arguments


@pytest.mark.parametrize(
    "video",
    [
        _video("h264", "yuv420p", "High 10"),
        _video("hevc", "yuv420p10le", "Main"),
        _video("hevc", "yuv420p12le", "Main"),
        _video("h264"),
    ],
)
def test_either_high_bit_signal_blocks_an_eight_bit_only_browser(video: VideoStreamInfo) -> None:
    browser = _browser(mp4=_container(["h264_8bit", "hevc_8bit"]))
    decision = decide_playback(_probe("mp4", video), ".mp4", None, browser, encoders={"libx264"})

    assert (decision.mode, decision.profile, decision.selected_audio_stream) == (
        "proxy",
        "transcode_h264_aac",
        None,
    )
    assert build_playback_arguments(decision) == [
        "-map",
        "0:4",
        "-an",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "21",
        "-vf",
        "pad=ceil(iw/2)*2:ceil(ih/2)*2",
        "-pix_fmt",
        "yuv420p",
        "-sn",
        "-dn",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
    ]


@pytest.mark.parametrize(
    ("video", "ten_bit_tier"),
    [
        (_video("hevc", "yuv420p12le", "Rext"), "hevc_10bit"),
        (_video("h264", "yuv444p14le", "High 4:4:4 Predictive"), "h264_10bit"),
        (_video("hevc", profile="Main 12"), "hevc_10bit"),
    ],
)
@pytest.mark.parametrize(("suffix", "format_name"), [(".mp4", "mp4"), (".mkv", "matroska,webm")])
def test_known_depth_above_ten_requires_transcoding(
    video: VideoStreamInfo, ten_bit_tier: VideoCodecTier, suffix: str, format_name: str
) -> None:
    browser = _browser(mp4=_container(["h264_8bit", ten_bit_tier]))
    decision = decide_playback(
        _probe(format_name, video), suffix, None, browser, encoders={"libx264"}
    )
    assert (decision.mode, decision.profile) == ("proxy", "transcode_h264_aac")


@pytest.mark.parametrize(
    ("video", "mp4"),
    [
        (_video("h264", "yuv420p"), _container(["h264_8bit"], ["opus"])),
        (_video("vp9"), _container(["hevc_10bit"], ["aac"])),
    ],
    ids=["mp4-aac-missing", "mp4-h264-missing"],
)
def test_automatic_proxy_requires_browser_support_for_its_output(
    video: VideoStreamInfo, mp4: ContainerPlaybackCapabilities
) -> None:
    audio = VideoStreamInfo(index=1, codec_type="audio", codec_name="opus")
    probe = _probe("matroska,webm", video, audio)
    browser = _browser(mp4=mp4)
    encoders = {"libx264", "aac"}
    decision = decide_playback(probe, ".mkv", None, browser, encoders=encoders)
    assert (decision.mode, decision.reason) == ("subtitle_only", "unsupported_media")
    assert decision.selected_audio_stream == 1

    forced = decide_playback(probe, ".mkv", None, browser, force_transcode=True, encoders=encoders)
    assert (forced.mode, forced.profile) == ("proxy", "transcode_h264_aac")


@pytest.mark.parametrize("audio", [False, True])
def test_force_transcode_bypasses_direct_and_remux(audio: bool) -> None:
    video = _video("h264", "yuv420p")
    sound = VideoStreamInfo(index=1, codec_type="audio", codec_name="aac")
    probe = _probe("mp4", video, sound) if audio else _probe("mp4", video)
    browser = _browser(mp4=_container(["h264_8bit"], ["aac"]))
    decision = decide_playback(
        probe, ".mp4", None, browser, force_transcode=True, encoders={"libx264", "aac"}
    )
    assert (decision.mode, decision.profile) == ("proxy", "transcode_h264_aac")
    # After a browser decode error, explicit fallback can try the baseline even
    # if its capability report did not advertise it.
    forced = decide_playback(
        probe, ".mp4", None, _browser(), force_transcode=True, encoders={"libx264", "aac"}
    )
    assert (forced.mode, forced.profile) == ("proxy", "transcode_h264_aac")


def test_playback_reports_specific_unavailable_requirements() -> None:
    probe = _probe(
        "matroska,webm",
        _video("vp9"),
        VideoStreamInfo(index=5, codec_type="audio", codec_name="opus"),
    )
    browser = _browser(mp4=_container(["h264_8bit"], ["aac"]))
    missing_tool = decide_playback(probe, ".mkv", None, browser, ffmpeg_available=False)
    assert (missing_tool.mode, missing_tool.reason) == ("subtitle_only", "ffmpeg_unavailable")
    for have, need in [("aac", "libx264"), ("libx264", "aac")]:
        missing_encoder = decide_playback(probe, ".mkv", None, browser, encoders={have})
        assert (missing_encoder.mode, missing_encoder.reason) == (
            "subtitle_only",
            "transcode_unavailable",
        )
        assert (
            missing_encoder.message
            and need in missing_encoder.message
            and have not in missing_encoder.message
        )
    assert decide_playback(VideoProbeInfo(), ".mkv", None, browser).reason == "unsupported_media"


def test_browser_capability_input_is_closed() -> None:
    browser = _browser().model_dump()
    assert PlaybackPlanRequest.model_validate({"capabilities": browser}).force_transcode is False
    invalid_capabilities: list[dict[str, object]] = [
        {**browser, "avi": {"video": [], "audio": []}},
        {**browser, "mp4": {"video": ["h264"], "audio": []}},
        {**browser, "mp4": {"video": [], "audio": ["dts"]}},
        {**browser, "mp4": {"video": [], "audio": [], "external": True}},
    ]
    for invalid in invalid_capabilities:
        with pytest.raises(ValidationError):
            PlaybackPlanRequest.model_validate({"capabilities": invalid})
    with pytest.raises(ValidationError):
        PlaybackPlanRequest.model_validate({"capabilities": browser, "force_transcode": "true"})
