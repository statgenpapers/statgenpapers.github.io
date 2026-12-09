# StatGenPapers

Read `README.md` before changing anything.

## Hard constraints

1. Never commit `handoff/`, the Sheet ID or secrets. The cold start's picks are public only as papers added by the
   handle `admin`, as the site shows them (the owner agreed, 2026-11-11; 2026-12-01), never as a file of their own.
2. Cancel Slurm jobs only by explicit job ID.
3. Push workflow files over SSH (the `gh` token lacks the `workflow` scope).
4. Publish `firebase/firestore.rules` with `cd firebase && npx firebase deploy --only firestore:rules --project statgenpapers`,
   only after `npm test` and `dev/site_check.py --emulator` pass.
5. Never write to the live site from fresh browser profiles in a loop: each creates an anonymous user, and Firebase
   refuses about 100 sign-ups an hour per IP. `dev/site_check.py` reuses two profiles.

## Owner's preferences

1. Small UI details (size, spacing, motion): pick the best-practice option yourself; show a screenshot of visible changes.
2. After tests pass, commit, push and watch the Pages deploy for each change; the owner reviews the live site.
3. The site never shows a handle to other readers; only counts.
4. Handles are trusted: no password, and nobody is assumed to log in as another's handle. A handle may take back
   its interest, and edit or remove the papers it added until the monthly run lists them. An added paper has a random
   key, kept in its handle's interest and in the unreadable `keys/{id}`; an edit or removal must rewrite that key, so
   only a browser that knows the handle can (since 2026-12-01; papers added before have no key and stay as they are).
5. A preprint is a preprint: bioRxiv, medRxiv, Zenodo and other servers are one kind of source, not different venues.
6. Short, plain text everywhere: About is an FAQ; docs stay brief.

## Terminology

- *Pool:* a month's ~2,000 candidates after the junk filter and dedupe.
- *Monthly run:* `python -m monthly` (`monthly/`), started by `.github/workflows/monthly.yml` on the 10th; builds last
  month's list.
- *Cold start:* the picks of 2025-11 to 2026-10, the first months the model learns from; on the site as papers added by
  `admin`, which the rules freeze (the login refuses it). The site and docs have no concept of a lab or picks.
- *Shortlist:* the papers of a month's pool that the site lists.
- *Venue:* internal key of a journal (`NG`) or `Preprint` for every preprint; never shown.
- *Journal:* the short label shown (`NG`, `AJHG`, `Preprint`).
- *Model:* refitted by each monthly run (`monthly/train.py`) on the pools of the 12 months before the list, weight
  halving every 6 months; added papers are positives, all other pool papers negatives (as if readers read the whole
  pool). Written to `data/model.json`, with the calibration (a, b), refitted on the stored out-of-sample scores.
- *Training branch:* `training`, the stored pools (int8 embeddings, no abstracts) of the last 12 months, one commit.
- *Table:* the columns `Journal`, `Short Name`, `Title`, `URL`. *Short name:* `Journal_FirstAuthor_Year_Keyword`.
- *Added paper* (submission): a paper someone added; shown with a person icon, "Added by someone"; the model's only
  positives. A listed paper someone added shows as added. *Handle:* a password-free login, lower case.
- *Interest:* a reader's ▲ ("interested") on a paper; the site shows only the count. Stored per handle in
  `months/{m}/interests/{handle}` and counted in `months/{m}`. It orders the list; the model never reads it.
- *Score:* shown in the list: `sigmoid(a + b·score)`, the model's calibrated prediction that someone adds a paper.
