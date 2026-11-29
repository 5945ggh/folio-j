"""Video subtitle import, preview and local media binding routes."""

from collections.abc import Callable, Coroutine
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from fastapi.routing import APIRoute
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.types import Message

from app.api.local_access import require_local_request
from app.db import get_session
from app.readings_schemas import MaterialReadingsResponse
from app.services import video_playback, video_player, videos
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


async def _guard_input(data: SubtitlePreviewInput, request: Request) -> None:
    if (
        isinstance(data.primary, LocalSubtitle)
        or isinstance(data.secondary, LocalSubtitle)
        or isinstance(data, VideoImportInput)
        and data.media_path is not None
    ):
        await require_local_request(request)


@router.post("/videos/subtitle-preview", operation_id="previewVideoSubtitles")
async def preview(data: SubtitlePreviewInput, request: Request) -> SubtitlePreview:
    await _guard_input(data, request)
    return await videos.preview(data)


@router.post("/sources/{source_id}/videos", operation_id="importVideo")
async def import_video(
    source_id: str, data: VideoImportInput, request: Request, session: Session
) -> VideoImportReceipt:
    await _guard_input(data, request)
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
