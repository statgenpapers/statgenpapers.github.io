"""One-off (2026-12-01): the cold start's interest becomes papers added by admin, as its other picks already are.

The model learns only from added papers; interest (▲) only orders the list. So each paper the handle admin is
interested in (2025-11..2026-10) becomes a paper admin added, and loses admin's interest and one count; other readers'
interest stays. A listed paper keeps its place in its list and shows as added. Then the month files get the new added
papers, as the monthly run writes an earlier month's.

  uv run python dev/cold_start_to_added.py            # dry run: prints the changes, writes nothing
  uv run python dev/cold_start_to_added.py --apply    # saves the before state in firebase/, then writes

Runs as the project owner, with the Firebase CLI's login (cd firebase && npx firebase login), so the rules (which
freeze admin) do not apply.
"""
import argparse
import hashlib
import json
import subprocess
import tomllib
from datetime import datetime, timezone

import requests

from monthly import ROOT
from monthly.__main__ import DATA, MODEL, added_papers, score_added, write_json
from monthly.fetch import Paper, author_names, cached, clean, fill_abstracts, norm_doi, openalex_key, url_doi
from monthly.firestore import FIELDS, plain, read_submissions
from monthly.output import short_name
from monthly.score import load_model

MONTHS = ["2025-11", "2025-12"] + [f"2026-{m:02d}" for m in range(1, 11)]
PROJECT = "statgenpapers"
DOCS = f"projects/{PROJECT}/databases/(default)/documents"
API = f"https://firestore.googleapis.com/v1/{DOCS}"
TOKEN_JS = """
const { requireAuth } = require("firebase-tools/lib/requireAuth");
const { getGlobalDefaultAccount } = require("firebase-tools/lib/auth");
(async () => {
  const account = getGlobalDefaultAccount();
  if (!account) throw new Error("not logged in: run `npx firebase login` first");
  await requireAuth({ user: account.user, tokens: account.tokens });
  process.stdout.write(await require("firebase-tools/lib/apiv2").getAccessToken());
})();
"""


def value(v):
    """A plain value as a Firestore REST value."""
    if isinstance(v, list):
        return {"arrayValue": {"values": [value(x) for x in v]}}
    return {"stringValue": v}


def openalex_paper(doi, cfg):
    """A paper no list has, from OpenAlex (and PubMed for a missing abstract), with the fields of an added paper."""
    w = json.loads(cached(f"https://api.openalex.org/works/doi:{doi}", {"api_key": openalex_key()}))
    source = (w.get("primary_location") or {}).get("source") or {}
    journal = next((j for j in cfg["journals"] for i in source.get("issn") or [] if i == j["issn"]), None)
    position = {p: word for word, ps in (w.get("abstract_inverted_index") or {}).items() for p in ps}
    paper = Paper(doi=norm_doi(doi), url=f"https://doi.org/{norm_doi(doi)}", title=clean(w["title"]),
                  authors=author_names(w.get("authorships")), venue=journal["key"] if journal else "Preprint",
                  venue_name="", journal=journal["abbr"] if journal else source.get("display_name") or "Preprint",
                  date=w["publication_date"], type="published" if journal else "preprint",
                  abstract=clean(" ".join(position[i] for i in sorted(position))))
    fill_abstracts([paper])
    return {"journal": paper.journal, "title": paper.title, "url": paper.url, "short_name": short_name(paper),
            "authors": paper.authors, "abstract": paper.abstract, "date": paper.date}


def plan(session, cfg):
    """{month: {"admin": its interest doc, "counts": {id: n}, "remove": [ids], "create": {submission id: paper}}}"""
    out = {}
    for m in MONTHS:
        admin = session.get(f"{API}/months/{m}/interests/admin").json()
        ids = plain(admin["fields"].get("papers", {"arrayValue": {}}))
        if not ids:
            continue
        counts = plain(session.get(f"{API}/months/{m}").json()["fields"]["counts"])
        path = DATA / f"{m}.json"
        listed = {p["id"]: p for p in json.loads(path.read_text())["papers"]} if path.exists() else {}
        have = {url_doi(s["url"]) for s in read_submissions(PROJECT, m).values()}
        create = {}
        for pid in ids:
            p = listed.get(pid)
            doi = p["doi"] if p else norm_doi(pid.replace("_", "/", 1))
            if doi in have:
                continue  # added already: it only loses admin's interest
            paper = {k: p[k] for k in FIELDS if p.get(k)} if p else openalex_paper(doi, cfg)
            create["cs" + hashlib.sha256(doi.encode()).hexdigest()[:18]] = paper
        out[m] = {"admin": admin, "counts": {pid: counts.get(pid, 0) for pid in ids}, "remove": ids, "create": create}
    return out


def apply(session, m, p):
    """One commit a month: the new added papers, admin's lists, and the counts."""
    admin = p["admin"]
    added = plain(admin["fields"].get("added", {"arrayValue": {}})) + list(p["create"])
    now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    writes = [{"update": {"name": f"{DOCS}/months/{m}/submissions/{sid}",
                          "fields": {k: value(v) for k, v in paper.items()} | {"created": {"timestampValue": now}}},
               "currentDocument": {"exists": False}} for sid, paper in p["create"].items()]
    writes.append({"update": {"name": admin["name"], "fields": {"papers": value([]), "added": value(added)}},
                   "updateMask": {"fieldPaths": ["papers", "added"]}, "currentDocument": {"updateTime": admin["updateTime"]}})
    writes.append({"transform": {"document": f"{DOCS}/months/{m}", "fieldTransforms": [
        {"fieldPath": f"counts.`{pid}`", "increment": {"integerValue": "-1"}} for pid in p["remove"] if p["counts"][pid] > 0]}})
    session.post(f"{API}:commit", json={"writes": writes}).raise_for_status()


def update_files(cfg):
    """The month files' added papers and their Scores, as the monthly run writes an earlier month's."""
    weights = json.loads(MODEL.read_text())
    model = load_model(weights)
    for m in MONTHS:
        path = DATA / f"{m}.json"
        if not path.exists():
            continue
        data, subs = json.loads(path.read_text()), read_submissions(PROJECT, m)
        new = score_added(weights, model, cfg, {sid: s for sid, s in subs.items() if sid not in data.get("added", {})})
        write_json(path, data | {"added": data.get("added", {}) | new, "added_papers": added_papers(subs)})


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--apply", action="store_true", help="write (after saving the before state)")
    args = ap.parse_args()
    cfg = tomllib.loads((ROOT / "sources.toml").read_text())
    token = subprocess.run(["node", "-e", TOKEN_JS], cwd=ROOT / "firebase", check=True, capture_output=True, text=True).stdout
    session = requests.Session()
    session.headers["Authorization"] = f"Bearer {token}"
    todo = plan(session, cfg)
    for m, p in todo.items():
        print(f"{m}: admin's interest in {len(p['remove'])} papers -> {len(p['create'])} new added papers; counts "
              + ", ".join(f"{p['counts'][pid]}->{max(p['counts'][pid] - 1, 0)}" for pid in p["remove"]))
        for sid, paper in p["create"].items():
            print(f"    {sid}  {paper['journal']}  {paper['title'][:80]}  ({len(paper.get('authors', []))} authors, "
                  f"{'abstract' if paper.get('abstract') else 'NO ABSTRACT'})")
    print(f"total: {sum(len(p['remove']) for p in todo.values())} papers lose admin's interest, "
          f"{sum(len(p['create']) for p in todo.values())} added papers created")
    if not args.apply:
        return print("dry run: nothing written; add --apply to write")
    saved = ROOT / "firebase" / f"cold-start-to-added-before-{datetime.now(timezone.utc):%Y-%m-%dT%H%M%SZ}.json"
    saved.write_text(json.dumps(todo, indent=1))
    print(f"before state saved to {saved.relative_to(ROOT)} (not committed: it names handles)")
    for m, p in todo.items():
        apply(session, m, p)
        print(f"{m}: written")
    update_files(cfg)
    print("month files updated: git diff site/data")


if __name__ == "__main__":
    main()
