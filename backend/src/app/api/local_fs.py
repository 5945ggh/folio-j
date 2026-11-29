"""Directory listing for the running application."""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Response

from app.api.local_access import require_local_request
from app.local_fs_schemas import LocalFsListing, LocalFsListRequest
from app.services.local_fs import LocalFsError, list_directory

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
