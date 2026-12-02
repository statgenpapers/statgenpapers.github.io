"""Abstracts that OpenAlex lacks: Springer Nature and Elsevier no longer give it theirs, so most Nat Genet, AJHG, Cell
and Nature papers arrive without one, and a paper embedded from its title alone scores far lower (dev/backtest/LOG.md,
2026-12-02). `lookup` asks the sources in the order site/abstract-sources.json gives, which the add page (site/app.js)
follows too: Crossref, OpenAlex, Europe PMC (often days ahead of PubMed for Cell Press), PubMed, Semantic Scholar, then
the article page for Nature-family papers, which carries the abstract from the day it is out.

A source that fails is skipped (the next one, or next month's backfill of the stored pools, tries again): a missing
abstract must never stop a run."""
import html
import json
import re
import time

import requests

from .fetch import clean, norm_doi, session

EUTILS = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils"


def get(method, url, tries=4, **kw):
    """A response body, or None after `tries` failures (network errors, 429 and 5xx are retried)."""
    for attempt in range(tries):
        try:
            r = session.request(method, url, timeout=60, **kw)
            if r.status_code == 200 and r.text.strip():
                return r.text
            if r.status_code in (400, 401, 403, 404):
                return None
        except requests.RequestException:
            pass
        time.sleep(3 * 2 ** attempt)
    return None


def pubmed(dois):
    """{doi: (title, abstract)} from PubMed, 100 DOIs a query."""
    out = {}
    for i in range(0, len(dois), 100):
        chunk = set(dois[i:i + 100])
        found = get("POST", f"{EUTILS}/esearch.fcgi", data={
            "db": "pubmed", "term": " OR ".join(f'"{d}"[doi]' for d in chunk), "retmax": 200, "retmode": "json"})
        ids = json.loads(found)["esearchresult"]["idlist"] if found else []
        xml = get("POST", f"{EUTILS}/efetch.fcgi", data={"db": "pubmed", "id": ",".join(ids), "retmode": "xml"}) if ids else None
        for article in re.findall(r"<PubmedArticle>.*?</PubmedArticle>", xml or "", re.S):
            doi = re.search(r'<ArticleId IdType="doi">([^<]+)</ArticleId>', article)
            title = re.search(r"<ArticleTitle[^>]*>(.*?)</ArticleTitle>", article, re.S)
            abstract = clean(" ".join(re.sub(r"<[^>]+>", "", a) for a in re.findall(r"<AbstractText[^>]*>(.*?)</AbstractText>", article, re.S)))
            if doi and norm_doi(doi.group(1)) in chunk and abstract:
                out[norm_doi(doi.group(1))] = clean(re.sub(r"<[^>]+>", "", title.group(1))) if title else "", abstract
        time.sleep(0.4)  # NCBI allows 3 requests a second without a key
    return out


def europepmc(dois):
    """{doi: (title, abstract)} from Europe PMC, 25 DOIs a query."""
    out = {}
    for i in range(0, len(dois), 25):
        chunk = set(dois[i:i + 25])
        body = get("GET", "https://www.ebi.ac.uk/europepmc/webservices/rest/search", params={
            "query": " OR ".join(f'DOI:"{d}"' for d in chunk), "resultType": "core", "format": "json", "pageSize": 100})
        for r in json.loads(body)["resultList"]["result"] if body else []:
            doi = norm_doi(r.get("doi") or "")
            if doi in chunk and r.get("abstractText") and doi not in out:
                out[doi] = clean(r.get("title") or ""), clean(r["abstractText"])
    return out


def semantic_scholar(dois):
    """{doi: (title, abstract)} from Semantic Scholar, 400 DOIs a query."""
    out = {}
    for i in range(0, len(dois), 400):
        chunk = dois[i:i + 400]
        body = get("POST", "https://api.semanticscholar.org/graph/v1/paper/batch", params={"fields": "title,abstract"},
                   json={"ids": [f"DOI:{d}" for d in chunk]})
        for doi, p in zip(chunk, json.loads(body) if body else []):
            if p and p.get("abstract"):
                out[doi] = clean(p.get("title") or ""), clean(p["abstract"])
    return out


def crossref(dois):
    """{doi: (title, abstract)} from Crossref, one DOI a request (the site's add page asks it first)."""
    out = {}
    for doi in dois:
        body = get("GET", f"https://api.crossref.org/works/{doi}", tries=2)
        w = json.loads(body)["message"] if body else {}
        if w.get("abstract"):
            out[doi] = clean(re.sub(r"<[^>]+>", " ", (w.get("title") or [""])[0])), clean(re.sub(r"<[^>]+>", " ", w["abstract"]))
    return out


def nature_page(doi):
    """(article type, title, abstract) from a Nature-family article page; ("", "", "") if it cannot be read."""
    for attempt in range(4):
        page = get("GET", f"https://www.nature.com/articles/{doi.split('/', 1)[1]}", headers={"User-Agent": "Mozilla/5.0"}) or ""
        meta = {k: html.unescape(v) for k, v in re.findall(r'<meta name="(citation_article_type|dc\.title|dc\.description)" content="([^"]*)"', page)}
        if "citation_article_type" in meta:  # a full article page, not a rate-limit or cookie page
            time.sleep(0.5)
            return meta["citation_article_type"], clean(meta.get("dc.title", "")), clean(meta.get("dc.description", ""))
        time.sleep(5 * (attempt + 1))
    return "", "", ""


def openalex(dois):
    """{doi: (title, abstract)} from OpenAlex, 50 DOIs a query (the run's journals come from OpenAlex already)."""
    import os

    out = {}
    for i in range(0, len(dois), 50):
        chunk = set(dois[i:i + 50])
        params = {"filter": "doi:" + "|".join(chunk), "select": "doi,title,abstract_inverted_index", "per_page": 50}
        if key := os.environ.get("OPENALEX_API_KEY"):
            params["api_key"] = key
        body = get("GET", "https://api.openalex.org/works", params=params)
        for w in json.loads(body)["results"] if body else []:
            words = {p: word for word, ps in (w.get("abstract_inverted_index") or {}).items() for p in ps}
            if words and norm_doi(w.get("doi") or "") in chunk:
                out[norm_doi(w["doi"])] = clean(w.get("title") or ""), clean(" ".join(words[k] for k in sorted(words)))
    return out


def nature(dois, kinds=None):
    """{doi: (title, abstract)} from the article pages of Nature-family DOIs; their article types go to `kinds`."""
    out = {}
    for doi in (d for d in dois if d.startswith("10.1038/")):
        kind, title, abstract = nature_page(doi)
        if kinds is not None:
            kinds[doi] = kind
        if abstract:
            out[doi] = title, abstract
    return out


SOURCES = {"crossref": crossref, "openalex": openalex, "europepmc": europepmc, "pubmed": pubmed,
           "semanticscholar": semantic_scholar, "nature": nature}


def order():
    """The sources in the order site/abstract-sources.json gives, which the add page follows too."""
    from . import ROOT

    return json.loads((ROOT / "site" / "abstract-sources.json").read_text())["order"]


def lookup(dois, kinds=None):
    """{doi: (title, abstract)} for the DOIs any source has an abstract for, asking each source, in the shared order,
    only for those still missing. Nature-family article types seen on the way go to `kinds`."""
    out, missing = {}, list(dict.fromkeys(dois))
    for name in order():
        if missing:
            out |= nature(missing, kinds) if name == "nature" else SOURCES[name](missing)
            missing = [d for d in missing if d not in out]
    return out
