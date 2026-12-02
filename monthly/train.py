"""The monthly model: refitted before each list on the pools of the 12 months before it, from the papers added on the site.

A pool paper added by someone (in any month; the cold start's picks are added papers of the handle admin) is a positive;
every other pool paper a negative, as if readers had looked through the whole pool. Interest (▲) only orders the list:
the model never reads it. An added paper found in no stored pool is one more positive, in the month it was added to,
with its venue (Preprint, one of ours, or none): without it, the preprints among them (37 of 59) did not count as
preprints, and preprints looked rarer to add than they are. A pool paper with nearly the same text as an added one
(cosine >= TWIN, the other version of a paper: a preprint and its journal version) is a positive too, not a negative
that teaches "this venue, not that one".

Venue weights are held back more than the text's: a 0/1 column cost the penalty far less than a text dimension (~0.04).
The venue columns enter the fit scaled by s, one of VENUE_SCALES, which each run picks by time-split CV: models for each
of the last CV_MONTHS stored months, trained on the stored months before it, by mean AUC (dev/backtest/LOG.md, 2026-12-01).
Month M of a model for month L weighs 0.5 ** (age / 6), age = L - M in months, 1 to 12: the setting the leak-free
backtest of 2026-01..10 chose (dev/backtest/LOG.md).

The Score is sigmoid(a + b·score). The model is fitted with balanced class weights, which ranks best but makes its own
probability far too high, so a and b are refitted too, on the scores each stored month got from its own model (out of
sample: before its papers were added), with the same months and weights. In the leak-free backtest this beat one unbalanced model
whose probability is the Score on both ranking (AUC 0.972 vs 0.969) and log loss (0.0331 vs 0.0337 at best).

Each month's pool is stored in data/pools/YYYY-MM.npz: DOIs, plain titles, venue keys, the score its month's model
gave (for the calibration), embeddings as int8 (with a
scale per dimension; the leak-free backtest of 2026-07..10 scored the same as with full precision) and how many papers
each token of the embedding model's vocabulary appears in (for word analyses). No abstracts. The files
live on the branch `training`, which keeps the last 12 months in one commit (.github/workflows/monthly.yml).
The model is written to data/model.json.
"""
from datetime import date

import numpy as np

from . import ROOT
from .fetch import plain_title

POOLS = ROOT / "data" / "pools"
WINDOW, HALF_LIFE = 12, 6  # months
VENUE_SCALES = (0.1, 0.2, 0.3, 0.5, 1.0)  # scale of the venue columns: the penalty on a venue weight is 1 / s² times the text's
CV_MONTHS = 6  # months the venue scale is validated on, each with at least 2 stored months before it
TWIN = 0.95  # cosine of two versions of one paper (a preprint and its journal version: 0.98 to 0.999)
MIN_ADDED = 30  # fewer added papers with an out-of-sample score: the calibration stays as it was

index = lambda m: int(m[:4]) * 12 + int(m[5:7]) - 1
month_at = lambda i: f"{i // 12}-{i % 12 + 1:02d}"


def save_pool(month, model, dois, titles, abstracts, venues, emb, score):
    """Store a month's pool: the training data of the next 12 months' models."""
    tokens = model.tokenizer.encode_batch([f"{t}\n{a}" for t, a in zip(titles, abstracts)], add_special_tokens=False)
    ids, counts = np.unique(np.concatenate([np.unique(t.ids) for t in tokens] or [np.zeros(0, int)]), return_counts=True)
    emb = np.asarray(emb, np.float32).reshape(len(dois), -1)
    scale = np.maximum(np.abs(emb).max(0), 1e-12) / 127
    POOLS.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(POOLS / f"{month}.npz", doi=np.array(dois, str), title=np.array([plain_title(t) for t in titles], str),
                        venue=np.array(venues, str), emb=np.round(emb / scale).astype(np.int8), scale=scale,
                        score=np.asarray(score, np.float32), token=ids.astype(np.int32), papers=counts.astype(np.int32),
                        abstract=np.array([bool(a) for a in abstracts]), tries=np.array([0 if a else 1 for a in abstracts], np.int8))


def has_abstract(model, pool):
    """Which papers of a stored pool were embedded with an abstract: stored since 2026-12; before, a paper whose
    embedding is its title's alone (cosine > 0.97) had none."""
    if "abstract" in pool:
        return pool["abstract"]
    from .score import embed

    e = pool["emb"] / np.linalg.norm(pool["emb"], axis=1, keepdims=True)
    t = embed(model, list(pool["title"]), [""] * len(pool["title"]))
    return (e * t / np.linalg.norm(t, axis=1, keepdims=True)).sum(1) <= 0.97


TRIES = 4  # runs that look for a paper's missing abstract (the fetch, then 3 backfills)


def backfill(model, cfg):
    """Give the stored pools' papers without abstract the one a source has now (monthly/abstracts.py), re-embedded. The
    month's run fetches abstracts too, but sources index many journal papers weeks later: this heals the training data.
    A found abstract lives on in the embedding (and the flag `abstract`), so a paper is never looked up again; one still
    without is looked up by at most TRIES runs (`tries`), then dropped: what no source has an abstract for months later
    is a letter, erratum, essay or obituary, not research. Dropped too: Nature-family pieces whose page says they are not
    research, and junk DOIs (sources.toml), as fetch_pool does. Returns {month: (filled, dropped, still missing)}."""
    import re

    nature_types, junk = cfg["nature_article_types"], re.compile("|".join(cfg["junk_doi"]))
    from .abstracts import lookup
    from .score import embed

    pools = {path.stem: load_pool(path.stem) for path in sorted(POOLS.glob("20??-??.npz"))}
    has = {m: has_abstract(model, p) for m, p in pools.items()}
    tries = {m: p["tries"].astype(int) if "tries" in p else (~has[m]).astype(int) for m, p in pools.items()}
    kinds = {}
    found = lookup([d for m, p in pools.items() for d in p["doi"][~has[m] & (tries[m] < TRIES)].tolist()], kinds)
    report = {}
    for m, p in pools.items():
        asked = ~has[m] & (tries[m] < TRIES)
        keep = np.array([not (kinds.get(d) and kinds[d] not in nature_types) and not junk.search(d) for d in p["doi"].tolist()], bool)
        filled = {i: found[p["doi"][i]] for i in np.where(asked & keep)[0] if p["doi"][i] in found}
        emb, flag, ids, counts = p["emb"].copy(), has[m].copy(), p["token"], p["papers"].copy()
        if filled:
            rows = list(filled)
            titles = [filled[i][0] or str(p["title"][i]) for i in rows]
            emb[rows] = embed(model, titles, [filled[i][1] for i in rows])
            flag[rows] = True
            # the word counts: each filled paper's abstract words it did not have from its title
            pos = {t: k for k, t in enumerate(ids.tolist())}
            for i, t, (_, a) in zip(rows, titles, filled.values()):
                new = set(model.tokenizer.encode(f"{t}\n{a}", add_special_tokens=False).ids) - set(
                    model.tokenizer.encode(str(p["title"][i]), add_special_tokens=False).ids)
                for tok in new:
                    if tok not in pos:
                        pos[tok] = len(ids)
                        ids, counts = np.append(ids, tok), np.append(counts, 0)
                    counts[pos[tok]] += 1
        t = tries[m] + (asked & ~flag)
        keep &= flag | (t < TRIES)
        scale = np.maximum(np.abs(emb[keep]).max(0), 1e-12) / 127
        np.savez_compressed(POOLS / f"{m}.npz", doi=p["doi"][keep], title=p["title"][keep], venue=p["venue"][keep],
                            emb=np.round(emb[keep] / scale).astype(np.int8), scale=scale, score=p["score"][keep],
                            token=ids.astype(np.int32), papers=counts.astype(np.int32), abstract=flag[keep],
                            tries=np.minimum(t[keep], 127).astype(np.int8))
        report[m] = len(filled), int((~keep).sum()), int((~flag[keep]).sum())
    return report


def load_pool(month):
    """A stored pool, its embeddings as floats again."""
    with np.load(POOLS / f"{month}.npz") as p:
        return {k: p[k] for k in p.files} | {"emb": p["emb"] * p["scale"].astype(float)}


def labels(pool, keys):
    """Which papers of a stored pool were added: by DOI or plain title."""
    keys = list(keys)
    return np.isin(pool["doi"], keys) | np.isin(pool["title"], keys)


def _blocks(month, venue_names, added):
    """{stored month in the window of `month`: (embeddings, venue one-hot, labels)}, the added papers no pool holds
    included (with their venue), and the stored pools; or None if no pool is stored."""
    months = [month_at(index(month) - age) for age in range(1, WINDOW + 1)]
    pools = {m: load_pool(m) for m in months if (POOLS / f"{m}.npz").exists()}
    if not pools:
        return None, None, None
    keys = {k for papers in added.values() for doi, title, *_ in papers for k in (doi, plain_title(title))} - {""}
    found = set().union(*({*p["doi"].tolist(), *p["title"].tolist()} for p in pools.values())) - {""}
    names = np.array(sorted(venue_names))
    out = {m: [p["emb"], p["venue"], labels(p, keys)] for m, p in pools.items()}
    for m, papers in added.items():  # added papers no pool holds, with their venue (Preprint, a journal of ours, or none)
        new = [(e, v) for doi, title, e, v in papers if m in pools and not {doi, plain_title(title)} & found]
        if new:
            e, v, y = out[m]
            out[m] = [np.vstack([e, [e for e, _ in new]]), np.concatenate([v, [v for _, v in new]]), np.concatenate([y, np.ones(len(new), bool)])]
    # the other version of an added paper (nearly the same text) is a positive too
    pos = np.vstack([e[y] for e, v, y in out.values()])
    pos /= np.linalg.norm(pos, axis=1, keepdims=True)
    for b in out.values():
        e = b[0] / np.linalg.norm(b[0], axis=1, keepdims=True)
        b[2] = b[2] | ((e @ pos.T).max(1) >= TWIN if len(pos) else False)
    journal = (names != "Preprint") / max((names != "Preprint").sum(), 1)  # a journal we do not track: our journals' mean
    return {m: (e, np.where((v == "")[:, None], journal, v[:, None] == names), y) for m, (e, v, y) in sorted(out.items())}, pools, (keys, names)


def _fit(blocks, month, scale):
    """The logistic regression on `blocks`, month M weighing 0.5 ** ((month - M) / HALF_LIFE), venue columns scaled."""
    from sklearn.linear_model import LogisticRegression

    X = np.vstack([np.hstack([e, v * scale]) for e, v, y in blocks.values()])
    y = np.concatenate([y for e, v, y in blocks.values()])
    w = np.concatenate([np.full(len(y), 0.5 ** ((index(month) - index(m)) / HALF_LIFE)) for m, (e, v, y) in blocks.items()])
    return LogisticRegression(C=1, class_weight="balanced", max_iter=300, tol=1e-3).fit(X, y, sample_weight=w), int(y.sum()), len(y)


def pick_scale(blocks):
    """{scale: mean AUC}, by time-split CV: each of the last CV_MONTHS months with at least 2 stored months before it
    is scored by a model of those months."""
    from sklearn.metrics import roc_auc_score

    months = list(blocks)
    tests = [m for i, m in enumerate(months) if i >= 2 and blocks[m][2].any() and not blocks[m][2].all()][-CV_MONTHS:]
    auc = {}
    for s in VENUE_SCALES:
        a = []
        for m in tests:
            lr, *_ = _fit({k: b for k, b in blocks.items() if k < m}, m, s)
            e, v, y = blocks[m]
            a.append(roc_auc_score(y, lr.decision_function(np.hstack([e, v * s]))))
        auc[s] = round(float(np.mean(a)), 5) if a else 0.0
    return auc


def fit(month, venue_names, added, base=None, scale=None):
    """Weights for month `month` ("2026-11") in the shape `score.linear` takes, or None if no pool is stored.

    added: {month: [(doi, title, embedding, venue key or "")]} of the papers added on the site; base: the current
    weights, whose model, calibration and text recipe are kept; scale: the venue scale, or None to pick it by CV."""
    blocks, pools, info = _blocks(month, venue_names, added)
    if blocks is None:
        return None
    keys, names = info
    if sum(int(y.sum()) for e, v, y in blocks.values()) < MIN_ADDED:  # too few added papers to learn from: the caller keeps its weights
        return None
    cv = pick_scale(blocks) if scale is None else {}
    if scale is None:
        scale = max(cv, key=cv.get) if any(cv.values()) else 1.0
    lr, n_added, n = _fit(blocks, month, scale)
    coef = lr.coef_[0]
    k = len(coef) - len(names)
    return {key: base[key] for key in ("model", "revision", "text", "calibration") if base and key in base} | (calibrate(month, keys, pools) or {}) | {
        "bias": round(float(lr.intercept_[0]), 6), "embedding": coef[:k].round(6).tolist(),
        "venue": dict(zip(names.tolist(), (coef[k:] * scale).round(6).tolist())), "venue_scale": scale, "venue_scale_cv": cv,
        "trained": date.today().isoformat(), "train_months": sorted(pools), "half_life_months": HALF_LIFE, "added": n_added, "papers": n,
    }


def calibrate(month, keys, pools):
    """{"calibration": {a, b}} fitted (unpenalized, weighted by age) to the out-of-sample scores of the pools that have
    them, or None with fewer than MIN_ADDED added papers among them."""
    from sklearn.linear_model import LogisticRegression

    scored = {m: p for m, p in pools.items() if "score" in p and np.isfinite(p["score"]).all()}  # the cold start's first months have none
    if not scored:
        return None
    s = np.concatenate([p["score"] for p in scored.values()]).astype(float)
    y = np.concatenate([labels(p, keys) for p in scored.values()])
    w = np.concatenate([np.full(len(p["doi"]), 0.5 ** ((index(month) - index(m)) / HALF_LIFE)) for m, p in scored.items()])
    if y.sum() < MIN_ADDED:
        return None
    cal = LogisticRegression(C=np.inf, max_iter=1000).fit(s[:, None], y, sample_weight=w)
    return {"calibration": {"a": round(float(cal.intercept_[0]), 4), "b": round(float(cal.coef_[0, 0]), 4)},
            "calibrated_on": {"months": sorted(scored), "added": int(y.sum())}}

