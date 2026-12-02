# Dev log

Dated results of experiments that are not part of the monthly run. Aggregate numbers only;
the data behind them lives in `handoff/` and is never committed.

## 2026-11-10: Calibrated pick chance

The score is the decision function of a logistic regression fitted with balanced class weights,
so `sigmoid(score)` overstates the chance of a pick (a score of 8.8 reads as 99.98%). An
unpenalized logistic fit to the out-of-sample scores of the rolling backtest (Mar–Oct 2026,
17,000 papers, 210 picks) gives `P(pick) = sigmoid(-3.378 + 0.716 · score)`, stored as
`calibration` in the model (now `data/model.json`, refitted by each monthly run).

| Score | Papers | Picked | Calibrated |
|---|---|---|---|
| ≤ 0 | 15,882 | 0.3% | 0.3% |
| 0–2 | 729 | 8.8% | 6.2% |
| 2–4 | 226 | 16.8% | 21.0% |
| 4–5 | 53 | 47.2% | 47.2% |
| 5–6 | 27 | 51.9% | 63.3% |
| 6–7 | 19 | 78.9% | 77.2% |
| 7–9 | 14 | 92.9% | 90.0% |
| Top 25 of each month | 200 | 45.0% | 45.8% |

The calibration comes from models trained on fewer months than the final weights, and it
predicts lab picks, not upvotes.

## 2026-11-10: Other embedding models

Rolling backtest (`dev/backtest/`), full pool, logistic regression on embedding + venue
one-hot, title + abstract. Top 25: picks found in the top 25 of each month, Mar–Oct 2026
(210 picks); October was held out from model selection.

| Model | Mean AUC | Top 25 (of 210) | Oct top 25 (of 19) | Abstracts/s, 4 CPU threads |
|---|---|---|---|---|
| PubMedBERT (`NeuML/pubmedbert-base-embeddings`) | 0.972 | 96 | 11 | ~6 |
| bge-base | 0.973 | 95 | 13 | 6 |
| SciNCL | 0.970 | 95 | 11 | ~6 |
| MedCPT | 0.968 | 94 | 12 | ~6 |
| bge-small | 0.971 | 91 | 13 | 21 |
| mpnet | 0.969 | 91 | 12 | ~6 |
| **potion-32M (in use)** | 0.963 | 90 | 12 | **7,300** |
| MiniLM-L6 | 0.965 | 87 | 12 | 72 |
| SPECTER2 (base) | 0.969 | 86 | 11 | ~6 |
| e5-base | 0.966 | 86 | 11 | ~6 |
| static-retrieval-mrl | 0.962 | 86 | 12 | 5,100 |

On the papers and labels of the Haiku experiment (Haiku: 43 top-25 hits), the models score
32–39, potion 38. gte-modernbert did not finish embedding within the 6-hour Slurm limit.

Speeds were timed on 5,000 (static) or 100–300 (transformer) abstracts; "~6" marks base-size
BERT models not timed directly, whose Slurm run times match bge-base.

Conclusion: the best transformer finds 6 more picks of 210 than potion, none more on the held-out
month, at about 1/1,000 of the speed. potion-32M stays; it is also the fastest model tested.

## Weighting added papers (2026-11-13)

`added_weight.py`: added papers (picks outside their month's top 25) weighted k times in training,
leak-free, 2026-01..10 (239 picks; 271 of the 486 pool picks were added).

| k | Mean AUC | AUC, unshown picks | Top 25 (of 239) |
|---|---|---|---|
| **1 (in use)** | 0.971 | 0.949 | 110 |
| 1.5 | 0.971 | 0.948 | 109 |
| 2 | 0.972 | 0.950 | 110 |
| 3 | 0.972 | 0.951 | 113 |
| 5 | 0.972 | 0.949 | 111 |

Conclusion: no weight helps beyond noise (3 picks in 10 months at best, months mixed); added papers stay at
weight 1. Of the 199 papers added 2026-01..10, 32 are in no stored pool: 23 preprints (9 bioRxiv
bioinformatics, the rest spread over 8 categories), 5 PNAS, 2 Science, 1 JACC, 1 Nat Genet.

## Preprints and the venue weight (2026-12-01)

Preprints, Zenodo included, scored low: an on-topic preprint got about -3 from its venue (Nat Genet +2.9). One cause
was a bug: the added papers no pool holds trained with no venue, and 37 of those 59 are preprints, so preprints looked
rarer to add than they are. Now they keep their venue. Leak-free, models for 2026-01..10 on the stored pools, 333
added papers (86 preprints), each with its venue in the evaluation; settings chosen by time-split CV on earlier months:

| Setting | Mean AUC | Top 25 | Top 50 | Preprints in top 50 | Preprint adds, predicted / actual |
|---|---|---|---|---|---|
| Before (added papers outside the pools without venue) | 0.968 | 134 | 183 | 12 | 78 / 86 |
| Venue kept | 0.969 | 137 | 187 | 18 | 93 / 86 |
| + a separate venue penalty, CV over all months | 0.970 | 137 | 187 | 20 | 97 / 86 |
| **+ venue scale picked by each run's CV, and twins positive (in use)** | 0.970 | 133 | 186 | 24 | |
| + standardized features, one penalty | 0.969 | 134 | 183 | 28 | 123 / 86 |
| + venues shrunk to preprint / journal | 0.970 | 137 | 186 | 20 | 95 / 86 |
| + that, preprint servers apart | 0.969 | 136 | 188 | 21 | 95 / 86 |
| No venue | 0.944 | 78 | 122 | 36 | |


Conclusion: the venue is kept for every added paper. Each run picks the scale of the venue columns from 0.1, 0.2, 0.3,
0.5 and 1 (`VENUE_SCALES`; the penalty on a venue weight is 1/s² times the text's) by time-split CV over its last 6
stored months, each scored by a model of the months before it (mean AUC). For 2026-02..10 it picked 0.2 to 0.3, and 1
for 2026-10 (by 0.0001). A pool paper with nearly the same text as an added one (cosine >= 0.95: 4 preprints whose
journal version was added) is a positive too, no longer a negative that teaches "journal, not preprint". Preprint servers
split apart weigh -0.3 to +0.2 around preprints as a whole: a preprint is a preprint.

## Missing abstracts (2026-12-02)

OpenAlex no longer has Springer Nature's or Elsevier's abstracts, and PubMed, the only fallback, has many of a month's
papers only weeks after the run on the 10th: 1,861 of the 24,852 stored pool papers were embedded from their title
alone, among them 57% of Nat Genet, 49% of AJHG, 48% of Cell, 35% of Nature. Title-only, a paper scores far lower:
filled in, Nat Genet papers gained 13 points of Score on average, AJHG 12, and 37 papers of 2026-01..10 crossed the
list's 30% (42 added papers among the title-only ones: median Score 21% -> 43%).

Now every lookup, the add page's and the run's, asks the sources in the order `site/abstract-sources.json` gives:
Crossref, OpenAlex, Europe PMC, PubMed, Semantic Scholar, and the Nature article page (the run only). Each run also
backfills the stored pools: a paper without abstract is looked up by up to 4 runs, then dropped (letters, errata,
essays, obituaries); Nature-family pieces whose page says they are not research are dropped, and so are repository
copies that OpenAlex files under a journal (10.34734/fzj-…, 10.18154/rwth-…, 10.5281/zenodo…). Applied once now: 1,207
abstracts filled, 672 papers dropped (24,852 -> 24,180), none left without abstract. A test fetch of 2026-11: 13 of
1,780 without abstract, 12 of them letters and news, 1 an AJHG case report no source has yet.

Leak-free 2026-01..10 on the backfilled pools (330 added papers): mean AUC 0.972, top 25 138, top 50 194 (on the pools
before: 0.970, 133, 186).
