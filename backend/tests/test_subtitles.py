import codecs
import hashlib
import zlib

import pytest

from app import timed_text_storage as storage
from app.services import subtitles
from app.services.subtitles import (
    LineSplit,
    SubtitleError,
    SubtitleInput,
    TrackSelection,
    compile_subtitles,
    inspect_subtitles,
    source_digest,
)


def _srt(text: str) -> SubtitleInput:
    return SubtitleInput("subtitle.srt", text.encode())


def _ass(*events: str, wrap: int = 0, styles: tuple[str, ...] = ()) -> SubtitleInput:
    style_rows = "".join(f"Style: {name},Arial,20\n" for name in styles)
    text = (
        f"[Script Info]\nScriptType: v4.00+\nWrapStyle: {wrap}\n"
        f"[V4+ Styles]\n{style_rows}[Events]\n" + "\n".join(events)
    )
    return SubtitleInput("subtitle.ass", text.encode())


def _dialogue(text: str, *, style: str = "JP", end: str = "0:00:02.00") -> str:
    return f"Dialogue: 0,0:00:01.00,{end},{style},,0,0,0,,{text}"


def test_srt_dirty_indices_line_endings_and_last_cue() -> None:
    body = (
        "7\r\n00:00:01,000 --> 00:00:02,000\r\n"
        "<i>あ</i>\r\n\r\n"
        "00:00:02,000 --> 00:00:03,000\r\n"
        "は\u3099\r\n \r\n42\r\n\r\n"
        "7\r\n00:00:03,000 --> 00:00:04,000\r\n"
        "<FONT color='red'><B>え</B></FONT>\n   <a>literal</a>"
    )
    original = codecs.BOM_UTF8 + body.encode()
    subtitle = SubtitleInput("dialogue.SRT", original)
    preview = inspect_subtitles(subtitle)
    result = compile_subtitles(subtitle)

    assert preview.can_import and preview.primary_file.encoding == "utf-8"
    assert preview.primary_count == 3 and preview.secondary_count == 0
    assert result.bundle.primary_cues == preview.primary_cues
    assert [cue.text for cue in result.bundle.primary_cues] == [
        "あ",
        "ば\n42",
        "え\n   <a>literal</a>",
    ]
    assert [cue.cue_id for cue in result.bundle.primary_cues] == ["cue-1", "cue-2", "cue-3"]
    assert result.duration_ms == 4_000
    assert storage.decode_raw(result.raw_bundle, source_sha256=result.source_sha256) == (
        storage.RawSubtitle("srt", original),
    )


def test_srt_keeps_clock_ranges_with_arrows_in_cue_text() -> None:
    subtitle = _srt(
        "1\n00:00:01,000 --> 00:00:02,000\n12:30 --> 13:15\n12:30:00 --> 13:15:00\n\n"
        "2\n00:00:02,000 --> 00:00:03,000\n次の予定"
    )
    preview = inspect_subtitles(subtitle)
    assert preview.can_import
    assert [cue.text for cue in preview.primary_cues] == [
        "12:30 --> 13:15\n12:30:00 --> 13:15:00",
        "次の予定",
    ]


@pytest.mark.parametrize("previous", ["", "1\n00:00:01,000 --> 00:00:02,000\nあ\n\n"])
def test_srt_rejects_malformed_timestamp_at_cue_boundary(previous: str) -> None:
    subtitle = _srt(previous + "2\n00:00:02,000bad --> 00:00:03,000\n次の予定")
    with pytest.raises(SubtitleError, match="SRT 字幕时间码格式无效"):
        inspect_subtitles(subtitle)


@pytest.mark.parametrize(
    ("bom", "codec"),
    [(codecs.BOM_UTF16_LE, "utf-16-le"), (codecs.BOM_UTF16_BE, "utf-16-be")],
)
def test_utf16_bom_detects_each_byte_order(bom: bytes, codec: str) -> None:
    original = "00:00:01,000 --> 00:00:02,000\nまたね".encode(codec)
    subtitle = SubtitleInput("ja.srt", bom + original)
    assert inspect_subtitles(subtitle).primary_file.encoding == "utf-16"
    assert compile_subtitles(subtitle).bundle.primary_cues[0].text == "またね"
    explicit = SubtitleInput(subtitle.filename, subtitle.content, encoding="utf-16")
    assert compile_subtitles(explicit) == compile_subtitles(subtitle)
    with pytest.raises(SubtitleError, match="BOM"):
        inspect_subtitles(SubtitleInput("ja.srt", original, encoding="utf-16"))
    with pytest.raises(SubtitleError, match="BOM"):
        inspect_subtitles(SubtitleInput("ja.srt", subtitle.content, encoding="utf-8"))


def test_cp932_auto_preview_requires_explicit_selection_and_decode_is_strict() -> None:
    original = "00:00:01,000 --> 00:00:02,000\n日本語だ".encode("cp932")
    inferred = SubtitleInput("ja.srt", original)
    preview = inspect_subtitles(inferred)
    assert preview.primary_file.encoding == "cp932"
    assert preview.primary_file.requires_encoding_confirmation
    assert preview.primary_cues[0].text == "日本語だ"
    assert not preview.can_import
    with pytest.raises(SubtitleError, match="CP932"):
        compile_subtitles(inferred)

    explicit = SubtitleInput("ja.srt", original, encoding="cp932")
    assert inspect_subtitles(explicit).can_import
    assert compile_subtitles(explicit).source_sha256 == source_digest(inferred)
    for invalid in (
        SubtitleInput("ja.srt", original, encoding="utf-8"),
        SubtitleInput("ja.srt", original + b"\x81"),
        SubtitleInput("ja.srt", codecs.BOM_UTF8 + original),
    ):
        with pytest.raises(SubtitleError, match="解码"):
            inspect_subtitles(invalid)


def test_ass_cleans_override_blocks_drawing_and_malformed_braces() -> None:
    subtitle = _ass(
        _dialogue(r"{\bord4\clip(1,2,3,4)}あ{\p 1}m 0 0 l 10 0{\p0}{\i1}え"),
        _dialogue(r"{\p1}m 0 0 l 10 0", style="Drawing"),
        _dialogue(r"あ\N \Nは{\i1}゙{\i1 え"),
        _dialogue(r"{\t(0,500,\p1)}知らない"),
        _dialogue(r"例\{台詞\}は？"),
        _dialogue(" \t  "),
        _dialogue("無効", end="0:00:00.90"),
        _dialogue("コメント").replace("Dialogue:", "Comment:", 1),
    )
    preview = inspect_subtitles(subtitle)
    assert [cue.text for cue in preview.primary_cues] == [
        "あえ",
        "あ\nば{\\i1 え",
        "知らない",
        "例{台詞}は？",
    ]
    assert {style.name: style.cue_count for style in preview.primary_file.styles} == {
        "JP": 6,
        "Drawing": 1,
    }
    assert any("括号" in warning for warning in preview.warnings)
    assert any("时间范围" in warning for warning in preview.warnings)


def test_malformed_nested_override_keeps_dialogue_after_inner_drawing_tag() -> None:
    line = r"前{壊れた{\p1}台詞}後ろ{\i1}あ"
    preview = inspect_subtitles(_ass(_dialogue(line)))
    assert preview.primary_cues[0].text == r"前{壊れた{\p1}台詞}後ろあ"
    assert any("括号" in warning for warning in preview.warnings)


def test_ass_soft_break_obeys_script_style_and_override() -> None:
    primary = compile_subtitles(
        _ass(
            _dialogue(r"あ\nい\hえ\Nお"),
            _dialogue(r"{\q 2}あ\nい{\q0}え\nお"),
            _dialogue(r"\hあ\h"),
        )
    ).bundle.primary_cues
    assert [cue.text for cue in primary] == ["あ い え\nお", "あ\nいえ お", " あ "]
    wrapped = compile_subtitles(_ass(_dialogue(r"あ\nい"), wrap=2))
    assert wrapped.bundle.primary_cues[0].text == "あ\nい"
    bottom_wider = compile_subtitles(_ass(_dialogue(r"あ\nい"), wrap=3))
    assert bottom_wider.bundle.primary_cues[0].text == "あ い"


@pytest.mark.parametrize("timestamp", ["0:00:01bad", "0:99:00.00"])
def test_ass_rejects_malformed_or_overflowing_timestamps(timestamp: str) -> None:
    with pytest.raises(SubtitleError, match="时间码"):
        inspect_subtitles(_ass(_dialogue("あ", end=timestamp)))


def test_ass_corrupt_style_yields_format_diagnostic() -> None:
    original = _ass(_dialogue("あ"), styles=("JP",))
    subtitle = SubtitleInput(original.filename, original.content.replace(b"Arial,20", b"Arial,20,"))
    with pytest.raises(SubtitleError, match="ASS 字幕格式无效"):
        inspect_subtitles(subtitle)


def test_style_preview_suggests_roles_and_accepts_overrides() -> None:
    subtitle = _ass(
        _dialogue("え", style="Dialogue"),
        _dialogue("翻譯", style="Other"),
        _dialogue("制作だ", style="Staff"),
        _dialogue("Translation!", style="Default-CHS"),
        _dialogue("学校", style="JP"),
        styles=("Dialogue", "Other", "Staff", "Unused", "Default-CHS", "JP"),
    )
    preview = inspect_subtitles(subtitle)
    styles = {style.name: style for style in preview.primary_file.styles}
    assert {name: style.default_role for name, style in styles.items()} == {
        "Dialogue": "primary",
        "Other": "secondary",
        "Staff": "ignore",
        "Unused": "ignore",
        "Default-CHS": "secondary",
        "JP": "primary",
    }
    assert styles["Unused"].cue_count == 0 and styles["Unused"].samples == ()
    assert styles["Staff"].samples == ("制作だ",)
    assert [cue.text for cue in preview.primary_cues] == ["え", "学校"]
    assert [cue.text for cue in preview.secondary_cues] == ["翻譯", "Translation!"]

    selection = TrackSelection(style_roles={"Other": "ignore", "Staff": "primary"})
    selected = inspect_subtitles(subtitle, selection=selection)
    compiled = compile_subtitles(subtitle, selection=selection)
    assert [cue.text for cue in compiled.bundle.primary_cues] == ["え", "制作だ", "学校"]
    assert [cue.text for cue in compiled.bundle.secondary_cues] == ["Translation!"]
    assert compiled.bundle.primary_cues == selected.primary_cues
    assert compiled.bundle.secondary_cues == selected.secondary_cues
    assert compiled.source_sha256 == source_digest(subtitle)
    assert compiled.product_sha256 != compile_subtitles(subtitle).product_sha256


@pytest.mark.parametrize(
    ("mode", "primary", "secondary"),
    [
        ("first_primary_second_secondary", "あ", "翻訳"),
        ("first_secondary_second_primary", "翻訳", "あ"),
    ],
)
def test_ass_line_split_uses_hard_breaks_only(
    mode: LineSplit, primary: str, secondary: str
) -> None:
    subtitle = _ass(
        _dialogue(r"あ\N翻訳"),
        _dialogue(r"一\n行"),
        _dialogue(r"あ\Nい\Nえ"),
        wrap=2,
    )
    selection = TrackSelection(line_split=mode)
    preview = inspect_subtitles(subtitle, selection=selection)
    assert [cue.text for cue in preview.primary_cues] == [primary, "一\n行", "あ\nい\nえ"]
    assert [cue.text for cue in preview.secondary_cues] == [secondary]
    assert any("两行以上" in warning for warning in preview.warnings)
    assert preview.primary_cues[0].cue_id == preview.secondary_cues[0].cue_id


def test_srt_line_split_and_independent_reference_can_be_combined() -> None:
    source = _srt("00:00:01,000 --> 00:00:02,000\nえ\n翻译")
    selection = TrackSelection(line_split="first_primary_second_secondary")
    preview = inspect_subtitles(source, selection=selection)
    assert [cue.text for cue in preview.primary_cues] == ["え"]
    assert [cue.text for cue in preview.secondary_cues] == ["翻译"]

    auxiliary = _srt("00:00:01,500 --> 00:00:03,000\n这是一条译文")
    compiled = compile_subtitles(source, auxiliary)
    assert [cue.text for cue in compiled.bundle.primary_cues] == ["え\n翻译"]
    assert [cue.text for cue in compiled.bundle.secondary_cues] == ["这是一条译文"]
    assert compiled.duration_ms == 3_000
    assert compiled.source_sha256 == source_digest(source, auxiliary)
    assert compiled.source_sha256 != source_digest(auxiliary, source)
    assert compiled.source_sha256 != source_digest(source)
    renamed = SubtitleInput("renamed.SRT", source.content)
    assert compiled.source_sha256 == source_digest(renamed, auxiliary)
    assert storage.decode_raw(compiled.raw_bundle, source_sha256=compiled.source_sha256) == (
        storage.RawSubtitle("srt", source.content),
        storage.RawSubtitle("srt", auxiliary.content),
    )

    split = compile_subtitles(source, auxiliary, selection=selection)
    assert [cue.text for cue in split.bundle.primary_cues] == ["え"]
    assert split.bundle.secondary_cues == compiled.bundle.secondary_cues
    assert split.source_sha256 == compiled.source_sha256
    assert split.warnings == ()

    invalid = TrackSelection(line_split=selection.line_split, style_roles={"Default": "primary"})
    with pytest.raises(SubtitleError, match="只能选择一种"):
        inspect_subtitles(source, auxiliary, selection=invalid)
    with pytest.raises(SubtitleError, match="不存在"):
        inspect_subtitles(source, selection=TrackSelection(style_roles={"missing": "primary"}))


def test_ass_style_roles_filter_primary_when_reference_is_separate() -> None:
    source = _ass(
        _dialogue("本編だ", style="Original"),
        _dialogue("文件里的译文", style="CN"),
        _dialogue("字幕组", style="Credits"),
    )
    external = _srt("00:00:01,000 --> 00:00:02,000\n外部译文")
    original = inspect_subtitles(source, external)
    assert [cue.text for cue in original.primary_cues] == ["本編だ", "文件里的译文", "字幕组"]

    selection = TrackSelection(
        style_roles={"Original": "primary", "CN": "secondary", "Credits": "ignore"}
    )
    preview = inspect_subtitles(source, external, selection=selection)
    compiled = compile_subtitles(source, external, selection=selection)
    assert preview.can_import
    assert compiled.bundle.primary_cues == preview.primary_cues == (original.primary_cues[0],)
    assert compiled.bundle.secondary_cues == preview.secondary_cues == original.secondary_cues
    assert [cue.text for cue in compiled.bundle.secondary_cues] == ["外部译文"]


@pytest.mark.parametrize("separator", ["\n", "<br>", "<BR />"])
def test_srt_bilingual_split_uses_logical_line_breaks(separator: str) -> None:
    source = _srt(f"00:00:01,000 --> 00:00:02,000\n<i>は\u3099{separator}中文</i>")
    selection = TrackSelection(line_split="first_primary_second_secondary")
    preview = inspect_subtitles(source, selection=selection)
    compiled = compile_subtitles(source, selection=selection)
    assert preview.can_import
    assert compiled.bundle.primary_cues == preview.primary_cues
    assert compiled.bundle.secondary_cues == preview.secondary_cues
    assert [cue.text for cue in preview.primary_cues] == ["ば"]
    assert [cue.text for cue in preview.secondary_cues] == ["中文"]


def test_timestamp_sorting_keeps_repeated_lines_at_distinct_positions() -> None:
    subtitle = _srt(
        "00:00:05,000 --> 00:00:06,000\nえ\n\n"
        "00:00:01,000 --> 00:00:02,000\nえ\n\n"
        "00:00:01,000 --> 00:00:01,000\n壊れた"
    )
    result = compile_subtitles(subtitle)
    assert [(cue.cue_id, cue.start_ms, cue.text) for cue in result.bundle.primary_cues] == [
        ("cue-2", 1_000, "え"),
        ("cue-1", 5_000, "え"),
    ]
    assert result.duration_ms == 6_000
    assert any("时间范围" in warning for warning in result.warnings)


def test_empty_primary_available_in_preview_for_role_correction() -> None:
    subtitle = _ass(_dialogue("翻譯", style="Other"))
    preview = inspect_subtitles(subtitle)
    assert not preview.can_import
    assert preview.primary_count == 0 and preview.secondary_count == 1
    with pytest.raises(SubtitleError, match="主字幕没有可用条目"):
        compile_subtitles(subtitle)
    selection = TrackSelection(style_roles={"Other": "primary"})
    assert inspect_subtitles(subtitle, selection=selection).can_import


@pytest.mark.parametrize("format_", ["ass", "srt"])
def test_event_limit_counts_even_blank_and_comment_events(
    monkeypatch: pytest.MonkeyPatch, format_: str
) -> None:
    monkeypatch.setattr(subtitles, "MAX_SUBTITLE_EVENTS", 2)
    subtitle = (
        _ass(
            _dialogue("あ"),
            _dialogue("").replace("Dialogue:", "Comment:", 1),
            _dialogue("え"),
        )
        if format_ == "ass"
        else _srt(
            "00:00:01,000 --> 00:00:02,000\nあ\n\n"
            "00:00:02,000 --> 00:00:03,000\n\n"
            "00:00:03,000 --> 00:00:04,000\nえ"
        )
    )
    with pytest.raises(SubtitleError) as error:
        inspect_subtitles(subtitle)
    assert error.value.code == "event_limit"


def test_file_and_decoded_line_budgets() -> None:
    with pytest.raises(SubtitleError) as error:
        inspect_subtitles(SubtitleInput("large.srt", b"\0" * (subtitles.MAX_SUBTITLE_BYTES + 1)))
    assert error.value.code == "size_limit"

    prefix = "00:00:01,000 --> 00:00:02,000\n"
    limit = "あ" * subtitles.MAX_SUBTITLE_LINE_LENGTH
    assert len(compile_subtitles(_srt(prefix + limit)).bundle.primary_cues[0].text) == len(limit)
    with pytest.raises(SubtitleError) as error:
        inspect_subtitles(_srt(prefix + limit + "あ"))
    assert error.value.code == "line_limit"


def test_ass_style_budget_before_parsing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(subtitles, "_MAX_ASS_STYLES", 1)
    with pytest.raises(SubtitleError) as error:
        inspect_subtitles(_ass(_dialogue("あ"), styles=("JP", "Staff")))
    assert error.value.code == "style_limit"


def test_raw_and_product_validation_accept_v0_storage_and_reject_corruption() -> None:
    original = _srt("00:00:01,000 --> 00:00:02,000\nかな")
    result = compile_subtitles(original)
    assert hashlib.sha256(result.raw_bundle).hexdigest() == result.source_sha256
    assert (
        hashlib.sha256(zlib.decompress(result.compiled_bundle)).hexdigest() == result.product_sha256
    )
    assert (
        storage.decode(
            result.compiled_bundle,
            product_sha256=result.product_sha256,
            duration_ms=result.duration_ms,
        )
        == result.bundle
    )
    storage.verify_raw(original.content, source_sha256=hashlib.sha256(original.content).hexdigest())
    storage.verify_raw(result.raw_bundle, source_sha256=result.source_sha256)
    with pytest.raises(ValueError, match="摘要"):
        storage.verify_raw(result.raw_bundle[:-1], source_sha256=result.source_sha256)
    for damaged in (result.raw_bundle[:-1], result.raw_bundle + b"x"):
        with pytest.raises(ValueError, match="信封"):
            storage.verify_raw(damaged, source_sha256=hashlib.sha256(damaged).hexdigest())


def test_product_encoder_requires_cue_invariants_and_size(monkeypatch: pytest.MonkeyPatch) -> None:
    cue = storage.TimedTextCue(cue_id="cue-1", start_ms=100, end_ms=900, text="日本語")
    with pytest.raises(ValueError, match="身份"):
        storage.encode(storage.TimedTextBundle(contract=storage.CONTRACT, primary_cues=(cue, cue)))

    monkeypatch.setattr(storage, "MAX_JSON_BYTES", 5)
    with pytest.raises(ValueError, match="编码预算"):
        storage.encode(storage.TimedTextBundle(contract=storage.CONTRACT, primary_cues=(cue,)))


def test_preview_and_compile_share_exact_bundle_budget(monkeypatch: pytest.MonkeyPatch) -> None:
    primary_text = 'あ"\\' * 100
    primary = _srt(f"00:00:01,000 --> 00:00:02,000\n{primary_text}")
    secondary = _srt("00:00:01,000 --> 00:00:02,000\n中文")
    compiled = compile_subtitles(primary, secondary)
    encoded_size = len(zlib.decompress(compiled.compiled_bundle))

    monkeypatch.setattr(storage, "MAX_JSON_BYTES", encoded_size)
    assert inspect_subtitles(primary, secondary).can_import
    assert compile_subtitles(primary, secondary) == compiled

    monkeypatch.setattr(storage, "MAX_JSON_BYTES", encoded_size - 1)
    preview = inspect_subtitles(primary, secondary)
    assert not preview.can_import
    assert preview.primary_count == preview.secondary_count == 1
    assert len(preview.primary_cues[0].text) < len(primary_text)
    with pytest.raises(SubtitleError, match="编码预算") as error:
        compile_subtitles(primary, secondary)
    assert error.value.code == "product"
    assert str(error.value) in preview.warnings


def test_preview_samples_matching_secondary_cues_for_each_primary_group() -> None:
    primary = _srt("00:00:30,000 --> 00:00:32,000\n雨だ\n\n00:00:45,000 --> 00:00:48,000\n晴れた")
    intro = [
        f"00:00:{second:02},000 --> 00:00:{second + 1:02},000\n字幕组" for second in range(22, 30)
    ]
    first_group = [f"00:00:30,000 --> 00:00:32,000\n译文{index}" for index in range(9)]
    second_group = [
        "00:00:45,000 --> 00:00:46,000\n天晴了",
        "00:00:46,000 --> 00:00:48,000\n继续走吧",
    ]
    secondary = _srt("\n\n".join([*intro, *first_group, *second_group]))

    preview = inspect_subtitles(primary, secondary)

    assert preview.can_import
    assert preview.secondary_count == 19
    assert [cue.text for cue in preview.secondary_cues] == [
        *(f"译文{index}" for index in range(8)),
        "天晴了",
        "继续走吧",
    ]


def test_preview_keeps_cp932_reference_sample_when_no_cues_overlap() -> None:
    primary = _srt("00:00:30,000 --> 00:00:32,000\n雨だ")
    secondary = SubtitleInput(
        "reference.srt", "00:00:01,000 --> 00:00:02,000\n雨が降った".encode("cp932")
    )

    preview = inspect_subtitles(primary, secondary)

    assert not preview.can_import
    assert preview.secondary_file and preview.secondary_file.requires_encoding_confirmation
    assert [cue.text for cue in preview.secondary_cues] == ["雨が降った"]


def test_bilingual_line_sample_uses_hard_lines_across_the_whole_file() -> None:
    first = _dialogue(r"今日は\N雨です")
    mixed = _dialogue(r"今天下雨\N雨が降るよ")
    assert inspect_subtitles(_ass(first)).primary_file.bilingual_line_sample is None
    preview = inspect_subtitles(_ass(*([first] * 10), mixed))
    assert preview.primary_file.bilingual_line_sample == ("今天下雨", "雨が降るよ")
