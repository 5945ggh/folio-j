"""Cue-local analysis inputs preserve repeated lines and verify exact navigation."""

import hashlib

from app.services.material_text import TextSpan, TimedTextMaterialText, TimedTextNavigationTarget
from app.timed_text_storage import TimedTextBundle, TimedTextCue


def test_each_primary_cue_is_an_independent_analysis_resource() -> None:
    first = TimedTextCue(cue_id="p1", start_ms=0, end_ms=500, text="え𠮷")
    second = first.model_copy(update={"cue_id": "p2", "start_ms": 900, "end_ms": 1300})
    translated = first.model_copy(update={"text": "译文"})
    text = TimedTextMaterialText(
        TimedTextBundle(
            contract="timed-text-v1", primary_cues=(first, second), secondary_cues=(translated,)
        )
    )
    digest = hashlib.sha256(first.text.encode()).hexdigest()
    assert [(r.resource_id, r.text, r.text_sha256) for r in text.text_resources()] == [
        ("p1", "え𠮷", digest),
        ("p2", "え𠮷", digest),
    ]
    assert list(text.navigation_targets(TextSpan("p2", digest, 1, 2))) == [
        TimedTextNavigationTarget("p2", 900, 1300)
    ]
    for span in (
        TextSpan("p1", "wrong digest", 0, 1),
        TextSpan("p3", digest, 0, 1),
        TextSpan("p1", digest, -1, 1),
        TextSpan("p1", digest, 1, 1),
        TextSpan("p1", digest, 1, 3),
    ):
        assert not list(text.navigation_targets(span))
