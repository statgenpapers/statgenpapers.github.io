import numpy as np

from monthly.dedupe import dedupe
from monthly.fetch import Paper, author_names, clean, url_doi
from monthly.output import paper_id, short_name
from monthly.score import linear, probability
from monthly import firestore, train


def paper(doi, title, type="published", journal="NG", published_doi="", authors=("Ada B. Smith", "Li Wei"), date="2026-10-07"):
    return Paper(doi=doi, url=f"https://doi.org/{doi}", title=title, authors=list(authors), venue="NG", venue_name="",
                 journal=journal, date=date, type=type, abstract="", published_doi=published_doi)


def test_authors_are_the_names_printed_on_the_paper():
    profile = lambda name, raw=None: {"author": {"display_name": name}, **({"raw_author_name": raw} if raw else {})}
    assert author_names([profile("Masayuki NAGAI", "Masayuki Nagai"), profile("J. Li", "Jinghui  Li"), profile("Peter K. Koo"),
                         profile("Emma Dann", "Dann, Emma"), {"author": {}}]) == ["Masayuki Nagai", "Jinghui Li", "Peter K. Koo", "Emma Dann"]


def test_dedupe_keeps_published_version_within_month():
    pool = [paper("10.1038/a", "Fine-mapping of 1,000 loci"),
            paper("10.1101/b", "Fine mapping of 1,000 Loci.", "preprint"),  # same normalized title
            paper("10.1101/c", "An earlier title", "preprint", published_doi="10.1038/a"),  # linked by the server
            paper("10.1101/d", "An unrelated preprint", "preprint")]
    assert [p.doi for p in dedupe(pool, set())] == ["10.1038/a", "10.1101/d"]


def test_dedupe_across_months_is_by_doi_only():
    pool = [paper("10.1101/x", "Listed last month as this preprint", "preprint"),
            paper("10.1038/y", "Listed last month as a preprint")]  # journal version: new DOI, listed again
    assert [p.doi for p in dedupe(pool, {"10.1101/x", "10.1101/y-preprint"})] == ["10.1038/y"]


def test_paper_id_uses_the_firestore_alphabet():
    assert paper_id("10.1038/s41588-026-00001-1") == "10.1038_s41588-026-00001-1"
    assert paper_id("10.1016/j.ajhg.2026.09.001(a);b") == "10.1016_j.ajhg.2026.09.001_a__b"
    assert len(paper_id("10.1/" + "x" * 300)) == 150


def test_short_name():
    assert short_name(paper("10.1/a", "Fine-mapping of rare variants in a biobank")) == "NG_Smith_2026_FineMappingRareVariants"
    assert short_name(paper("10.1/b", "SuSiE-x: a method for the cross-ancestry case", journal="bioRxiv",
                            authors=["J. van der Müller-O'Neil"])) == "Preprint_MüllerONeil_2026_SuSiEX"
    medrxiv = paper("10.64898/2026.11.11.26367654", "A study", journal="Preprint")
    medrxiv.url = "https://www.medrxiv.org/content/10.64898/2026.11.11.26367654v1"
    assert short_name(medrxiv) == "Preprint_Smith_2026_Study"
    assert short_name(paper("10.1/c", "Alzheimer’s disease genetics", authors=[])) == "NG_NA_2026_AlzheimerDiseaseGenetics"
    assert short_name(paper("10.1/d", "A cell atlas", journal="AJHG")) == "AJHG_Smith_2026_CellAtlas"


def test_clean_and_url_doi():
    assert clean("A&amp;B of <i>TP53</i>\n in <sub>2</sub> cells  where p < 0.05 > q") == "A&B of TP53 in 2 cells where p < 0.05 > q"
    assert url_doi("https://www.biorxiv.org/content/10.1101/2026.01.02.123456v2.full") == "10.1101/2026.01.02.123456"
    assert url_doi("https://www.nature.com/articles/s41588-026-00001-1") == "10.1038/s41588-026-00001-1"
    assert url_doi("https://www.cell.com/ajhg/fulltext/S0002-9297(26)00001-1") == ""
    assert url_doi("https://www.medrxiv.org/content/10.1101/2026.01.02.26300001v1.full.pdf+html") == "10.1101/2026.01.02.26300001"
    assert url_doi("https://doi.org/10.1016/j.ajhg.2026.01.001.") == "10.1016/j.ajhg.2026.01.001"
    assert url_doi("https://arxiv.org/abs/2601.01234v2") == "10.48550/arxiv.2601.01234"
    assert url_doi("https://www.science.org/doi/10.1126/science.adv0235") == "10.1126/science.adv0235"  # a DOI's own v
    assert url_doi("https://doi.org/10.1126/SCITRANSLMED.ADV1234") == "10.1126/scitranslmed.adv1234"


def test_score_from_a_weights_file():
    weights = {"bias": -1.0, "embedding": [2.0, 0.0, -1.0], "venue": {"NG": 0.5}}
    emb = np.array([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]])
    # a journal missing from the file weighs the mean of its journals
    np.testing.assert_allclose(linear(weights, emb, ["NG", "PNAS", "NG"]), [1.5, -0.5, -1.5])


def test_monthly_fit_learns_added_papers_weighting_recent_months_more(tmp_path, monkeypatch):
    monkeypatch.setattr(train, "POOLS", tmp_path)
    rng, u = np.random.default_rng(0), np.eye(8)[0]
    model = type("M", (), {"tokenizer": type("T", (), {"encode_batch": lambda self, texts, add_special_tokens: [
        type("E", (), {"ids": [i % 5]})() for i, _ in enumerate(texts)]})()})()
    for i, m in enumerate(["2025-10", "2025-11", "2026-10"]):  # 2025-10 is 13 months before 2026-11: outside the window
        positive = np.arange(200) < 20
        emb = rng.normal(size=(200, 8)) * 0.3 + np.where(positive, 1, -1)[:, None] * u
        train.save_pool(m, model, [f"10.1/{m}-{j}" for j in range(200)], [f"T {m} {j}" for j in range(200)], [""] * 200, ["NG"] * 200,
                        emb / np.linalg.norm(emb, axis=1, keepdims=True), np.where(positive, 2.0, -2.0) + rng.normal(size=200))
    # added papers: 20 a month found in the pools (by DOI, or by title), and one no pool holds
    added = {m: [(f"10.1/{m}-{j}", "", None, "NG") if j % 2 else ("", f"T {m} {j}", None, "NG") for j in range(20)] for m in ("2025-10", "2025-11", "2026-10")}
    added["2026-10"].append(("10.1/elsewhere", "Not in the pool", u, "Preprint"))
    w = train.fit("2026-11", {"NG", "Preprint"}, added, base={"calibration": {"a": -3, "b": 1}})
    assert w["train_months"] == ["2025-11", "2026-10"] and w["added"] == 41
    up, down = linear(w, np.array([u, -u]), ["NG", "NG"])
    assert up > 0 > down
    assert w["venue"]["Preprint"] > 0  # the one added paper no pool holds is a preprint: it counts as one
    assert w["venue_scale"] in train.VENUE_SCALES and train.fit("2026-11", {"NG", "Preprint"}, added, scale=0.5)["venue_scale"] == 0.5
    cal = w["calibration"]  # refitted on the stored scores: added papers score higher, so b > 0
    assert w["calibrated_on"] == {"months": ["2025-11", "2026-10"], "added": 40} and cal["b"] > 0 and cal != {"a": -3, "b": 1}
    assert train.fit("2027-11", {"NG"}, added) is None  # no stored pool in the window: the caller keeps its weights


def test_pick_chance_is_calibrated_and_monotone():
    w = {"calibration": {"a": -3.0, "b": 0.75}}
    p = probability(w, [-10.0, 4.0, 10.0])
    np.testing.assert_allclose(p[1], 0.5)
    assert 0 < p[0] < p[1] < p[2] < 1


def test_reads_added_papers_through_the_rest_api(monkeypatch):
    subs = {"documents": [{"name": "projects/p/databases/(default)/documents/months/2026-10/submissions/s1", "fields": {
        "title": {"stringValue": "T"}, "url": {"stringValue": "https://doi.org/10.1/x"}, "journal": {"stringValue": "PNAS"},
        "short_name": {"stringValue": "PNAS_B_2026_T"}, "authors": {"arrayValue": {"values": [{"stringValue": "A. B"}]}},
        "created": {"timestampValue": "2026-10-01T00:00:00Z"}}}]}
    response = lambda data: type("R", (), {"json": lambda self: data})()

    monkeypatch.setattr(firestore, "request", lambda method, url, **kw: response(subs))
    assert firestore.read_submissions("p", "2026-10") == {"s1": {"title": "T", "url": "https://doi.org/10.1/x", "journal": "PNAS",
                                                                 "short_name": "PNAS_B_2026_T", "authors": ["A. B"], "abstract": "", "date": ""}}


def test_select_caps_preprints_and_keeps_journal_papers():
    from monthly.__main__ import select
    score = np.array([9, 8, 7, 6, 5, 4, 3, 2.0])
    chance = np.array([.9, .8, .7, .6, .5, .4, .35, .2])
    shown = np.array([True, True, True, True, False, True, True, True])
    preprint = np.array([True, False, True, True, True, True, False, True])
    assert select(score, chance, shown, preprint, 0.3, 2) == [0, 1, 2, 6]  # 3 and 5 past the cap; 7 under 30%
    assert select(score, chance, shown, preprint, 0.3, 10) == [0, 1, 2, 3, 5, 6]


def test_months_to_build():
    from datetime import date
    from monthly.__main__ import months_to_build
    assert months_to_build(["2026-09", "2026-10"], date(2026, 11, 13)) == []  # listed already
    assert months_to_build(["2026-10"], date(2026, 12, 10)) == ["2026-11"]
    assert months_to_build(["2026-10"], date(2027, 1, 12)) == ["2026-11", "2026-12"]  # a missed month first
    assert months_to_build([], date(2026, 12, 10)) == ["2026-11"]


def test_added_venue_and_junk_titles():
    import re
    import tomllib
    from monthly import ROOT
    from monthly.__main__ import added_venue
    cfg = tomllib.loads((ROOT / "sources.toml").read_text())
    paper = lambda journal, url="https://doi.org/10.1/x": {"journal": journal, "url": url}
    assert [added_venue(cfg, paper(j)) for j in ["NG", "Nat Genet", "Nature Genetics", "nature genetics ", "bioRxiv", "Preprint", "J Unknown"]] \
        == ["NG", "NG", "NG", "NG", "Preprint", "Preprint", ""]
    assert added_venue(cfg, paper("Other", "https://www.medrxiv.org/content/10.1101/2026.01.02.26300001v1")) == "Preprint"
    junk = re.compile(rf"(?:{'|'.join(cfg['junk_title'])})\b", re.I)
    assert [bool(junk.match(t)) for t in ["Correction to: X", "Correction: X", "Correction", "Author Correction: X",
                                          "Correction for population stratification in GWAS", "Corrections of bias"]] \
        == [True, True, True, True, False, False]


def test_read_submissions_keeps_the_oldest_well_formed():
    from unittest import mock
    import monthly.firestore as firestore
    docs = {"b": {"title": "T2", "url": "https://x/2", "journal": "Nature", "short_name": "s", "created": "2026-11-02T00:00:00Z",
                  "authors": ["A", 3, "B" * 500]},
            "a": {"title": "T1", "url": "https://x/1", "journal": "Nature", "short_name": "s", "created": "2026-11-01T00:00:00Z",
                  "abstract": "x" * 20000},
            "c": {"title": "", "url": "https://x/3", "created": "2026-11-03T00:00:00Z"}}
    with mock.patch.object(firestore, "documents", return_value=docs):
        out = firestore.read_submissions("project", "2026-11")
    assert list(out) == ["a", "b"] and len(out["a"]["abstract"]) == 10000 and out["b"]["authors"] == ["A", "B" * 200]
    with mock.patch.object(firestore, "documents", return_value={str(i): docs["a"] for i in range(250)}), mock.patch("builtins.print"):
        assert len(firestore.read_submissions("project", "2026-11")) == firestore.LIMIT


def test_backfill_fills_missing_abstracts_once_and_drops_non_research(tmp_path, monkeypatch):
    from monthly import abstracts

    monkeypatch.setattr(train, "POOLS", tmp_path)
    tok = type("T", (), {"encode_batch": lambda self, texts, add_special_tokens: [type("E", (), {"ids": [len(t) % 7]})() for t in texts],
                         "encode": lambda self, text, add_special_tokens: type("E", (), {"ids": [len(text) % 11, 3]})()})()
    model = type("M", (), {"tokenizer": tok, "dim": 4,
                           "encode": lambda self, texts, max_length, normalize: np.array([[1.0, 0, 0, 0] if "\n" in t and t.split("\n")[1] else [0, 1.0, 0, 0] for t in texts])})()
    dois = ["10.1/a", "10.1038/b", "10.1038/c"]
    train.save_pool("2026-10", model, dois, ["A", "B", "C"], ["", "", ""], ["AJHG", "NG", "NG"], np.eye(4)[[1, 1, 1]], [0.0, 0.0, 0.0])
    asked = []

    def lookup(ds, kinds):
        asked.append(sorted(ds))
        kinds["10.1038/c"] = "Research Highlight"
        return {"10.1/a": ("A", "An abstract.")}

    monkeypatch.setattr(abstracts, "lookup", lookup)
    cfg = {"nature_article_types": ["Article"], "junk_doi": ["^10\\.1038/d"]}
    assert train.backfill(model, cfg) == {"2026-10": (1, 1, 1)}
    p = train.load_pool("2026-10")
    assert p["doi"].tolist() == ["10.1/a", "10.1038/b"] and p["abstract"].tolist() == [True, False]
    assert np.argmax(p["emb"][0]) == 0 and p["tries"].tolist() == [1, 2]
    for _ in range(3):
        train.backfill(model, cfg)
    # a found abstract is never looked up again; a missing one by at most TRIES runs, then it is dropped
    assert asked == [dois, ["10.1038/b"], ["10.1038/b"], []] and train.load_pool("2026-10")["doi"].tolist() == ["10.1/a"]
