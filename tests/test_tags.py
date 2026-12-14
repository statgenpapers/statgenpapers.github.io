"""site/data/tags.txt, edited by pull request: the tags readers can set on a paper, one a line, in the "+" list's order."""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def test_tags_file():
    lines = (ROOT / "site" / "data" / "tags.txt").read_text().splitlines()
    tags = [line.strip() for line in lines if line.strip() and not line.startswith("#")]
    assert tags, "at least one tag"
    assert len(tags) == len(set(tags)), "each tag once"
    for tag in tags:  # what firestore.rules accepts as a tag name
        assert re.fullmatch(r"[^;\n]{1,40}", tag), f"{tag!r}: 1 to 40 characters, no ';'"
    assert len(tags) <= 20, "firestore.rules takes at most 20 tags on a paper"
