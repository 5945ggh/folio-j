"""Exercise playback conversion arguments against local FFmpeg and FFprobe."""

import shutil
import subprocess
from pathlib import Path
from threading import Event

import pytest

from app.media_tools_schemas import MediaToolSettings
from app.services.media_tools import inspect_video
from app.services.playback_decision import build_playback_arguments, decide_playback
from app.video_schemas import BrowserPlaybackCapabilities, ContainerPlaybackCapabilities


def test_transcode_pads_odd_dimensions_for_h264(tmp_path: Path) -> None:
    ffmpeg = shutil.which("ffmpeg")
    ffprobe = shutil.which("ffprobe")
    if ffmpeg is None or ffprobe is None:
        pytest.skip("local FFmpeg/FFprobe not installed")
    encoder_list = subprocess.run(
        [ffmpeg, "-hide_banner", "-encoders"],
        capture_output=True,
        text=True,
        timeout=10,
        check=True,
    ).stdout
    if " libx264 " not in encoder_list or " ffv1 " not in encoder_list:
        pytest.skip("local FFmpeg lacks libx264 or FFV1")

    source = tmp_path / "odd.mkv"
    output = tmp_path / "proxy.mp4"
    subprocess.run(
        [
            ffmpeg,
            "-v",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=33x35:rate=5",
            "-frames:v",
            "2",
            "-c:v",
            "ffv1",
            str(source),
        ],
        timeout=10,
        check=True,
    )
    settings = MediaToolSettings(
        ffmpeg_path=ffmpeg, ffprobe_path=ffprobe, revision=0, updated_at=None
    )
    probe = inspect_video(settings, source, Event())
    assert probe.status == "available"
    (source_video,) = probe.streams
    assert (source_video.width, source_video.height) == (33, 35)

    empty = ContainerPlaybackCapabilities(video=[], audio=[])
    capabilities = BrowserPlaybackCapabilities(
        mp4=ContainerPlaybackCapabilities(video=["h264_8bit"], audio=[]), mkv=empty, webm=empty
    )
    decision = decide_playback(probe, source.suffix, None, capabilities, encoders={"libx264"})
    assert (decision.mode, decision.profile) == ("proxy", "transcode_h264_aac")
    subprocess.run(
        [
            ffmpeg,
            "-v",
            "error",
            "-nostdin",
            "-i",
            str(source),
            *build_playback_arguments(decision),
            str(output),
        ],
        timeout=10,
        check=True,
    )
    converted = inspect_video(settings, output, Event())
    assert converted.status == "available"
    (video,) = converted.streams
    assert (video.codec_name, video.pix_fmt) == ("h264", "yuv420p")
    assert (video.width, video.height) == (34, 36)
