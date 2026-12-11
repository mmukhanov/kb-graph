import { buildGraph, DEFAULT_SETTINGS, editFmList, wikiLink, folderFor } from "../src/graph";
import { Plex, Gate } from "../src/plex";
import * as yaml from "js-yaml";
declare const KB_DATA: any[];
declare const KB_CFG: any;
declare const KB_PINS: string[];
const st = Object.assign(JSON.parse(JSON.stringify(DEFAULT_SETTINGS)), KB_CFG);
st.pins = KB_DATA.filter((n: any) => KB_PINS.includes(n.name)).map((n: any) => n.id);
// мини-хранилище: текст заметок
const text = new Map<string, string>();
for (const n of KB_DATA) text.set(n.id, "---\n" + yaml.dump(n.fm || {}) + "---\n" + (n.body ?? ""));
const W = window as any; W.log = [];
const notes = () => [...text.entries()].map(([id, t]) => {
  const old = KB_DATA.find((n: any) => n.id === id);
  const m = t.match(/^---\n([\s\S]*?)\n---/);
  return { id, name: id.split("/").pop()!.replace(/\.md$/, ""), fm: (m ? yaml.load(m[1]) : {}) as any, links: old?.links ?? [], body: old?.body };
});
let g = buildGraph(notes(), st);
const name = (id: string) => g.nodes.get(id)!.name;
const edit = (id: string, key: string, op: "add" | "remove", t: string) => { const r = editFmList(text.get(id)!, key, op, t, wikiLink(t)); if (r) { text.set(id, r); W.log.push(["edit", id, key, op, t]); } return !!r; };
const rebuild = () => { g = buildGraph(notes(), st); plex.setGraph(g); };
const plex: Plex = new Plex(document.getElementById("app")!, g, st, {
  openNote: (id) => console.log("open", id),
  saveSettings: () => {},
  renderNote: (id, el) => {
    const body = (text.get(id) ?? "").replace(/^---\n[\s\S]*?\n---\n?/, "");
    el.innerHTML = body.split("\n").map((l) => {
      const esc = l.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, a, b) => `<a class="internal-link" style="color:#5a5fd6">${b ?? a}</a>`).replace(/`([^`]+)`/g, "<code>$1</code>");
      if (/^# /.test(l)) return `<h2>${esc.slice(2)}</h2>`;
      return esc ? `<p>${esc}</p>` : "";
    }).join("");
  },
  link: async (o: string, gt: Gate, x: string) => {
    W.log.push(["link", name(o), gt, name(x)]);
    if (gt === "bottom") edit(x, "parent", "add", name(o)); else if (gt === "top") edit(o, "parent", "add", name(x)); else edit(o, "related", "add", name(x));
    rebuild();
  },
  create: async (o: string, gt: Gate, nm: string, type: string, tags: string[]) => {
    const folder = folderFor(g, type, o);
    const id = folder + "/" + nm + ".md";
    W.log.push(["create", id, type, gt, name(o), tags]);
    text.set(id, `---\ntype: ${type}\n${gt === "bottom" ? `parent:\n  - ${wikiLink(name(o))}\n` : gt === "left" ? `related:\n  - ${wikiLink(name(o))}\n` : ""}stub: true\n---\n# ${nm}\n`);
    if (gt === "top") edit(o, "parent", "add", nm);
    rebuild(); return id;
  },
  unlink: async (a: string, b: string) => { W.log.push(["unlink", name(a), name(b)]); edit(b, "parent", "remove", name(a)) || edit(a, "parent", "remove", name(b)) || edit(a, "related", "remove", name(b)); rebuild(); },
  undo: async () => { W.log.push(["undo"]); },
  notice: (m: string) => W.log.push(["notice", m]),
});
W.plex = plex; W.text = text;
plex.focusHome();
