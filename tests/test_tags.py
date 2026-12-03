"""site/data/tags.tsv, edited by pull request: each line a DOI, a tab, and topics from the site's TOPICS."""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def site_topics():
    text = (ROOT / "site" / "app.js").read_text()
    return re.findall(r'"([^"]+)"', re.search(r"const TOPIC_GROUPS = \[(.*?)\n\];", text, re.S).group(1))


def test_tags_file():
    topics, seen = set(site_topics()), set()
    header = (ROOT / "site" / "data" / "tags.tsv").read_text()
    assert all(t in header for t in topics), "the comment at the top lists every topic"
    for n, line in enumerate(header.splitlines(), 1):
        if not line.strip() or line.startswith("#"):
            continue
        parts = line.split("\t")
        assert len(parts) == 2, f"line {n}: a DOI, one tab, then the topics"
        doi, names = parts[0].strip().lower(), [t.strip() for t in parts[1].split(";") if t.strip()]
        assert re.fullmatch(r"10\.\d{4,9}/\S+", doi), f"line {n}: {parts[0]!r} is not a DOI (10.xxxx/...)"
        assert doi not in seen, f"line {n}: {doi} is listed twice"
        seen.add(doi)
        assert names, f"line {n}: no topics"
        unknown = [t for t in names if t not in topics]
        assert not unknown, f"line {n}: {unknown} not in the list: {sorted(topics)}"
