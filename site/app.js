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
  view: "list",       // "list" (a month), "search", "readers", or "user" or "interested" (pages of the logged-in handle)
  reader: undefined,  // the logged-in handle's row on the readers page: { id, name }, null if not listed, undefined until known
  waiting: new Set(),  // first snapshots not yet in: "counts", "own" (logged in), "subs" (the month in progress)
};
const rows = new Map();  // paper id -> <li>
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
async function setInterest(month, handle, id, on) {
  const batch = fb.writeBatch(db);
  batch.set(interestRef(month, handle), { papers: on ? fb.arrayUnion(id) : fb.arrayRemove(id), paper: id }, { merge: true });
  batch.set(fb.doc(db, "months", month), { counts: { [id]: fb.increment(on ? 1 : -1) }, paper: id }, { merge: true });
  await batch.commit();
  bump(handle, { interested: on ? 1 : -1 });
}

// ---------------------------------------------------------------- readers page
// readers/all: one public document, { rows: { reader id: { name, added, interested } } }, read once a visit of the
// readers page and never on the list. Only readers who chose to be listed, under a name that is not their handle; the
// handle's id and name are in profiles/{handle}, which only its exact handle reads (like its interest).
const readersRef = () => fb.doc(db, "readers", "all");
const profileRef = (handle) => fb.doc(db, "profiles", handle);
const newReaderId = () => newKey().slice(0, 16);
const NAME = /^[A-Za-z0-9_. -]{2,24}$/;

// The logged-in handle's row, if listed: from this browser's copy, else one read of its profile
async function loadReader(handle = state.handle) {
  if (!handle) return (state.reader = null);
  const saved = store(`reader:${handle}`);
  if (saved) {
    try {
      const reader = JSON.parse(saved);
      if (handle === state.handle) state.reader = reader;
      return reader;
    } catch {}
  }
  await connected;
  if (!db || handle !== state.handle) return null;
  try {
    const d = await fb.getDoc(profileRef(handle));
    const reader = d.exists() ? { id: d.get("id"), name: d.get("name") } : null;
    store(`reader:${handle}`, JSON.stringify(reader));
    if (handle === state.handle) state.reader = reader;
    return reader;
  } catch (e) {
    console.warn("profile", e);
    return null;
  }
}

// After a write of a listed handle, its row moves by the same step: best effort, after the write itself. A missed
// step is set right when the handle opens its own page, which recounts.
async function bump(handle, change) {
  const reader = await loadReader(handle);
  if (!reader) return;
  const update = { id: reader.id };
  for (const [field, step] of Object.entries(change)) if (step) update[`rows.${reader.id}.${field}`] = fb.increment(step);
  fb.updateDoc(readersRef(), update).catch((e) => console.warn("readers", e));
}

// Every month's interest document of the handle: what it is interested in and what it added. One read a month.
const interestDocs = (handle) => Promise.all([...state.months, addMonth()].map((m) => fb.getDoc(interestRef(m, handle)).then((d) => [m, d])));

// Its true counts, from those documents: papers interested in, and papers added (removed ones are gone from both)
function totals(docs) {
  let added = 0, interested = 0;
  for (const [, d] of docs) {
    added += (d.get("added") ?? []).length;
    interested += (d.get("papers") ?? []).length;
  }
  return { added, interested };
}

// The handle's row, written whole: on listing, renaming, or when its recount differs from the row
async function writeRow(reader, counts) {
  const batch = fb.writeBatch(db);
  batch.set(readersRef(), { rows: { [reader.id]: { name: reader.name, ...counts } }, id: reader.id }, { merge: true });
  await batch.commit();
}

async function showReaders() {
  const box = el("div", "readers"), heading = el("p", "page-head", "Readers");
  box.append(el("p", "empty", "Loading…"));
  showPage("readers", heading, box);
  let rows;
  try {
    await connected;
    if (!db) throw new Error("Firestore is unavailable");
    const [d] = await Promise.all([fb.getDoc(readersRef()), loadReader()]);
    rows = Object.entries(d.get("rows") ?? {}).map(([id, r]) => ({ id, ...r }));
  } catch (e) {
    console.warn(e);
    box.replaceChildren(el("p", "empty", "Unavailable right now; try again later."));
    return;
  }
  if (state.view !== "readers") return;
  rows.sort((a, b) => b.added - a.added || b.interested - a.interested || a.name.localeCompare(b.name));
  const me = state.reader?.id;
  heading.textContent = `${rows.length} reader${rows.length === 1 ? "" : "s"} listed, by papers added:`;
  const table = el("table", "readers-table"), head = el("tr");
  head.append(el("th", "rank", "#"), el("th", "", "reader"), el("th", "num", "added"), el("th", "num", "interested"));
  table.append(Object.assign(el("thead"), {}), el("tbody"));
  table.tHead.append(head);
  let rank = 0, last = null;
  rows.forEach((r, i) => {
    if (!last || r.added !== last.added || r.interested !== last.interested) rank = i + 1;  // ties share a rank
    last = r;
    const tr = el("tr", r.id === me ? "me" : "");
    const cell = (value, href, view) => {
      const td = el("td", "num");
      if (!href) return (td.textContent = value), td;
      const a = Object.assign(el("a", "", value), { href });
      a.addEventListener("click", link(() => go(view)));
      td.append(a);
      return td;
    };
    // your own counts link to your pages, as on the handle page; nobody browses another reader's interest
    const own = r.id === me;
    tr.append(el("td", "rank", String(rank)), el("td", "", own ? `${r.name} (you)` : r.name),
      cell(String(r.added), own && `?user=${state.handle}`, { user: state.handle }),
      cell(String(r.interested), own && `?interested=${state.handle}`, { interested: state.handle }));
    table.tBodies[0].append(tr);
  });
  const note = el("p", "hint readers-note");
  if (!state.handle) note.textContent = "Readers choose to be listed, under a name of their choice, on their handle page.";
  else if (!me) {
    const join = Object.assign(el("a", "", "your handle page"), { href: `?user=${state.handle}` });
    join.addEventListener("click", link(() => go({ user: state.handle })));
    note.append("You are not listed; choose a name on ", join, ".");
  } else note.textContent = "Listed by your choice; you can rename or leave on your handle page.";
  box.replaceChildren(...(rows.length ? [table] : [el("p", "empty", "Nobody is listed yet.")]), note);
}

// On the handle page: listed or not, and a form to choose a name, rename, or leave
function readerRow(handle, docs) {
  const value = el("span");
  let acted = false;  // once the reader lists, renames or leaves here, the recount below writes nothing
  const draw = () => {
    if (state.handle !== handle) return;
    const r = state.reader, action = (text, run) => {
      const a = Object.assign(el("a", "dashed change", text), { href: "#" });
      a.addEventListener("click", link(run));
      return a;
    };
    if (!r) value.replaceChildren("not listed", " ", action("be listed", () => value.replaceChildren(nameForm())));
    else value.replaceChildren(`as ${r.name}`, " ", action("rename", () => value.replaceChildren(nameForm(r.name))), " ",
      action("leave", leave));
  };
  const leave = async () => {
    const r = state.reader;
    acted = true;
    try {
      if (!(await signedIn())) return;
      const batch = fb.writeBatch(db);
      batch.set(readersRef(), { rows: { [r.id]: fb.deleteField() }, id: r.id }, { merge: true });
      batch.delete(profileRef(handle));
      await batch.commit();
      state.reader = null;
      store(`reader:${handle}`, "null");
      toast("You are no longer listed on the readers page.");
      draw();
    } catch (e) {
      console.warn(e);
      toast("Not saved; please try again.");
    }
  };
  const nameForm = (from = "") => {
    const form = el("form", "handle-form"), input = Object.assign(el("input"), { value: from, maxLength: 24, ariaLabel: "Name on the readers page" });
    const save = Object.assign(el("button", "", "save"), { type: "submit" }), cancel = Object.assign(el("button", "", "cancel"), { type: "button" });
    const say = el("span", "hint");
    say.setAttribute("role", "status");
    cancel.addEventListener("click", draw);
    const actions = el("span", "actions");
    actions.append(save, " ", cancel);
    form.append(input, " ", actions, say);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const name = input.value.trim().replace(/\s+/g, " ");
      const problem = !NAME.test(name) ? "A name is 2–24 letters, digits, spaces, _ . or -."
        : name.toLowerCase().replace(/ /g, "_") === handle ? "Choose a name that is not your handle: anyone who knows a handle can act as it." : "";
      if (problem) return (say.textContent = problem), say.classList.add("error");
      save.disabled = true;
      say.classList.remove("error");
      acted = true;
      try {
        if (!(await signedIn())) return;
        const others = (await fb.getDoc(readersRef())).get("rows") ?? {};
        const id = state.reader?.id ?? newReaderId();
        if (Object.entries(others).some(([k, r]) => k !== id && r.name.toLowerCase() === name.toLowerCase())) {
          return (say.textContent = "Someone is listed under this name already."), say.classList.add("error");
        }
        const reader = { id, name };
        await fb.setDoc(profileRef(handle), reader);
        await writeRow(reader, totals(await docs));
        state.reader = reader;
        store(`reader:${handle}`, JSON.stringify(reader));
        toast(`Listed on the readers page as ${name}.`);
        draw();
      } catch (e) {
        console.warn(e);
        say.textContent = "Not saved; please try again later.";
        say.classList.add("error");
      } finally {
        save.disabled = false;
      }
    });
    setTimeout(() => input.select());
    return form;
  };
  value.append("…");
  // the row as listed is set right by a recount on each visit: a step missed on another device, or a lost write
  loadReader(handle).then(async (r) => {
    draw();
    if (!r) return;
    try {
      const counts = totals(await docs), d = await fb.getDoc(readersRef()), row = d.get("rows")?.[r.id];
      if (!row || row.added !== counts.added || row.interested !== counts.interested || row.name !== r.name) {
        // not if the reader left or renamed meanwhile: its row is gone or new on purpose
        if (!acted && (await signedIn()) && !acted) await writeRow(r, counts);
      }
    } catch (e) { console.warn("recount", e); }
  });
  return value;
}

// A preprint is a preprint: any preprint server is shown as "Preprint", by its name or its URL (10.1101: bioRxiv, medRxiv).
const PREPRINT = /(bio|med|chem|psy|eco|soc)rxiv|arxiv|zenodo|preprint|research ?square|ssrn|osf\.io|authorea|qeios|10\.1101\/|10\.64898\/|10\.5281\//i;
const shownJournal = (journal, url) => (PREPRINT.test(journal) || PREPRINT.test(url) ? "Preprint" : journal);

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

// A month's data file, fetched once per page load
const monthFiles = new Map();
function monthData(m) {
  if (!monthFiles.has(m)) {
    monthFiles.set(m, fetch(`data/${m}.json`, { cache: "no-cache" }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status))))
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

function createRow(p, month = state.month) {  // a row belongs to one month: a late click never changes a paper of another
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
  q(".added-icon").hidden = !p.added;  // an added paper: a person-plus icon at the Score column's left edge
  q(".added-icon").addEventListener("click", (event) => showTip(event.currentTarget, "Added by someone."));
  q(".edit-own").addEventListener("click", link(() => editSubmission(li.paper)));
  q(".remove-own").addEventListener("click", link(() => removeSubmission(li.paper)));
  if (p.added && p.p_pick == null) {  // next month's page: scored by its run
    q(".pct").textContent = "–";
    q(".pick").title = `Scored when the ${monthName(state.month)} list comes out, on ${monthName(nextMonth(state.month))}/10`;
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
  q(".up").addEventListener("click", () => toggleInterest(p.id, month));  // no hover colour: grey or blue only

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

function updateRow(li, p) {
  const n = count(p.id), own = mine(p.id), q = (sel) => li.querySelector(sel);
  q(".count").textContent = n;
  li.dataset.count = n;
  q(".count").title = `${n} interested`;
  q(".up").setAttribute("aria-pressed", own);
  q(".up").title = state.handle ? (own ? "Not interested any more" : "Interested") : "Log in with a handle to say you are interested";
  // not before the counts and the handle's own interest are in: a click would toggle a guess
  q(".up").disabled = !db || state.waiting.has("counts") || state.waiting.has("own");
  li.paper = p;  // the latest copy, for edit and remove
  q(".own").hidden = !ownAdded(p);  // one's own added paper, until the run lists it: edit and remove
}

// A paper the logged-in handle added to the month in progress: it may edit or remove it until the run lists it
const ownAdded = (p) => p.added && upcoming() && Boolean(state.keys[p.id]);

// The list: (1) shows at once, in the order last seen in this browser or else by score; (2) when counts
// arrive or change, re-sorts at once: passed rows ease aside, a paper whose count changed fades in at
// its new place.
function render() {
  const list = $("list");
  if (state.view === "list" && !state.data) return renderBar();  // the list shows as soon as its file is in
  const before = new Map([...list.children].map((li) => [li, li.getBoundingClientRect().top]));
  const nodes = visible().map((p) => {
    const content = JSON.stringify([p.title, p.url, p.journal, p.date, p.authors, p.abstract]);  // an added paper can be edited
    if (rows.get(p.id)?.content !== content) rows.set(p.id, Object.assign(createRow(p), { content }));
    updateRow(rows.get(p.id), p);
    return rows.get(p.id);
  });
  const sameRows = nodes.length === list.children.length && [...list.children].every((li) => li.isConnected && nodes.includes(li));
  const reorder = nodes.some((n, i) => n !== list.children[i]);
  if (!nodes.length) {
    list.replaceChildren(el("li", "empty", upcoming()
      ? `Nothing added yet. Papers added now join the ${monthName(state.month)} list on ${monthName(nextMonth(state.month))}/10.`
      : state.data?.failed ? "The list did not load; check the connection and reload." : "No list for this month yet."));
  } else if (!sameRows || reorder) {
    if (pressing) {  // the re-sort waits for the release: see holdWhilePressed
      heldRender = true;
      return renderBar();
    }
    const focused = document.activeElement;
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
    search: "Search · StatGenPapers", user: "Your handle · StatGenPapers", interested: "Interested · StatGenPapers",
    readers: "Readers · StatGenPapers" }[state.view];
  const readers = $("readers-open");
  readers.classList.toggle("current", state.view === "readers");
  state.view === "readers" ? readers.setAttribute("aria-current", "page") : readers.removeAttribute("aria-current");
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
  const data = upcoming() ? { papers: [], added: {}, upcoming: true } : await monthData(month);  // next month has no file yet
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
  try { localStorage.setItem(`marks:${state.month}`, JSON.stringify(saved)); } catch {}
}

function readMarks(month) {
  try {
    const saved = JSON.parse(localStorage.getItem(`marks:${month}`));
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
    const wasInterested = mine(p.id);
    await batch.commit();
    bump(handle, { added: -1, interested: wasInterested ? -1 : 0 });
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
  if (state.handle) store(`reader:${state.handle}`, null);
  state.handle = handle;
  state.reader = undefined;
  try { handle ? localStorage.setItem("handle", handle) : localStorage.removeItem("handle"); } catch {}
  if (!handle) forgetHandle();
  ownChanged();
}

// Another handle, or none: the month shown waits for that handle's interest
function ownChanged() {
  state.own = new Set();
  state.keys = {};
  listenOwn();
  render();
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
  state.reader = undefined;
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

// Search every listed month in the browser. The month files load once, when the field first opens (about 100 KB a
// month), and each paper's text is folded once (lower case, no accents: "meniere" finds "Ménière"). A paper matches when
// every word of the query is in its title, authors, journal, short name, DOI or abstract; a pasted link searches by its
// DOI. Papers with every word starting a word of the title or authors come first, then by Score. Interest shows as counts
// only (one read a month): marking stays on the lists.
const fold = (text) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const queryWords = (query) => [...new Set(fold(query).split(/\s+/).filter(Boolean).map((w) => urlDoi(w) || w))];
const SEARCH_ROWS = 50;  // shown at first, so that typing stays quick on a slow phone; "show all" shows the rest
const search = { papers: null, failed: false, counts: null, loadingCounts: null, pushed: false, frame: 0, timer: 0, all: false };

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

function loadSearch() {
  search.papers ??= Promise.all(state.months.map(monthData)).then((files) => {
    search.failed = files.some((f) => f.failed);
    if (search.failed) search.papers = null;  // tried again on the next search
    return files.flatMap((data, i) => items(data).map((p) => ({ p, month: state.months[i],
      head: fold(`${p.title} ${(p.authors || []).join(" ")}`),
      rest: fold(`${p.journal} ${p.venue_name || ""} ${p.short_name || ""} ${p.doi || urlDoi(p.url || "")} ${p.abstract || ""}`) })));
  });
  search.loadingCounts ??= connected.then(() => db && Promise.all(state.months.map((m) => fb.getDoc(fb.doc(db, "months", m)))))
    .then((docs) => {
      if (!docs) return;
      search.counts = new Map(docs.map((d) => [d.id, d.get("counts") ?? {}]));
      if (state.view === "search") showSearch($("search").value);
    }, (e) => { console.warn("search counts", e); search.loadingCounts = null; });
  return search.papers;
}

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
  const word = words.find((w) => !paper.head.includes(w));
  if (!word) return "";
  paper.abstract ??= tidyAbstract(paper.p.abstract || "");
  paper.abstractFolded ??= fold(paper.abstract);
  const text = paper.abstract, at = find(paper.abstractFolded, word).at[0];
  if (at === undefined) return "";
  const start = at > 70 ? text.indexOf(" ", at - 70) + 1 : 0, end = text.indexOf(" ", at + 110);
  return `${start ? "…" : ""}${text.slice(start, end < 0 ? undefined : end)}${end < 0 ? "" : "…"}`;
}

// A list row with the words marked (an author who matches is named even from the middle of a long list), the month's list
// linked, and the interest count without its button
function searchRow(paper, words) {
  const { p, month } = paper, li = createRow(p, month), q = (sel) => li.querySelector(sel);
  const a = p.authors || [], middle = a.length > 4 ? a.slice(2, a.length === 100 ? undefined : -2) : [];
  const named = middle.filter((name) => words.some((w) => find(fold(name), w).start)).slice(0, 2);
  const up = q(".up"), n = search.counts?.get(month)?.[p.id] ?? 0;
  up.replaceWith(Object.assign(el("span", "up static"), { innerHTML: up.innerHTML }));
  if (search.counts) Object.assign(q(".count"), { textContent: n, title: `${n} interested` });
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

async function showSearch(query) {
  if (state.view !== "search") showPage("search", el("p", "page-head search-head", "Searching…"));
  const words = queryWords(query), papers = await loadSearch();
  if (state.view !== "search" || $("search").value !== query) return;  // the reader typed on, or left
  const matches = papers.filter((x) => words.every((w) => x.head.includes(w) || x.rest.includes(w)))
    .map((x) => [words.every((w) => find(x.head, w).start), x])  // [first?, paper]
    .sort(([af, a], [bf, b]) => bf - af || (b.p.p_pick ?? 0) - (a.p.p_pick ?? 0) || b.month.localeCompare(a.month))
    .map(([, x]) => x);
  const n = matches.length, head = el("p", "page-head search-head", n
    ? `${n} paper${n === 1 ? "" : "s"} matching “${query.trim()}”` : `No papers matching “${query.trim()}”`);
  const content = [head];
  if (search.failed) content.push(el("p", "search-head hint error", "Some months did not load; try again later."));
  if (!n) content.push(el("p", "search-head hint", "Search looks in the titles, authors, journals, DOIs and abstracts of every month's list."));
  const list = el("ol", "list");
  list.append(...(search.all ? matches : matches.slice(0, SEARCH_ROWS)).map((x) => searchRow(x, words)));
  content.push(list);
  if (n > list.children.length) {
    const all = Object.assign(el("a", "dashed", `show all ${n}`), { href: "#" }), more = el("p", "search-head");
    all.addEventListener("click", link(() => { search.all = true; showSearch(query); }));
    more.append(all);
    content.push(more);
  }
  $("page").replaceChildren(...content);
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
  search.loadingCounts = null;  // the next search reads the counts afresh: the reader may have marked papers since
  clearTimeout(search.timer);  // a late address update of a search left
  if (q.has("readers")) return showReaders();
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

// Every paper the logged-in handle is interested in, newest month first: [{ month, paper }]. One read a month, of the
// handle's interest; a month's data file only if the handle is interested in a paper of it.
async function myInterest(docs) {
  await connected;
  if (!db) throw new Error("Firestore is unavailable");
  const handle = state.handle, next = addMonth();
  docs = new Map(await (docs ?? interestDocs(handle)));
  const months = await Promise.all([...state.months, next].map(async (m) => {  // with the papers added to the month in progress
    const ids = docs.get(m)?.get("papers") ?? [];
    if (!ids.length) return [];
    const papers = new Map();
    if (m === next) {  // added papers, not yet listed: from Firestore
      for (const d of await Promise.all(ids.map((id) => fb.getDoc(fb.doc(db, "months", m, "submissions", id))))) {
        if (d.exists()) papers.set(d.id, addedPaper({ ...d.data(), id: d.id }));
      }
    } else {
      const data = await monthData(m);
      for (const p of data.papers) papers.set(p.id, p);
      for (const [id, p] of Object.entries(data.added_papers || {})) papers.set(id, addedPaper({ ...p, id }));
    }
    return ids.filter((id) => papers.has(id)).map((id) => ({ month: m, paper: papers.get(id) }));
  }));
  return months.reverse().flat();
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
  // the handle's interest, one read a month: for the count here and the recount of its row on the readers page
  const docs = connected.then(() => { if (!db) throw new Error("Firestore is unavailable"); return interestDocs(handle); });
  docs.catch(() => {});
  const readersLink = Object.assign(el("a", "", "readers page"), { href: "?readers" });
  readersLink.addEventListener("click", link(() => go({ readers: "" })));
  const listed = el("span", "label");
  listed.append(readersLink);
  for (const [label, value] of [["handle", name], ["interested in", total], [listed, readerRow(handle, docs)]]) {
    const row = el("div", "row");
    row.append(typeof label === "string" ? el("span", "label", label) : label, value);
    table.append(row);
  }
  showPage("user", table);
  try {
    const papers = await myInterest(await docs);
    if (state.view !== "user" || state.handle !== handle) return;
    total.textContent = `${papers.length} paper${papers.length === 1 ? "" : "s"}`;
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
      toast(`Your handle is now ${to}: ${moved} paper${moved === 1 ? "" : "s"} moved with it.`);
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
  const profile = await fb.getDoc(profileRef(from));
  if (profile.exists()) {
    const batch = fb.writeBatch(db);
    batch.set(profileRef(to), profile.data());
    batch.delete(profile.ref);
    await batch.commit();
  }
  store(`reader:${from}`, null);
  store("handleChange", null);
  return moved.reduce((a, b) => a + b, 0);
}

// By month, newest first: each month's heading links to its list; "not interested" at each paper's right
async function showInterested() {
  const handle = state.handle, box = el("div", "marks"), heading = el("p", "page-head", "Papers you are interested in:");
  box.append(el("p", "empty", "Loading…"));
  showPage("interested", heading, box);
  let papers;
  try {
    papers = await myInterest();
  } catch (e) {
    console.warn(e);
    box.replaceChildren(el("p", "empty", "Unavailable right now; try again later."));
    return;
  }
  if (state.view !== "interested" || state.handle !== handle) return;
  const empty = el("p", "empty", "Nothing yet: click the triangle beside a paper.");
  const groups = new Map();  // not Map.groupBy: Safari before 17.4 lacks it
  for (const m of papers) groups.set(m.month, [...(groups.get(m.month) ?? []), m]);
  // a month whose papers are all taken back hides; with none left, the page says so. The heading counts the papers.
  const sync = () => {
    for (const section of box.querySelectorAll("section")) section.hidden = [...section.querySelectorAll("li")].every((li) => li.hidden);
    empty.remove();
    if ([...box.querySelectorAll("section")].every((s) => s.hidden)) box.append(empty);
    const n = box.querySelectorAll("li.mark:not([hidden])").length;
    heading.textContent = `${n} paper${n === 1 ? "" : "s"} you are interested in:`;
  };
  box.replaceChildren(...[...groups].map(([month, items]) => {
    const head = Object.assign(el("a", "", monthName(month)), { href: `?month=${month}` });
    head.addEventListener("click", link(() => go({ month })));
    const list = el("ol", "list");
    list.append(...items.map(({ paper: p }) => {
      const li = el("li", "mark"), main = el("div", "main"), title = el("a", "title", p.title), url = httpUrl(p.url);
      if (url) Object.assign(title, { href: url, target: "_blank", rel: "noopener noreferrer" });
      main.append(title, " ", el("span", "source", source(p)));
      const undo = Object.assign(el("a", "dashed unmark", "not interested"), { href: "#" });
      undo.addEventListener("click", link(async () => {
        try {
          if (!(await signedIn())) return;
          await setInterest(month, handle, p.id, false);
          li.hidden = true;
          sync();
          toast("Removed.", async () => {
            try {
              await setInterest(month, handle, p.id, true);
              li.hidden = false;
              sync();
            } catch (e) {
              console.warn(e);
              toast("Could not undo.");
            }
          });
        } catch (e) {
          console.warn(e);
          toast("Not saved; please try again.");
        }
      }));
      li.append(main, undo);
      return li;
    }));
    const section = el("section");
    section.append(el("h2", "month-head"), list);
    section.firstChild.append(head);
    return section;
  }));
  sync();
}

// ---------------------------------------------------------------- add a paper

const form = { lookup: {} };
const field = (name) => $(`add-${name}`);

// The line under the DOI field: how the lookup went, or else what the field does
function note(message, error = false) {
  $("add-note").textContent = message || "Paste the DOI first: title, journal, authors, date and abstract fill in from it.";
  $("add-note").classList.toggle("error", error);
}

// The table's short name, Journal_FirstAuthor_Year_Keyword, made on submit: the surname from the DOI record, or else
// from the authors typed or pasted ("Žiga Avsec, …" -> "Avsec"), "NA" if neither
function formShortName(journal, title) {
  const typed = field("authors").value.split(",")[0].trim().split(/\s+/).at(-1) || undefined;
  return shortName(journal, form.lookup.surname || typed, formDate().slice(0, 4) || String(new Date().getFullYear()), title).slice(0, 150);
}

// The date field, shown as the site writes dates (2026/11/05), as stored: "2026/11/5" -> "2026-11-05"; "" if empty
const formDate = () => field("date").value.trim().split(/[-/]/).filter(Boolean).map((n, i) => (i ? n.padStart(2, "0") : n)).join("-");

// What is known about a DOI, in one shape, or null: Crossref has journals, bioRxiv and medRxiv; DataCite has
// Zenodo and arXiv. Each answers in well under a second; after 8 s a lookup gives up.
// The journals the run reads, by full name, as the site shows them: keep in step with sources.toml
const ABBR = { "nature": "Nature", "nature genetics": "Nat Genet", "nature communications": "Nat Commun",
  "nature reviews genetics": "Nat Rev Genet", "nature medicine": "Nat Med", "nature human behaviour": "Nat Hum Behav",
  "science": "Science", "science translational medicine": "Sci Transl Med", "cell": "Cell", "cell genomics": "Cell Genom",
  "american journal of human genetics": "Am J Hum Genet" };
const abbreviate = (name) => ABBR[(name || "").toLowerCase().replace(/^the /, "")];

// JSON from a lookup service, or null if it fails or takes more than 8 s
const getJson = (url) => fetch(url, { signal: AbortSignal.timeout(8000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);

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
    const xml = await fetch(`${eutils}/efetch.fcgi?db=pubmed&retmode=xml&id=${id}`, { signal: AbortSignal.timeout(8000) })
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
  for (const name of await abstractOrder) {
    const text = ABSTRACT_SOURCES[name] && (await ABSTRACT_SOURCES[name](doi));  // crossref: metadata() asked it already
    if (text) return text;
  }
  return "";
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
// The DOI field as a URL: a bare DOI becomes its doi.org link; a link copied from an email or a feed loses its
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
  const url = linkValue(), pii = !urlDoi(url) && piiDoi(url);
  if (pii) note("Looking up the DOI…");
  const doi = urlDoi(url) || (pii && (await pii)) || "";
  if (linkValue() !== url || doi === form.lookup.doi) return;
  form.lookup = { doi };
  if (!url || !doi) {
    return note(url ? "No DOI found for this link: type the title, journal and abstract (a DOI fills them in)." : "");
  }
  note("Looking up the DOI…");
  const m = await metadata(doi);
  if (form.lookup.doi !== doi) return;  // the URL changed meanwhile
  if (!m) {
    return note("Nothing found for this DOI: type the title, journal and abstract.");
  }
  if (!m.abstract) m.abstract = tidyAbstract(await lookupAbstract(doi));
  if (form.lookup.doi !== doi) return;
  form.lookup = { doi, url, surname: m.surname };
  for (const [name, value] of [["title", m.title], ["journal", m.journal], ["authors", m.authors.join(", ")], ["date", m.date.replaceAll("-", "/")], ["abstract", m.abstract]]) {
    if (!field(name).value.trim() && value) field(name).value = value;
  }
  fitAbstract();
  note(m.abstract ? "Filled from the DOI; edit anything that is off." : "Filled from the DOI, which has no abstract: paste it from the paper.");
  const copy = await findCopy({ url, doi, title: field("title").value }).catch(() => null);  // warn before the rest is typed
  if (copy && form.lookup.doi === doi) note(`Filled from the DOI. ${copy.message}`, true);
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
  paper.short_name = formShortName(paper.journal, paper.title);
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
    bump(handle, { added: 1 });
    closeForm();
    $("add-open").focus({ preventScroll: true });
    toast(`Added to ${monthName(month)}; it gets a Score on ${monthName(nextMonth(month))}/10.`);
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

// The list as shown, as the four-column table: tab-separated, pastes into a spreadsheet.
function tableText(shown) {
  return [TABLE_HEADER, ...shown.map((p) => [p.journal, p.short_name, p.title, p.url])]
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
    toast(`Copied ${shown.length} paper${shown.length === 1 ? "" : "s"}: ${TABLE_HEADER.join(", ")}.`);
  } catch {
    toast("Copying is blocked in this browser.");
  }
}

async function init() {
  try { const saved = (localStorage.getItem("handle") || "").toLowerCase(); if (HANDLE.test(saved)) state.handle = saved; } catch {}
  // The month index and the listed month the address names load together, not one after the other: a month before
  // the current one has a list (or, before the 10th, is the month in progress, whose file then fails quietly).
  const index = fetch("data/index.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : { months: [] }), () => ({ months: [] }));
  const named = new URLSearchParams(location.search).get("month") ?? "";
  if (/^20\d\d-(0[1-9]|1[0-2])$/.test(named) && named < new Date().toISOString().slice(0, 7)) monthData(named);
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
  $("readers-open").addEventListener("click", link(() => go({ readers: "" })));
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
