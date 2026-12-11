// Graph model: independent of the Obsidian API so it can run in a test harness.

export interface NoteInfo {
  id: string;            // file path (unique)
  name: string;          // basename without .md
  fm: Record<string, any>;
  links: string[];       // ids of notes linked from the body (resolved)
  excerpt?: string;      // start of the text for previews
}

export interface KBSettings {
  typeProperty: string;
  parentProperty: string;
  relatedProperty: string;
  moduleProperty: string;
  statusProperty: string;
  homeNote: string;
  maxChildren: number;
  maxSiblings: number;
  hiddenTypes: string[];
  typeColors: Record<string, string>;
  linkLabels: Record<string, string>;   // "ParentType>ChildType" -> label
  pins: string[];
  showSiblings: boolean;
  showJumps: boolean;
  followActiveNote: boolean;
  notePaneWidth: number;
}

export const DEFAULT_SETTINGS: KBSettings = {
  typeProperty: "type",
  parentProperty: "parent",
  relatedProperty: "related",
  moduleProperty: "group",
  statusProperty: "status",
  homeNote: "",
  maxChildren: 40,
  maxSiblings: 14,
  hiddenTypes: [],
  typeColors: {},
  linkLabels: {},
  pins: [],
  showSiblings: true,
  showJumps: true,
  followActiveNote: false,
  notePaneWidth: 0,
};

export interface GNode {
  id: string;
  name: string;
  type: string;
  modules: string[];
  tags: string[];
  status: string;
  title: string;
  excerpt: string;
  stub: boolean;
}

export interface Graph {
  nodes: Map<string, GNode>;
  parents: Map<string, Set<string>>;
  children: Map<string, Set<string>>;
  jumps: Map<string, Set<string>>;
  byName: Map<string, string>;
}

function asList(v: any): string[] {
  if (v === undefined || v === null || v === "") return [];
  if (Array.isArray(v)) return v.flatMap(asList);
  return [String(v)];
}

function stripLink(v: string): string {
  let s = v.trim();
  const m = s.match(/^\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]$/);
  if (m) s = m[1];
  s = s.split("/").pop() || s;
  return s.replace(/\.md$/, "").trim();
}

function linkTarget(v: string): string {
  let s = v.trim();
  const m = s.match(/^\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]$/);
  if (m) s = m[1];
  return s.replace(/\.md$/, "").trim();
}

function add(map: Map<string, Set<string>>, k: string, v: string) {
  let s = map.get(k);
  if (!s) map.set(k, (s = new Set()));
  s.add(v);
}

export function buildGraph(notes: NoteInfo[], st: KBSettings, resolve?: (link: string, from: string) => string | null): Graph {
  const g: Graph = { nodes: new Map(), parents: new Map(), children: new Map(), jumps: new Map(), byName: new Map() };
  const alias = new Map<string, string>();
  for (const n of notes) {
    const fm = n.fm || {};
    const type = String(fm[st.typeProperty] ?? "note");
    g.nodes.set(n.id, {
      id: n.id,
      name: n.name,
      type,
      modules: asList(fm[st.moduleProperty]),
      tags: asList(fm.tags).map((t) => t.replace(/^#/, "")),
      status: String(fm[st.statusProperty] ?? ""),
      title: String(fm.title ?? ""),
      excerpt: n.excerpt ?? "",
      stub: !!fm.stub,
    });
    g.byName.set(n.name.toLowerCase(), n.id);
    for (const a of asList(fm.aliases)) alias.set(a.toLowerCase(), n.id);
    if (fm.id) alias.set(String(fm.id).toLowerCase(), n.id);
  }
  // bare issue key ("ABC-123") → note "ABC-123 ...".
  const prefixIndex = new Map<string, string>();
  for (const n of notes) {
    const m = n.name.match(/^([A-Z]+-\d+)\b/);
    if (m && !prefixIndex.has(m[1].toLowerCase())) prefixIndex.set(m[1].toLowerCase(), n.id);
  }
  const res = (raw: string, from: string): string | null => {
    const name = stripLink(raw);
    if (!name) return null;
    // try the full link (with path) first, so [[folder/Note]] does not resolve to another note with the same name
    const full = linkTarget(raw);
    if (full && full !== name) {
      const r0 = resolve?.(full, from);
      if (r0 && g.nodes.has(r0)) return r0;
    }
    const r = resolve?.(name, from);
    if (r && g.nodes.has(r)) return r;
    const k = name.toLowerCase();
    return g.byName.get(k) ?? alias.get(k) ?? prefixIndex.get(k) ?? null;
  };
  for (const n of notes) {
    const fm = n.fm || {};
    for (const p of asList(fm[st.parentProperty])) {
      const pid = res(p, n.id);
      if (pid && pid !== n.id) {
        add(g.parents, n.id, pid);
        add(g.children, pid, n.id);
      }
    }
  }
  const isHier = (a: string, b: string) => g.parents.get(a)?.has(b) || g.children.get(a)?.has(b);
  for (const n of notes) {
    const fm = n.fm || {};
    const rel = asList(fm[st.relatedProperty]).map((r) => res(r, n.id)).filter((x): x is string => !!x);
    for (const t of [...n.links, ...rel]) {
      if (!g.nodes.has(t) || t === n.id || isHier(n.id, t)) continue;
      add(g.jumps, n.id, t);
      add(g.jumps, t, n.id);
    }
  }
  return g;
}

export function siblingsOf(g: Graph, id: string): string[] {
  const out = new Set<string>();
  for (const p of g.parents.get(id) ?? []) for (const c of g.children.get(p) ?? []) if (c !== id) out.add(c);
  return [...out];
}

// Deterministic color for types without a configured color.
export function colorFor(type: string, st: KBSettings): string {
  if (st.typeColors[type]) return st.typeColors[type];
  let h = 0;
  for (const ch of type) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h}, 55%, 62%)`;
}

export function searchNodes(g: Graph, q: string, limit = 12): GNode[] {
  const s = q.trim().toLowerCase();
  if (!s) return [];
  const parts = s.split(/\s+/);
  const scored: [number, GNode][] = [];
  for (const n of g.nodes.values()) {
    const hay = (n.name + " " + n.title).toLowerCase();
    if (!parts.every((p) => hay.includes(p))) continue;
    let score = 0;
    const nm = n.name.toLowerCase();
    if (nm === s) score += 100;
    if (nm.startsWith(parts[0])) score += 50;
    if (hay.split(/[\s_\-/]+/).some((w) => w.startsWith(parts[0]))) score += 20;
    score -= nm.length / 50;
    scored.push([score, n]);
  }
  return scored.sort((a, b) => b[0] - a[0]).slice(0, limit).map((x) => x[1]);
}

// ================= frontmatter edits without rewriting the whole YAML =================

const NEEDS_QUOTE = /[:\/(—#\[\]{},&*!|>'"%@`]|^\s|\s$|^[-?]/;
export function yamlScalar(v: string): string {
  return NEEDS_QUOTE.test(v) || v === "" ? JSON.stringify(v) : v;
}
export function wikiLink(name: string): string { return JSON.stringify(`[[${name}]]`); }

// does a YAML list item (in any form) match the note name
function itemMatches(raw: string, name: string): boolean {
  let s = raw.trim().replace(/^["']|["']$/g, "");
  s = stripLink(s);
  const a = s.toLowerCase(), b = name.toLowerCase();
  if (a === b) return true;
  // bare issue key "ABC-123" ↔ note "ABC-123 ..."
  return /^[a-z]+-\d+$/.test(a) && b.startsWith(a + " ");
}

function splitInline(s: string): string[] {
  const out: string[] = []; let cur = "", q = "", depth = 0;
  for (const ch of s) {
    if (q) { cur += ch; if (ch === q) q = ""; continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === "[") depth++;
    if (ch === "]") depth--;
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// Add/remove an item of a list property. Only the lines of that property change.
// Returns the new text, or null if there is nothing to change.
export function editFmList(text: string, key: string, op: "add" | "remove", name: string, valueYaml: string): string | null {
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  if (lines[0] !== "---") {
    if (op === "remove") return null;
    return ["---", `${key}:`, `  - ${valueYaml}`, "---", ...lines].join(nl);
  }
  let end = -1;
  for (let i = 1; i < lines.length; i++) if (lines[i] === "---" || lines[i] === "...") { end = i; break; }
  if (end < 0) return null;
  const re = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:(.*)$`);
  let k = -1;
  for (let i = 1; i < end; i++) if (re.test(lines[i])) { k = i; break; }
  if (k < 0) {
    if (op === "remove") return null;
    lines.splice(end, 0, `${key}:`, `  - ${valueYaml}`);
    return lines.join(nl);
  }
  const rest = lines[k].match(re)![1].trim();
  // block list lines under the key
  let j = k + 1;
  const items: { i: number; v: string }[] = [];
  let indent = "  ";
  while (j < end && /^\s*-(\s|$)/.test(lines[j])) {
    const m = lines[j].match(/^(\s*)-\s?(.*)$/)!;
    indent = m[1]; items.push({ i: j, v: m[2] }); j++;
  }
  let values: string[];
  if (rest === "" || rest === "[]") values = items.map((x) => x.v);
  else if (rest.startsWith("[")) values = splitInline(rest.slice(1, rest.lastIndexOf("]")));
  else values = [rest];
  const has = values.some((v) => itemMatches(v, name));
  if (op === "add") {
    if (has) return null;
    if (rest === "" && items.length) { lines.splice(j, 0, `${indent}- ${valueYaml}`); return lines.join(nl); }
    const block = [`${key}:`, ...values.filter((v) => v.trim()).map((v) => `${indent}- ${v}`), `${indent}- ${valueYaml}`];
    lines.splice(k, j - k, ...block);
    return lines.join(nl);
  }
  if (!has) return null;
  if (rest === "" && items.length) {
    const drop = items.filter((x) => itemMatches(x.v, name)).map((x) => x.i);
    const left = items.length - drop.length;
    for (const i of drop.reverse()) lines.splice(i, 1);
    if (left === 0) lines.splice(k, 1);
    return dropEmptyFm(lines).join(nl);
  }
  const left = values.filter((v) => !itemMatches(v, name));
  const block = left.length ? [`${key}:`, ...left.map((v) => `${indent}- ${v}`)] : [];
  lines.splice(k, j - k, ...block);
  return dropEmptyFm(lines).join(nl);
}

// if the frontmatter is empty, remove the ---/--- block itself
function dropEmptyFm(lines: string[]): string[] {
  if (lines[0] === "---" && lines[1] === "---") lines.splice(0, 2);
  return lines;
}

// default type for a new node: the most common type among children (parents / jumps) of nodes of the same type
export function suggestType(g: Graph, anchor: string, rel: "child" | "parent" | "jump"): string {
  const at = g.nodes.get(anchor)?.type;
  const cnt = new Map<string, number>();
  const bump = (t: string, w: number) => cnt.set(t, (cnt.get(t) ?? 0) + w);
  const map = rel === "child" ? g.children : rel === "parent" ? g.parents : g.jumps;
  for (const n of g.nodes.values()) {
    if (n.type !== at) continue;
    const w = n.id === anchor ? 3 : 1;
    for (const o of map.get(n.id) ?? []) bump(g.nodes.get(o)!.type, w);
  }
  let best = "", bn = 0;
  for (const [t, c] of cnt) if (c > bn) { best = t; bn = c; }
  return best || at || "note";
}

// folder for a new note: where most notes of this type live, otherwise the anchor note's folder
export function folderFor(g: Graph, type: string, anchor: string): string {
  const cnt = new Map<string, number>();
  const dir = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  for (const n of g.nodes.values()) if (n.type === type) cnt.set(dir(n.id), (cnt.get(dir(n.id)) ?? 0) + 1);
  let best: string | null = null, bn = 0;
  for (const [d, c] of cnt) if (c > bn) { best = d; bn = c; }
  return best ?? dir(anchor);
}

export function allTypes(g: Graph, st: KBSettings): string[] {
  const s = new Set<string>(Object.keys(st.typeColors));
  for (const n of g.nodes.values()) s.add(n.type);
  return [...s];
}

export const BAD_NAME = /[\\/:*?"<>|#^\[\]]/;
