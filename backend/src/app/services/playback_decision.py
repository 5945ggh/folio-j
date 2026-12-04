"""Choose a playback mode and map a proxy decision to FFmpeg output options."""

import re
from collections.abc import Set
from dataclasses import dataclass
from typing import Literal

from app.video_schemas import (
    BrowserPlaybackCapabilities,
    PlaybackAudioStream,
    PlaybackProfile,
    SubtitleOnlyReason,
    VideoCodecTier,
    VideoProbeInfo,
    VideoStreamInfo,
)

_CONTENT_TYPES = {
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mkv": "video/x-matroska",
}
_PROBE_FORMATS = {
    ".mp4": {"mp4", "mov"},
    ".webm": {"webm"},
    ".mkv": {"matroska"},
}
_HIGH_BIT_PIX_FMT = re.compile(r"(9|10|12|14|16)(?:le|be)$")
_HIGH_BIT_PROFILE = re.compile(r"(?<!\d)(9|10|12|14|16)(?!\d)")
_EIGHT_BIT_PIX_FMTS = {"yuv420p", "yuvj420p", "nv12", "nv21"}
_H264_EIGHT_BIT_PROFILES = {"baseline", "constrained baseline", "main", "extended", "high"}


@dataclass(frozen=True, slots=True)
class PlaybackDecision:
    mode: Literal["direct", "proxy", "subtitle_only"]
    audio_streams: list[PlaybackAudioStream]
    selected_audio_stream: int | None
    content_type: str | None = None
    profile: PlaybackProfile | None = None
    video_stream_index: int | None = None
    video_tier: VideoCodecTier | None = None
    reason: SubtitleOnlyReason | None = None
    message: str | None = None


def _video_tier(stream: VideoStreamInfo) -> VideoCodecTier | None:
    if stream.codec_name == "vp9":
        return "vp9"
    if stream.codec_name == "av1":
        return "av1"
    if stream.codec_name not in {"h264", "hevc"}:
        return None

    pix_fmt = (stream.pix_fmt or "").lower()
    profile = (stream.profile or "").lower()
    pix_depth = _HIGH_BIT_PIX_FMT.search(pix_fmt)
    high_depths = _HIGH_BIT_PROFILE.findall(profile)
    if pix_depth is not None:
        high_depths.append(pix_depth.group(1))
    if any(int(depth) > 10 for depth in high_depths):
        return None
    has_high_bit_depth = bool(high_depths)
    if stream.codec_name == "h264":
        if not has_high_bit_depth and (
            pix_fmt in _EIGHT_BIT_PIX_FMTS or profile in _H264_EIGHT_BIT_PROFILES
        ):
            return "h264_8bit"
        return "h264_10bit"
    if not has_high_bit_depth and (
        pix_fmt in _EIGHT_BIT_PIX_FMTS or profile in {"main", "main still picture"}
    ):
        return "hevc_8bit"
    return "hevc_10bit"


def select_media_streams(
    probe: VideoProbeInfo, preferred_audio: int | None
) -> tuple[VideoStreamInfo | None, VideoStreamInfo | None, VideoStreamInfo | None]:
    """Return the main picture, default audio and preferred-or-default audio."""
    video = next(
        (
            stream
            for stream in probe.streams
            if stream.codec_type == "video" and not stream.attached_pic
        ),
        None,
    )
    audio = [stream for stream in probe.streams if stream.codec_type == "audio"]
    default = next((stream for stream in audio if stream.is_default), audio[0] if audio else None)
    selected = next((stream for stream in audio if stream.index == preferred_audio), default)
    return video, default, selected


def decide_playback(
    probe: VideoProbeInfo,
    suffix: str,
    preferred_audio_stream_index: int | None,
    capabilities: BrowserPlaybackCapabilities,
    *,
    force_transcode: bool = False,
    ffmpeg_available: bool = True,
    encoders: Set[str] = frozenset(),
) -> PlaybackDecision:
    """Combine file and browser capability snapshots without accessing either one."""
    audio_streams = [
        PlaybackAudioStream(
            index=stream.index,
            codec_name=stream.codec_name,
            channels=stream.channels,
            language=stream.language,
            title=stream.title,
            is_default=stream.is_default,
        )
        for stream in probe.streams
        if stream.codec_type == "audio"
    ]
    video, default_audio, selected_audio = select_media_streams(probe, preferred_audio_stream_index)
    selected_index = selected_audio.index if selected_audio is not None else None
    suffix = suffix.lower()
    if probe.status != "available" or video is None or suffix not in _CONTENT_TYPES:
        return PlaybackDecision(
            mode="subtitle_only",
            audio_streams=audio_streams,
            selected_audio_stream=selected_index,
            reason="unsupported_media",
            message="无法确认视频轨道，请检查本机文件和 FFprobe 设置。",
        )

    video_tier = _video_tier(video)
    browser = {
        ".mp4": capabilities.mp4,
        ".webm": capabilities.webm,
        ".mkv": capabilities.mkv,
    }[suffix]
    probe_formats = set((probe.format_name or "").split(","))
    if (
        not force_transcode
        and bool(probe_formats & _PROBE_FORMATS[suffix])
        and video_tier in browser.video
        and selected_audio == default_audio
        and (selected_audio is None or selected_audio.codec_name in browser.audio)
    ):
        return PlaybackDecision(
            mode="direct",
            audio_streams=audio_streams,
            selected_audio_stream=selected_index,
            content_type=_CONTENT_TYPES[suffix],
            video_stream_index=video.index,
            video_tier=video_tier,
        )

    copy_video = not force_transcode and video_tier in capabilities.mp4.video
    if not force_transcode and (
        (not copy_video and "h264_8bit" not in capabilities.mp4.video)
        or (selected_audio is not None and "aac" not in capabilities.mp4.audio)
    ):
        return PlaybackDecision(
            mode="subtitle_only",
            audio_streams=audio_streams,
            selected_audio_stream=selected_index,
            reason="unsupported_media",
            message="当前浏览器不支持此视频所需的 MP4 代理格式。",
        )

    if not ffmpeg_available:
        return PlaybackDecision(
            mode="subtitle_only",
            audio_streams=audio_streams,
            selected_audio_stream=selected_index,
            reason="ffmpeg_unavailable",
            message="此视频需要 FFmpeg，请在媒体工具设置中配置可用的 FFmpeg。",
        )

    profile: PlaybackProfile = "remux_aac" if copy_video else "transcode_h264_aac"
    required: list[str] = []
    if profile == "transcode_h264_aac":
        required.append("libx264")
    if selected_audio is not None:
        required.append("aac")
    missing = [encoder for encoder in required if encoder not in encoders]
    if missing:
        return PlaybackDecision(
            mode="subtitle_only",
            audio_streams=audio_streams,
            selected_audio_stream=selected_index,
            reason="transcode_unavailable",
            message=f"当前 FFmpeg 缺少所需编码器（{'、'.join(missing)}），请在媒体工具设置中更换。",
        )

    return PlaybackDecision(
        mode="proxy",
        audio_streams=audio_streams,
        selected_audio_stream=selected_index,
        content_type="video/mp4",
        profile=profile,
        video_stream_index=video.index,
        video_tier=video_tier,
    )


def build_playback_arguments(decision: PlaybackDecision) -> list[str]:
    """Return output options; the caller supplies the input and output paths."""
    if decision.mode != "proxy" or decision.profile is None or decision.video_stream_index is None:
        raise ValueError("A proxy playback decision is required")

    arguments = ["-map", f"0:{decision.video_stream_index}"]
    if decision.selected_audio_stream is None:
        arguments += ["-an"]
    else:
        arguments += [
            "-map",
            f"0:{decision.selected_audio_stream}",
            "-c:a",
            "aac",
            "-b:a",
            "160k",
            "-ac",
            "2",
        ]

    if decision.profile == "remux_aac":
        arguments += ["-c:v", "copy"]
        if decision.video_tier in {"hevc_8bit", "hevc_10bit"}:
            arguments += ["-tag:v", "hvc1"]
    else:
        arguments += [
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
        ]
    return [*arguments, "-sn", "-dn", "-movflags", "+faststart", "-f", "mp4"]
