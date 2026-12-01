// One-off (2026-12-01): take back the interest that adding a paper used to give its adder automatically.
// For every handle of one month, each paper in both its `added` and its `papers` loses that handle's interest and
// one count; nothing else changes. Other readers' interest stays. The handle admin too: the cold start's added papers
// are marked by being added, like everyone's. Runs as the project owner, with the Firebase CLI's login
// (`npx firebase login`), so the rules (which freeze admin) do not apply.
//
//   cd firebase && node reset-adder-interest.mjs 2026-11            # dry run: prints the changes, writes nothing
//   cd firebase && node reset-adder-interest.mjs 2026-11 --apply    # saves the before state, then writes
//   ... --emulator                                                  # against the local Firestore emulator (port 8085)
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const [month] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const APPLY = process.argv.includes("--apply"), EMULATOR = process.argv.includes("--emulator");
if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(month || "")) throw new Error("usage: node reset-adder-interest.mjs YYYY-MM [--apply] [--emulator]");
const project = EMULATOR ? "demo-statgenpapers" : "statgenpapers";
const root = `${EMULATOR ? "http://127.0.0.1:8085" : "https://firestore.googleapis.com"}/v1/projects/${project}/databases/(default)/documents`;

async function token() {
  if (EMULATOR) return "owner";
  const { requireAuth } = require("firebase-tools/lib/requireAuth");
  const { getGlobalDefaultAccount } = require("firebase-tools/lib/auth");
  const account = getGlobalDefaultAccount();
  if (!account) throw new Error("not logged in: run `npx firebase login` first");
  await requireAuth({ user: account.user, tokens: account.tokens });
  return require("firebase-tools/lib/apiv2").getAccessToken();
}
const auth = { Authorization: `Bearer ${await token()}` };
async function call(method, url, body) {
  const r = await fetch(url, { method, headers: { ...auth, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  if (!r.ok && !(r.status === 404 && method === "GET")) throw new Error(`${method} ${url}: ${r.status} ${await r.text()}`);
  return r.status === 404 ? null : r.json();
}
const strings = (field) => (field?.arrayValue?.values || []).map((v) => v.stringValue);

const handles = [];
for (let page = ""; ;) {
  const data = await call("GET", `${root}/months/${month}/interests?pageSize=300${page && `&pageToken=${page}`}`);
  handles.push(...(data.documents || []));
  if (!(page = data.nextPageToken)) break;
}
const monthDoc = await call("GET", `${root}/months/${month}`);
const counts = Object.fromEntries(Object.entries(monthDoc?.fields?.counts?.mapValue?.fields || {}).map(([k, v]) => [k, Number(v.integerValue)]));

const changes = [];  // [{ handle, name, updateTime, papers (after), ids }]
for (const doc of handles) {
  const handle = doc.name.split("/").pop();
  const papers = strings(doc.fields?.papers), added = new Set(strings(doc.fields?.added));
  const ids = papers.filter((p) => added.has(p));
  if (ids.length) changes.push({ handle, name: doc.name, updateTime: doc.updateTime, papers: papers.filter((p) => !added.has(p)), ids });
}
const n = changes.reduce((s, c) => s + c.ids.length, 0);
console.log(`${month}: ${handles.length} handle documents; ${changes.length} handles, ${n} papers with their adder's interest`);
for (const c of changes) for (const id of c.ids) console.log(`  ${id}: count ${counts[id] ?? 0} -> ${Math.max((counts[id] ?? 0) - 1, 0)}`);
if (changes.some((c) => c.ids.length > 100)) throw new Error("more papers than a handle may add (100); nothing written");
if (!APPLY) { console.log("dry run: nothing written; add --apply to write"); process.exit(0); }

const saved = `reset-adder-interest-${month}-before-${new Date().toISOString().replaceAll(":", "")}.json`;
writeFileSync(saved, JSON.stringify({ month, counts, handles: changes.map(({ handle, ids }) => ({ handle, ids })) }, null, 1));
console.log(`before state saved to firebase/${saved} (not committed: it names handles)`);
for (const c of changes) {  // one commit per handle: its list and the counts together
  await call("POST", `${root}:commit`, { writes: [
    { update: { name: c.name, fields: { papers: { arrayValue: { values: c.papers.map((p) => ({ stringValue: p })) } } } },
      updateMask: { fieldPaths: ["papers"] }, currentDocument: { updateTime: c.updateTime } },
    { transform: { document: `projects/${project}/databases/(default)/documents/months/${month}`, fieldTransforms:
      c.ids.filter((id) => (counts[id] ?? 0) > 0).map((id) => ({ fieldPath: `counts.\`${id}\``, increment: { integerValue: "-1" } })) } },
  ].filter((w) => !w.transform || w.transform.fieldTransforms.length) });
}
console.log(`done: ${n} papers reset`);
