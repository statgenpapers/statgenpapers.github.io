"""Topic tags for every listed and added paper: site/data/tags.json, {topic: [paper id, ...]}.

A prototype: each topic is a regular expression, matched once in the title or twice in the abstract. `OVERRIDES` adds or removes a tag by hand.
Run: python3 dev/tags.py
"""
import json
import re
from pathlib import Path

DATA = Path(__file__).resolve().parent.parent / "site" / "data"

TOPICS = {  # shown in this order
    "rare coding": r"rare (coding |protein-coding )?variant|burden test|exome|loss[- ]of[- ]function|missense|protein-truncating|coding variant",
    "fine-mapping": r"fine[- ]?mapping|credible set|causal variants?\b",
    "PRS": r"polygenic (risk|score|prediction)|\bPRS\b|\bPGS\b|genetic prediction",
    "molecular QTL": r"\b[espm]?QTLs?\b|\bcaQTL|splicing QTL|quantitative trait loc",
    "single-cell": r"single[- ](cell|nucleus)|scRNA|snRNA|perturb-seq",
    "TWAS / colocalization": r"\bTWAS\b|transcriptome-wide association|coloc",
    "heritability": r"heritability|genetic architecture|polygenicity|LD score",
    "genetic correlation": r"genetic correlation|pleiotrop",
    "causal inference": r"mendelian randomi[sz]ation|\bMR\b|causal effect",
    "G×E": r"gene[- ](by[- ])?environment|genotype[- ](by[- ])?environment|\bG ?[×x] ?E\b|GxE",
    "ancestry": r"multi-?ancestry|trans-?ancestry|cross-?ancestry|admix|diverse populations|local ancestry",
    "variant effect prediction": r"variant effect predict|deep learning|language model|sequence-to-function|predict(ing|ion of)? (the )?(effects?|pathogenicity)",
    "structural variants": r"structural variant|copy number|tandem repeat|\bCNVs?\b",
    "family / within-family": r"within-family|sibling|\btrio|family-based|parent-of-origin",
}
OVERRIDES = {}  # paper id: {"add": [...], "remove": [...]}


def papers():
    for month in json.loads((DATA / "index.json").read_text())["months"]:
        d = json.loads((DATA / f"{month}.json").read_text())
        yield from d["papers"]
        yield from ({**p, "id": i} for i, p in d.get("added_papers", {}).items())


def main():
    rules = {t: re.compile(r, re.I) for t, r in TOPICS.items()}
    out = {t: [] for t in TOPICS}
    for p in papers():
        abstract = p.get("abstract") or ""
        tags = {t for t, r in rules.items() if r.search(p["title"]) or len(r.findall(abstract)) >= 2}
        o = OVERRIDES.get(p["id"], {})
        tags = (tags | set(o.get("add", []))) - set(o.get("remove", []))
        for t in tags:
            if p["id"] not in out[t]:
                out[t].append(p["id"])
    (DATA / "tags.json").write_text(json.dumps(out, separators=(",", ":"), ensure_ascii=False) + "\n")
    for t, ids in out.items():
        print(f"{len(ids):4d}  {t}")


if __name__ == "__main__":
    main()
