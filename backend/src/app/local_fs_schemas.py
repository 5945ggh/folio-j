"""Input and metadata returned by the local path browser."""

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, Field

LocalFsExtension = Annotated[
    str,
    Field(
        min_length=1,
        max_length=64,
        pattern=r"^\.?[^.*/\\\x00]+(?:\.[^.*/\\\x00]+)*$|^\.?[^.*/\\\x00]+\*$",
    ),
]


class LocalFsListRequest(BaseModel):
    path: str | None = Field(default=None, max_length=32767)
    mode: Literal["directory", "file", "any"] = "any"
    extensions: list[LocalFsExtension] = Field(
        default_factory=list,
        max_length=32,
        description="扩展名过滤，忽略大小写，可用末尾 * 匹配单个扩展名的前缀。",
    )
    include_hidden: bool = False


class LocalFsEntry(BaseModel):
    name: str
    path: str
    kind: Literal["directory", "file"]
    size_bytes: int | None
    modified_at: datetime | None
    readable: bool


class LocalFsListing(BaseModel):
    current_path: str
    parent_path: str | None
    roots: list[str]
    entries: list[LocalFsEntry]
    truncated: bool
