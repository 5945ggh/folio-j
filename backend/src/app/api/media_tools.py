"""Local-only settings and live diagnostics for FFmpeg tools."""

from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.local_access import require_local_request
from app.db import get_session
from app.media_tools_schemas import (
    MediaToolPaths,
    MediaToolProbeResult,
    MediaToolSettings,
    MediaToolSettingsUpdate,
)
from app.services import media_tools as service

router = APIRouter(
    prefix="/api/settings/media-tools", dependencies=[Depends(require_local_request)]
)
Session = Annotated[AsyncSession, Depends(get_session)]


@router.get("", operation_id="getMediaToolSettings")
async def get_settings(session: Session) -> MediaToolSettings:
    return await service.get_settings(session)


@router.put(
    "",
    operation_id="saveMediaToolSettings",
    responses={409: {"description": "媒体工具设置已更新"}},
)
async def save_settings(data: MediaToolSettingsUpdate, session: Session) -> MediaToolSettings:
    return await service.save_settings(session, data)


@router.post(
    "/probe",
    operation_id="probeMediaTools",
    responses={409: {"description": "待检测的媒体工具设置已更新"}},
)
async def probe(
    request: Request,
    session: Session,
    data: MediaToolPaths | None = None,
    expected_revision: Annotated[int | None, Query(ge=0)] = None,
) -> MediaToolProbeResult:
    return await service.probe_settings(
        session, data, request.is_disconnected, expected_revision=expected_revision
    )
