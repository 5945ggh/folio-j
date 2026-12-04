"""Video subtitle import, preview and local media binding routes."""

import json
from collections.abc import Callable, Coroutine
from typing import Annotated, Any, Literal, Never

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from fastapi.routing import APIRoute
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.requests import ClientDisconnect
from starlette.types import Message

from app.analysis_schemas import AnalysisValidationErrorResponse
from app.api.local_access import require_local_request
from app.db import get_session
from app.readings_schemas import MaterialReadingsResponse
from app.services import video_anki_media, video_playback, video_player, videos
from app.services.subtitles import SubtitlePreview
from app.video_player_schemas import (
    VideoBindingPreferencesUpdate,
    VideoPlaybackPosition,
    VideoPlaybackPositionUpdate,
    VideoPlayerBinding,
    VideoPlayerResponse,
)
from app.video_schemas import (
    MAX_BASE64_CHARS,
    LocalSubtitle,
    PlaybackJobResponse,
    PlaybackPlanRequest,
    PlaybackPlanResponse,
    SubtitlePreviewInput,
    VideoAnkiFrameInput,
    VideoAnkiMediaErrorResponse,
    VideoAnkiRangeInput,
    VideoBindingInput,
    VideoImportInput,
    VideoImportReceipt,
)


class _VideoRoute(APIRoute):
    """Bound the actual incoming body before FastAPI assembles and parses JSON."""

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handle = super().get_route_handler()

        async def bounded(request: Request) -> Response:
            remaining = 2 * MAX_BASE64_CHARS + 1024 * 1024

            async def receive() -> Message:
                nonlocal remaining
                message = await request.receive()
                remaining -= len(message.get("body", b""))
                if remaining < 0:
                    raise HTTPException(413, "字幕上传超过请求大小限制")
                return message

            return await handle(Request(request.scope, receive))

        return bounded


router = APIRouter(prefix="/api", route_class=_VideoRoute)
Session = Annotated[AsyncSession, Depends(get_session)]


MAX_ANKI_SLICE_REQUEST_BYTES = 16 * 1024


def _reject_json_constant(token: str) -> Never:
    raise ValueError(f"Unsupported JSON constant: {token}")


class _AnkiMediaRoute(APIRoute):
    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handle = super().get_route_handler()

        async def handle_local(request: Request) -> Response:
            try:
                await require_local_request(request)
            except HTTPException as exc:
                raise video_anki_media.MediaError("local_access_denied") from exc
            remaining = MAX_ANKI_SLICE_REQUEST_BYTES

            async def receive() -> Message:
                nonlocal remaining
                message = await request.receive()
                remaining -= len(message.get("body", b""))
                if remaining < 0:
                    raise video_anki_media.MediaError("media_request_too_large")
                return message

            bounded = Request(request.scope, receive)
            try:
                raw_body = await bounded.body()
                json.loads(raw_body.decode("utf-8"), parse_constant=_reject_json_constant)
            except (ValueError, RecursionError) as exc:
                raise video_anki_media.MediaError("media_invalid_json") from exc
            except ClientDisconnect as exc:
                raise video_anki_media.MediaError("media_cancelled") from exc
            return await handle(bounded)

        return handle_local


_anki_media = APIRouter(
    prefix="/videos/{material_id}/anki-media",
    route_class=_AnkiMediaRoute,
)


def _media_responses(kind: video_anki_media.Kind) -> dict[int | str, dict[str, Any]]:
    _, mime = video_anki_media.FORMATS[kind]
    times = ["X-Media-Timestamp-Ms"] if kind == "frame" else ["X-Media-Start-Ms", "X-Media-End-Ms"]
    responses: dict[int | str, dict[str, Any]] = {
        status: {"model": VideoAnkiMediaErrorResponse}
        for status in (400, 403, 404, 409, 413, 499, 502, 503, 504)
    }
    responses[422] = {"model": VideoAnkiMediaErrorResponse | AnalysisValidationErrorResponse}
    responses[200] = {
        "content": {mime: {"schema": {"type": "string", "format": "binary"}}},
        "headers": {
            "Content-Disposition": {"schema": {"type": "string"}},
            "Cache-Control": {"schema": {"type": "string", "const": "no-store"}},
            **{
                name: {"schema": {"type": "integer"}}
                for name in ["X-Video-Binding-Revision", *times]
            },
        },
    }
    return responses


@_anki_media.post(
    "/audio",
    operation_id="extractVideoAnkiAudio",
    response_class=Response,
    responses=_media_responses("audio"),
)
async def extract_audio(
    material_id: str, data: VideoAnkiRangeInput, request: Request, session: Session
) -> Response:
    return await video_anki_media.extract(
        session,
        request.app.state.anki_media_slots,
        request.is_disconnected,
        material_id,
        "audio",
        data,
    )


@_anki_media.post(
    "/frame",
    operation_id="extractVideoAnkiFrame",
    response_class=Response,
    responses=_media_responses("frame"),
)
async def extract_frame(
    material_id: str, data: VideoAnkiFrameInput, request: Request, session: Session
) -> Response:
    return await video_anki_media.extract(
        session,
        request.app.state.anki_media_slots,
        request.is_disconnected,
        material_id,
        "frame",
        data,
    )


@_anki_media.post(
    "/clip",
    operation_id="extractVideoAnkiClip",
    response_class=Response,
    responses=_media_responses("clip"),
)
async def extract_clip(
    material_id: str, data: VideoAnkiRangeInput, request: Request, session: Session
) -> Response:
    return await video_anki_media.extract(
        session,
        request.app.state.anki_media_slots,
        request.is_disconnected,
        material_id,
        "clip",
        data,
    )


router.include_router(_anki_media)


@router.post("/videos/subtitle-preview", operation_id="previewVideoSubtitles")
async def preview(data: SubtitlePreviewInput, request: Request) -> SubtitlePreview:
    if isinstance(data.primary, LocalSubtitle) or isinstance(data.secondary, LocalSubtitle):
        await require_local_request(request)
    return await videos.preview(data)


@router.post(
    "/sources/{source_id}/videos",
    operation_id="importVideo",
    dependencies=[Depends(require_local_request)],
)
async def import_video(
    source_id: str, data: VideoImportInput, request: Request, session: Session
) -> VideoImportReceipt:
    return await videos.import_video(
        session,
        source_id,
        data,
        request.is_disconnected,
        video_playback=request.app.state.video_playback,
    )


@router.put(
    "/videos/{material_id}/binding",
    operation_id="setVideoBinding",
    status_code=204,
    dependencies=[Depends(require_local_request)],
)
async def update_binding(
    material_id: str, data: VideoBindingInput, request: Request, session: Session
) -> Response:
    await videos.update_binding(
        session,
        material_id,
        data.media_path,
        request.is_disconnected,
        video_playback=request.app.state.video_playback,
    )
    return Response(status_code=204)


@router.get("/videos/{material_id}/player", operation_id="getVideoPlayer")
async def get_player(material_id: str, session: Session) -> VideoPlayerResponse:
    return await video_player.get_player(session, material_id)


@router.get("/videos/{material_id}/readings", operation_id="getVideoReadings")
async def get_readings(
    material_id: str,
    version_id: str,
    session: Session,
    generation_id: str | None = None,
) -> MaterialReadingsResponse:
    return await video_player.get_readings(session, material_id, version_id, generation_id)


@router.patch(
    "/videos/{material_id}/binding/preferences", operation_id="updateVideoBindingPreferences"
)
async def update_preferences(
    material_id: str,
    data: VideoBindingPreferencesUpdate,
    session: Session,
) -> VideoPlayerBinding:
    return await video_player.update_preferences(session, material_id, data)


@router.put("/videos/{material_id}/playback-position", operation_id="saveVideoPlaybackPosition")
async def save_position(
    material_id: str,
    data: VideoPlaybackPositionUpdate,
    session: Session,
) -> VideoPlaybackPosition:
    return await video_player.save_position(session, material_id, data)


@router.post(
    "/videos/{material_id}/playback-plan",
    operation_id="createVideoPlaybackPlan",
    dependencies=[Depends(require_local_request)],
)
async def create_playback_plan(
    material_id: str,
    data: PlaybackPlanRequest,
    session: Session,
    request: Request,
) -> PlaybackPlanResponse:
    return await video_playback.create_plan(
        session, material_id, data, request.app.state.video_playback, request.is_disconnected
    )


@router.get(
    "/videos/{material_id}/playback-jobs/{job_id}",
    operation_id="getVideoPlaybackJob",
    dependencies=[Depends(require_local_request)],
)
async def get_playback_job(
    material_id: str,
    job_id: str,
    session: Session,
    request: Request,
) -> PlaybackJobResponse:
    return await video_playback.playback_job(
        session,
        material_id,
        job_id,
        request.app.state.video_playback,
    )


@router.delete(
    "/videos/{material_id}/playback-jobs/{job_id}",
    operation_id="cancelVideoPlaybackJob",
    dependencies=[Depends(require_local_request)],
)
async def cancel_playback_job(
    material_id: str,
    job_id: str,
    session: Session,
    request: Request,
) -> PlaybackJobResponse:
    return await video_playback.playback_job(
        session,
        material_id,
        job_id,
        request.app.state.video_playback,
        cancel=True,
    )


_VIDEO_CONTENT = {
    kind: {"schema": {"type": "string", "format": "binary"}}
    for kind in ("video/mp4", "video/x-matroska", "video/webm")
}
_STREAM_HEADERS = {
    "Accept-Ranges": {"schema": {"type": "string", "enum": ["bytes"]}},
    "Content-Length": {"schema": {"type": "integer", "minimum": 0}},
    "Content-Range": {"schema": {"type": "string"}},
}


@router.head(
    "/videos/{material_id}/stream",
    operation_id="headVideoPlayback",
    response_class=Response,
    responses={
        200: {"description": "Video headers without a body", "headers": _STREAM_HEADERS},
        206: {
            "description": "Single byte range headers without a body",
            "headers": _STREAM_HEADERS,
        },
        416: {"description": "Invalid or unsatisfiable range", "headers": _STREAM_HEADERS},
    },
    dependencies=[Depends(require_local_request)],
)
@router.get(
    "/videos/{material_id}/stream",
    operation_id="streamVideoPlayback",
    response_class=Response,
    responses={
        200: {"description": "Video bytes", "content": _VIDEO_CONTENT, "headers": _STREAM_HEADERS},
        206: {
            "description": "Single byte range",
            "content": _VIDEO_CONTENT,
            "headers": _STREAM_HEADERS,
        },
        416: {"description": "Invalid or unsatisfiable range", "headers": _STREAM_HEADERS},
    },
    dependencies=[Depends(require_local_request)],
)
async def stream_playback(
    material_id: str,
    mode: Literal["direct", "cached_mp4"],
    stream_token: Annotated[str, Query(pattern=r"^[a-f0-9]{64}$")],
    session: Session,
    request: Request,
    cache_key: Annotated[str | None, Query(pattern=r"^[a-f0-9]{64}$")] = None,
    range_header: Annotated[str | None, Header(alias="Range")] = None,
) -> Response:
    return await video_playback.stream(
        session,
        material_id,
        mode,
        stream_token,
        cache_key,
        request.app.state.video_playback,
        range_header=",".join(request.headers.getlist("range")) or range_header,
        head=request.method == "HEAD",
    )
