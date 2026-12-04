"""Exercise real decoding, seeking and Anki export through the public routes."""

import asyncio
import base64
import json
import shutil
import struct
import subprocess
import tempfile
from fractions import Fraction
from pathlib import Path
from typing import Any

import pytest
from httpx import AsyncClient, Response
from support_api import chat_client
from test_anki_export import _RecordingAnki  # pyright: ignore[reportPrivateUsage]
from test_video_import import LOCAL
from test_video_playback import imported

from app.api.anki import saved_gateway


def _run(*args: str) -> bytes:
    return subprocess.run(args, capture_output=True, check=True, timeout=30).stdout


def _tools(*required: str) -> tuple[str, str]:
    ffmpeg, ffprobe = shutil.which("ffmpeg"), shutil.which("ffprobe")
    if not ffmpeg or not ffprobe:
        pytest.skip("Local FFmpeg and FFprobe are required")
    entries = _run(ffmpeg, "-hide_banner", "-encoders").decode().splitlines()
    names = {fields[1] for line in entries if len(fields := line.split()) >= 2}
    if missing := set(required) - names:
        pytest.skip("Missing local FFmpeg encoder(s): " + ", ".join(sorted(missing)))
    return ffmpeg, ffprobe


def _info(ffprobe: str, path: Path) -> dict[str, Any]:
    return json.loads(
        _run(
            ffprobe,
            "-v",
            "error",
            "-show_streams",
            "-show_format",
            "-show_chapters",
            "-of",
            "json",
            str(path),
        )
    )


def _colors(ffmpeg: str, path: Path) -> list[tuple[int, int, int]]:
    pixels = _run(
        ffmpeg,
        "-v",
        "error",
        "-i",
        str(path),
        "-an",
        "-vf",
        "scale=1:1",
        "-pix_fmt",
        "rgb24",
        "-fps_mode",
        "passthrough",
        "-f",
        "rawvideo",
        "pipe:1",
    )
    return list(struct.iter_unpack("BBB", pixels))


def _frequency(ffmpeg: str, path: Path) -> float:
    pcm = _run(
        ffmpeg,
        "-v",
        "error",
        "-i",
        str(path),
        "-vn",
        "-map",
        "0:a:0",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "s16le",
        "pipe:1",
    )
    samples = [value for (value,) in struct.iter_unpack("<h", pcm)][1600:4800]
    assert len(samples) == 3200
    return sum(left < 0 <= right for left, right in zip(samples, samples[1:], strict=False)) * 5


async def _attachment(client: AsyncClient, material: str, kind: str, **arguments: int) -> Response:
    response = await client.post(
        f"/api/videos/{material}/anki-media/{kind}",
        json={"expected_binding_revision": 1, **arguments},
        headers=LOCAL,
    )
    assert response.status_code == 200, response.text
    suffix, mime = {
        "audio": ("mp3", "audio/mpeg"),
        "frame": ("jpg", "image/jpeg"),
        "clip": ("mp4", "video/mp4"),
    }[kind]
    assert (
        response.headers["content-type"] == mime and response.headers["cache-control"] == "no-store"
    )
    assert response.headers["x-video-binding-revision"] == "1"
    assert (
        response.headers["content-disposition"]
        == f'attachment; filename="video-{material}-{kind}.{suffix}"'
    )
    return response


@pytest.mark.asyncio
async def test_frame_strips_embedded_icc_profile(tmp_path: Path) -> None:
    ffmpeg, ffprobe = _tools("mjpeg")
    profile = base64.b64decode((Path(__file__).parent / "fixtures/video/srgb.icc.b64").read_bytes())
    jpeg = _run(
        ffmpeg,
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=red:s=64x48",
        "-frames:v",
        "1",
        "-c:v",
        "mjpeg",
        "-f",
        "image2pipe",
        "pipe:1",
    )
    segment = b"ICC_PROFILE\x00\x01\x01" + profile
    assert jpeg.startswith(b"\xff\xd8")
    source_frame = tmp_path / "source.jpg"
    source_frame.write_bytes(
        jpeg[:2] + b"\xff\xe2" + struct.pack(">H", len(segment) + 2) + segment + jpeg[2:]
    )
    original = tmp_path / "profile.mkv"
    _run(ffmpeg, "-v", "error", "-i", str(source_frame), "-c:v", "copy", str(original))
    assert profile in original.read_bytes()
    source_info = _run(ffprobe, "-v", "error", "-show_frames", "-of", "json", str(original))
    assert b'"ICC profile"' in source_info
    async with chat_client(tmp_path / "icc.db") as (client, _):
        _, material = await imported(client, original)
        frame = await _attachment(client, material, "frame", timestamp_ms=0)
        assert profile not in frame.content and b"ICC_PROFILE\x00" not in frame.content
        path = tmp_path / "exported.jpg"
        path.write_bytes(frame.content)
        (color,) = _colors(ffmpeg, path)
        assert color[0] > 200 and max(color[1:]) < 30


@pytest.mark.asyncio
async def test_real_multitrack_seek_frame_pts_and_export(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ffmpeg, ffprobe = _tools("libx264", "libmp3lame", "aac", "mjpeg", "pcm_s16le")
    original = tmp_path / "original.mkv"
    source: list[str] = []
    for color in ("red", "blue", "lime"):
        source += ["-f", "lavfi", "-i", f"color=c={color}:s=144x90:r=2:d=1"]
    for before, after in ((440, 770), (660, 990)):
        source += [
            "-f",
            "lavfi",
            "-i",
            rf"aevalsrc=0.3*sin(2*PI*if(lt(t\,1)\,{before}\,{after})*t):s=48000:d=3",
        ]
    metadata = "fixture-only-comment"
    chapters = tmp_path / "chapters.txt"
    chapters.write_text(
        f";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=3000\ntitle={metadata}\n"
    )
    _run(
        ffmpeg,
        "-v",
        "error",
        *source,
        "-i",
        str(chapters),
        "-filter_complex",
        "[0:v][1:v][2:v]concat=n=3:v=1:a=0,setsar=8/9[out]",
        "-map",
        "[out]",
        "-map",
        "3:a",
        "-map",
        "4:a",
        "-c:v",
        "libx264",
        "-g",
        "120",
        "-sc_threshold",
        "0",
        "-c:a",
        "pcm_s16le",
        "-map_chapters",
        "5",
        "-metadata",
        f"comment={metadata}",
        "-metadata:s:a:1",
        f"title={metadata}",
        "-output_ts_offset",
        "4",
        str(original),
    )
    original_info = _info(ffprobe, original)
    assert float(original_info["format"]["start_time"]) == 4 and original_info["chapters"]
    assert float(original_info["format"]["duration"]) == 7
    assert metadata in str(original_info["streams"])
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    async with chat_client(tmp_path / "test.db") as (client, app):
        _, material = await imported(client, original)
        audio, frame = await asyncio.gather(
            _attachment(
                client, material, "audio", start_ms=1150, end_ms=2250, audio_stream_index=2
            ),
            _attachment(client, material, "frame", timestamp_ms=1150),
        )
        clip = await _attachment(
            client, material, "clip", start_ms=1150, end_ms=2250, audio_stream_index=1
        )
        expired = await client.post(
            f"/api/videos/{material}/anki-media/clip",
            headers=LOCAL,
            json={"start_ms": 4500, "end_ms": 5500, "expected_binding_revision": 1},
        )
        assert expired.status_code == 422 and expired.json()["code"] == "media_range_invalid"
        tail = await _attachment(client, material, "clip", start_ms=2750, end_ms=2950)
        tail_file = tmp_path / "tail.mp4"
        tail_file.write_bytes(tail.content)
        tail_info = _info(ffprobe, tail_file)
        assert [
            Fraction(track["duration"]) for track in [*tail_info["streams"], tail_info["format"]]
        ] == [Fraction("0.2")] * 3
        (last_color,) = _colors(ffmpeg, tail_file)
        assert last_color[1] > 200 and max(last_color[::2]) < 30
        assert audio.headers["x-media-start-ms"] == clip.headers["x-media-start-ms"] == "1150"
        assert audio.headers["x-media-end-ms"] == clip.headers["x-media-end-ms"] == "2250"
        assert frame.headers["x-media-timestamp-ms"] == "1500"
        mock_anki = _RecordingAnki()
        app.dependency_overrides[saved_gateway] = lambda: mock_anki
        fields: list[dict[str, Any]] = [
            {"id": "word", "type": "text", "target_field": "Front", "value": "灰汁"}
        ]
        for response, kind, field in (
            (audio, "audio", "Audio"),
            (frame, "image", "Picture"),
            (clip, "video", "Video"),
        ):
            name = response.headers["content-disposition"].split('"')[1]
            path = tmp_path / name
            path.write_bytes(response.content)
            info = _info(ffprobe, path)
            assert metadata not in str(info) and not info["chapters"]
            if kind != "image":
                assert abs(_frequency(ffmpeg, path) - (990 if kind == "audio" else 770)) <= 6
                sound = next(
                    stream for stream in info["streams"] if stream["codec_type"] == "audio"
                )
                assert sound["channels"] == 1 and sound["codec_name"] == (
                    "mp3" if kind == "audio" else "aac"
                )
                assert float(sound["duration"]) == pytest.approx(1.1, abs=0.05)
            if kind != "audio":
                picture = info["streams"][0]
                assert (picture["width"], picture["height"]) == (128, 90)
                assert picture["sample_aspect_ratio"] == "1:1"
                colors = _colors(ffmpeg, path)
                assert colors[0][2] > 200 and max(colors[0][:2]) < 30
                if kind == "video":
                    assert all(
                        Fraction(track["duration"]) == Fraction("1.1")
                        for track in [*info["streams"], info["format"]]
                    )
                    assert colors[-1][1] > 200 and max(colors[-1][::2]) < 30
                    assert picture["codec_name"] == "h264" and picture["pix_fmt"] == "yuv420p"
                    assert len(colors) <= 3 and Fraction(picture["r_frame_rate"]) <= 2
            fields.append(
                {
                    "id": field.lower(),
                    "type": kind,
                    "target_field": field,
                    "value": {
                        "name": name,
                        "data_base64": base64.b64encode(response.content).decode(),
                    },
                }
            )
        receipt = await client.post(
            "/api/anki/export",
            json={
                "endpoint": mock_anki.endpoint,
                "profile": mock_anki.collection.profile,
                "deck": "日语::阅读",
                "deck_id": "14",
                "note_type": "阅读",
                "note_type_id": "57",
                "fields": fields,
            },
        )
        assert receipt.status_code == 200 and receipt.json()["status"] == "created", receipt.text
        assert {data for _, data in mock_anki.media.values()} == {
            audio.content,
            frame.content,
            clip.content,
        }
        end = await _attachment(client, material, "frame", timestamp_ms=2950)
        actual = int(end.headers["x-media-timestamp-ms"])
        assert actual == 2500
        last = tmp_path / "tail.jpg"
        last.write_bytes(end.content)
        assert _colors(ffmpeg, last)[0][1] > 200

        shifted_mp4 = tmp_path / "shifted.mp4"
        _run(
            ffmpeg,
            "-v",
            "error",
            "-i",
            str(original),
            "-map",
            "0:v:0",
            "-map_chapters",
            "-1",
            "-c:v",
            "copy",
            "-output_ts_offset",
            "7",
            str(shifted_mp4),
        )
        assert Fraction(_info(ffprobe, shifted_mp4)["format"]["start_time"]) == 7
        _, shifted_material = await imported(client, shifted_mp4)
        shifted = await _attachment(client, shifted_material, "clip", start_ms=1150, end_ms=2250)
        shifted_file = tmp_path / "shifted-clip.mp4"
        shifted_file.write_bytes(shifted.content)
        blue, _, green = _colors(ffmpeg, shifted_file)
        assert blue[2] > 200 and green[1] > 200
    assert not await asyncio.to_thread(lambda: list(tmp_path.glob("folio-j-anki-*")))


@pytest.mark.asyncio
@pytest.mark.parametrize("short_audio", [False, True])
async def test_unequal_track_lengths(tmp_path: Path, short_audio: bool) -> None:
    ffmpeg, _ = _tools("libx264", "aac", "pcm_s16le", "libmp3lame", "mjpeg")
    original = tmp_path / "unequal-tracks.mkv"
    _run(
        ffmpeg,
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        f"color=blue:s=64x48:r=30:d={3 if short_audio else 1}",
        "-f",
        "lavfi",
        "-i",
        f"sine=duration={1 if short_audio else 3}",
        "-c:v",
        "libx264",
        "-c:a",
        "pcm_s16le",
        str(original),
    )
    async with chat_client(tmp_path / "tracks.db") as (client, _):
        _, material = await imported(client, original)
        if short_audio:
            await _attachment(client, material, "clip", start_ms=500, end_ms=1500)
            frame = await _attachment(client, material, "frame", timestamp_ms=2990)
            assert int(frame.headers["x-media-timestamp-ms"]) >= 2960
        kind = "audio" if short_audio else "clip"
        response = await client.post(
            f"/api/videos/{material}/anki-media/{kind}",
            headers=LOCAL,
            json={"start_ms": 2200, "end_ms": 2500, "expected_binding_revision": 1},
        )
        assert response.status_code == 502 and response.json()["code"] == "media_extract_failed"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("size", "fps", "encoder", "pix_fmt", "jpeg_size", "mp4_size"),
    [
        ("360x960", 24, "libx265", "yuv420p10le", (320, 960), (240, 720)),
        ("1800x900", 60, "libx264", "yuv420p", (1280, 720), (1280, 720)),
    ],
)
async def test_real_silent_video_display_geometry_and_fps(
    tmp_path: Path,
    size: str,
    fps: int,
    encoder: str,
    pix_fmt: str,
    jpeg_size: tuple[int, int],
    mp4_size: tuple[int, int],
) -> None:
    ffmpeg, ffprobe = _tools(encoder, "libx264", "mjpeg")
    if pix_fmt not in _run(ffmpeg, "-hide_banner", "-h", "encoder=" + encoder).decode():
        pytest.skip(f"{encoder} lacks {pix_fmt} input support")
    original = tmp_path / "silent.mkv"
    extra = (
        ["-x265-params", "pools=1:frame-threads=1:log-level=error"] if encoder == "libx265" else []
    )
    _run(
        ffmpeg,
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        f"color=c=red:s={size}:r={fps}:d=1",
        "-vf",
        "setsar=8/9",
        "-c:v",
        encoder,
        "-threads",
        "2",
        *extra,
        "-pix_fmt",
        pix_fmt,
        str(original),
    )
    assert _info(ffprobe, original)["streams"][0]["pix_fmt"] == pix_fmt
    async with chat_client(tmp_path / "silent.db") as (client, _):
        _, material = await imported(client, original)
        picture = await _attachment(client, material, "frame", timestamp_ms=100)
        clip = await _attachment(client, material, "clip", start_ms=0, end_ms=1000)
        for response, name, expected in (
            (picture, "frame.jpg", jpeg_size),
            (clip, "clip.mp4", mp4_size),
        ):
            path = tmp_path / name
            path.write_bytes(response.content)
            (stream,) = _info(ffprobe, path)["streams"]
            assert (stream["width"], stream["height"]) == expected
            assert stream["sample_aspect_ratio"] == "1:1"
            if name.endswith("mp4"):
                assert stream["pix_fmt"] == "yuv420p" and Fraction(stream["avg_frame_rate"]) == min(
                    fps, 30
                )


@pytest.mark.asyncio
async def test_clip_60fps_scene_cut_keeps_in_range_first_frame(tmp_path: Path) -> None:
    ffmpeg, ffprobe = _tools("libx264")
    original = tmp_path / "cut-60fps.mp4"
    _run(
        ffmpeg,
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=red:s=64x64:r=60:d=0.05",
        "-f",
        "lavfi",
        "-i",
        "color=c=lime:s=64x64:r=60:d=0.15",
        "-filter_complex",
        "[0:v][1:v]concat=n=2:v=1:a=0",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-r",
        "60",
        str(original),
    )
    async with chat_client(tmp_path / "cut-60fps.db") as (client, _):
        _, material = await imported(client, original)
        clip = await _attachment(client, material, "clip", start_ms=60, end_ms=64)
        out = tmp_path / "cut-60-64.mp4"
        out.write_bytes(clip.content)
        info = _info(ffprobe, out)
        (stream,) = info["streams"]
        assert Fraction(stream["duration"]) == Fraction("0.004")
        assert Fraction(info["format"]["duration"]) == Fraction("0.004")
        (first_color,) = _colors(ffmpeg, out)
        assert first_color[1] > 200 and max(first_color[::2]) < 30
