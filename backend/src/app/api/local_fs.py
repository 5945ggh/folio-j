"""Local path selection and directory metadata for video pairing."""

from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response

from app.api.local_access import require_local_request
from app.local_fs_schemas import LocalFsListing, LocalFsListRequest
from app.services.local_fs import LocalFsError, list_directory
from app.services.native_picker import PickerError, PickRequest, PickResult, native_picker

router = APIRouter(prefix="/api/local-fs", dependencies=[Depends(require_local_request)])


@router.get("/list", operation_id="listLocalFiles")
async def list_local_files(
    criteria: Annotated[LocalFsListRequest, Query()], response: Response
) -> LocalFsListing:
    response.headers["Cache-Control"] = "no-store"
    try:
        return await list_directory(criteria)
    except LocalFsError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc


PICK_RESPONSES: dict[int | str, dict[str, Any]] = {
    403: {"description": "本机请求或来源校验失败"},
    409: {"description": "已有系统选择窗口打开"},
    499: {"description": "调用方已中止请求"},
    503: {"description": "系统选择窗口不可用或执行失败"},
    504: {"description": "系统选择等待超时"},
}


@router.post("/pick", operation_id="pickLocalPath", responses=PICK_RESPONSES)
async def pick_local_path(
    request: Request, criteria: PickRequest, response: Response
) -> PickResult:
    response.headers["Cache-Control"] = "no-store"
    try:
        return await native_picker.pick(criteria, request.is_disconnected)
    except PickerError as exc:
        raise HTTPException(
            status_code=exc.status_code, detail=str(exc), headers={"Cache-Control": "no-store"}
        ) from exc
