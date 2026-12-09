"""Output records: Firestore paper ids and short names."""
import re

STOPWORDS = frozenset("a an and are as at by for from in into is of on or the to via with across between through using".split())


def paper_id(doi):
    """A paper's id on the site and in Firestore (its key in a month's counts): the rules allow this alphabet, up to 150 characters."""
    return re.sub(r"[^A-Za-z0-9._-]", "_", doi)[:150]


# A preprint's short name starts with Preprint, whatever the server, like its Journal column.


def name_label(journal, url=""):
    """The first part of a short name: the journal's label, or Preprint. Keep in step with nameLabel() in site/app.js."""
    return "Preprint" if journal == "Preprint" or re.search(r"rxiv|zenodo|preprint", f"{journal} {url}", re.I) else journal


KEYWORD_CHARS, SURNAME_CHARS = 15, 12  # so a short name fits an email's table: at most 8 + 12 + 4 + 15 + 3 = 42


def short_name(p):
    """Sheet-style label Journal_Surname_Year_Keyword, such as NG_Smith_2026_FineMappingRareV.

    Keyword: the name before a colon when the title starts with one ("SuSiE: ..."), else the
    first four title words that are not stopwords; CamelCase, existing capitals kept, cut to KEYWORD_CHARS.
    The surname is cut to SURNAME_CHARS.
    """
    title = re.sub(r"['’]s\b|['’]", "", p.title)  # Alzheimer's -> Alzheimer
    head, colon, _ = title.partition(":")
    words = [w for w in re.findall(r"[^\W_]+", head if colon and head.strip() and len(head.split()) <= 3 else title)
             if w.lower() not in STOPWORDS][:4]
    surname = (re.sub(r"[\W_]", "", p.authors[0].split()[-1]) if p.authors else "")[:SURNAME_CHARS] or "NA"
    return "_".join([re.sub(r"[\W_]", "", name_label(p.journal, p.url)), surname, p.date[:4],
                     "".join(w if w != w.lower() else w.capitalize() for w in words)[:KEYWORD_CHARS]])

