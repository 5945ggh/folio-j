"""Compile local ASS and SRT input into immutable timed-text tracks."""

import codecs
import hashlib
import io
import re
import unicodedata
from collections.abc import Iterator
from dataclasses import dataclass
from itertools import islice
from pathlib import PurePath
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field
from pysubs2 import SSAFile
from pysubs2.exceptions import Pysubs2Error
from pysubs2.time import TIMESTAMP, timestamp_to_ms

from app import timed_text_storage as storage
from app.timed_text_storage import MAX_SUBTITLE_BYTES as MAX_SUBTITLE_BYTES
from app.timed_text_storage import RawSubtitle, TimedTextBundle, TimedTextCue

MAX_SUBTITLE_EVENTS = 50_000
MAX_SUBTITLE_LINE_LENGTH = 4_000
_MAX_ASS_STYLES = 50_000
_PREVIEW_CUES = 8
_PREVIEW_STYLE_SAMPLES = 3
_PREVIEW_TEXT_LENGTH = 180

DetectedEncoding = Literal["utf-8", "utf-16", "cp932"]
SubtitleEncoding = Literal["auto", "utf-8", "utf-16", "cp932"]
StyleRole = Literal["primary", "secondary", "ignore"]
LineSplit = Literal["none", "first_primary_second_secondary", "first_secondary_second_primary"]

_ASS_TOKENS = re.compile(r"\\[Nnh{}]|\{[^{}]*\}|[{}]")
_ASS_COMMANDS = re.compile(r"[()]|\\([pq])(?:[ \t]*([+-]?[0-9]+))?(?=$|[^a-zA-Z0-9])")
_ASS_TIMING = re.compile(r"-?[0-9]{1,2}:[0-5]?[0-9]:[0-5]?[0-9](?:\.[0-9]{1,3})?")
_SRT_STYLE = re.compile(
    r"""<\s*/?\s*(?:b|i|u|s|strike|strong|em|font)(?=[\s/>])"""
    r"""(?:[^"'<>]|"[^"]*"|'[^']*')*>|\{\\an[1-9]\}""",
    re.IGNORECASE,
)
_SRT_BREAK = re.compile(r"<\s*br\s*/?\s*>", re.IGNORECASE)
_SRT_TIMING = re.compile(
    rf"\s*{TIMESTAMP.pattern}\s*-->\s*{TIMESTAMP.pattern}"
    r"(?:\s+[XY][12]:\s*-?[0-9]+)*\s*"
)
_SRT_INDEX = re.compile(r"\s*[0-9]+\s*")
_SRT_CLOCK_PREFIX = re.compile(r"\s*[+-]?\d+\s*:\s*\d+\s*:")
_KANA = re.compile(r"[\u3041-\u309f\u30a1-\u30fa\u30fc-\u30ff\uff66-\uff9f]")
_HAN = re.compile(r"[\u3400-\u9fff\uf900-\ufaff\U00020000-\U000323af]")
_IGNORED_STYLE = re.compile(
    r"(?<![a-z])(?:staff|credits?|effects?|fx|karaoke|draw(?:ing)?|signs?|op|ed)(?![a-z])"
    r"|字幕组|制作|校对|特效|绘图|片头|片尾",
    re.IGNORECASE,
)
_CHINESE_STYLE = re.compile(
    r"(?<![a-z])(?:zh|chs|cht|cn|sc|tc|chi|zho|chinese|mandarin)(?![a-z])"
    r"|中文|简体|簡體|繁体|繁體|汉语|漢語",
    re.IGNORECASE,
)
_JAPANESE_STYLE = re.compile(
    r"(?<![a-z])(?:ja|jp|jpn|japanese)(?![a-z])|日语|日語|日本語", re.IGNORECASE
)


class SubtitleError(ValueError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True, slots=True)
class SubtitleInput:
    filename: str
    content: bytes
    encoding: SubtitleEncoding = "auto"


class TrackSelection(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    # An external reference file supplies the entire secondary track. In that case,
    # a choice here only determines which text remains on the primary track.
    style_roles: dict[str, StyleRole] = Field(default_factory=dict)
    line_split: LineSplit = "none"


class SubtitleStylePreview(BaseModel):
    name: str
    cue_count: int
    samples: tuple[str, ...]
    default_role: StyleRole


class SubtitleFilePreview(BaseModel):
    encoding: DetectedEncoding
    requires_encoding_confirmation: bool
    bilingual_line_sample: tuple[str, ...] | None = None
    styles: tuple[SubtitleStylePreview, ...]
    cue_count: int


class SubtitlePreview(BaseModel):
    primary_file: SubtitleFilePreview
    secondary_file: SubtitleFilePreview | None
    primary_cues: tuple[TimedTextCue, ...]
    secondary_cues: tuple[TimedTextCue, ...]
    primary_count: int
    secondary_count: int
    duration_ms: int
    warnings: tuple[str, ...]
    can_import: bool


@dataclass(frozen=True, slots=True)
class CompiledSubtitles:
    bundle: TimedTextBundle
    raw_bundle: bytes
    compiled_bundle: bytes
    source_sha256: str
    product_sha256: str
    duration_ms: int
    warnings: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class _ParsedCue:
    cue: TimedTextCue
    style: str
    hard_lines: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class _ParsedFile:
    preview: SubtitleFilePreview
    cues: tuple[_ParsedCue, ...]
    warnings: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class _Tracks:
    primary_file: SubtitleFilePreview
    secondary_file: SubtitleFilePreview | None
    primary: tuple[TimedTextCue, ...]
    secondary: tuple[TimedTextCue, ...]
    warnings: tuple[str, ...]

    @property
    def duration_ms(self) -> int:
        return max(
            max((cue.end_ms for cue in self.primary), default=0),
            max((cue.end_ms for cue in self.secondary), default=0),
        )

    @property
    def needs_encoding_confirmation(self) -> bool:
        return self.primary_file.requires_encoding_confirmation or (
            self.secondary_file is not None and self.secondary_file.requires_encoding_confirmation
        )

    @property
    def can_import(self) -> bool:
        return (
            bool(self.primary)
            and (self.secondary_file is None or bool(self.secondary))
            and not self.needs_encoding_confirmation
        )

    def to_bundle(self) -> TimedTextBundle:
        return TimedTextBundle(
            contract=storage.CONTRACT, primary_cues=self.primary, secondary_cues=self.secondary
        )


def _raw_input(subtitle: SubtitleInput) -> RawSubtitle:
    if len(subtitle.content) > MAX_SUBTITLE_BYTES:
        raise SubtitleError("size_limit", "单个字幕文件不能超过 16 MiB")
    if not subtitle.content:
        raise SubtitleError("empty", "字幕文件为空")
    suffix = PurePath(subtitle.filename).suffix.casefold()
    if suffix == ".ass":
        return RawSubtitle("ass", subtitle.content)
    if suffix == ".srt":
        return RawSubtitle("srt", subtitle.content)
    raise SubtitleError("format", "字幕文件必须使用 .ass 或 .srt 扩展名")


def _raw_bundle(primary: SubtitleInput, secondary: SubtitleInput | None) -> bytes:
    return storage.encode_raw(_raw_input(primary), _raw_input(secondary) if secondary else None)


def source_digest(primary: SubtitleInput, secondary: SubtitleInput | None = None) -> str:
    """Identify the ordered physical inputs independently of the current preview choices."""
    return hashlib.sha256(_raw_bundle(primary, secondary)).hexdigest()


def _decode(content: bytes, selected: SubtitleEncoding) -> tuple[str, DetectedEncoding]:
    detected_bom: DetectedEncoding | None = None
    if content.startswith(codecs.BOM_UTF8):
        detected_bom = "utf-8"
    elif content.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        detected_bom = "utf-16"

    if selected == "auto":
        candidates: tuple[DetectedEncoding, ...] = (
            (detected_bom,) if detected_bom is not None else ("utf-8", "cp932")
        )
    elif detected_bom is not None and selected != detected_bom:
        raise SubtitleError("encoding", "选择的编码与字幕文件的 BOM 不一致")
    else:
        candidates = (selected,)

    for encoding in candidates:
        # The explicit UTF-16 choice also requires a BOM to identify the byte order.
        if encoding == "utf-16" and detected_bom is None:
            raise SubtitleError("encoding", "UTF-16 字幕缺少用于识别字节序的 BOM")
        codec = "utf-8-sig" if encoding == "utf-8" else encoding
        try:
            text = content.decode(codec, errors="strict")
        except UnicodeDecodeError:
            continue
        if "\0" in text:
            raise SubtitleError("encoding", "字幕含空字符，请检查文件及其编码")
        return text, encoding
    raise SubtitleError("encoding", "无法用所选编码解码字幕，请检查文件或更换编码")


def _check_lines(text: str) -> Iterator[str]:
    for line in io.StringIO(text, newline=None):
        line = line.removesuffix("\n")
        if len(line) > MAX_SUBTITLE_LINE_LENGTH:
            raise SubtitleError("line_limit", "字幕单行超过 4,000 个字符")
        yield line


def _clean_lines(text: str) -> str:
    return unicodedata.normalize(
        "NFC", "\n".join(line for line in text.split("\n") if line.strip())
    )


def _clean_ass(text: str, wrap_style: int) -> tuple[tuple[str, ...], bool]:
    chunks: list[str] = []
    hard_lines: list[str] = []
    drawing = False
    malformed = False
    unmatched_open = 0
    wrap = wrap_style
    offset = 0
    for match in _ASS_TOKENS.finditer(text):
        if not drawing:
            chunks.append(text[offset : match.start()])
        offset = match.end()
        token = match.group()
        if token in ("{", "}"):
            malformed = True
            unmatched_open = unmatched_open + 1 if token == "{" else max(unmatched_open - 1, 0)
            drawing = False
            chunks.append(token)
        elif token.startswith("{") and token.endswith("}"):
            if unmatched_open:
                # An inner tag inside a malformed override cannot change drawing or wrap mode.
                chunks.append(token)
                continue
            depth = 0
            for command in _ASS_COMMANDS.finditer(token):
                if command[0] == "(":
                    depth += 1
                elif command[0] == ")":
                    depth = max(depth - 1, 0)
                elif depth == 0:
                    if command[1] == "p":
                        drawing = int(command[2] or "0") > 0
                    else:
                        value = int(command[2]) if command[2] is not None else wrap_style
                        wrap = value if 0 <= value <= 3 else wrap_style
        elif not drawing:
            if token == r"\N":
                hard_lines.append(_clean_lines("".join(chunks)))
                chunks.clear()
            elif token == r"\n" and wrap == 2:
                chunks.append("\n")
            elif token in (r"\{", r"\}"):
                chunks.append(token[1])
            else:
                chunks.append(" ")
    if not drawing:
        chunks.append(text[offset:])
    hard_lines.append(_clean_lines("".join(chunks)))
    return tuple(line for line in hard_lines if line), malformed


def _make_cue(
    index: int, start_ms: int, end_ms: int, hard_lines: tuple[str, ...], style: str = ""
) -> _ParsedCue:
    cue = TimedTextCue(
        cue_id=f"cue-{index}",
        start_ms=start_ms,
        end_ms=end_ms,
        text=unicodedata.normalize("NFC", "\n".join(hard_lines)),
    )
    return _ParsedCue(cue, style, hard_lines)


def _parse_ass(text: str) -> tuple[list[_ParsedCue], dict[str, int], list[str]]:
    event_count = style_count = 0
    for line in _check_lines(text):
        event = line.lstrip()
        if event.startswith("Style:"):
            style_count += 1
            if style_count > _MAX_ASS_STYLES:
                raise SubtitleError("style_limit", "单个 ASS 字幕文件不能声明超过 50,000 种样式")
        if not event.startswith(("Dialogue:", "Comment:")):
            continue
        event_count += 1
        if event_count > MAX_SUBTITLE_EVENTS:
            raise SubtitleError("event_limit", "单个字幕文件不能超过 50,000 条事件")
        fields = event.partition(":")[2].split(",", 9)
        if len(fields) != 10:
            raise SubtitleError("format", "ASS 字幕事件缺少必要字段")
        if any(_ASS_TIMING.fullmatch(stamp.strip()) is None for stamp in fields[1:3]):
            raise SubtitleError("format", "ASS 字幕时间码格式无效")
    try:
        subs = SSAFile.from_string(text, format_="ass")
    except (Pysubs2Error, ValueError, TypeError, IndexError) as exc:
        raise SubtitleError("format", "ASS 字幕格式无效，请检查样式和时间码") from exc
    wrap_style = next(
        (value for name, value in subs.info.items() if name.strip().casefold() == "wrapstyle"),
        "0",
    )
    wrap = int(wrap_style) if wrap_style in ("0", "1", "2", "3") else 0
    styles = dict.fromkeys((name.strip() or "Default" for name in subs.styles), 0)
    cues: list[_ParsedCue] = []
    malformed = invalid_time = 0
    for index, event in enumerate(subs.events, 1):
        style = event.style.strip() or "Default"
        styles.setdefault(style, 0)
        if event.is_comment:
            continue
        styles[style] += 1
        if not 0 <= event.start < event.end:
            invalid_time += 1
            continue
        lines, malformed_braces = _clean_ass(event.text, wrap)
        malformed += malformed_braces
        if lines:
            cues.append(_make_cue(index, event.start, event.end, lines, style))

    warnings: list[str] = []
    if malformed:
        warnings.append(f"{malformed} 条 ASS 字幕含未配对的覆盖块括号，已保留相应文字")
    if invalid_time:
        warnings.append(f"已跳过 {invalid_time} 条时间范围无效的字幕")
    return cues, styles, warnings


def _srt_next_cue_has_index(lines: list[str]) -> bool:
    return len(lines) >= 2 and not lines[-2] and _SRT_INDEX.fullmatch(lines[-1]) is not None


def _srt_events(text: str) -> Iterator[tuple[int, int, list[str]]]:
    timing: tuple[int, int] | None = None
    lines: list[str] = []
    count = 0
    for line in _check_lines(text):
        match = _SRT_TIMING.fullmatch(line)
        if match is None:
            if "-->" in line and (
                timing is None or (lines and (not lines[-1] or _srt_next_cue_has_index(lines)))
            ):
                start, _, end = line.partition("-->")
                if _SRT_CLOCK_PREFIX.match(start) and _SRT_CLOCK_PREFIX.match(end):
                    raise SubtitleError("format", "SRT 字幕时间码格式无效")
            if timing is not None:
                if line.strip():
                    lines.append(line)
                elif not lines or lines[-1]:
                    lines.append("")
            continue
        groups = match.groups()
        if any(int(groups[index]) >= 60 for index in (1, 2, 5, 6)):
            raise SubtitleError("format", "SRT 字幕时间码的分钟或秒数超出范围")
        count += 1
        if count > MAX_SUBTITLE_EVENTS:
            raise SubtitleError("event_limit", "单个字幕文件不能超过 50,000 条事件")
        if timing is not None:
            # A blank separator identifies the following cue's optional number.
            if _srt_next_cue_has_index(lines):
                lines.pop()
            yield (*timing, lines)
        timing = (timestamp_to_ms(groups[:4]), timestamp_to_ms(groups[4:]))
        lines = []
    if timing is not None:
        yield (*timing, lines)


def _parse_srt(text: str) -> tuple[list[_ParsedCue], list[str]]:
    cues: list[_ParsedCue] = []
    invalid_time = 0
    for index, (start_ms, end_ms, body) in enumerate(_srt_events(text), 1):
        if start_ms >= end_ms:
            invalid_time += 1
            continue
        hard_lines = tuple(
            unicodedata.normalize("NFC", part)
            for line in body
            for part in _SRT_BREAK.split(_SRT_STYLE.sub("", line))
            if part.strip()
        )
        if hard_lines:
            cues.append(_make_cue(index, start_ms, end_ms, hard_lines))
    warnings = [f"已跳过 {invalid_time} 条时间范围无效的字幕"] if invalid_time else []
    return cues, warnings


def _guess_style_role(name: str, cues: list[TimedTextCue]) -> StyleRole:
    if not cues or _IGNORED_STYLE.search(name):
        return "ignore"
    if any(_KANA.search(cue.text) for cue in cues):
        return "primary"
    if _CHINESE_STYLE.search(name):
        return "secondary"
    if _JAPANESE_STYLE.search(name):
        return "primary"
    letters = (char for cue in cues for char in cue.text if char.isalpha())
    first = next(letters, "")
    if first and _HAN.fullmatch(first) and all(_HAN.fullmatch(char) for char in letters):
        return "secondary"
    return "primary"


def _preview_text(text: str) -> str:
    return text if len(text) <= _PREVIEW_TEXT_LENGTH else text[:_PREVIEW_TEXT_LENGTH] + "…"


def _styles_for_preview(
    styles: dict[str, int], cues: list[_ParsedCue]
) -> tuple[SubtitleStylePreview, ...]:
    by_style: dict[str, list[TimedTextCue]] = {name: [] for name in styles}
    for parsed in cues:
        by_style[parsed.style].append(parsed.cue)
    return tuple(
        SubtitleStylePreview(
            name=name,
            cue_count=styles[name],
            samples=tuple(_preview_text(cue.text) for cue in group[:_PREVIEW_STYLE_SAMPLES]),
            default_role=_guess_style_role(name, group),
        )
        for name, group in by_style.items()
    )


def _bilingual_line_sample(cues: list[_ParsedCue]) -> tuple[str, str] | None:
    for parsed in cues:
        if len(parsed.hard_lines) != 2:
            continue
        first, second = parsed.hard_lines
        for original, reference in ((first, second), (second, first)):
            if (
                _KANA.search(original)
                and not _KANA.search(reference)
                and any(char.isalpha() for char in reference)
            ):
                return _preview_text(first), _preview_text(second)
    return None


def _parse_file(subtitle: SubtitleInput) -> _ParsedFile:
    raw = _raw_input(subtitle)
    text, encoding = _decode(raw.content, subtitle.encoding)
    requires_confirmation = encoding == "cp932" and subtitle.encoding == "auto"
    if raw.format == "ass":
        cues, styles, warnings = _parse_ass(text)
    else:
        cues, warnings = _parse_srt(text)
        styles = {}
    cues.sort(key=lambda parsed: (parsed.cue.start_ms, parsed.cue.end_ms))
    style_previews = _styles_for_preview(styles, cues) if styles else ()
    if requires_confirmation:
        warnings.append("已尝试用 CP932 解码，请在预览中核对文字并选择 CP932")
    return _ParsedFile(
        SubtitleFilePreview(
            encoding=encoding,
            requires_encoding_confirmation=requires_confirmation,
            bilingual_line_sample=_bilingual_line_sample(cues),
            styles=style_previews,
            cue_count=len(cues),
        ),
        tuple(cues),
        tuple(warnings),
    )


def _tracks(
    primary: SubtitleInput, secondary: SubtitleInput | None, selection: TrackSelection | None
) -> _Tracks:
    selection = selection if selection is not None else TrackSelection()
    if selection.style_roles and selection.line_split != "none":
        raise SubtitleError("track_selection", "按样式分轨与双语行拆分只能选择一种")

    main = _parse_file(primary)
    reference = _parse_file(secondary) if secondary is not None else None
    warnings = [f"主字幕 · {warning}" for warning in main.warnings]
    primary_cues: list[TimedTextCue] = []
    secondary_cues: list[TimedTextCue] = []
    if selection.line_split != "none":
        ambiguous = 0
        found_pair = False
        for parsed in main.cues:
            if len(parsed.hard_lines) == 2:
                found_pair = True
                first, second = parsed.hard_lines
                if selection.line_split == "first_secondary_second_primary":
                    first, second = second, first
                primary_cues.append(parsed.cue.model_copy(update={"text": first}))
                if reference is None:
                    secondary_cues.append(parsed.cue.model_copy(update={"text": second}))
            else:
                ambiguous += len(parsed.hard_lines) > 2
                primary_cues.append(parsed.cue)
        if ambiguous:
            warnings.append(f"{ambiguous} 条字幕有两行以上，已将整条保留在主字幕")
        if not found_pair:
            warnings.append("没有找到可拆分成主副字幕的两行条目")
    elif reference is not None and not selection.style_roles:
        primary_cues.extend(parsed.cue for parsed in main.cues)
    else:
        roles = {style.name: style.default_role for style in main.preview.styles}
        if selection.style_roles.keys() - roles.keys():
            raise SubtitleError("track_selection", "Style 分类含字幕文件中不存在的样式")
        roles.update(selection.style_roles)
        for parsed in main.cues:
            role = roles.get(parsed.style, "primary")
            if role == "primary":
                primary_cues.append(parsed.cue)
            elif role == "secondary" and reference is None:
                secondary_cues.append(parsed.cue)
    if reference is not None:
        secondary_cues.extend(parsed.cue for parsed in reference.cues)
        warnings.extend(f"副字幕 · {warning}" for warning in reference.warnings)
        if not secondary_cues:
            warnings.append("副字幕文件没有可用条目")
    if not primary_cues:
        warnings.append("主字幕没有可用条目，请检查文件或分轨设置")
    return _Tracks(
        main.preview,
        reference.preview if reference is not None else None,
        tuple(primary_cues),
        tuple(secondary_cues),
        tuple(warnings),
    )


def _sample_cues(cues: tuple[TimedTextCue, ...]) -> tuple[TimedTextCue, ...]:
    return tuple(cue.model_copy(update={"text": _preview_text(cue.text)}) for cue in cues)


def _sample_secondary_cues(
    primary_samples: tuple[TimedTextCue, ...], secondary_cues: tuple[TimedTextCue, ...]
) -> tuple[TimedTextCue, ...]:
    selected: dict[int, TimedTextCue] = {}
    for primary in primary_samples:
        overlaps = (
            (index, cue)
            for index, cue in enumerate(secondary_cues)
            if cue.start_ms < primary.end_ms and cue.end_ms > primary.start_ms
        )
        selected.update(islice(overlaps, _PREVIEW_CUES))
    if not selected:
        # An independent file may still need an encoding sample when its timing does not match.
        return _sample_cues(secondary_cues[:1])
    return _sample_cues(tuple(selected[index] for index in sorted(selected)))


def inspect_subtitles(
    primary: SubtitleInput,
    secondary: SubtitleInput | None = None,
    *,
    selection: TrackSelection | None = None,
) -> SubtitlePreview:
    tracks = _tracks(primary, secondary, selection)
    can_import = tracks.can_import
    warnings = tracks.warnings
    if can_import:
        try:
            storage.validate_for_encoding(tracks.to_bundle())
        except ValueError as exc:
            can_import = False
            warnings = (*warnings, str(exc))
    primary_samples = tracks.primary[:_PREVIEW_CUES]
    return SubtitlePreview(
        primary_file=tracks.primary_file,
        secondary_file=tracks.secondary_file,
        primary_cues=_sample_cues(primary_samples),
        secondary_cues=_sample_secondary_cues(primary_samples, tracks.secondary),
        primary_count=len(tracks.primary),
        secondary_count=len(tracks.secondary),
        duration_ms=tracks.duration_ms,
        warnings=warnings,
        can_import=can_import,
    )


def compile_subtitles(
    primary: SubtitleInput,
    secondary: SubtitleInput | None = None,
    *,
    selection: TrackSelection | None = None,
) -> CompiledSubtitles:
    tracks = _tracks(primary, secondary, selection)
    if tracks.needs_encoding_confirmation:
        raise SubtitleError("encoding_confirmation", "请先核对字幕预览并显式选择 CP932 编码")
    if not tracks.primary:
        raise SubtitleError("empty_primary", "主字幕没有可用条目，请检查文件或分轨设置")
    if tracks.secondary_file is not None and not tracks.secondary:
        raise SubtitleError("empty_secondary", "副字幕文件没有可用条目")
    bundle = tracks.to_bundle()
    try:
        compiled_bundle, product_sha256 = storage.encode(bundle)
    except ValueError as exc:
        raise SubtitleError("product", str(exc)) from exc
    raw_bundle = _raw_bundle(primary, secondary)
    return CompiledSubtitles(
        bundle,
        raw_bundle,
        compiled_bundle,
        hashlib.sha256(raw_bundle).hexdigest(),
        product_sha256,
        tracks.duration_ms,
        tracks.warnings,
    )
