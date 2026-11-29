"""Offline, versioned private backup packages; never starts application workers."""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import tomllib
from collections.abc import Generator
from contextlib import ExitStack, closing, contextmanager
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Literal, NoReturn

from alembic.script import ScriptDirectory
from alembic.util.exc import CommandError
from pydantic import BaseModel, ConfigDict, Field

from app import timed_text_storage
from app.config import load_settings
from app.epub_storage import decode as decode_epub
from app.media_cache import media_cache_directory
from app.platform_io import (
    FileLockError,
    chmod_posix,
    exclusive_file_lock,
    fsync_directory,
    is_link_or_reparse,
    make_private_directory,
    publish_directory,
    staging_directory,
)
from app.resources import RESOURCE_ROOT
from app.services.dictionary_store import (
    INDEX_TEMPORARY_PREFIX,
    LIBRARY_INDEX,
    STAGED_LIBRARY_INDEX,
    DictionaryStore,
)

FIRST_SUPPORTED_REVISION = "0004_translation_reader_removal"
LEGACY_MATERIAL_REVISIONS = {FIRST_SUPPORTED_REVISION, "0005_anki_settings"}
COMPONENTS = {
    "credentials": ("credentials", ".secrets"),
    "dictionary_index": ("dictionary.sqlite3", ".dictionary.sqlite3"),
    "dictionary_library": ("dictionary.sqlite3.library", ".dictionary.sqlite3.library"),
}


class BackupError(ValueError):
    """A backup cannot safely be created or restored."""


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class ApplicationVersion(StrictModel):
    version: str
    commit: str | None = None


class DatabaseVersion(StrictModel):
    revision: str = Field(min_length=1)
    epub_contract: Literal["epub-reading-v2"]
    epub_storage_version: Literal[2]


class FileDigest(StrictModel):
    size: int = Field(ge=0)
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")


class Manifest(StrictModel):
    format_version: Literal[1]
    application: ApplicationVersion
    database: DatabaseVersion
    components: dict[str, bool]
    files: dict[str, FileDigest]
    directories: list[str]


def _safe_path(path: Path) -> Path:
    path = path.expanduser().absolute()
    if is_link_or_reparse(path):
        raise BackupError(f"路径不能是符号链接或系统重解析点：{path}")
    # macOS exposes /tmp and /var through trusted system links.
    return path.parent.resolve() / path.name


def _relative(name: str) -> Path:
    parsed = PurePosixPath(name)
    if (
        not name
        or parsed.is_absolute()
        or any(p in (".", "..") for p in name.split("/"))
        or "\\" in name
        or ":" in name
        or any(
            PureWindowsPath(part).is_reserved() or part.endswith((".", " "))
            for part in parsed.parts
        )
    ):
        raise BackupError("备份清单中有无效的文件路径")
    return Path(*parsed.parts)


def _walk_error(error: OSError) -> NoReturn:
    raise error


def _tree(root: Path, *, publication_links: set[str] | None = None) -> tuple[set[str], set[str]]:
    files: set[str] = set()
    directories: set[str] = set()
    for current, dirs, names in os.walk(root, followlinks=False, onerror=_walk_error):
        for name in (*dirs, *names):
            item = Path(current) / name
            mode = item.lstat().st_mode
            if is_link_or_reparse(item):
                raise BackupError(f"备份中的路径不能是符号链接或系统重解析点：{item}")
            relative = item.relative_to(root).as_posix()
            if stat.S_ISDIR(mode):
                directories.add(relative)
            elif stat.S_ISREG(mode) and (
                item.stat().st_nlink == 1
                or (publication_links is not None and relative in publication_links)
            ):
                files.add(relative)
            else:
                raise BackupError(f"备份不能包含硬链接或特殊文件：{relative}")
    return files, directories


def _digest(path: Path) -> FileDigest:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
    return FileDigest(size=path.stat().st_size, sha256=digest.hexdigest())


def _connect(path: Path) -> sqlite3.Connection:
    # immutable avoids even creating WAL/SHM files while inspecting a frozen package.
    return sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)


def _check_sqlite(connection: sqlite3.Connection) -> None:
    if connection.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise BackupError("数据库文件未通过完整性检查")
    if connection.execute("PRAGMA foreign_key_check").fetchall():
        raise BackupError("数据库文件中的记录关联有误")


def _supported_revisions() -> set[str]:
    """Support the first release baseline and its installed migration descendants."""
    try:
        scripts = ScriptDirectory(str(RESOURCE_ROOT / "backend" / "alembic"))
        return {
            revision.revision
            for revision in scripts.iterate_revisions(
                "heads", FIRST_SUPPORTED_REVISION, inclusive=True
            )
        }
    except CommandError as exc:
        raise BackupError("无法读取应用支持的数据库版本") from exc


def _check_epub(
    contract: str, payload: object, product_digest: str, original: object, source_digest: str
) -> None:
    if contract != "epub-reading-v2":
        raise BackupError("此应用版本无法处理数据库文件中的书籍数据，请使用与数据匹配的应用版本")
    if not isinstance(payload, bytes) or not isinstance(original, bytes):
        raise BackupError("数据库文件中的书籍缺少有效的托管资源")
    try:
        book = decode_epub(payload)
    except ValueError as exc:
        raise BackupError("无法读取数据库文件中的书籍阅读数据") from exc
    if book.contract != contract or book.product_sha256 != product_digest:
        raise BackupError("数据库文件中的书籍阅读数据未通过完整性检查")
    if hashlib.sha256(original).hexdigest() != source_digest:
        raise BackupError("数据库文件中的 EPUB 原文件未通过完整性检查")


def _check_timed_text(
    contract: str,
    payload: object,
    product_digest: str,
    original: object,
    source_digest: str,
    duration_ms: object,
) -> None:
    if contract != timed_text_storage.CONTRACT:
        raise BackupError("此应用版本无法处理数据库文件中的字幕数据，请使用与数据匹配的应用版本")
    if not isinstance(payload, bytes) or not isinstance(original, bytes) or not original:
        raise BackupError("数据库文件中的视频缺少有效的托管字幕")
    try:
        timed_text_storage.verify_raw(original, source_sha256=source_digest)
    except ValueError as exc:
        raise BackupError("数据库文件中的字幕原始数据未通过完整性检查") from exc

    try:
        if not isinstance(duration_ms, int):
            raise ValueError("字幕时长无效")
        timed_text_storage.decode(payload, product_sha256=product_digest, duration_ms=duration_ms)
    except ValueError as exc:
        raise BackupError("数据库文件中的字幕数据未通过完整性检查") from exc


def _check_materials(connection: sqlite3.Connection, revision: str) -> None:
    if revision in LEGACY_MATERIAL_REVISIONS:
        for contract, payload, product_digest, original, source_digest in connection.execute(
            "SELECT contract_version, compiled_bundle, product_sha256, original_bytes, "
            "source_sha256 FROM materials WHERE deleted_at IS NULL"
        ):
            _check_epub(contract, payload, product_digest, original, source_digest)
            del payload, original
        return

    for (
        material_type,
        contract,
        product_digest,
        source_digest,
        epub_original,
        epub_compiled,
        subtitle_original,
        subtitle_compiled,
        duration_ms,
    ) in connection.execute(
        "SELECT m.material_type, m.contract_version, m.product_sha256, m.source_sha256, "
        "e.original_bytes, e.compiled_bundle, t.raw_bundle, t.compiled_bundle, t.duration_ms "
        "FROM materials m "
        "LEFT JOIN epub_materials e ON e.material_id = m.id "
        "LEFT JOIN timed_text_materials t ON t.material_id = m.id "
        "WHERE m.deleted_at IS NULL"
    ):
        if material_type == "book" and subtitle_compiled is None:
            _check_epub(contract, epub_compiled, product_digest, epub_original, source_digest)
        elif material_type == "video" and epub_compiled is None:
            _check_timed_text(
                contract,
                subtitle_compiled,
                product_digest,
                subtitle_original,
                source_digest,
                duration_ms,
            )
        else:
            raise BackupError("数据库文件中的材料类型与托管资源不匹配")
        del epub_original, epub_compiled, subtitle_original, subtitle_compiled


def _check_database(path: Path, credentials: Path, expected_revision: str | None = None) -> str:
    with closing(_connect(path)) as connection:
        _check_sqlite(connection)
        versions = connection.execute("SELECT version_num FROM alembic_version").fetchall()
        if len(versions) != 1 or versions[0][0] not in _supported_revisions():
            raise BackupError("此应用版本无法处理该数据库文件，请使用与数据匹配的应用版本")
        revision = str(versions[0][0])
        if expected_revision is not None and revision != expected_revision:
            raise BackupError("数据库文件的版本与备份清单不一致")
        _check_materials(connection, revision)
        queries = [
            f"SELECT DISTINCT credential_ref FROM {table} WHERE credential_ref IS NOT NULL"
            for table in ("providers", "runs", "chat_jobs")
        ]
        queries.append(
            "SELECT DISTINCT json_extract(payload, '$.snapshot.credential_ref') "
            "FROM translation_tasks"
        )
        if revision != FIRST_SUPPORTED_REVISION:
            queries.append("SELECT credential_ref FROM anki_connection_settings")
        for query in queries:
            for (reference,) in connection.execute(query):
                if reference is None:
                    continue
                if not isinstance(reference, str) or _relative(reference).name != reference:
                    raise BackupError("数据库文件中保存的 API 密钥位置无效")
                if not (credentials / reference).is_file():
                    raise BackupError("找不到数据库所需的 API 密钥文件")
        return revision


def _check_dictionaries(index: Path, library: Path) -> None:
    catalog = library / "catalog.sqlite3"
    if library.exists() and not catalog.is_file() and _tree(library)[0]:
        raise BackupError("离线词典目录缺少清单文件 catalog.sqlite3")
    if index.exists():
        with closing(_connect(index)) as connection:
            _check_sqlite(connection)
    if not catalog.exists():
        return
    with closing(_connect(catalog)) as connection:
        _check_sqlite(connection)
        ids: set[str] = set()
        for identity, filename in connection.execute(
            "SELECT dictionary_id, filename FROM dictionaries"
        ):
            ids.add(identity)
            if not isinstance(filename, str) or _relative(filename).name != filename:
                raise BackupError("离线词典清单中有无效的文件路径")
            target = index if filename == "legacy" else library / filename
            if not target.is_file():
                raise BackupError("离线词典清单中记录的词典文件缺失")
            with closing(_connect(target)) as dictionary:
                _check_sqlite(dictionary)
        for (identity,) in connection.execute("SELECT dictionary_id FROM active"):
            if identity is not None and identity not in ids:
                raise BackupError("找不到当前选用的离线词典文件")


def _application_version() -> ApplicationVersion:
    release = RESOURCE_ROOT / "RELEASE.json"
    if release.exists():
        return ApplicationVersion.model_validate_json(release.read_bytes())
    try:
        version = importlib.metadata.version("folio-j-backend")
    except importlib.metadata.PackageNotFoundError:
        with (RESOURCE_ROOT / "backend" / "pyproject.toml").open("rb") as stream:
            version = str(tomllib.load(stream)["project"]["version"])
    commit = None
    try:
        commit = subprocess.check_output(
            ["git", "-C", str(RESOURCE_ROOT), "rev-parse", "HEAD"],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
    except (OSError, subprocess.CalledProcessError):
        pass
    return ApplicationVersion(version=version, commit=commit)


@contextmanager
def _offline(database: Path) -> Generator[None, None, None]:
    lock = _safe_path(Path(str(database) + ".worker.lock"))
    with ExitStack() as resources:
        try:
            resources.enter_context(exclusive_file_lock(lock))
        except FileLockError as exc:
            raise BackupError(
                "无法锁定数据库文件。请关闭其他正在使用它的程序，并检查数据目录和数据库锁文件后重试"
            ) from exc
        yield


def _copy(source: Path, target: Path) -> None:
    if is_link_or_reparse(source):
        raise BackupError("文件不能是符号链接或系统重解析点")
    if source.is_dir():
        files, directories = _tree(source)
        make_private_directory(target)
        for name in sorted(directories, key=lambda name: len(Path(name).parts)):
            make_private_directory(target / name)
        for name in sorted(files):
            _copy(source / name, target / name)
    else:
        if not source.is_file() or source.stat().st_nlink != 1:
            raise BackupError("不接受特殊文件或硬链接")
        shutil.copyfile(source, target)
        chmod_posix(target, 0o600)


def _snapshot(source: Path, target: Path, *, publication_alias: Path | None = None) -> None:
    if is_link_or_reparse(source) or not source.is_file():
        raise BackupError("无法读取用于备份的数据库文件，请确认它是普通文件")
    info = source.stat()
    if info.st_nlink != 1 and (
        publication_alias is None or not _same_publication_file(info, publication_alias)
    ):
        raise BackupError("无法读取用于备份的数据库文件，请确认它是普通文件")
    with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as original:
        with closing(sqlite3.connect(target)) as snapshot:
            original.backup(snapshot)
    chmod_posix(target, 0o600)


def _same_publication_file(index: os.stat_result, alias: Path) -> bool:
    if index.st_nlink != 2 or not index.st_ino or is_link_or_reparse(alias):
        return False
    try:
        staged = alias.lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISREG(staged.st_mode) and staged.st_nlink == 2 and os.path.samestat(index, staged)


def _dictionary_publication_aliases(directory: Path) -> dict[str, str]:
    """Recognize the two names left by interrupted hard-link publication."""
    aliases: dict[tuple[int, int], Path] = {}
    for stage in directory.glob(f"{INDEX_TEMPORARY_PREFIX}*.sqlite3"):
        info = stage.lstat()
        if stat.S_ISREG(info.st_mode) and info.st_nlink == 2 and not is_link_or_reparse(stage):
            aliases[info.st_dev, info.st_ino] = stage
    pairs: dict[str, str] = {}
    if aliases:
        for index in directory.glob("*.sqlite3"):
            if LIBRARY_INDEX.fullmatch(index.name) and not is_link_or_reparse(index):
                info = index.lstat()
                stage = aliases.get((info.st_dev, info.st_ino))
                if stage is not None and _same_publication_file(info, stage):
                    pairs[index.name] = stage.name
    return pairs


def _copy_dictionary_library(source: Path, target: Path) -> None:
    """Defer managed staging files to the catalog-based recovery pass."""
    publication_aliases = _dictionary_publication_aliases(source)
    temporary_names = set(publication_aliases.values())
    files, directories = _tree(source, publication_links=set(publication_aliases) | temporary_names)
    make_private_directory(target)
    for directory in sorted(directories, key=lambda name: len(Path(name).parts)):
        make_private_directory(target / directory)
    for name in sorted(files):
        if name in temporary_names:
            continue
        if "catalog.sqlite3" in files and STAGED_LIBRARY_INDEX.fullmatch(name):
            continue
        item = source / name
        if name.endswith(("-wal", "-shm")):
            if not Path(str(item)[:-4]).is_file():
                raise BackupError("离线词典的数据库文件缺失，仅剩配套文件")
            continue
        if item.name.endswith(".sqlite3") or ".sqlite3.deleting-" in item.name:
            alias = source / publication_aliases[name] if name in publication_aliases else None
            _snapshot(item, target / name, publication_alias=alias)
        else:
            _copy(item, target / name)


def _copy_dictionaries(index: Path, library: Path, staging: Path) -> None:
    """Freeze readable catalog references, including an interrupted precommit deletion."""
    target_index = staging / "dictionary.sqlite3"
    target_library = staging / "dictionary.sqlite3.library"
    if index.exists():
        if not index.is_file():
            raise BackupError("旧版离线词典文件必须是普通文件")
        _snapshot(index, target_index)
    if library.exists():
        if not library.is_dir():
            raise BackupError("离线词典必须保存在数据目录下的词典子目录中")
        _copy_dictionary_library(library, target_library)
    catalog = target_library / "catalog.sqlite3"
    if catalog.exists():
        with closing(_connect(catalog)) as connection:
            filenames = [row[0] for row in connection.execute("SELECT filename FROM dictionaries")]
    else:
        # With no catalog the application exposes its original single dictionary.
        filenames = ["legacy"]
    for filename in filenames:
        if not isinstance(filename, str) or _relative(filename).name != filename:
            raise BackupError("离线词典清单中有无效的文件路径")
        source = index if filename == "legacy" else library / filename
        target = target_index if filename == "legacy" else target_library / filename
        if target.exists():
            continue
        # Reuse the runtime's exact precommit-delete recovery selection. Only
        # catalog references are normalized; committed-deletion orphans stay absent.
        readable = _safe_path(DictionaryStore.readable_index_path(source))
        if readable.exists():
            _snapshot(readable, target)
        elif catalog.exists():
            raise BackupError("离线词典清单中记录的词典文件缺失")


def _new_destination(destination: Path, sources: list[Path]) -> None:
    for source in sources:
        if (
            destination == source
            or destination.is_relative_to(source)
            or source.is_relative_to(destination)
        ):
            raise BackupError("请选择新位置，避免与数据目录或备份目录重叠")
    if os.path.lexists(destination):
        raise BackupError("请选择尚未创建的新目录")
    if not destination.parent.is_dir():
        raise BackupError("请在一个已有目录下指定新目录")


def _check_media_cache_destination(destination: Path, cache_directory: Path) -> None:
    # Reserve the cache name before it exists, including on case-insensitive volumes.
    reserved_name = cache_directory.name.casefold()
    for candidate in (destination, *destination.parents):
        if candidate.name.casefold() != reserved_name:
            continue
        try:
            same_parent = candidate.parent == cache_directory.parent or candidate.parent.samefile(
                cache_directory.parent
            )
        except OSError:
            continue
        if same_parent:
            raise BackupError("请选择新位置，避免与播放缓存目录重叠")


def _sync_tree(directory: Path) -> None:
    files, directories = _tree(directory)
    for name in files:
        # Windows FlushFileBuffers requires a write-capable handle. These are
        # our private staged copies, never the user's source files.
        with (directory / name).open("r+b") as stream:
            os.fsync(stream.fileno())
    for path in [*(directory / name for name in directories), directory, directory.parent]:
        fsync_directory(path)


@contextmanager
def _publish(destination: Path) -> Generator[Path, None, None]:
    """Publish a complete staged tree; failed publication retains no partial target."""
    with staging_directory(destination.parent, prefix=".folio-j-backup-") as staging:
        yield staging
        _sync_tree(staging)
        identity = staging.stat()
        published = False
        try:
            publish_directory(staging, destination)
            published = True
            fsync_directory(destination.parent)
        except BaseException:
            # A separate writer may have moved our published tree and claimed
            # the same name while the parent flush failed. Never clean up that
            # replacement (including a symlink or junction) as if it were ours.
            if (
                published
                and not is_link_or_reparse(destination)
                and destination.exists()
                and os.path.samestat(identity, destination.lstat())
            ):
                shutil.rmtree(destination)
            raise


def create_backup(destination: Path, database_path: Path | None = None) -> Path:
    """Create a private package while holding the application's exclusive worker lock."""
    destination = _safe_path(destination)
    database = _safe_path(
        database_path if database_path is not None else load_settings().database.path
    )
    if not database.is_file() or database.stat().st_nlink != 1:
        raise BackupError("找不到数据库文件，或该路径指向不受支持的文件")
    companions = {
        key: _safe_path(Path(str(database) + suffix)) for key, (_, suffix) in COMPONENTS.items()
    }
    _check_media_cache_destination(destination, media_cache_directory(database))
    _new_destination(destination, [database, *companions.values()])
    with _offline(database), _publish(destination) as staging:
        target = staging / "app.db"
        _snapshot(database, target)
        credentials = companions["credentials"]
        if credentials.exists():
            if not credentials.is_dir():
                raise BackupError("保存 API 密钥的位置必须是目录")
            _copy(credentials, staging / "credentials")
        _copy_dictionaries(
            companions["dictionary_index"], companions["dictionary_library"], staging
        )
        components = {key: (staging / name).exists() for key, (name, _) in COMPONENTS.items()}
        revision = _check_database(target, staging / "credentials")
        _check_dictionaries(staging / "dictionary.sqlite3", staging / "dictionary.sqlite3.library")
        files, directories = _tree(staging)
        manifest = Manifest(
            format_version=1,
            database=DatabaseVersion(
                revision=revision, epub_contract="epub-reading-v2", epub_storage_version=2
            ),
            directories=sorted(directories),
            application=_application_version(),
            components=components,
            files={name: _digest(staging / name) for name in sorted(files)},
        )
        manifest_file = staging / "manifest.json"
        manifest_file.write_text(manifest.model_dump_json(indent=2) + "\n", encoding="utf-8")
        chmod_posix(manifest_file, 0o600)

    return destination


def _validate_package(backup: Path) -> Manifest:
    files, directories = _tree(backup)
    manifest = Manifest.model_validate_json((backup / "manifest.json").read_bytes())
    if set(manifest.components) != set(COMPONENTS) or "app.db" not in manifest.files:
        raise BackupError("备份清单缺少数据库文件或包含不受支持的内容")
    if files != set(manifest.files) | {"manifest.json"}:
        raise BackupError("备份中的文件与清单不一致")
    allowed_directories = set(manifest.directories)
    if len(allowed_directories) != len(manifest.directories):
        raise BackupError("备份清单重复列出了同一目录")
    for name in allowed_directories:
        relative = _relative(name)
        if relative.parts[0] not in ("credentials", "dictionary.sqlite3.library"):
            raise BackupError("备份清单包含不受支持的目录")
        if any(
            parent.as_posix() not in allowed_directories
            for parent in relative.parents
            if parent != Path(".")
        ):
            raise BackupError("备份清单缺少上级目录")
    for name, expected in manifest.files.items():
        relative = _relative(name)
        top = relative.parts[0]
        if top != "app.db" and top not in {value[0] for value in COMPONENTS.values()}:
            raise BackupError("备份清单包含不受支持的文件")
        if top in ("app.db", "dictionary.sqlite3") and len(relative.parts) != 1:
            raise BackupError("备份文件结构无效")
        for parent in relative.parents:
            if parent != Path("."):
                if parent.as_posix() not in allowed_directories:
                    raise BackupError("备份清单未列出文件所在的目录")
        if _digest(backup / relative) != expected:
            raise BackupError(f"备份文件未通过完整性检查：{name}")
    for key, (name, _) in COMPONENTS.items():
        present = (backup / name).exists()
        if manifest.components[key] != present:
            raise BackupError("备份内容与清单不一致")
        if present and key != "dictionary_index":
            if not (backup / name).is_dir():
                raise BackupError("备份中应为目录的项目是文件")
            if name not in allowed_directories:
                raise BackupError("备份清单未列出所需的目录")
    if directories != allowed_directories:
        raise BackupError("备份中的目录与清单不一致")
    _check_database(backup / "app.db", backup / "credentials", manifest.database.revision)
    _check_dictionaries(backup / "dictionary.sqlite3", backup / "dictionary.sqlite3.library")
    return manifest


def restore_backup(backup: Path, destination: Path) -> Path:
    """Validate before creating a new restoration directory; never migrate in place."""
    backup, destination = _safe_path(backup), _safe_path(destination)
    if not backup.is_dir():
        raise BackupError("备份目录不存在")
    _new_destination(destination, [backup])
    manifest = _validate_package(backup)
    with _publish(destination) as staging:
        for name in sorted(manifest.directories, key=lambda name: len(Path(name).parts)):
            make_private_directory(_restored_path(staging, name))
        for name, expected in manifest.files.items():
            restored = _restored_path(staging, name)
            _copy(backup / _relative(name), restored)
            if _digest(restored) != expected:
                raise BackupError("恢复期间备份文件发生变化，本次未生成恢复目录")
    return destination / "app.db"


def _restored_path(directory: Path, name: str) -> Path:
    relative = _relative(name)
    top = relative.parts[0]
    if top == "app.db":
        return directory / "app.db"
    suffix = next(suffix for component, suffix in COMPONENTS.values() if component == top)
    return (directory / ("app.db" + suffix)).joinpath(*relative.parts[1:])


def main() -> int:
    parser = argparse.ArgumentParser(description="Folio-J 数据备份与恢复")
    commands = parser.add_subparsers(dest="command", required=True)
    create = commands.add_parser("create")
    create.add_argument("destination", type=Path)
    restore = commands.add_parser("restore")
    restore.add_argument("backup", type=Path)
    restore.add_argument("destination", type=Path)
    arguments = parser.parse_args()
    try:
        result = (
            create_backup(arguments.destination)
            if arguments.command == "create"
            else restore_backup(arguments.backup, arguments.destination)
        )
    except (ValueError, OSError, sqlite3.Error) as exc:
        print(f"备份操作失败：{exc}", file=sys.stderr)
        return 1
    print(f"{'备份' if arguments.command == 'create' else '恢复'}完成：{result}")
    if arguments.command == "create":
        print("备份可能包含未加密的 API 密钥，请将整个备份目录保存在私有位置，并避免分享。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
