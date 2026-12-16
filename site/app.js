// StatGenPapers: static lists from data/*.json; live interest counts and reader-added papers from Firestore.

const SDK = "https://www.gstatic.com/firebasejs/11.10.0";  // also preloaded in index.html: change both
// The Firebase web configuration names the project and is public by design: firebase/firestore.rules guard the data.
const firebaseConfig = {
  apiKey: "AIzaSyBV6tGNqmlmI497h9BG6HMAOjBKI9C4vxA",
  authDomain: "statgenpapers.firebaseapp.com",
  projectId: "statgenpapers",
  storageBucket: "statgenpapers.firebasestorage.app",
  messagingSenderId: "435422427808",
  appId: "1:435422427808:web:65f09eb499d2a23b0227c5",
};
// App Check: the reCAPTCHA v3 site key registered for this app in the Firebase console (public, like the config).
// With it, every Firestore request carries a token that only a browser on this site gets, so scripts cannot write
// counts. "" turns App Check off; set it before App Check is enforced for Firestore (README.md, App Check).
const APP_CHECK_KEY = "";
const TABLE_HEADER = ["Journal", "Short Name", "Title", "URL"];
const STOPWORDS = new Set("a an and are as at by for from in into is of on or the to via with across between through using".split(" "));
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => Object.assign(document.createElement(tag), { className: cls || "", textContent: text ?? "" });
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

const state = {
  months: [], month: null, data: null,
  counts: new Map(),  // paper id -> handles interested in it
  own: new Set(),     // papers the logged-in handle is interested in, this month
  keys: {},           // the keys of the papers the logged-in handle added to this month (paper id -> key): the rules
                      // let an added paper be edited or removed only with its key
  subs: [],           // papers added to the month in progress, on its page; a listed month's come with its data file
  handle: "",         // the reader's handle, lower case; "" when logged out
  view: "list",       // "list" (a month), "search", or "user" or "interested" (pages of the logged-in handle)
  waiting: new Set(),  // first snapshots not yet in: "counts", "own" (logged in), "subs" (the month in progress)
};
const rows = new Map();  // paper id -> <li>

// Topic tags. Which tags there are is data/tags.txt, one a line, in the order of the "+" list (related ones together),
// edited by pull request; index.html starts it with the month's file, so a list first shows with its tags. Which paper
// has which tags, readers set on the site: months/{m}, field tags {paper id: [tag, ...]}, read with the counts, so no
// extra read. A stored tag that is not in the list is not shown.
const topics = { names: [], live: new Map() };
const topicsOf = (id) => {
  const set = topics.live.get(id) ?? [];
  return topics.names.filter((t) => set.includes(t));
};
let topicsLoaded = null;
function loadTopics() {
  topicsLoaded ??= (early.tags ?? fetch("data/tags.txt", { cache: "no-cache" }).then((r) => (r.ok ? r.text() : ""), () => "")).then((text) => {
    topics.names = [...new Set(text.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#")))];
  });
  return topicsLoaded;
}
const RENAMED = { "QTL / TWAS": "molQTL", "heritability / genetic correlation": "genetic architecture",
  PRS: "risk prediction", "variant effect": "variant effect predictor" };  // a topic's earlier name, as readers may have stored it
// (a topic taken off the list, such as causal inference, is no longer shown)
function liveTopics(tags) {  // a month document's tags
  for (const [id, stored] of Object.entries(tags ?? {})) {
    if (!Array.isArray(stored)) continue;
    const list = stored.map((t) => RENAMED[t] ?? t);
    topics.live.set(id, list);
  }
}
function topicLinks(id) {
  return topicsOf(id).map((name) => {
    const a = Object.assign(el("a", "tag", name), { href: `?${new URLSearchParams({ tag: name })}`, title: `Every paper on ${name}` });
    a.addEventListener("click", link(() => go({ tag: name })));
    return a;
  });
}
// A row's topics, changed only when they differ from those shown: an open topic list stays open
function paintTopics(li, id) {
  const tags = li.querySelector(".tags"), now = topicsOf(id).join("|");
  if (tags.dataset.shown !== now) tags.replaceChildren(...topicLinks(id));
  tags.dataset.shown = now;
}

// "+": every topic, each a checkbox; a change is saved at once, for everyone (one write to months/{m}). At most 3.
function topicPicker(p, month, anchor) {
  document.querySelector(".topic-pick")?.remove();
  const box = el("div", "popover topic-pick");
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", "Topics");
  const inputs = [];
  const line = el("div", "topic-line");
  for (const name of topics.names) {
    const label = el("label", "tag choice"), input = Object.assign(el("input"), { type: "checkbox", checked: topicsOf(p.id).includes(name), value: name });
    input.addEventListener("change", () => setTopics(p.id, month, inputs.filter((i) => i.checked).map((i) => i.value), anchor.closest(".paper")));
    inputs.push(input);
    label.append(input, name);
    line.append(label);
  }
  box.append(line);
  const note = el("p", "hint", "Click to add or remove. Add new tags in ");  // tags.txt on GitHub, edited by pull request
  note.append(Object.assign(el("a", "", "GitHub repo"), { href: "https://github.com/statgenpapers/statgenpapers.github.io/blob/main/site/data/tags.txt",
    target: "_blank", rel: "noopener" }), ".");
  box.append(note);
  anchor.setAttribute("aria-expanded", "true");
  anchor.after(box);
  const { left, right } = box.getBoundingClientRect(), width = document.documentElement.clientWidth;  // kept on screen, 8px from each edge
  box.style.left = `${Math.max(8 - left, Math.min(0, width - 8 - right))}px`;
  inputs[0]?.focus();
  const close = (event) => {
    if (event.type === "keydown" ? event.key !== "Escape" : box.contains(event.target) || anchor.contains(event.target)) return;
    box.remove();
    anchor.setAttribute("aria-expanded", "false");
    document.removeEventListener("click", close, true);
    document.removeEventListener("keydown", close, true);
    if (event.type === "keydown") anchor.focus();
  };
  setTimeout(() => { document.addEventListener("click", close, true); document.addEventListener("keydown", close, true); });
}

// A paper's topics: shown at once, then written; put back if the write fails
async function setTopics(id, month, list, row) {
  const had = topics.live.has(id) ? topics.live.get(id) : undefined, show = () => row && paintTopics(row, id);
  topics.live.set(id, list);
  show();
  try {
    if (!(await signedIn())) throw new Error("not signed in");
    await fb.setDoc(fb.doc(db, "months", month), { tags: { [id]: list }, paper: id }, { merge: true });
  } catch (e) {
    console.warn("topics", e);
    had === undefined ? topics.live.delete(id) : topics.live.set(id, had);
    show();
    document.querySelector(".topic-pick")?.remove();  // its boxes would show what was not saved
    toast("The topics were not saved; try again.");
  }
}
const writing = new Set();  // paper ids with an interest write in flight: a second click must wait for it
let fb = null, db = null, app = null, unsubscribe = [], stopOwn = null, offline = false;  // offline: Firebase failed to load
let dbReady, afterLogin = null;  // afterLogin: the action that asked for a handle, run once one is given
let ownArrived = Promise.resolve();  // settles once the logged-in handle's interest is in
const UNAVAILABLE = "Live counts and adding papers are unavailable right now; the list is still readable.";
const LIVE = { includeMetadataChanges: true };
const connected = new Promise((resolve) => { dbReady = resolve; });  // settles once Firestore is set up, or failed

// ---------------------------------------------------------------- helpers

// A short message at the bottom; with `undo`, it offers an "undo" button. It stays while the pointer or focus is on it.
function toast(message, undo) {
  const t = $("toast");
  t.replaceChildren(message);
  if (undo) {
    const button = el("button", "undo", "undo");
    button.addEventListener("click", () => { hideToast(); undo(); });
    t.append(" ", button);
  }
  toast.ms = undo ? 8000 : 5000;
  startToast();
}
function startToast() {
  clearTimeout(toast.timer);
  toast.timer = setTimeout(hideToast, toast.ms);
}
function hideToast() {
  clearTimeout(toast.timer);
  $("toast").replaceChildren();  // empty, not hidden: screen readers announce each new message
}

const papersText = (n) => `${n} paper${n === 1 ? "" : "s"}`;  // "1 paper", "3 papers"
const monthName = (m) => m.replace("-", "/");  // 2026-10 -> 2026/10
const nextMonth = (m) => { const [y, n] = m.split("-").map(Number); return n === 12 ? `${y + 1}-01` : `${y}-${String(n + 1).padStart(2, "0")}`; };
// Papers are added to the month in progress, the one after the latest list: its monthly run (on the 10th of the month
// after it) scores them and lists them with the model's papers, so an added paper is never shown without a Score.
const addMonth = () => (state.months.length ? nextMonth(state.months.at(-1)) : null);  // null until the month index is in
const upcoming = () => state.view === "list" && Boolean(state.month) && state.month === addMonth();  // the "add to next month" page: its form and the papers added so far
const httpUrl = (url) => (/^https?:\/\/\S+$/.test(url) ? url : null);
// Crossref (JATS) and Europe PMC markup as plain text: an exponent after "10" kept as ⁻¹⁶, citation superscripts
// ("inference<sup>1,2</sup>.") dropped, then the other tags dropped and entities (&lt;) decoded
const SUP = (tag) => new RegExp(`\\s*<(?:jats:)?sup>\\s*(${tag})\\s*</(?:jats:)?sup>`, "g");
const stripTags = (s) => new DOMParser().parseFromString(s
  .replace(new RegExp(`\\b10${SUP("[-−–]?\\d{1,3}").source}`, "g"), (_, e) => `10${sup(e)}`)
  .replace(SUP("[\\d,–-]+"), ""), "text/html").body.textContent.replace(/\s+/g, " ").trim();
const source = (p) => `(${[p.journal, p.date?.replaceAll("-", "/")].filter(Boolean).join(", ")})`;  // dates as months are written: 2026/10/05

// DOI shown in a paper URL, without a preprint version (…592000v2, not science.adv0235), a page suffix or trailing
// punctuation; "" if none.
// nature.com/articles/X is the paper with DOI 10.1038/X.
function urlDoi(url) {
  const nature = url.match(/nature\.com\/articles\/([^\s?#/]+)/i), arxiv = url.match(/arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})/i);
  const doi = nature ? `10.1038/${nature[1]}` : arxiv ? `10.48550/arxiv.${arxiv[1]}` : url.match(/10\.\d{4,9}\/[^\s?#]+/)?.[0];
  return doi ? doi.replace(/[.,;)\]]+$/, "").replace(/(\.full\.pdf\+html|\.full\.pdf|\.full-text|\.full|\.abstract|\.pdf|\/full|\/abstract)$/, "").replace(/([^a-z])v\d+$/i, "$1").toLowerCase() : "";
}
const plainTitle = (t) => (t || "").toLowerCase().replace(/<[^>]+>/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// The first part of a short name: the journal's label, or Preprint for any preprint, as in the Journal column.
// Keep in step with name_label() in monthly/output.py.
const nameLabel = (journal, url = "") => (PREPRINT.test(journal) || PREPRINT.test(url) ? "Preprint" : OLD_ABBR[journal] || abbreviate(journal) || journal);

// Sheet-style label Journal_Surname_Year_Keyword. Keep in step with short_name() in monthly/output.py.
function shortName(journal, surname, year, title) {
  const t = title.replace(/['’]s\b|['’]/g, "");
  const colon = t.indexOf(":");
  const head = colon > 0 && t.slice(0, colon).trim().split(/\s+/).length <= 3 ? t.slice(0, colon) : t;
  const words = (head.match(/[\p{L}\p{N}]+/gu) || []).filter((w) => !STOPWORDS.has(w.toLowerCase())).slice(0, 4);
  const alnum = (s) => String(s || "").replace(/[^\p{L}\p{N}]/gu, "");
  return [alnum(journal), alnum(surname) || "NA", year, words.map((w) => (w !== w.toLowerCase() ? w : w[0].toUpperCase() + w.slice(1))).join("")]
    .filter(Boolean).join("_");
}

// A handle is the reader's login: no password, so anyone who types it acts as its owner. Handles are lower case, so
// one handle has one interest per paper on any device. Its interest in a month is months/{m}/interests/{handle},
// which only its exact handle reads; the month's counts are months/{m}.
const HANDLE = /^[A-Za-z0-9_]{2,20}$/;
const RESERVED = "admin";  // the cold start's handle, frozen by the rules
const count = (id) => state.counts.get(id) ?? 0;
const mine = (id) => state.own.has(id);
const interestRef = (month, handle) => fb.doc(db, "months", month, "interests", handle);
const keyRef = (month, id) => fb.doc(db, "months", month, "keys", id);  // an added paper's key: never read, only rewritten
// A new added paper's key: random, kept in the adder's interest; an edit or removal rewrites it in the same batch
const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"[b & 63]).join("");
// proof: the key with a new nonce each time, since a write that leaves out `key` would keep the stored one
const proveKey = (batch, month, id) => batch.set(keyRef(month, id), { key: state.keys[id], at: fb.serverTimestamp(), proof: `${state.keys[id]}.${newKey()}` });

// A handle's interest in a paper, or none any more: its list and the paper's count change in one batch
function setInterest(month, handle, id, on) {
  const batch = fb.writeBatch(db);
  batch.set(interestRef(month, handle), { papers: on ? fb.arrayUnion(id) : fb.arrayRemove(id), paper: id }, { merge: true });
  batch.set(fb.doc(db, "months", month), { counts: { [id]: fb.increment(on ? 1 : -1) }, paper: id }, { merge: true });
  return batch.commit().then(() => {
    // the counts search keeps follow: the listed month's by its listener, any other month's (the Interested page) here
    const kept = search.counts?.get(month);
    if (kept && !(state.view === "list" && month === state.month)) kept[id] = Math.max(0, (kept[id] ?? 0) + (on ? 1 : -1));
    if (handle === search.mineOf) search.mineNow?.get(month)?.[on ? "add" : "delete"](id);  // and the handle's own, there
  });
}

// A preprint is a preprint: any preprint server is shown as "Preprint", by its name or its URL (10.1101: bioRxiv, medRxiv).
const PREPRINT = /(bio|med|chem|psy|eco|soc)rxiv|arxiv|zenodo|preprint|research ?square|ssrn|osf\.io|authorea|qeios|10\.1101\/|10\.64898\/|10\.5281\//i;
const shownJournal = (journal, url) => (PREPRINT.test(journal) || PREPRINT.test(url) ? "Preprint" : OLD_ABBR[journal] || journal);

// Listed papers and added papers in one shape. A listed month's added papers come with its data file, scored by its
// run (data.added: id → Score); the month in progress shows the papers added so far, from Firestore. A listed paper
// someone added shows once, as added, with its listed Score.
function items(data = state.data) {
  const listed = data?.papers || [], dois = new Set(listed.map((p) => p.doi)), scored = data?.added || {};
  const added = data?.upcoming ? state.subs : Object.entries(data?.added_papers || {}).map(([id, p]) => ({ ...p, id }));
  const addedDois = new Set(added.map((s) => urlDoi(s.url)));
  return [...listed.map((p) => (addedDois.has(p.doi) ? { ...p, added: true } : p)),
    ...added.filter((s) => (data?.upcoming || s.id in scored) && !dois.has(urlDoi(s.url))).map(addedPaper)
      .map((p) => ({ ...p, p_pick: scored[p.id] }))];
}
const addedPaper = (s) => ({ ...s, journal: shownJournal(s.journal, s.url), authors: Array.isArray(s.authors) ? s.authors : [], added: true });

// By interest, then by Score (an added paper's too). Unscored added papers (the next month's page) go oldest first.
function visible() {
  const rank = (p) => p.p_pick ?? -(p.created ?? 0) / 1e15;
  return items().sort((a, b) => count(b.id) - count(a.id) || rank(b) - rank(a));
}

// A link that acts in the page. Ctrl, Cmd or Shift on a link to another page opens that page as the browser would.
const link = (handler) => (event) => {
  if ((event.ctrlKey || event.metaKey || event.shiftKey) && event.currentTarget.getAttribute("href") !== "#") return;
  event.preventDefault();
  handler(event);
};

// A month's data file, fetched once per page load; the first month shown was started by index.html (window.early)
const monthFiles = new Map(), early = window.early ?? { files: {} };
function monthData(m) {
  if (!monthFiles.has(m)) {
    const started = early.files[m];
    delete early.files[m];  // a failed one is fetched again
    monthFiles.set(m, (started ?? fetch(`data/${m}.json`, { cache: "no-cache" }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status)))))
      .catch((e) => { console.warn(e); monthFiles.delete(m); return { papers: [], failed: true }; }));  // tried again next time
  }
  return monthFiles.get(m);
}

// ---------------------------------------------------------------- rendering

// A short note just under a control, for a tap where a hover title cannot show; one at a time, gone after
// 3 s or at the next click elsewhere.
function showTip(anchor, text) {
  document.querySelector(".tip")?.remove();
  const tip = el("span", "tip", text);
  tip.setAttribute("role", "status");
  anchor.after(tip);
  const close = (event) => {
    if (event?.target === anchor) return;
    tip.remove();
    document.removeEventListener("click", close, true);
  };
  setTimeout(() => document.addEventListener("click", close, true));
  setTimeout(close, 3000);
}

// A paper's row, on the lists and in results alike. It belongs to one month: a late click never changes a paper of another.
// `vote`: what its triangle does (results keep their own interest: voteInResult)
function createRow(p, month = state.month, vote = () => toggleInterest(p.id, month)) {
  const li = $("row").content.firstElementChild.cloneNode(true);
  const q = (sel) => li.querySelector(sel);
  const url = httpUrl(p.url);
  q(".title").textContent = p.title;
  q(".title").id = `title-${p.id}`;
  q(".up").setAttribute("aria-describedby", q(".title").id);  // "Interested, toggle button" names its paper
  url ? (q(".title").href = url) : q(".title").removeAttribute("href");
  q(".source").textContent = source(p);
  q(".source").title = p.type === "preprint" ? "" : p.venue_name || "";  // a journal's full name; preprints stay "Preprint"
  const a = p.authors || [], cut = a.length === 100;  // a preprint source may cut the list at 100 authors
  q(".meta").textContent = authorLine(a);
  paintTopics(li, p.id);
  q(".tag-add").addEventListener("click", (event) => {
    const add = event.currentTarget;
    if (needHandle(() => topicPicker(p, month, add))) return;
    if (add.nextElementSibling?.matches(".topic-pick")) return;  // open: the click outside it closes it
    topicPicker(p, month, add);
  });
  q(".added-icon").hidden = !p.added;  // an added paper: a person-plus icon at the Score column's left edge
  q(".added-icon").addEventListener("click", (event) => showTip(event.currentTarget, "Added by someone."));
  q(".edit-own").addEventListener("click", link(() => editSubmission(li.paper)));
  q(".remove-own").addEventListener("click", link(() => removeSubmission(li.paper)));
  if (p.added && p.p_pick == null) {  // next month's page: scored by its run
    q(".pct").textContent = "–";
    q(".pick").title = `Scored when the ${monthName(month)} list comes out, on ${monthName(nextMonth(month))}/09`;
  } else if (p.p_pick != null) {
    q(".pct").textContent = `${Math.round(100 * p.p_pick)}%`;
    q(".pick").title = p.added ? "Added by someone; the model's prediction of how likely it is of interest"
      : `The model's prediction of how likely this paper is of interest (raw score ${p.score.toFixed(2)})`;
  }
  q(".toggle").addEventListener("click", link(() => {
    const open = q(".details").hidden;
    q(".details").hidden = !open;
    q(".toggle").setAttribute("aria-expanded", open);
  }));
  q(".up").addEventListener("click", () => vote(li));  // no hover colour: grey or blue only

  const details = q(".details");
  q(".toggle").hidden = p.added && !p.abstract && a.length <= 4;  // an added paper may have no abstract or authors
  if (!q(".toggle").hidden) {
    details.append(el("p", "", tidyAbstract(p.abstract || "") || "No abstract available."));
    // a consortium paper can list hundreds: the first 30 and the last 5
    const names = a.length > 35 ? [...a.slice(0, 30), "…", ...a.slice(-5)] : cut ? [...a, "…"] : a;
    if (a.length > 4) details.append(el("p", "authors", `Authors: ${names.join(", ")}`));
  }
  return li;
}

// Up to four authors, else the first two … the last two (a list cut at 100 ends at "…"); `named` adds authors from the
// middle, each between "…": "A, B, …, M, …, Y, Z"
function authorLine(a, named = []) {
  if (a.length <= 4) return a.join(", ");
  return [...a.slice(0, 2), "…", ...named.flatMap((name) => [name, "…"]), ...(a.length === 100 ? [] : a.slice(-2))].join(", ");
}

// OpenAlex abstracts lose their markup: "5×10<sup>−8</sup>)" arrives as "5x10 -8 )". Restore the exponent
// after "5x10" (signed or after a space) or after "= 10 " (signed only, so "n = 105" and "> 100,000" stay),
// drop citation numbers left before punctuation ("inference 1,2 ." -> "inference."), the spaces inside brackets
// and before punctuation, and a leading "Abstract".
// No lookbehind: Safari before 16.4 cannot parse it.
const SUPERSCRIPT = Object.fromEntries([..."0123456789-−–"].map((c, i) => [c, "⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁻⁻"[i]]));
const sup = (e) => [...e].map((c) => SUPERSCRIPT[c]).join("");
function tidyAbstract(text) {
  return text.replace(/^abstract[\s:.]+(?=[A-Z])/i, "")
    .replace(/(\d ?[x×] ?10)(?: ?([-−–]\d{1,3})| (\d{1,3}))(?![\d.,]?\d)/g, (_, base, e1, e2) => base + sup(e1 ?? e2))
    .replace(/([=<>≤≥] ?10) ([-−–]\d{1,3})(?![\d.,]?\d)/g, (_, base, e) => base + sup(e))
    .replace(/([a-z]) \d{1,3}(?:[,–-]\d{1,3})* (?=[.,;])/g, "$1")
    .replace(/\( /g, "(").replace(/ ([),;.])(?=[\s),;.]|$)/g, "$1");
}

// A row's triangle and count, the same on the lists and in results
function paintUp(li, n, own) {
  const up = li.querySelector(".up");
  Object.assign(li.querySelector(".count"), { textContent: n, title: `${n} interested` });
  up.setAttribute("aria-pressed", own);
  up.title = state.handle ? (own ? "Not interested any more" : "Interested") : "Log in with a handle to say you are interested";
}

function updateRow(li, p) {
  const n = count(p.id), q = (sel) => li.querySelector(sel);
  li.dataset.count = n;
  paintUp(li, n, mine(p.id));
  // not before the counts and the handle's own interest are in: a click would toggle a guess
  q(".up").disabled = !db || state.waiting.has("counts") || state.waiting.has("own");
  li.paper = p;  // the latest copy, for edit and remove
  paintTopics(li, p.id);
  q(".own").hidden = !ownAdded(p);  // one's own added paper, until the run lists it: edit and remove
}

// A paper the logged-in handle added to the month in progress: it may edit or remove it until the run lists it
const ownAdded = (p) => p.added && upcoming() && Boolean(state.keys[p.id]);

// The list: (1) shows at once, in the order last seen in this browser or else by score; (2) when counts
// arrive or change, re-sorts at once: passed rows ease aside, a paper whose count changed fades in at
// its new place.
function render() {
  const list = $("list");
  if (state.view !== "list" || !state.data) return renderBar();  // only a month's page shows the list, as soon as its file is in
  const nodes = visible().map((p) => {
    const content = JSON.stringify([p.title, p.url, p.journal, p.date, p.authors, p.abstract]);  // an added paper can be edited
    if (rows.get(p.id)?.content !== content) rows.set(p.id, Object.assign(createRow(p), { content }));
    updateRow(rows.get(p.id), p);
    return rows.get(p.id);
  });
  const shown = list.children, same = nodes.length === shown.length && nodes.every((n, i) => n === shown[i]);
  if (!nodes.length) {
    list.replaceChildren(el("li", "empty", upcoming()
      ? `Nothing added yet. Papers added now join the ${monthName(state.month)} list on ${monthName(nextMonth(state.month))}/10.`
      : state.data?.failed ? "The list did not load; check the connection and reload." : "No list for this month yet."));
  } else if (!same) {
    if (pressing) {  // the re-sort waits for the release: see holdWhilePressed
      heldRender = true;
      return renderBar();
    }
    const focused = document.activeElement;
    // where each row is, for the motion below: measured only when rows are about to move
    const before = new Map(reduceMotion ? [] : [...shown].map((li) => [li, li.getBoundingClientRect().top]));
    list.replaceChildren(...nodes);
    if (focused && list.contains(focused)) {
      focused.focus({ preventScroll: true });
      if (focused.matches(":focus-visible")) focused.scrollIntoView({ block: "nearest" });  // keyboard focus moved with its row: keep it on screen
    }
    if (!reduceMotion) {
      // Re-sorting, with Material Design 3 motion tokens: the rows a paper passes move aside (standard
      // easing, medium1 = 250 ms), and each paper whose count changed fades in at its new place (emphasized
      // decelerate, medium2 = 300 ms) after short3 = 150 ms, once they have mostly made room.
      for (const li of nodes) {
        const dy = before.has(li) ? before.get(li) - li.getBoundingClientRect().top : 0;
        if (Math.abs(dy) <= 1) continue;
        if (li.dataset.count !== li.dataset.placed) li.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300, delay: 150, easing: "cubic-bezier(.05, .7, .1, 1)", fill: "backwards" });
        else li.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration: 250, easing: "cubic-bezier(.2, 0, 0, 1)" });
      }
    }
  }
  for (const li of nodes) li.dataset.placed = li.dataset.count;  // the count each row had when the order was last applied
  renderBar();
}

// A click is a press and a release on one element: a re-sort between them (another reader's interest arriving) takes the
// pressed row out of the page, and the browser drops the click. While a pointer is down on the list, rows change in
// place and the re-sort waits; it runs after the release's click.
let pressing = false, heldRender = false;
function holdWhilePressed() {
  $("list").addEventListener("pointerdown", () => { pressing = true; });
  const release = () => {
    pressing = false;
    if (heldRender) {
      heldRender = false;
      setTimeout(render);
    }
  };
  // a right-click's menu may take the release: it ends the press too
  for (const type of ["pointerup", "pointercancel", "contextmenu"]) addEventListener(type, release, true);
}

function renderBar() {
  // the list's heading names its month: "Papers of 2026/10"
  const listed = state.view === "list" && state.month;
  $("list-month").replaceChildren(...(upcoming()
    ? [`Added to ${monthName(state.month)} so far `, el("span", "head-note", "(Score will be provided when the list is published)")]
    : [listed ? `Papers of ${monthName(state.month)}` : "Papers"]));
  $("listview").classList.toggle("upcoming", upcoming());  // no Score column before the run
  $("me-wrap").hidden = $("interested-wrap").hidden = !state.handle;
  $("me").textContent = state.handle;
  $("me").href = `?user=${state.handle}`;
  $("interested-open").href = `?interested=${state.handle}`;
  $("add-open").href = `?month=${addMonth()}`;
  for (const [a, current] of [[$("me"), state.view === "user"], [$("interested-open"), state.view === "interested"], [$("add-open"), upcoming()]]) {
    a.classList.toggle("current", current);
    current ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current");
  }
  $("login-open").textContent = state.handle ? "logout" : "login";
  syncExpanded();
  syncAccountSep();
  document.title = { list: upcoming() ? "Next month · StatGenPapers" : listed && state.month !== state.months.at(-1) ? `${monthName(state.month)} · StatGenPapers` : "StatGenPapers",
    search: "Search · StatGenPapers", topic: "Topic · StatGenPapers", user: "Your handle · StatGenPapers", interested: "Interested · StatGenPapers" }[state.view];
}

// When the account block wraps onto two lines, the "|" after "interested" ends a line: hide it.
function syncAccountSep() {
  $("account-sep").hidden = false;
  $("account-sep").hidden = $("login-open").parentElement.offsetTop > $("interested-wrap").offsetTop;
}

// The "login" link says whether its form is open.
function syncExpanded() {
  if (state.handle) $("login-open").removeAttribute("aria-expanded");  // "logout" opens nothing
  else $("login-open").setAttribute("aria-expanded", !$("login").hidden);
}

// ---------------------------------------------------------------- data

async function loadMonth(month) {
  state.view = "list";
  $("listview").hidden = false;
  $("page").hidden = true;
  $("page").replaceChildren();  // a page left keeps nothing: search results would repeat the list's rows
  state.month = month;
  state.data = null;
  rows.clear();
  // Stale-while-revalidate: a month seen before shows at once in its last-seen order, and only changes
  // move; a first visit shows the file's order at once, and the counts re-order it when they arrive.
  const saved = readMarks(month);
  state.counts = saved?.counts ?? new Map();
  state.own = saved?.own ?? new Set();
  state.keys = {};
  state.subs = saved?.subs ?? [];
  state.waiting = new Set(offline ? [] : ["counts", ...(state.handle ? ["own"] : []), ...(upcoming() ? ["subs"] : [])]);
  history.replaceState(null, "", `?month=${month}`);  // the latest month too: the address always names the month shown
  closeForm();  // the form shows only on the next month's page
  listen();
  // next month has no file yet; the list of tags is in before the rows show
  const [data] = await Promise.all([upcoming() ? { papers: [], added: {}, upcoming: true } : monthData(month), loadTopics()]);
  if (state.month !== month) return;  // the reader moved on while this was loading
  state.data = data;
  $("journals").replaceChildren(...[...new Set(items().map((p) => p.journal))].sort().map((j) => Object.assign(el("option"), { value: j })));
  render();
}

// Without a connection Firestore answers from its empty cache: that answer would zero the counts and
// overwrite the saved copy, so a month waits for the server's first answer.
const fromServer = (name, snap) => !(snap.metadata.fromCache && state.waiting.has(name));

// The month's counts (one document), the papers added to the month in progress (on its page only), and the
// logged-in handle's interest
function listen() {
  unsubscribe.forEach((stop) => stop());
  unsubscribe = [];
  if (!db || !state.month || state.view !== "list") return listenOwn();
  const month = state.month;
  unsubscribe.push(fb.onSnapshot(fb.doc(db, "months", month), LIVE, (snap) => {
    if (!fromServer("counts", snap)) return;
    state.counts = new Map(Object.entries(snap.get("counts") ?? {}));
    search.counts?.set(month, snap.get("counts") ?? {});  // search and the topic pages keep this month's counts current
    liveTopics(snap.get("tags"));
    arrived("counts");
  }, (e) => { console.warn("counts", e); arrived("counts"); toast(UNAVAILABLE); }));
  if (upcoming()) {
    // at most 200, oldest first: a flood of added papers cannot make every visit read them all
    const added = fb.query(fb.collection(db, "months", month, "submissions"), fb.orderBy("created"), fb.limit(200));
    unsubscribe.push(fb.onSnapshot(added, LIVE, (snap) => {
      if (!fromServer("subs", snap)) return;
      state.subs = snap.docs.map((d) => {
        const s = d.data({ serverTimestamps: "estimate" });
        return { ...s, id: d.id, created: s.created?.toMillis() ?? Date.now() };
      });
      arrived("subs");
    }, (e) => { console.warn("submissions", e); arrived("subs"); }));
  }
  listenOwn();
}

// The logged-in handle's interest in the month shown: the papers it is interested in and those it added
function listenOwn() {
  stopOwn?.();
  stopOwn = null;
  if (!db || !state.month || state.view !== "list" || !state.handle) {
    state.waiting.delete("own");
    ownArrived = Promise.resolve();
    return;
  }
  let done;
  ownArrived = new Promise((resolve) => { done = resolve; });
  state.waiting.add("own");
  stopOwn = fb.onSnapshot(interestRef(state.month, state.handle), LIVE, (snap) => {
    if (!fromServer("own", snap)) return;
    state.own = new Set(snap.get("papers") ?? []);
    state.keys = snap.get("keys") ?? {};
    arrived("own");
    done();
  }, (e) => { console.warn("interest", e); arrived("own"); done(); });
}

function arrived(name) {
  state.waiting.delete(name);
  saveMarks();
  render();
}

// The month as last seen, in this browser only: its counts, the logged-in handle's own interest and, for the month
// in progress, the papers added to it. The next visit shows them at once, until the live ones arrive.
function saveMarks() {
  if (state.waiting.size) return;  // not before every first snapshot is in
  const saved = { counts: Object.fromEntries(state.counts), own: [...state.own], handle: state.handle, subs: upcoming() ? state.subs : [] };
  store(`marks:${state.month}`, JSON.stringify(saved));
}

function readMarks(month) {
  try {
    const saved = JSON.parse(store(`marks:${month}`));
    if (!saved) return null;
    return { counts: new Map(Object.entries(saved.counts ?? {})), own: new Set(saved.handle === state.handle ? saved.own : []),
      subs: saved.subs ?? [] };
  } catch {
    return null;
  }
}

async function connect() {
  try {
    const [firebase, firestore] = await Promise.all(["app", "firestore"].map((m) => import(`${SDK}/firebase-${m}.js`)));
    fb = firestore;
    app = firebase.initializeApp(firebaseConfig);
    if (APP_CHECK_KEY && !["127.0.0.1", "localhost"].includes(location.hostname)) {  // before Firestore; not in previews or the site check
      const appCheck = await import(`${SDK}/firebase-app-check.js`);
      appCheck.initializeAppCheck(app, { provider: new appCheck.ReCaptchaV3Provider(APP_CHECK_KEY), isTokenAutoRefreshEnabled: true });
    }
    // Long-polling, not the default streaming with proxy auto-detection: in tests the default showed
    // another browser's change more than half a minute late after about 1 page load in 50. Long-polling, more
    // rarely, holds one until its waiting request ends, after 15 to 45 s (a shorter timeoutSeconds is ignored).
    db = fb.initializeFirestore(app, { experimentalForceLongPolling: true });
    dbReady();
    listen();  // counts are public: reading needs no sign-in
    render();  // the triangles work from here on
    // a logged-in reader may soon write: Firebase Auth, which writing needs, is fetched now and loaded on the first write
    if (state.handle) setTimeout(() => import(`${SDK}/firebase-auth.js`).catch(() => {}), 1000);
  } catch (e) {
    dbReady();
    offline = true;
    state.waiting.clear();
    render();
    console.warn(e);
    toast(UNAVAILABLE);
  }
}

// ---------------------------------------------------------------- writes

// Writes need a signed-in browser. Firebase Auth loads, and signs in anonymously, on the first write, not on load, so
// a reader who only reads never creates a Firebase user. Silent: no prompt; the handle, not this id, is what counts.
async function signedIn() {
  if (!db) return toast("Still connecting; try again in a moment."), false;
  // Writes started together (an interest and an added paper, quick clicks) share one sign-in: one Firebase user.
  signedIn.done ??= (async () => {
    const auth = await import(`${SDK}/firebase-auth.js`), user = auth.getAuth(app);
    await user.authStateReady();
    if (!user.currentUser) await auth.signInAnonymously(user);
  })();
  try {
    await signedIn.done;
    return true;
  } catch (e) {
    signedIn.done = null;  // the next write tries again
    console.warn(e);
    toast("Saving is unavailable right now; try again later.");
    return false;
  }
}

// Without a handle, open the login form and remember what to do once one is given.
function needHandle(action) {
  if (state.handle) return false;
  if ($("login").hidden) openPanel("login");
  else $("login-handle").focus();
  afterLogin = action;  // after opening, which forgets any earlier action
  return true;
}

// Interest in a paper of `month`, or none any more if this handle has it. After a login asked for by the
// click, the paper is scrolled to and its triangle focused.
async function toggleInterest(id, month) {
  if (needHandle(() => toggleInterest(id, month).then(() => {
    const up = rows.get(id)?.querySelector(".up");
    up?.scrollIntoView({ block: "center" });
    up?.focus({ preventScroll: true });
  }))) return;
  if (month !== state.month || writing.has(id)) return;
  writing.add(id);
  let slow;
  try {
    await ownArrived;  // after a login, its interest first: the click adds or removes as it should
    if (!(await signedIn()) || month !== state.month) return;
    // the change shows at once; if the server has not confirmed it in 3 s, say so
    slow = setTimeout(() => toast("Not saved yet: waiting for the connection."), 3000);
    const handle = state.handle, on = !mine(id);
    await setInterest(month, handle, id, on);
    if (!on) {
      clearTimeout(slow);
      toast("Interest removed.", () => setInterest(month, handle, id, true).catch((e) => { console.warn(e); toast("Could not undo."); }));
    }
  } catch (e) {
    console.warn(e);
    toast("Not saved; please try again.");
  } finally {
    clearTimeout(slow);
    writing.delete(id);
  }
}

// Edit a paper this handle added: the add form, filled with it, saves over it (its interest stays)
function editSubmission(p) {
  closeForm();
  form.editing = p.id;
  form.lookup = { doi: urlDoi(p.url) };  // no lookup unless the link changes
  const values = { url: p.url, title: p.title, journal: p.journal, authors: (p.authors || []).join(", "), date: p.date?.replaceAll("-", "/"), abstract: p.abstract };
  for (const [name, value] of Object.entries(values)) field(name).value = value || "";
  resetAnyway();
  fitAbstract();
  note("Editing the paper you added.");
  $("login").hidden = true;
  $("add").hidden = false;
  $("add").scrollIntoView({ block: "nearest" });
  field("title").focus({ preventScroll: true });
}

// Remove a paper this handle added: the paper, its count and its place in the handle's interest, in one batch
async function removeSubmission(p) {
  const month = state.month, handle = state.handle;
  if (!confirm(`Remove "${p.title}" from the list?`)) return;
  if (!(await signedIn())) return;
  try {
    const batch = fb.writeBatch(db);
    batch.delete(fb.doc(db, "months", month, "submissions", p.id));
    proveKey(batch, month, p.id);
    batch.set(interestRef(month, handle), { papers: fb.arrayRemove(p.id), added: fb.arrayRemove(p.id), keys: { [p.id]: fb.deleteField() },
      paper: p.id }, { merge: true });
    batch.set(fb.doc(db, "months", month), { counts: { [p.id]: fb.deleteField() }, paper: p.id }, { merge: true });
    await batch.commit();
  } catch (e) {
    console.warn(e);
    toast("Could not remove the paper.");
  }
}

// ---------------------------------------------------------------- login, past months

// localStorage, which may be off: read with one argument, write with two (null removes)
function store(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value);
  } catch {}
  return null;
}

function setHandle(handle) {
  state.handle = handle;
  store("handle", handle || null);
  if (!handle) forgetHandle();
  ownChanged();
}

// Another handle, or none: the month shown waits for that handle's interest, and a page of results shows that
// handle's (after a logout, nobody's)
function ownChanged() {
  Object.assign(search, { mine: null, mineNow: null, mineOf: "" });
  state.own = new Set();
  state.keys = {};
  listenOwn();
  render();
  refreshResults();
}

// After a logout, this browser keeps no trace of the handle: not in the login field, not in the saved copies.
function forgetHandle() {
  $("login-handle").value = "";
  try {
    for (const key of Object.keys(localStorage).filter((k) => k.startsWith("marks:"))) {
      const saved = JSON.parse(localStorage.getItem(key));
      localStorage.setItem(key, JSON.stringify({ ...saved, own: [], handle: "" }));
    }
  } catch {}
}

// A login or logout in another tab of this browser applies here too.
function handleChanged(event) {
  if (event.key !== "handle") return;
  const handle = (event.newValue || "").toLowerCase();
  state.handle = HANDLE.test(handle) ? handle : "";
  if (!state.handle) $("login-handle").value = "";
  if (state.view !== "list") go({});  // the handle's own pages close with it
  else ownChanged();
}

function login(event) {
  event.preventDefault();
  const handle = $("login-handle").value.trim().toLowerCase();  // handles are lower case: one spelling, one document
  if (!HANDLE.test(handle) || handle === RESERVED) {
    $("login-note").textContent = handle === RESERVED ? "This handle is reserved." : "A handle is 2–20 letters, digits or _.";
    $("login-note").classList.add("error");
    return $("login-handle").focus();
  }
  const action = afterLogin;
  setHandle(handle);
  closeLogin();
  action?.();
}

function closeLogin() {
  $("login").hidden = true;
  $("login-note").textContent = "";
  $("login-note").classList.remove("error");
  afterLogin = null;
  syncExpanded();
  $("login-open").focus({ preventScroll: true });
}

function toggleScoreNote(open = $("score-note").hidden) {
  $("score-note").hidden = !open;
  $("score-help").setAttribute("aria-expanded", open);
}

// "past": a drop-down of all months under the link, 6 a column; it covers the page instead of moving it.
function togglePast(open = $("past").hidden) {
  const past = $("past");
  if (!state.months.length) open = false;  // nothing to list yet
  if (open) {
    past.replaceChildren(...[...state.months].reverse().map((m) => {
      const current = m === state.month && state.view === "list";
      const a = Object.assign(el("a", current ? "current" : "", monthName(m)), { href: `?month=${m}` });
      if (current) a.setAttribute("aria-current", "page");
      a.addEventListener("click", link(() => { go({ month: m }); $("past-open").focus({ preventScroll: true }); }));
      return a;
    }));
  }
  past.hidden = !open;
  $("past-open").setAttribute("aria-expanded", open);
}

// ---------------------------------------------------------------- search

// Search every listed month in the browser, and the papers added so far to the month in progress. The month files load
// once, when the field first opens (about 100 KB a month); the added papers are read from Firestore and kept for
// COUNTS_KEPT, like the counts. Each paper's text is folded once (lower case, no accents: "meniere" finds "Ménière"). A paper matches when
// every word of the query is in its title, authors, journal, short name, DOI or abstract; a pasted link searches by its
// DOI. Papers with every word starting a word of the title or authors come first, then by Score. Each result shows its
// count (one read a month, kept for COUNTS_KEPT), and its triangle toggles the reader's interest as on the lists.
const fold = (text) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const queryWords = (query) => [...new Set(fold(query).split(/\s+/).filter(Boolean).map((w) => urlDoi(w) || w))];
const SEARCH_ROWS = 50;  // shown at first, so that typing stays quick on a slow phone; "show all" shows the rest
const search = { listed: null, added: null, addedAt: 0, mine: null, mineNow: null, mineOf: "", failed: false, counts: null, loadingCounts: null, countsAt: 0, pushed: false, frame: 0, timer: 0, all: false };
const COUNTS_KEPT = 5 * 60 * 1000;  // the month documents (counts, topics) are read once and kept this long: a click from
                                    // topic to topic or a new search reads nothing

// The open field grows with a query longer than its 10rem: its text is measured, in em, so the width follows the font size of
// a phone or a wider screen.
const ruler = document.createElement("canvas").getContext("2d");
function fitSearch() {
  const box = $("search"), style = getComputedStyle(box);
  ruler.font = `${style.fontSize} ${style.fontFamily}`;
  box.style.setProperty("--text-width", `${ruler.measureText(box.value || box.placeholder).width / parseFloat(style.fontSize)}em`);
}

// The field's text when the page sets it (an address, a search cleared) rather than the reader typing it
function setSearchText(text) {
  $("search").value = text;
  fitSearch();
}

// A paper as search and topic pages use it: its month, and its text, folded once, when a search first reads it (topic
// and interested pages never do): head, the title and authors; rest, everything else search looks in
function searchEntry(p, month) {
  return { p, month };
}
const headOf = (x) => (x.head ??= fold(`${x.p.title} ${(x.p.authors || []).join(" ")}`));
const restOf = (x) => (x.rest ??= fold(`${x.p.journal} ${x.p.venue_name || ""} ${x.p.short_name || ""} ${x.p.doi || urlDoi(x.p.url || "")} ${x.p.abstract || ""}`));

// The papers of every listed month, from their files: read once
function listedPapers() {
  search.listed ??= Promise.all([...state.months.map(monthData), loadTopics()]).then((files) => {
    files.pop();
    search.failed = files.some((f) => f.failed);
    if (search.failed) search.listed = null;  // tried again on the next search
    return files.flatMap((data, i) => items(data).map((p) => searchEntry(p, state.months[i])));
  });
  return search.listed;
}

// The papers added to the month in progress, with its document's counts and topics: one read of each, kept for COUNTS_KEPT
function addedPapers() {
  if (Date.now() - search.addedAt > COUNTS_KEPT) Object.assign(search, { added: null, addedAt: Date.now() });
  const month = addMonth();
  search.added ??= connected.then(async () => {
    if (!db || !month) return [];
    const [doc, snap] = await Promise.all([fb.getDoc(fb.doc(db, "months", month)),
      fb.getDocs(fb.query(fb.collection(db, "months", month, "submissions"), fb.orderBy("created"), fb.limit(200)))]);
    liveTopics(doc.get("tags"));
    (search.counts ??= new Map()).set(month, doc.get("counts") ?? {});
    return snap.docs.map((d) => {
      const s = d.data({ serverTimestamps: "estimate" });
      return searchEntry(addedPaper({ ...s, id: d.id, created: s.created?.toMillis() ?? Date.now() }), month);
    });
  }).catch((e) => { console.warn("papers added to the month in progress", e); search.added = null; return []; });
  return search.added;
}

// Every paper search and topic pages look in: the listed months, then the month in progress (a paper listed already
// is not repeated). The counts of the listed months load beside them, and show once in.
async function loadSearch() {
  if (Date.now() - search.countsAt > COUNTS_KEPT) Object.assign(search, { loadingCounts: null, countsAt: Date.now() });
  search.loadingCounts ??= connected.then(() => db && Promise.all(state.months.map((m) => fb.getDoc(fb.doc(db, "months", m)))))
    .then((docs) => {
      if (!docs) return;
      search.counts = new Map([...(search.counts ?? []), ...docs.map((d) => [d.id, d.get("counts") ?? {}])]);
      docs.forEach((d) => liveTopics(d.get("tags")));
      refreshResults();
    }, (e) => { console.warn("search counts", e); search.loadingCounts = null; });
  const [listed, added] = await Promise.all([listedPapers(), addedPapers()]), ids = new Set(listed.map((x) => x.p.id));
  return [...listed, ...added.filter((x) => !ids.has(x.p.id))];
}

// The logged-in handle's interest in every month search looks in, so that results show and toggle it as the lists do:
// one read a month, kept until the handle changes (its votes anywhere update it: setInterest). month -> Set of ids.
// Search and topic pages show results without it if it fails; the interested page says so.
function loadMine() {
  const handle = state.handle;
  if (!handle) return Promise.resolve(new Map());
  if (search.mineOf !== handle) Object.assign(search, { mine: null, mineNow: null, mineOf: handle });
  search.mine ??= connected.then(async () => {
    if (!db) return new Map();
    const months = [...state.months, addMonth()];
    const docs = await Promise.all(months.map((m) => fb.getDoc(interestRef(m, handle))));
    return new Map(docs.map((d, i) => [months[i], new Set(d.get("papers") ?? [])]));
  }).then((mine) => (handle === search.mineOf && (search.mineNow = mine), mine),
    (e) => { search.mine = null; throw e; });  // read again next time
  return search.mine;
}

const noMine = (e) => (console.warn("own interest", e), new Map());

// Typing: the results follow at the next frame. The first change adds a history entry; later ones update it, at most every
// 300 ms (Safari refuses more than 100 address changes in 30 s).
function searchInput() {
  fitSearch();
  const query = $("search").value;
  if (!state.months.length) return;  // the month index is not in yet
  if (!query.trim()) return clearSearch(false);
  search.all = false;
  cancelAnimationFrame(search.frame);
  search.frame = requestAnimationFrame(() => showSearch(query));
  clearTimeout(search.timer);
  const address = `?${new URLSearchParams({ q: query })}`;
  if (state.view === "search" || search.pushed) search.timer = setTimeout(() => history.replaceState(null, "", address), 300);
  else {
    history.pushState(null, "", address);
    search.pushed = true;
  }
}

// Back to the list the search started from: Back, if the search added the history entry; else that list by address
function clearSearch(focus = true) {
  setSearchText("");
  cancelAnimationFrame(search.frame);
  clearTimeout(search.timer);
  if (focus) $("search").focus({ preventScroll: true });
  if (state.view !== "search") return;
  if (search.pushed) return history.back();  // popstate routes to the list
  history.replaceState(null, "", state.month ? `?month=${state.month}` : "./");
  route();
}

// Where `word` occurs in the folded `text`: where it starts a word, if it does anywhere ("nat" in "Nature", not in
// "Jonathan"; `start`), else everywhere ("qtl" in "eQTL")
function find(text, word) {
  const at = [];
  for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) at.push(i);
  const starts = at.filter((i) => i === 0 || !/[\p{L}\p{N}]/u.test(text[i - 1]));
  return starts.length ? { at: starts, start: true } : { at, start: false };
}

// `text` with each word of the query marked, whatever its case or accents: found in the folded text, mapped back
function highlight(text, words) {
  let folded = text.toLowerCase(), from = null;  // from: folded index -> index in text, if the text is not ASCII
  if (/[^\x00-\x7f]/.test(text)) {
    folded = "";
    from = [];
    for (let i = 0; i < text.length; i++) {
      const f = fold(text[i]);
      folded += f;
      for (let k = 0; k < f.length; k++) from.push(i);
    }
  }
  const to = (i) => (from ? from[i] : i);
  const ranges = words.flatMap((w) => find(folded, w).at.map((i) => [to(i), to(i + w.length - 1) + 1])).sort((a, b) => a[0] - b[0]);
  const marked = [];  // ranges merged where they overlap
  for (const [s, e] of ranges) {
    if (marked.length && s <= marked.at(-1)[1]) marked.at(-1)[1] = Math.max(marked.at(-1)[1], e);
    else marked.push([s, e]);
  }
  const nodes = [];
  let pos = 0;
  for (const [s, e] of marked) {
    nodes.push(text.slice(pos, s), el("mark", "", text.slice(s, e)));
    pos = e;
  }
  nodes.push(text.slice(pos));
  return nodes.filter((n) => n !== "");
}

// A line of the abstract around the first word of the query that is not in the title or authors, or "". The abstract is
// tidied and folded once, when first needed.
function excerpt(paper, words) {
  const word = words.find((w) => !headOf(paper).includes(w));
  if (!word) return "";
  paper.abstract ??= tidyAbstract(paper.p.abstract || "");
  paper.abstractFolded ??= fold(paper.abstract);
  const text = paper.abstract, at = find(paper.abstractFolded, word).at[0];
  if (at === undefined) return "";
  const start = at > 70 ? text.indexOf(" ", at - 70) + 1 : 0, end = text.indexOf(" ", at + 110);
  return `${start ? "…" : ""}${text.slice(start, end < 0 ? undefined : end)}${end < 0 ? "" : "…"}`;
}

// A row of search, topic or interested results: the list's row, with the words marked (an author who matches is named
// even from the middle of a long list) and the month's list linked
function resultRow(paper, words) {
  const { p, month } = paper, li = createRow(p, month, (row) => voteInResult(p.id, month, row)), q = (sel) => li.querySelector(sel);
  const a = p.authors || [], middle = a.length > 4 ? a.slice(2, a.length === 100 ? undefined : -2) : [];
  const named = middle.filter((name) => words.some((w) => find(fold(name), w).start)).slice(0, 2);
  paintVote(li, p.id, month);
  q(".title").removeAttribute("id");  // the month's list, hidden, keeps the ids
  q(".title").replaceChildren(...highlight(p.title, words));
  q(".source").replaceChildren(...highlight(q(".source").textContent, words));
  q(".meta").replaceChildren(...highlight(authorLine(a, named), words));
  const list = Object.assign(el("a", "", `${monthName(month)} list`), { href: `?month=${month}` });
  list.addEventListener("click", link(() => go({ month })));
  q(".sub").prepend(list, " · ");
  const line = excerpt(paper, words);
  if (line) {
    const div = el("div", "excerpt");
    div.append(...highlight(line, words));
    q(".sub").after(div);
  }
  return li;
}

// A result's triangle and count, from the counts and own interest search keeps; `change`: a vote not yet confirmed
function paintVote(li, id, month, change = 0) {
  paintUp(li, Math.max(0, (search.counts?.get(month)?.[id] ?? 0) + change),
    (state.handle && search.mineOf === state.handle && search.mineNow?.get(month)?.has(id)) || false);
}

// Interest from a search or topic page, in any month: as on the lists, shown at once, undone if it fails
async function voteInResult(id, month, li) {
  if (needHandle(async () => { await loadMine(); refreshResults(); })) return;
  if (writing.has(id)) return;
  writing.add(id);
  try {
    const mine = await loadMine(), own = mine.get(month) ?? new Set(), on = !own.has(id), handle = state.handle;
    if (!(await signedIn())) return;
    mine.set(month, own);
    on ? own.add(id) : own.delete(id);
    paintVote(li, id, month, on ? 1 : -1);
    try {
      await setInterest(month, handle, id, on);
    } catch (e) {
      on ? own.delete(id) : own.add(id);
      throw e;
    } finally {
      paintVote(li, id, month);
    }
    if (!on) toast("Interest removed.", () => setInterest(month, handle, id, true).then(() => paintVote(li, id, month))
      .catch((e) => { console.warn(e); toast("Could not undo."); }));
  } catch (e) {
    console.warn(e);
    toast("Not saved; please try again.");
  } finally {
    writing.delete(id);
  }
}

// Results by month, newest first, then by Score
const newestFirst = (a, b) => b.month.localeCompare(a.month) || (b.p.p_pick ?? 0) - (a.p.p_pick ?? 0);

// A search, topic or interested page: what stands above its list, the list, what stands below. A page shown again (its
// counts or the reader's interest arriving, a login, another topic) keeps the rows it has: a row is built only for a
// paper not shown or other words to mark, a kept one gets its count, interest and topics, and a list of the same rows
// in the same order stays where it is, so open details stay open and nothing moves under a reader scrolling.
let resultRows = new Map();  // "month/id" -> the row shown
function showResults(above, entries, words = [], below = () => []) {
  const page = $("page"), old = page.querySelector(":scope > ol.list"), kept = resultRows, marked = words.join(" ");
  resultRows = new Map();
  const rows = entries.map((x) => {
    const key = `${x.month}/${x.p.id}`, had = kept.get(key);
    const li = had?.entry === x && had.marked === marked ? had : Object.assign(resultRow(x, words), { entry: x, marked });
    paintVote(li, x.p.id, x.month);
    paintTopics(li, x.p.id);
    resultRows.set(key, li);
    return li;
  });
  if (old && rows.length === old.children.length && rows.every((li, i) => li === old.children[i])) {
    for (const node of [...page.childNodes]) if (node !== old) node.remove();
    old.before(...above);
    old.after(...below(old));
  } else {
    const list = el("ol", "list");
    list.append(...rows);
    page.replaceChildren(...above, list, ...below(list));
  }
}

// The search, topic or interested page shown, again: after a login, with the handle's interest
function refreshResults() {
  if (state.view === "search") showSearch($("search").value);
  if (state.view === "topic") showTopic(new URLSearchParams(location.search).get("tag"));
  if (state.view === "interested") showInterested();
}

async function showSearch(query) {
  if (state.view !== "search") showPage("search", el("p", "page-head search-head", "Searching…"));
  const words = queryWords(query), [papers] = await Promise.all([loadSearch(), loadMine().catch(noMine)]);
  if (state.view !== "search" || $("search").value !== query) return;  // the reader typed on, or left
  const matches = papers.filter((x) => { const t = fold(topicsOf(x.p.id).join(" ")); return words.every((w) => headOf(x).includes(w) || restOf(x).includes(w) || t.includes(w)); })
    .map((x) => [words.every((w) => find(headOf(x), w).start), x])  // [first?, paper]
    .sort(([af, a], [bf, b]) => bf - af || (b.p.p_pick ?? 0) - (a.p.p_pick ?? 0) || b.month.localeCompare(a.month))
    .map(([, x]) => x);
  const n = matches.length, head = el("p", "page-head search-head", n
    ? `${papersText(n)} matching “${query.trim()}”` : `No papers matching “${query.trim()}”`);
  const above = [head];
  if (search.failed) above.push(el("p", "search-head hint error", "Some months did not load; try again later."));
  if (!n) above.push(el("p", "search-head hint", "Search looks in the titles, authors, journals, DOIs and abstracts of every month's list and of the papers added since."));
  showResults(above, search.all ? matches : matches.slice(0, SEARCH_ROWS), words, (list) => {
    if (n <= list.children.length) return [];
    const all = Object.assign(el("a", "dashed", `show all ${n}`), { href: "#" }), more = el("p", "search-head");
    all.addEventListener("click", link(() => { search.all = true; showSearch(query); }));
    more.append(all);
    return [more];
  });
}

// Every paper of a topic, newest month first, then by Score; the other topics above, to switch. The month in progress
// is included: its added papers may have topics before its list comes out.
async function showTopic(name) {
  if (state.view !== "topic") showPage("topic", el("p", "page-head search-head", "Loading…"));
  const [papers] = await Promise.all([loadSearch(), loadMine().catch(noMine)]);
  if (state.view !== "topic" || new URLSearchParams(location.search).get("tag") !== name) return;
  const sizes = new Map(topics.names.map((t) => [t, 0])), matches = [];  // one pass: every topic's size, and this topic's papers
  for (const x of papers) {
    for (const t of topicsOf(x.p.id)) {
      sizes.set(t, sizes.get(t) + 1);
      if (t === name) matches.push(x);
    }
  }
  matches.sort(newestFirst);
  const n = matches.length, head = el("p", "page-head search-head", `${papersText(n)} on `);
  head.append(el("b", "", name));
  const all = el("p", "search-head topic-bar");
  for (const t of topics.names) {
    const a = Object.assign(el("a", `tag${t === name ? " current" : ""}`, `${t} ${sizes.get(t)}`), { href: `?${new URLSearchParams({ tag: t })}` });
    if (t === name) a.setAttribute("aria-current", "page");
    a.addEventListener("click", link(() => go({ tag: t })));
    all.append(a);
  }
  showResults([head, all], matches);
}

// ---------------------------------------------------------------- pages of the logged-in handle

// The URL says what to show: ?q=words, ?user=h, ?interested=h, ?month=YYYY-MM, or nothing for the latest month (then named).
// The handle pages open only for the handle logged in here: nobody browses another reader's interest.
function route() {
  const q = new URLSearchParams(location.search), month = q.get("month"), own = (h) => h && state.handle && h.toLowerCase() === state.handle;
  const query = q.get("q") ?? "";
  if (query.trim()) {
    if ($("search").value !== query) setSearchText(query);
    return showSearch(query);
  }
  setSearchText("");
  search.pushed = false;
  clearTimeout(search.timer);  // a late address update of a search left
  if (q.get("tag")) return showTopic(q.get("tag"));
  if (own(q.get("user"))) return showUser();
  if (own(q.get("interested"))) return showInterested();
  return loadMonth(state.months.includes(month) || month === addMonth() ? month : state.months.at(-1));
}

// Every navigation adds a history entry, so Back returns to the previous month or page.
function go(params) {
  const search = String(new URLSearchParams(params));
  if (search !== location.search.slice(1)) history.pushState(null, "", `?${search}`);
  togglePast(false);
  return route();
}

function showPage(view, ...content) {
  state.view = view;
  listen();  // a handle's page shows no counts: the month's listeners stop
  closeForm();
  $("listview").hidden = true;
  $("page").hidden = false;
  $("page").replaceChildren(...content);
  renderBar();
}

async function showUser() {
  // the count is the link to the papers: "3 papers", a plain link, as it goes to another page
  const handle = state.handle, total = Object.assign(el("a", "", "…"), { href: `?interested=${handle}` }), table = el("div", "user");
  total.addEventListener("click", link(() => go({ interested: handle })));
  const change = Object.assign(el("a", "dashed change", "change"), { href: "#" }), name = el("span", "", handle);
  change.addEventListener("click", link(() => name.replaceWith(handleForm(handle, name))));
  name.append(" ", change);
  for (const [label, value] of [["handle", name], ["interested in", total]]) {
    const row = el("div", "row");
    row.append(el("span", "label", label), value);
    table.append(row);
  }
  showPage("user", table);
  try {
    const papers = await myPapers();
    if (state.view !== "user" || state.handle !== handle) return;
    total.textContent = papersText(papers.length);
  } catch (e) {
    console.warn(e);
    total.replaceWith(el("span", "", "unavailable"));
  }
}

// The user page's form for a new handle: on save, its interest and added papers move to it
function handleForm(from, shown) {
  const form = el("form", "handle-form"), input = Object.assign(el("input"), { value: from, maxLength: 20, ariaLabel: "New handle" });
  const save = Object.assign(el("button", "", "save"), { type: "submit" }), cancel = Object.assign(el("button", "", "cancel"), { type: "button" });
  const say = el("span", "hint");
  say.setAttribute("role", "status");
  cancel.addEventListener("click", () => form.replaceWith(shown));
  const actions = el("span", "actions");
  actions.append(save, " ", cancel);
  form.append(input, " ", actions, say);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const to = input.value.trim().toLowerCase();
    const problem = to === from ? "That is your handle already." : to === RESERVED ? "This handle is reserved."
      : !HANDLE.test(to) ? "A handle is 2–20 letters, digits or _." : "";
    if (problem) return (say.textContent = problem), say.classList.add("error");
    save.disabled = true;
    say.classList.remove("error");
    say.textContent = "Changing your handle…";
    try {
      const moved = await changeHandle(from, to);
      if (moved === null) return (say.textContent = "Someone uses this handle already."), say.classList.add("error");
      setHandle(to);
      go({ user: to });
      toast(`Your handle is now ${to}: ${papersText(moved)} moved with it.`);
    } catch (e) {
      console.warn(e);
      say.textContent = "The handle was not changed. Please try again later.";
      say.classList.add("error");
    } finally {
      save.disabled = false;
    }
  });
  setTimeout(() => input.select());
  return form;
}

// Move a handle's interest, month by month: a new document under the new handle, the old one deleted, in one batch;
// null if the new handle has interest already. The number of papers moved, the ones it added included.
async function changeHandle(from, to) {
  await connected;
  if (!db) throw new Error("Firestore is unavailable");
  const months = [...state.months, addMonth()];
  // a change cut short (closed tab, lost connection) leaves the new handle in use; trying the same change again finishes it
  const pending = JSON.stringify({ from, to }), resuming = store("handleChange") === pending;
  if (!resuming && (await Promise.all(months.map((m) => fb.getDoc(interestRef(m, to))))).some((d) => d.exists())) return null;
  if (!(await signedIn())) throw new Error("not signed in");
  store("handleChange", pending);
  const moved = await Promise.all(months.map(async (m) => {
    const d = await fb.getDoc(interestRef(m, from));
    if (!d.exists()) return 0;
    const batch = fb.writeBatch(db);
    batch.set(interestRef(m, to), d.data());
    batch.delete(d.ref);
    await batch.commit();
    return new Set([...(d.get("papers") ?? []), ...(d.get("added") ?? [])]).size;
  }));
  store("handleChange", null);
  return moved.reduce((a, b) => a + b, 0);
}

// The papers the logged-in handle is interested in, newest first: what its user page counts and its interested page lists
async function myPapers() {
  const [papers, mine] = await Promise.all([loadSearch(), loadMine()]);
  return papers.filter((x) => mine.get(x.month)?.has(x.p.id)).sort(newestFirst);
}

// The papers the handle is interested in, as search shows them: newest month first, each with its month's list linked.
// A triangle clicked here takes the interest back (the row stays, to click again) or gives it again.
async function showInterested() {
  const handle = state.handle;
  if (state.view !== "interested") showPage("interested", el("p", "page-head search-head", "Loading…"));
  let matches;
  try {
    matches = await myPapers();
  } catch (e) {
    console.warn(e);
    if (state.view === "interested") $("page").replaceChildren(el("p", "page-head search-head", "Unavailable right now; try again later."));
    return;
  }
  if (state.view !== "interested" || state.handle !== handle) return;
  const n = matches.length;
  showResults([el("p", "page-head search-head", n ? `${papersText(n)} you are interested in:`
    : "Nothing yet: click the triangle beside a paper.")], matches);
}

// ---------------------------------------------------------------- add a paper

const form = { lookup: {} };
const field = (name) => $(`add-${name}`);

// The line under the URL field: how the lookup went, or else what the field does
function note(message, error = false) {
  $("add-note").textContent = message;  // the URL field's placeholder says the rest fills in from it
  $("add-note").classList.toggle("error", error);
}

// The table's short name, Journal_FirstAuthor_Year_Keyword, made on submit: the surname from the DOI record, or else
// from the authors typed or pasted ("Žiga Avsec, …" -> "Avsec"), "NA" if neither
function formShortName(journal, title, url = "") {
  const typed = field("authors").value.split(",")[0].trim().split(/\s+/).at(-1) || undefined;
  return shortName(nameLabel(journal, url), form.lookup.surname || typed, formDate().slice(0, 4) || String(new Date().getFullYear()), title).slice(0, 150);
}

// The date field, shown as the site writes dates (2026/11/05), as stored: "2026/11/5" -> "2026-11-05"; "" if empty
const formDate = () => field("date").value.trim().split(/[-/]/).filter(Boolean).map((n, i) => (i ? n.padStart(2, "0") : n)).join("-");

// What is known about a DOI, in one shape, or null: Crossref has journals, bioRxiv and medRxiv; DataCite has
// Zenodo and arXiv. Each answers in well under a second; after 8 s a lookup gives up.
// The journals the run reads, by full name, as the site shows them: keep in step with sources.toml
const ABBR = { "nature": "Nature", "nature genetics": "NG", "nature communications": "NC",
  "nature reviews genetics": "NRG", "nature medicine": "NatMed", "nature human behaviour": "NatHumBehav",
  "science": "Science", "science translational medicine": "SciTranslMed", "cell": "Cell", "cell genomics": "CG",
  "american journal of human genetics": "AJHG" };
// The labels used before 2026-12 (sources.toml `aliases`), which papers added then may still carry
const OLD_ABBR = { "Nat Genet": "NG", "Nat Commun": "NC", "Nat Rev Genet": "NRG", "Nat Med": "NatMed",
  "Nat Hum Behav": "NatHumBehav", "Sci Transl Med": "SciTranslMed", "Cell Genom": "CG", "Am J Hum Genet": "AJHG" };
const abbreviate = (name) => ABBR[(name || "").toLowerCase().replace(/^the /, "")];

// JSON from a lookup service, or null if it fails or takes more than 8 s
// A lookup gives up 10 s after it starts (LOOKUP_MS): each of its asks waits at most 8 s, and never past that deadline
const LOOKUP_MS = 10000;
let deadline = null;
const timeout = () => AbortSignal.timeout(deadline ? Math.max(1, Math.min(8000, deadline - Date.now())) : 8000);
const getJson = (url) => fetch(url, { signal: timeout() }).then((r) => (r.ok ? r.json() : null)).catch(() => null);

// Where an abstract is looked up when Crossref has none, in the order abstract-sources.json gives, which the monthly
// run follows too (monthly/abstracts.py). The browser skips "nature": its pages refuse other sites.
const ABSTRACT_SOURCES = {
  // OpenAlex has many that Crossref lacks: its word index put back in order
  async openalex(doi) {
    const index = (await getJson(`https://api.openalex.org/works/doi:${encodeURIComponent(doi)}?select=abstract_inverted_index`))?.abstract_inverted_index;
    if (!index) return "";
    const words = [];
    for (const [word, places] of Object.entries(index)) for (const i of places) words[i] = word;
    return words.filter(Boolean).join(" ");
  },
  async europepmc(doi) {
    const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(`DOI:"${doi}"`)}&resultType=core&format=json&pageSize=1`;
    return stripTags((await getJson(url))?.resultList?.result?.[0]?.abstractText || "").replace(/\s+/g, " ").trim();
  },
  async pubmed(doi) {
    const eutils = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";
    const id = (await getJson(`${eutils}/esearch.fcgi?db=pubmed&retmode=json&term=${encodeURIComponent(`"${doi}"[doi]`)}`))?.esearchresult?.idlist?.[0];
    if (!id) return "";
    const xml = await fetch(`${eutils}/efetch.fcgi?db=pubmed&retmode=xml&id=${id}`, { signal: timeout() })
      .then((r) => (r.ok ? r.text() : "")).catch(() => "");
    return [...xml.matchAll(/<AbstractText[^>]*>([\s\S]*?)<\/AbstractText>/g)].map((m) => stripTags(m[1])).join(" ").replace(/\s+/g, " ").trim();
  },
  async semanticscholar(doi) {
    return (await getJson(`https://api.semanticscholar.org/graph/v1/paper/DOI:${encodeURIComponent(doi)}?fields=abstract`))?.abstract || "";
  },
};
let abstractOrder;
async function lookupAbstract(doi) {
  abstractOrder ??= getJson("abstract-sources.json").then((c) => c?.order || ["crossref", "openalex", "europepmc", "pubmed", "semanticscholar"]);
  // all asked at once; once one has the abstract, the ones before it in the order get 1.5 s more to answer, so that one that does not answer (Europe PMC, some days) does not hold up the rest.
  // crossref: metadata() asked it already.
  const found = [], asks = (await abstractOrder).filter((name) => ABSTRACT_SOURCES[name])
    .map((name, i) => ABSTRACT_SOURCES[name](doi).catch(() => "").then((text) => (found[i] = text || "")));
  const grace = Promise.any(asks.map((ask) => ask.then((text) => text || Promise.reject())))
    .then(() => new Promise((done) => setTimeout(done, 1500)), () => {});
  await Promise.race([Promise.all(asks), grace]);
  return found.find(Boolean) ?? "";  // the first in the order of those that have answered
}

async function metadata(doi) {
  const get = getJson;
  const date = (parts) => parts.filter(Boolean).map((n, i) => (i ? String(n).padStart(2, "0") : n)).join("-");
  const w = (await get(`https://api.crossref.org/works/${encodeURIComponent(doi)}`))?.message;
  if (w) {
    const dates = ["issued", "published-online", "posted", "published-print"].map((k) => w[k]?.["date-parts"]?.[0] ?? []);
    return {
      // issued may hold only the month of the print issue (Nat Genet: 2026-11) while online has the day
      title: stripTags(w.title?.[0] || ""), surname: w.author?.[0]?.family, date: date(dates.find((d) => d.length === 3 && d.every(Boolean)) ?? dates[0]),
      authors: (w.author || []).map((x) => [x.given, x.family].filter(Boolean).join(" ") || x.name).filter(Boolean),
      abstract: tidyAbstract(stripTags(w.abstract || "")),
      journal: w.type === "posted-content" || PREPRINT.test(doi) ? "Preprint"
        : abbreviate(w["container-title"]?.[0]) || w["short-container-title"]?.[0] || w["container-title"]?.[0] || "",
    };
  }
  const a = (await get(`https://api.datacite.org/dois/${encodeURIComponent(doi)}`))?.data?.attributes;
  if (!a) return null;
  const publisher = a.publisher?.name ?? a.publisher ?? "";
  return {
    title: a.titles?.[0]?.title || "", surname: a.creators?.[0]?.familyName || a.creators?.[0]?.name?.split(",")[0],
    date: ["Issued", "Available", "Submitted"].map((t) => a.dates?.find((d) => d.dateType === t)?.date?.slice(0, 10))
      .find((d) => /^\d{4}-\d\d-\d\d$/.test(d || "")) || String(a.publicationYear || ""),  // arXiv: Issued 2024, Submitted the day
    authors: (a.creators || []).map((c) => [c.givenName, c.familyName].filter(Boolean).join(" ") || c.name).filter(Boolean),
    abstract: stripTags(a.descriptions?.find((d) => d.descriptionType === "Abstract")?.description || ""),
    journal: a.types?.resourceTypeGeneral === "Preprint" || PREPRINT.test(`${publisher} ${doi}`) ? "Preprint" : a.container?.title || publisher,
  };
}

// A link without a DOI may still name its paper: a promise of the DOI, or null. A cell.com or ScienceDirect link has
// an Elsevier PII, which Crossref keeps, without punctuation, as an alternative id; a bioRxiv or medRxiv "early" or
// PDF link has the id without its DOI prefix (10.64898 since 2025, 10.1101 before).
function piiDoi(url) {
  const get = getJson;
  const rxiv = url.match(/(?:bio|med)rxiv\.org\/.*?(\d{4}\.\d\d\.\d\d\.\d{6,8})/i)?.[1];
  if (rxiv) {
    return (async () => {
      for (const prefix of ["10.64898", "10.1101"]) if (await get(`https://api.crossref.org/works/${prefix}/${rxiv}`)) return `${prefix}/${rxiv}`;
      return "";
    })();
  }
  const pii = url.match(/\/(S\d{4}-?\d{3}[\dX](?:\(\d\d\)|\d\d)\d{5}-?[\dX])(?:[/?#]|$)/i)?.[1];  // any cell.com or ScienceDirect path
  if (!pii) return null;
  const id = pii.replace(/[^\dXS]/gi, "").toUpperCase();
  return get(`https://api.crossref.org/works?filter=alternative-id:${id},prefix:10.1016&rows=1&select=DOI`)
    .then((d) => d?.message?.items?.[0]?.DOI?.toLowerCase() ?? "");
}

// A PubMed link: a promise of its paper's DOI, or null.
// NCBI's esummary first (CORS, ~0.2 s), asked again a second later if it refuses (it takes 3
// asks a second from an address), then Europe PMC (~0.5 s, but now and then no answer for 10 s or more).
function pubmedDoi(url) {
  const id = url.match(/(?:pubmed\.ncbi\.nlm\.nih\.gov\/|ncbi\.nlm\.nih\.gov\/pubmed\/)(\d+)/i)?.[1];
  if (!id) return null;
  return (async () => {
    for (const wait of [0, 1000]) {
      await new Promise((done) => setTimeout(done, wait));
      const answer = await getJson(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json&id=${id}`);
      if (!answer) continue;
      const doi = answer.result?.[id]?.articleids?.find((x) => x.idtype === "doi")?.value;
      if (doi) return doi.toLowerCase();
      break;  // NCBI knows no DOI for it: Europe PMC may
    }
    const query = `EXT_ID:${id} AND SRC:MED`;
    const hit = (await getJson(`https://www.ebi.ac.uk/europepmc/webservices/rest/search?format=json&resultType=lite&query=${encodeURIComponent(query)}`))?.resultList?.result?.[0];
    return hit?.doi?.toLowerCase() ?? "";
  })();
}

// Text pasted from a PDF: lines joined, a word broken by a hyphen at a line end rejoined (only before a lower-case
// letter, so "single-\ncell" loses its hyphen too: rare in titles and abstracts, and easy to fix).
const joinLines = (t) => t.replace(/\u00ad/g, "").replace(/(\p{Ll})-[ \t]*\r?\n\s*(?=\p{Ll})/gu, "$1").replace(/\s+/g, " ").trim();
const PASTED = {
  title: joinLines,
  abstract: (t) => joinLines(t).replace(/^abstract[\s.:]*/i, ""),
  // "Žiga Avsec1,2,*, Natasha Latysheva1 and Jun Cheng†" -> "Žiga Avsec, Natasha Latysheva, Jun Cheng"
  authors: (t) => t.replace(/(\p{L}\.?)[\d⁰¹²³⁴-⁹*†‡§¶#✉]+(?:,[\d⁰¹²³⁴-⁹*†‡§¶#✉]+)*/gu, "$1")
    .split(/\s*(?:[,;\n]|\band\b|&)\s*/).map((a) => a.replace(/\s+/g, " ").trim()).filter(Boolean).join(", "),
};

// On a pasted or changed URL: fill the empty fields from the DOI's record, and say how it went. Whatever is
// filled can be edited; nothing found leaves the form to be typed by hand.
// The URL field as a URL: a bare DOI becomes its doi.org link; a link copied from an email or a feed loses its
// tracking (?utm_source=…&mc_cid=…, #…), and a bioRxiv or medRxiv PDF or full text becomes its abstract page
const TRACKING = /^(utm_|mc_|_hs|mkt_tok$|fbclid$|gclid$|cmpid$)/i;
function linkValue() {
  const value = field("url").value.trim().replace(/^(?:doi:\s*)?(10\.\d{4,9}\/\S+)$/i, "https://doi.org/$1");
  let u;
  try { u = new URL(httpUrl(value)); } catch { return value; }
  for (const key of [...u.searchParams.keys()].filter((k) => TRACKING.test(k))) u.searchParams.delete(key);
  u.hash = "";
  if (/(^|\.)(bio|med)rxiv\.org$/i.test(u.hostname)) u.pathname = u.pathname.replace(/\.full(\.pdf)?(\+html)?$/i, "");
  return u.href;
}

async function lookUp() {
  const url = linkValue(), pii = !urlDoi(url) && (pubmedDoi(url) ?? piiDoi(url)), before = $("add-note").textContent;
  if (pii) looking(true);
  const doi = urlDoi(url) || (pii && (await pii)) || "";
  if (linkValue() !== url) return;
  if (doi === form.lookup.doi) return pii && (looking(false), note(before));  // the same paper again: as it was
  form.lookup = { doi };
  if (!url || !doi) {
    looking(false);
    return note(url ? "No DOI found for this link: type the title, journal and abstract (a DOI fills them in)." : "");
  }
  looking(true);
  const m = await metadata(doi);
  if (form.lookup.doi !== doi) return;  // the URL changed meanwhile
  if (!m) {
    looking(false);
    return note("Nothing found for this DOI: type the title, journal and abstract.");
  }
  // the fields found fill at once; an abstract that Crossref lacks may take seconds more (one source after another)
  form.lookup = { doi, url, surname: m.surname };
  for (const [name, value] of [["title", m.title], ["journal", m.journal], ["authors", m.authors.join(", ")], ["date", m.date.replaceAll("-", "/")]]) {
    if (!field(name).value.trim() && value) field(name).value = value;
  }
  if (!m.abstract && !field("abstract").value.trim()) {
    looking(true, "abstract");
    m.abstract = tidyAbstract(await lookupAbstract(doi));
    if (form.lookup.doi !== doi) return;
  }
  if (!field("abstract").value.trim() && m.abstract) field("abstract").value = m.abstract;
  looking(false);
  fitAbstract();
  note(field("abstract").value.trim() ? "Filled from the DOI; edit anything that is off." : "Filled from the DOI, which has no abstract: paste it from the paper.");
  const copy = await findCopy({ url, doi, title: field("title").value }).catch(() => null);  // warn before the rest is typed
  if (copy && form.lookup.doi === doi) note(`Filled from the DOI. ${copy.message}`, true);
}

// While a lookup runs: "Looking up…" under the URL, the fields it will fill marked as waiting, and its progress
// (--p, 0 to 1 over the 10 s it may take) shown on the form; done, it shows full for a moment, then goes
let progress = null;
function looking(on, only) {
  if (on) note("Looking up…");
  for (const name of ["title", "journal", "authors", "date", "abstract"]) {
    field(name).classList.toggle("waiting", on && (!only || name === only) && !field(name).value.trim());
  }
  const box = $("add");
  if (on && !progress) {
    const start = Date.now();
    deadline = start + LOOKUP_MS;
    const step = () => { box.style.setProperty("--p", Math.min(1, (Date.now() - start) / LOOKUP_MS)); progress.frame = requestAnimationFrame(step); };
    progress = { frame: requestAnimationFrame(step) };
    box.style.setProperty("--p", 0);
    box.classList.add("busy");
  } else if (!on && progress) {
    cancelAnimationFrame(progress.frame);
    progress = deadline = null;
    box.style.setProperty("--p", 1);
    setTimeout(() => progress || box.classList.remove("busy"), 400);
  }
}

// Where this paper is already: on any month's list (its added papers included) or added to the month in progress,
// matched by link, DOI or title (ignoring case and punctuation). null if nowhere; `here`: added to the month in progress.
// Listed months come from their data files; the month in progress from the papers its page lists, under the form.
async function findCopy({ url, doi, title }) {
  const t = plainTitle(title), months = [...state.months].reverse();  // newest list first
  const same = (p) => (url && p.url === url) || (doi && (p.doi || urlDoi(p.url)) === doi) || (t && plainTitle(p.title) === t);
  if (state.subs.some((s) => s.id !== form.editing && same(s))) {  // the paper being edited is not a copy of itself
    return { here: true, message: `Someone has added this paper to ${monthName(addMonth())} already: it is listed below.` };
  }
  const lists = await Promise.all(months.map(monthData));
  const i = months.findIndex((m, k) => lists[k].papers.some(same) || Object.values(lists[k].added_papers || {}).some(same));
  return i < 0 ? null : { message: `This paper is on the ${monthName(months[i])} list already.` };
}

const submitLabel = () => (form.editing ? "save" : "add");
function resetAnyway() {
  form.anyway = null;
  $("add").querySelector("button[type=submit]").textContent = submitLabel();
  $("add-cancel").textContent = form.editing ? "cancel" : "clear";
  $("add-also").hidden = !!form.editing;  // an edit keeps the paper's interest as it is
  $("add-warn").textContent = "";
}

// The abstract box grows with its text, filled, pasted or typed, up to 60% of the screen; then it scrolls
function fitAbstract() {
  const box = field("abstract");
  box.style.height = "";
  if (box.value) box.style.height = `${Math.min(box.scrollHeight + box.offsetHeight - box.clientHeight, innerHeight * 0.6)}px`;
}

// A paper on an earlier list may still be added: the first "add" warns, next to the button, and a second one adds it
function warnOnce(message) {
  form.anyway = message;
  $("add").querySelector("button[type=submit]").textContent = `${submitLabel()} anyway`;
  $("add-warn").textContent = message;
  if ($("add-note").textContent.includes(message)) note("Filled from the DOI.");  // said once, by the button
}

async function submitPaper(event) {
  event.preventDefault();
  if (form.busy) return;  // one at a time: a second click or Enter while the first is saving would add the paper twice
  const button = $("add").querySelector("button[type=submit]"), label = button.textContent;
  form.busy = button.disabled = true;
  button.textContent = form.editing ? "saving…" : "adding…";
  try {
    await addPaper();
  } finally {
    form.busy = button.disabled = false;
    if (button.textContent.endsWith("…")) button.textContent = label;  // unless a reset or a warning has relabelled it
  }
}

async function addPaper() {
  await form.pending;  // leaving the URL field for "add" starts a lookup: let it fill the form first
  const paper = { journal: field("journal").value.trim(), title: field("title").value.trim(), url: linkValue() };
  paper.short_name = formShortName(paper.journal, paper.title, paper.url);
  // optional: authors, abstract and date, so an added paper shows like the others
  const authors = field("authors").value.split(/\s*[,;]\s*/).filter(Boolean).slice(0, 300), abstract = field("abstract").value.trim();
  Object.assign(paper, authors.length ? { authors } : {}, abstract ? { abstract: abstract.slice(0, 10000) } : {},
    formDate() ? { date: formDate() } : {});
  if (needHandle(() => { $("add").hidden = false; $("add").requestSubmit(); })) return;  // the form keeps its fields while the login shows
  if (!httpUrl(paper.url)) return note("Enter a DOI (10.…) or a link starting with http:// or https://.", true);
  // a link without a DOI (cell.com) whose DOI the lookup found is stored as a DOI link: the run and the duplicate check use it
  if (!urlDoi(paper.url) && form.lookup.doi && form.lookup.url === paper.url) paper.url = `https://doi.org/${form.lookup.doi}`;
  const month = addMonth(), handle = state.handle;
  try {
    const copy = await findCopy({ url: paper.url, doi: urlDoi(paper.url), title: paper.title });
    if (copy?.here) return note(copy.message, true);
    if (copy && form.anyway !== copy.message) return warnOnce(copy.message);
    if (!(await signedIn())) return;
    if (form.editing) {  // a field left empty is removed from the paper
      const batch = fb.writeBatch(db);
      batch.update(fb.doc(db, "months", month, "submissions", form.editing),
        { authors: fb.deleteField(), abstract: fb.deleteField(), date: fb.deleteField(), ...paper });
      proveKey(batch, month, form.editing);
      await batch.commit();
      closeForm();
      return toast("Saved.");
    }
    // the paper, without the adder's handle, its key, and the paper among the handle's added papers, in one batch;
    // no interest: the model learns from added papers, and the paper sits among the model's by its Score
    const ref = fb.doc(fb.collection(db, "months", month, "submissions")), batch = fb.writeBatch(db), key = newKey();
    batch.set(ref, { ...paper, created: fb.serverTimestamp() });
    batch.set(keyRef(month, ref.id), { key });
    batch.set(interestRef(month, handle), { added: fb.arrayUnion(ref.id), keys: { [ref.id]: key }, paper: ref.id }, { merge: true });
    await batch.commit();
    // "I also want to upvote this paper": the reader's ▲ on it too, a write of its own (the rules take a new paper without interest)
    const interested = $("add-interest").checked && await setInterest(month, handle, ref.id, true).then(() => true, (e) => (console.warn("interest", e), false));
    closeForm();
    $("add-open").focus({ preventScroll: true });
    toast(`Added to ${monthName(month)}${interested ? ", with your interest" : ""}; it gets a Score on ${monthName(nextMonth(month))}/10.`);
  } catch (e) {
    console.warn(e);
    note(`The paper was not ${form.editing ? "saved" : "added"}. Please try again later.`, true);
  }
}

function closeForm() {
  $("add").hidden = !upcoming();
  $("add").reset();
  form.lookup = {};
  form.editing = null;
  resetAnyway();
  fitAbstract();
  looking(false);
  note("");
  syncExpanded();
}

// Show one of the two forms (login, add), or hide it if it is open.
function openPanel(name) {
  const other = name === "add" ? "login" : "add";
  if (!(other === "add" && upcoming())) $(other).hidden = true;  // the next month's page keeps its form under the login
  $(name).hidden = !$(name).hidden;
  afterLogin = null;  // the login opened or closed by hand: nothing waits for it
  syncExpanded();
  if (!$(name).hidden) $(name).querySelector("input").focus();
}

// ---------------------------------------------------------------- controls

// The table's link, one form for every paper: https://doi.org/<DOI>, whether the paper came with a DOI or a publisher's
// or preprint server's link (version and tracking parameters dropped); a link that shows no DOI stays as it is.
const tableUrl = (p) => { const doi = (p.doi || urlDoi(p.url || "")).toLowerCase(); return doi ? `https://doi.org/${doi}` : p.url; };

// The list as shown, as the four-column table: tab-separated, pastes into a spreadsheet. Rows go by journal, in the
// fixed order of JOURNAL_ORDER (any other journal after them, A to Z; preprints last), then by date, oldest first; a
// date given only to the month or year comes first in it.
const JOURNAL_ORDER = ["Nature", "Science", "Cell", "NG", "NatMed", "NRG", "NatHumBehav", "SciTranslMed", "AJHG", "CG", "NC",
  "PNAS"];
const journalRank = (j) => (j === "Preprint" ? JOURNAL_ORDER.length + 1 : JOURNAL_ORDER.includes(j) ? JOURNAL_ORDER.indexOf(j) : JOURNAL_ORDER.length);
const byJournalDate = (a, b) => journalRank(a.journal) - journalRank(b.journal) || a.journal.localeCompare(b.journal)
  || (a.date || "").localeCompare(b.date || "") || a.title.localeCompare(b.title);
function tableText(shown) {
  return [TABLE_HEADER, ...[...shown].sort(byJournalDate).map((p) => [p.journal, p.short_name, p.title, tableUrl(p)])]
    .map((row) => row.map((cell) => String(cell).replace(/\s+/g, " ")).join("\t")).join("\n");
}

function downloadTable() {
  const a = Object.assign(el("a"), {
    href: URL.createObjectURL(new Blob([`${tableText(visible())}\n`], { type: "text/tab-separated-values" })),
    download: `statgenpapers-${state.month}.tsv`,
  });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function copyTable() {
  const shown = visible(), text = tableText(shown);
  try {
    await navigator.clipboard.writeText(text);
    toast(`Copied ${papersText(shown.length)}: ${TABLE_HEADER.join(", ")}.`);
  } catch {
    toast("Copying is blocked in this browser.");
  }
}

async function init() {
  const saved = (store("handle") || "").toLowerCase();
  if (HANDLE.test(saved)) state.handle = saved;
  // The month index and the file of the month to show were started by index.html, before this file loaded
  const index = (early.index ?? fetch("data/index.json", { cache: "no-cache" }).then((r) => r.json())).catch(() => ({ months: [] }));
  connect();  // in parallel with the month index; listening starts once a month is shown
  $("copy").addEventListener("click", link(copyTable));
  $("download").addEventListener("click", link(downloadTable));
  $("add-open").addEventListener("click", link(async () => {
    if (!state.months.length) return toast("There is no list to add to yet.");
    if (!upcoming()) await go({ month: addMonth() });
    $("login").hidden = true;
    $("add").hidden = false;
    field("url").focus();
  }));
  $("add-cancel").addEventListener("click", () => { closeForm(); field("url").focus(); });  // clears the form
  $("add").addEventListener("submit", submitPaper);
  $("login-open").addEventListener("click", link(() => {
    if (!state.handle) return openPanel("login");
    setHandle("");
    if (state.view === "user" || state.view === "interested") go({});  // the handle's own pages close with it
  }));
  $("login-cancel").addEventListener("click", closeLogin);
  $("login").addEventListener("submit", login);
  $("past-open").addEventListener("click", link(() => togglePast()));
  $("me").addEventListener("click", link(() => go({ user: state.handle })));
  $("interested-open").addEventListener("click", link(() => go({ interested: state.handle })));
  $("latest").addEventListener("click", link(() => go({})));
  $("score-help").addEventListener("click", link(() => toggleScoreNote()));
  $("search").addEventListener("focus", () => state.months.length && loadSearch());  // the month files load while the reader types
  $("search").addEventListener("input", searchInput);
  $("search").addEventListener("keydown", (e) => {
    if (e.key === "Escape") {  // clears the search, then closes the field
      e.preventDefault();
      $("search").value ? clearSearch() : $("search").blur();
    }
    if (e.key === "Enter") $("search").blur();  // a phone's keyboard closes; the results stay
  });
  // a click outside a pop-up, or Escape, closes it
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".links .menu")) togglePast(false);
    if (!e.target.closest("#score-note, #score-help")) toggleScoreNote(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      // closing a pop-up puts the focus back on its link
      for (const [pop, opener, close] of [["past", "past-open", togglePast], ["score-note", "score-help", toggleScoreNote]]) {
        if ($(pop).hidden) continue;
        const inside = $(pop).contains(document.activeElement);
        close(false);
        if (inside) $(opener).focus();
      }
    }
    // "/" opens the search field, as on many sites
    if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.target.matches?.("input, textarea")) {
      e.preventDefault();
      $("search").focus();
    }
    // links that act like buttons (href="#") answer Space as buttons do
    if (e.key === " " && e.target.matches?.('a[href="#"]')) { e.preventDefault(); e.target.click(); }
  });
  // the toast stays while the pointer or focus is on it
  for (const [type, handler] of [["mouseenter", () => clearTimeout(toast.timer)], ["focusin", () => clearTimeout(toast.timer)],
    ["mouseleave", startToast], ["focusout", startToast]]) $("toast").addEventListener(type, () => $("toast").childNodes.length && handler());
  // a lookup in flight is awaited by submitPaper, so its last note cannot overwrite the submit's
  for (const [name, tidy] of Object.entries(PASTED)) {  // text pasted from a PDF goes in tidied
    field(name).addEventListener("paste", (event) => {
      const text = event.clipboardData?.getData("text/plain");
      if (!text) return;
      event.preventDefault();
      const input = field(name);
      input.setRangeText(tidy(text), input.selectionStart, input.selectionEnd, "end");
      if (name === "abstract") fitAbstract();
    });
  }
  field("abstract").addEventListener("input", fitAbstract);
  $("add").addEventListener("input", () => form.anyway && resetAnyway());  // an edited form is checked afresh
  if (matchMedia("(max-width: 640px)").matches) field("url").placeholder = "[doi.org/…] [nature.com/…] [pubmed…/…]";  // a phone's width: the examples only
  $("add").addEventListener("input", (e) => e.target.classList.remove("waiting"));  // typed into: not waiting for the lookup
  field("url").addEventListener("change", () => { form.pending = lookUp(); });
  field("url").addEventListener("paste", () => setTimeout(() => { form.pending = lookUp(); }));  // a pasted URL is looked up at once

  state.months = (await index).months;
  if (!state.months.length) {
    $("list").replaceChildren(el("li", "empty", "No lists yet."));
    return;
  }
  holdWhilePressed();
  addEventListener("popstate", route);
  addEventListener("storage", handleChanged);
  addEventListener("resize", syncAccountSep, { passive: true });
  // the "|" before the search field hides while the field is on the next line: open, on a phone
  new ResizeObserver(() => $("search-sep").classList.toggle("wrapped",
    $("search").getBoundingClientRect().top >= $("search-sep").getBoundingClientRect().bottom)).observe($("search").closest("nav"));
  await route();
}

init();
