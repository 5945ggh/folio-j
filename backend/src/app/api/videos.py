"""Video subtitle import, preview and local media binding routes."""

from collections.abc import Callable, Coroutine
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.routing import APIRoute
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.types import Message

from app.api.local_access import require_local_request
from app.db import get_session
from app.services import videos
from app.services.subtitles import SubtitlePreview
from app.video_schemas import (
    MAX_BASE64_CHARS,
    LocalSubtitle,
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
    return await videos.import_video(session, source_id, data, request.is_disconnected)


@router.put(
    "/videos/{material_id}/binding",
    operation_id="setVideoBinding",
    status_code=204,
    dependencies=[Depends(require_local_request)],
)
async def update_binding(
    material_id: str, data: VideoBindingInput, request: Request, session: Session
) -> Response:
    await videos.update_binding(session, material_id, data.media_path, request.is_disconnected)
    return Response(status_code=204)
