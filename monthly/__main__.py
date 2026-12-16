"""Build the monthly shortlists: python -m monthly [--month YYYY-MM].

Without --month: every month after the latest list through the previous calendar month, oldest first. That is one
month, or none if it is listed already, unless a run was missed: the workflow runs on the 9th to the 14th."""
import argparse
import calendar
import json
import re
import sys
import tomllib
from dataclasses import asdict
from datetime import date, timedelta

import numpy as np

from . import ROOT
from .dedupe import dedupe
from .fetch import fetch_pool, full_authors, url_doi
from .firestore import FIELDS, read_submissions
from .output import paper_id, short_name
from .score import embed, linear, load_model, probability
from .train import POOLS, backfill, fit, index, month_at, save_pool

DATA, MODEL = ROOT / "site" / "data", ROOT / "data" / "model.json"


def write_json(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, indent=1, ensure_ascii=False, sort_keys=True) + "\n")


def added_papers(submissions, cfg=None):
    """{submission id: paper} of a month's added papers, as the site shows them once the month is listed. A journal
    typed under an older label (sources.toml `aliases`) shows, and starts its short name, as the current one."""
    old = {}
    for j in (cfg or {}).get("journals", []):
        for a in j.get("aliases", []):
            old[a] = old[re.sub(r"[\W_]", "", a)] = j["abbr"]

    def shown(s):
        p = {k: s[k] for k in FIELDS if s.get(k)}
        if p.get("journal") in old:
            p["journal"] = old[p["journal"]]
        head, sep, rest = p.get("short_name", "").partition("_")
        label = old.get(head) or ("Preprint" if head in ("Biorxiv", "Medrxiv", "biorxiv", "medrxiv", "Zenodo") else head)
        if sep and label != head:
            p["short_name"] = f"{label}_{rest}"
        return p
    return {sid: shown(s) for sid, s in submissions.items()}


# A preprint is a preprint, by the journal typed or by its link: as PREPRINT in site/app.js
PREPRINT = re.compile(r"(bio|med|chem|psy|eco|soc)rxiv|arxiv|zenodo|preprint|research ?square|ssrn|osf\.io|authorea|qeios"
                      r"|10\.1101/|10\.64898/|10\.5281/", re.I)


def added_venue(cfg, s):
    """An added paper's venue key: Preprint, or the journal typed, by its abbreviation or full name; "" if unknown."""
    if PREPRINT.search(s["journal"]) or PREPRINT.search(s["url"]):
        return "Preprint"
    names = {name.lower(): j["key"] for j in cfg["journals"] for name in (j["abbr"], j["name"], *j.get("aliases", []))}
    return names.get(s["journal"].strip().lower(), "")


def score_added(weights, model, cfg, submissions):
    """{submission id: pick chance} of added papers, scored as pool papers are."""
    if not submissions:
        return {}
    subs = list(submissions.values())
    emb = embed(model, [s["title"] for s in subs], [s["abstract"] for s in subs])
    venues = [added_venue(cfg, s) for s in subs]
    score = linear(weights, emb, venues)
    return {sid: round(float(p), 3) for sid, p in zip(submissions, probability(weights, score))}


def select(score, chance, shown, preprint, min_chance, max_preprints):
    """Indices of the listed papers, best first: every shown paper at min_chance or more, with at most max_preprints
    preprints, the best scored. A preprint past the cap is left off, not replaced by a paper under min_chance."""
    order = np.argsort(-np.where(shown, score, -np.inf), kind="stable")
    top = [i for i in order if shown[i] and chance[i] >= min_chance]
    return [i for i in top if not preprint[i] or sum(preprint[j] for j in top[:top.index(i) + 1]) <= max_preprints]


def months_to_build(listed, today):
    """The months after the latest list through the previous calendar month, oldest first."""
    last = (today.replace(day=1) - timedelta(days=1)).strftime("%Y-%m")
    if not listed:
        return [last]
    return [month_at(i) for i in range(index(max(listed)) + 1, index(last) + 1)]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--month", help="one month, YYYY-MM, even if listed already (a rerun replaces its list)")
    month = ap.parse_args().month
    if month and not re.fullmatch(r"20\d\d-(0[1-9]|1[0-2])", month):
        ap.error("--month must look like 2026-10")
    months = [month] if month else months_to_build([p.stem for p in DATA.glob("20??-??.json")], date.today())
    if not months:
        print("every month through the previous one is listed: nothing to build")
    for m in months:
        build(m)


def build(month):
    year, mon = map(int, month.split("-"))
    last = date(year, mon, calendar.monthrange(year, mon)[1])
    start, end = date(year, mon, 1), min(last, date.today())
    if start > end:
        sys.exit(f"{month} has not started")
    cfg = tomllib.loads((ROOT / "sources.toml").read_text())
    weights = json.loads(MODEL.read_text())  # last month's model: its embedding model and calibration are kept
    listed = {p.stem: json.loads(p.read_text())["papers"] for p in sorted(DATA.glob("20??-??.json"))}

    # The papers added to every month with a list or a stored pool, and to the month in progress: the model's positives
    project = cfg["firestore_project"]
    added = {m: read_submissions(project, m) for m in sorted(listed.keys() | {p.stem for p in POOLS.glob("20??-??.npz")} | {month})}
    submitted = {url_doi(s["url"]) for subs in added.values() for s in subs.values()} - {""}
    print(f"{len(added)} months: {sum(map(len, added.values()))} added papers, {len(submitted)} DOIs", flush=True)

    print(f"pool: {start} to {end}", flush=True)
    pool = fetch_pool(cfg, start.isoformat(), end.isoformat(), complete=end == last)
    # Added papers stay in the pool, the model's training data, and are left off the list below: they show as added papers
    papers = dedupe(pool, {p["doi"] for m, ps in listed.items() if m != month for p in ps})
    papers.sort(key=lambda p: p.doi)
    print(f"dedupe: {len(pool)} -> {len(papers)}", flush=True)
    if not papers:
        sys.exit("the pool is empty; nothing written")

    # The model of this month: refitted on the pools of the 12 months before it
    model = load_model(weights)
    positives = {m: list(zip([url_doi(s["url"]) for s in subs.values()], [s["title"] for s in subs.values()],
                             embed(model, [s["title"] for s in subs.values()], [s["abstract"] for s in subs.values()]),
                             [added_venue(cfg, s) for s in subs.values()]))
                 for m, subs in added.items() if subs}
    names = {j["key"] for j in cfg["journals"]} | {"Preprint"}
    # the stored pools' papers without abstract: the ones a source has by now, re-embedded
    print("abstracts filled in the stored pools (filled, dropped as not research, still missing):", backfill(model, cfg), flush=True)
    if refit := fit(month, names, positives, base=weights):
        weights = refit
        if not listed or month >= max(listed):  # a rerun of a past month leaves the current model as it is
            write_json(MODEL, weights)
        print(f"model refitted on {weights['train_months'][0]} to {weights['train_months'][-1]}: "
              f"{weights['added']} added of {weights['papers']} papers, venue scale {weights.get('venue_scale')} (CV AUC {weights.get('venue_scale_cv')})", flush=True)
    emb, venues = embed(model, [p.title for p in papers], [p.abstract for p in papers]), [p.venue for p in papers]
    score = linear(weights, emb, venues)
    # the calibration's data: scores out of sample (this month's added papers come later), so only from a model refitted for it
    save_pool(month, model, [p.doi for p in papers], [p.title for p in papers], [p.abstract for p in papers], venues, emb,
              score if refit else np.full(len(papers), np.nan))
    # an added paper is listed as one, not twice; a rerun keeps the papers its month listed, added since or not
    kept = {p["doi"] for p in listed.get(month, [])}
    shown = np.array([p.doi not in submitted or p.doi in kept for p in papers])
    top = select(score, probability(weights, score), shown, np.array([v == "Preprint" for v in venues]),
                 cfg["min_pick_chance"], cfg.get("max_preprints", len(papers)))

    shortlist = [full_authors(papers[i]) for i in top]
    out = [{k: v for k, v in asdict(p).items() if k != "published_doi"}
           | {"id": paper_id(p.doi), "short_name": short_name(p), "score": round(float(score[i]), 3),
              "p_pick": round(float(probability(weights, score[i])), 3)}
           for i, p in zip(top, shortlist)]
    # Added papers get a Score too: this month's all afresh, an earlier month's those it has no score for yet
    for m in sorted(m for m in added if m < month and m in listed):
        data = json.loads((DATA / f"{m}.json").read_text())
        unscored = {sid: s for sid, s in added[m].items() if sid not in data.get("added", {})}
        # by the model of their own month, which has not learned from them (this month's model has)
        own = (fit(m, names, positives, base=weights, scale=weights.get("venue_scale", 1.0)) or weights) if unscored else weights
        new = score_added(own, model, cfg, unscored)
        write_json(DATA / f"{m}.json", data | {"added": data.get("added", {}) | new, "added_papers": added_papers(added[m], cfg)})
    write_json(DATA / f"{month}.json", {"month": month, "generated": date.today().isoformat(), "pool": len(papers),
                                         "papers": out, "added": score_added(weights, model, cfg, added.get(month, {})),
                                         "added_papers": added_papers(added.get(month, {}), cfg)})
    write_json(DATA / "index.json", {"months": sorted(listed.keys() | {month})})
    print(f"\n{month} shortlist: {len(out)} papers" + (f", scores {out[-1]['score']} to {out[0]['score']}" if out else ""), flush=True)
    for p in out:
        print(f"  {p['p_pick']:.0%}  {p['journal']}  {p['title']}")


if __name__ == "__main__":
    main()
