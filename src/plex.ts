// KB Graph — UI inspired by TheBrain:
// toolbar, pins bar, plex (parents above, siblings to the right of the parent,
// children below in columns, jumps on the left), history bar, note pane on the right, Tree view.
import { Graph, GNode, KBSettings, colorFor, siblingsOf, searchNodes, suggestType, allTypes, BAD_NAME } from "./graph";

export type Gate = "top" | "bottom" | "left";

export interface PlexCallbacks {
  openNote(id: string, newLeaf: boolean): void;
  saveSettings(): void;
  onFocus?(id: string): void;
  readExcerpt?(id: string): Promise<string>;
  renderNote?(id: string, el: HTMLElement): Promise<void> | void;
  // link editing: owner — the node whose gate is used; other — the node being attached
  link?(owner: string, gate: Gate, other: string): Promise<void>;
  create?(owner: string, gate: Gate, name: string, type: string, tags: string[]): Promise<string | null>;
  unlink?(a: string, b: string): Promise<void>;
  undo?(): Promise<void>;
  notice?(msg: string): void;
}

type Zone = "active" | "parent" | "child" | "jump" | "sibling" | "more";
interface Placed { id: string; zone: Zone; x: number; y: number; w: number; h: number }

const SVGNS = "http://www.w3.org/2000/svg";
const ANIM_MS = 500;
const SIZES = [15, 18, 21];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, parent?: HTMLElement, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  parent?.appendChild(e);
  return e;
}

export class Plex {
  private root: HTMLElement;
  private body!: HTMLElement;
  private left!: HTMLElement;
  private stage!: HTMLElement;
  private treeEl!: HTMLElement;
  private notePane!: HTMLElement;
  private svg!: SVGSVGElement;
  private layer!: HTMLElement;
  private card!: HTMLElement;
  private menu!: HTMLElement;
  private searchInput!: HTMLInputElement;
  private searchList!: HTMLElement;
  private pinsBar!: HTMLElement;
  private historyBar!: HTMLElement;
  private viewBtns: Record<string, HTMLElement> = {};
  private nodeEls = new Map<string, HTMLElement>();
  private placed = new Map<string, Placed>();
  private active: string | null = null;
  private history: string[] = [];
  private hIndex = -1;
  private visited = new Set<string>();
  private expanded = new Set<Zone>();
  private treeOpen = new Set<string>();
  private filters = { types: new Set<string>(), modules: new Set<string>(), tags: new Set<string>(), statuses: new Set<string>() };
  private animUntil = 0;
  private hoverId: string | null = null;
  private mode: "map" | "tree" = "map";
  private sizeIdx = 1;
  private showNote = true;
  private resizeObs?: ResizeObserver;
  private lastW = 0;
  private lastOW = 0;
  private lastOH = 0;
  private lastH = 0;
  private roPending = false;
  private lastSig = "";
  private noteFor = "";
  private qa!: HTMLElement;
  private qaState: { owner: string; gate: Gate; type: string; sel: number; at?: { x: number; y: number } } | null = null;
  private dragSvg!: SVGSVGElement;
  private dragHint!: HTMLElement;
  private drag: { src: string; gate: Gate | null; x0: number; y0: number; sx: number; sy: number; moved: boolean } | null = null;
  private suppressClickUntil = 0;

  constructor(container: HTMLElement, public graph: Graph, public st: KBSettings, private cb: PlexCallbacks) {
    this.root = el("div", "kbg-root", container);
    this.buildChrome();
    this.resizeObs = new ResizeObserver(() => {
      const w = this.left.clientWidth, h = this.left.clientHeight;
      if (Math.abs(w - this.lastOW) < 4 && Math.abs(h - this.lastOH) < 4) return;
      if (this.roPending) return;
      this.roPending = true;
      requestAnimationFrame(() => { this.roPending = false; if (this.active && this.mode === "map") this.render(false); });
    });
    this.resizeObs.observe(this.left);
    document.addEventListener("mousedown", this.closeMenuOutside, true);
    document.addEventListener("mousedown", this.closeQaOutside, true);
    document.addEventListener("mousemove", this.onDragMove);
    document.addEventListener("mouseup", this.onDragUp);
  }

  destroy() {
    this.resizeObs?.disconnect();
    document.removeEventListener("mousedown", this.closeMenuOutside, true);
    document.removeEventListener("mousedown", this.closeQaOutside, true);
    document.removeEventListener("mousemove", this.onDragMove);
    document.removeEventListener("mouseup", this.onDragUp);
    this.root.remove();
  }

  setGraph(g: Graph) {
    this.graph = g;
    if (this.active && !g.nodes.has(this.active)) this.active = null;
    if (!this.active) { this.focusHome(); return; }
    const sig = this.signature();
    if (sig === this.lastSig) return;
    this.refresh(false);
  }

  private signature(): string {
    const a = this.active;
    if (!a) return "";
    const g = this.graph;
    const part = (m: Map<string, Set<string>>) => [...(m.get(a) ?? [])].sort().join(",");
    const n = g.nodes.get(a)!;
    return [a, n.type, n.modules.join(","), n.status, n.tags.join(","), part(g.parents), part(g.children), part(g.jumps),
      siblingsOf(g, a).sort().join(",")].join("|");
  }

  focusHome() {
    const home = this.findByName(this.st.homeNote) ?? this.pickDefaultHome();
    if (home) this.focus(home);
  }

  private findByName(name: string): string | null {
    if (!name) return null;
    return this.graph.byName.get(name.toLowerCase()) ?? (this.graph.nodes.has(name) ? name : null);
  }

  private roots(): string[] {
    const out: string[] = [];
    for (const [id, set] of this.graph.children) if (set.size && !(this.graph.parents.get(id)?.size)) out.push(id);
    return this.sortIds(out);
  }

  private pickDefaultHome(): string | null {
    // the root with the largest subtree
    const size = (id: string) => {
      const seen = new Set<string>([id]); const st = [id];
      while (st.length) for (const c of this.graph.children.get(st.pop()!) ?? []) if (!seen.has(c)) { seen.add(c); st.push(c); }
      return seen.size;
    };
    let best: string | null = null, bestN = -1;
    for (const id of this.roots()) {
      const n = size(id);
      if (n > bestN) { best = id; bestN = n; }
    }
    return best ?? this.graph.nodes.keys().next().value ?? null;
  }

  // ================= chrome =================
  private buildChrome() {
    const bar = el("div", "kbg-toolbar", this.root);
    // search
    const sw = el("div", "kbg-search", bar);
    el("span", "kbg-search-ico", sw, "⌕");
    this.searchInput = el("input", "kbg-search-input", sw) as HTMLInputElement;
    this.searchInput.placeholder = "Search";
    this.searchList = el("div", "kbg-search-list", sw);
    this.searchInput.oninput = () => this.renderSearch();
    this.searchInput.onkeydown = (e) => {
      const items = [...this.searchList.querySelectorAll<HTMLElement>(".kbg-search-item")];
      const cur = items.findIndex((i) => i.classList.contains("is-sel"));
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const nx = e.key === "ArrowDown" ? Math.min(items.length - 1, cur + 1) : Math.max(0, cur - 1);
        items.forEach((i, k) => i.classList.toggle("is-sel", k === nx));
      } else if (e.key === "Enter") (items[cur] ?? items[0])?.click();
      else if (e.key === "Escape") { this.searchInput.value = ""; this.renderSearch(); this.searchInput.blur(); }
    };
    this.searchInput.onblur = () => setTimeout(() => (this.searchList.style.display = "none"), 150);

    // view switch
    const seg = el("div", "kbg-seg", bar);
    const viewBtn = (key: "map" | "tree", label: string) => {
      const b = el("button", "kbg-seg-btn", seg, label);
      b.onclick = () => this.setMode(key);
      this.viewBtns[key] = b;
    };
    viewBtn("map", "⟂ Map");
    viewBtn("tree", "☰ Tree");

    const tb = (label: string, title: string, fn: (b: HTMLElement) => void, caret = false) => {
      const b = el("button", "kbg-tb" + (caret ? " has-caret" : ""), bar, label);
      b.title = title; b.onclick = (ev) => { ev.stopPropagation(); fn(b); };
      return b;
    };
    tb("⌂", "Home", () => this.focusHome());
    tb("⚲", "Pinned", (b) => this.openPinsMenu(b), true);
    tb("◈", "Types", (b) => this.openFacetMenu(b, "types"), true);
    tb("⬡", "Groups, status, tags", (b) => this.openFacetMenu(b, "tags"), true);
    el("span", "kbg-sep", bar);
    tb("T↕", "Text size", () => { this.sizeIdx = (this.sizeIdx + 1) % SIZES.length; this.applySize(); this.render(true); });
    tb("⚙", "View", (b) => this.openViewMenu(b), true);
    el("span", "kbg-sep", bar);
    tb("←", "Back (Alt+←)", () => this.back());
    tb("→", "Forward (Alt+→)", () => this.forward());
    const right = el("div", "kbg-tb-right", bar);
    const np = el("button", "kbg-tb is-on", right, "▥");
    np.title = "Note pane"; np.onclick = () => { this.showNote = !this.showNote; np.classList.toggle("is-on", this.showNote); this.body.classList.toggle("no-note", !this.showNote); if (this.showNote) this.renderNotePane(true); };
    const op = el("button", "kbg-tb", right, "↗");
    op.title = "Open note in editor"; op.onclick = () => this.active && this.cb.openNote(this.active, true);

    this.body = el("div", "kbg-body", this.root);
    this.left = el("div", "kbg-left", this.body);
    this.pinsBar = el("div", "kbg-pins", this.left);
    this.stage = el("div", "kbg-stage", this.left);
    this.svg = document.createElementNS(SVGNS, "svg");
    this.svg.classList.add("kbg-svg");
    this.stage.appendChild(this.svg);
    this.layer = el("div", "kbg-layer", this.stage);
    this.card = el("div", "kbg-card", this.left);
    this.treeEl = el("div", "kbg-tree", this.left);
    this.historyBar = el("div", "kbg-history", this.left);
    this.qa = el("div", "kbg-qa", this.left);
    this.dragSvg = document.createElementNS(SVGNS, "svg");
    this.dragSvg.classList.add("kbg-drag-svg");
    this.left.appendChild(this.dragSvg);
    this.dragHint = el("div", "kbg-drag-hint", this.left);
    const split = el("div", "kbg-split", this.body);
    this.notePane = el("div", "kbg-note", this.body);
    if (this.st.notePaneWidth) this.notePane.style.flexBasis = this.st.notePaneWidth + "px";
    split.onmousedown = (e) => {
      e.preventDefault();
      const startX = e.clientX, startW = this.notePane.getBoundingClientRect().width;
      const move = (ev: MouseEvent) => {
        const w = Math.min(Math.max(220, startW - (ev.clientX - startX)), this.body.clientWidth - 320);
        this.notePane.style.flexBasis = w + "px";
      };
      const up = () => {
        document.removeEventListener("mousemove", move); document.removeEventListener("mouseup", up);
        this.st.notePaneWidth = Math.round(this.notePane.getBoundingClientRect().width); this.cb.saveSettings();
      };
      document.addEventListener("mousemove", move); document.addEventListener("mouseup", up);
    };
    this.menu = el("div", "kbg-menu", this.root);

    this.root.tabIndex = 0;
    this.root.addEventListener("keydown", (e) => {
      const t = e.target as HTMLElement;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "z") { e.preventDefault(); this.cb.undo?.(); return; }
      if (e.key === "/" || (e.ctrlKey && e.key === "f")) { e.preventDefault(); this.searchInput.focus(); }
      else if (e.altKey && e.key === "ArrowLeft") this.back();
      else if (e.altKey && e.key === "ArrowRight") this.forward();
      else if (e.key === "Escape") { this.closeMenu(); this.closeQa(); }
    });
    this.applySize();
    this.setMode("map", true);
  }

  private applySize() { this.root.style.setProperty("--kbg-fs", SIZES[this.sizeIdx] + "px"); }

  private setMode(m: "map" | "tree", silent = false) {
    this.mode = m;
    for (const [k, b] of Object.entries(this.viewBtns)) b.classList.toggle("is-on", k === m);
    this.stage.style.display = m === "map" ? "" : "none";
    this.treeEl.style.display = m === "tree" ? "" : "none";
    if (!silent) this.refresh(true);
  }

  private refresh(animate: boolean) {
    if (this.mode === "map") this.render(animate); else this.renderTree();
    this.renderBars();
    this.renderNotePane();
  }

  // ================= dropdown menus =================
  private closeMenuOutside = (e: MouseEvent) => {
    if (this.menu.classList.contains("is-open") && !this.menu.contains(e.target as Node)) this.closeMenu();
  };
  private closeMenu() { this.menu.classList.remove("is-open"); }
  private openMenuAt(anchor: HTMLElement) {
    const r = anchor.getBoundingClientRect(), R = this.root.getBoundingClientRect();
    this.menu.style.left = Math.min(r.left - R.left, R.width - 330) + "px";
    this.menu.style.top = r.bottom - R.top + 4 + "px";
    this.menu.innerHTML = "";
    this.menu.classList.add("is-open");
    return this.menu;
  }
  private menuItem(m: HTMLElement, n: GNode, extra?: string) {
    const it = el("div", "kbg-mi", m);
    const d = el("span", "kbg-dot", it); d.style.background = colorFor(n.type, this.st);
    el("span", "kbg-mi-label", it, n.name);
    if (extra) el("span", "kbg-mi-extra", it, extra);
    it.onclick = () => { this.closeMenu(); this.focus(n.id); };
    return it;
  }

  private openPinsMenu(anchor: HTMLElement) {
    const m = this.openMenuAt(anchor);
    for (const id of this.st.pins) { const n = this.graph.nodes.get(id); if (n) this.menuItem(m, n); }
    if (!this.st.pins.length) el("div", "kbg-mi-empty", m, "No pinned notes");
    el("div", "kbg-mi-sep", m);
    const a = this.active ? this.graph.nodes.get(this.active) : null;
    if (a) {
      const pinned = this.st.pins.includes(a.id);
      const t = el("div", "kbg-mi kbg-mi-cmd", m, (pinned ? "Unpin" : "Pin") + ` "${a.name}"`);
      t.onclick = () => { this.togglePin(); this.closeMenu(); };
    }
  }

  private count(f: (n: GNode) => string[]) {
    const mm = new Map<string, number>();
    for (const n of this.graph.nodes.values()) for (const v of f(n)) if (v) mm.set(v, (mm.get(v) ?? 0) + 1);
    return [...mm.entries()].sort((a, b) => b[1] - a[1]);
  }

  private openFacetMenu(anchor: HTMLElement, kind: "types" | "tags") {
    const m = this.openMenuAt(anchor);
    const q = el("input", "kbg-mi-search", m) as HTMLInputElement;
    q.placeholder = kind === "types" ? "Filter types" : "Filter";
    const list = el("div", "kbg-mi-list", m);
    const draw = () => {
      list.innerHTML = "";
      const sections: [string, Set<string>, [string, number][], boolean][] = kind === "types"
        ? [["Types — uncheck to hide", this.filters.types, this.count((n) => [n.type]), true]]
        : [["Groups", this.filters.modules, this.count((n) => n.modules), false],
           ["Status", this.filters.statuses, this.count((n) => [n.status]), false],
           ["Tags", this.filters.tags, this.count((n) => n.tags), false]];
      for (const [title, set, entries, hideMode] of sections) {
        const ents = entries.filter(([v]) => v.toLowerCase().includes(q.value.toLowerCase()));
        if (!ents.length) continue;
        el("div", "kbg-mi-title", list, title);
        if (hideMode) {
          // master checkbox: uncheck — hide all types, check — show all
          const all = el("label", "kbg-mi kbg-mi-check kbg-mi-all", list);
          const cbx = el("input", "", all) as HTMLInputElement; cbx.type = "checkbox";
          const hidden = entries.filter(([v]) => set.has(v)).length;
          cbx.checked = hidden === 0;
          cbx.indeterminate = hidden > 0 && hidden < entries.length;
          el("span", "kbg-mi-label", all, "All types");
          cbx.onchange = () => {
            if (cbx.checked) set.clear(); else for (const [v] of entries) set.add(v);
            draw(); this.refresh(true);
          };
        }
        for (const [v, c] of ents) {
          const it = el("label", "kbg-mi kbg-mi-check", list);
          const cbx = el("input", "", it) as HTMLInputElement; cbx.type = "checkbox";
          cbx.checked = hideMode ? !set.has(v) : set.has(v);
          if (kind === "types") { const d = el("span", "kbg-dot", it); d.style.background = colorFor(v, this.st); }
          el("span", "kbg-mi-label", it, v);
          el("span", "kbg-mi-extra", it, String(c));
          cbx.onchange = () => { set.has(v) ? set.delete(v) : set.add(v); if (hideMode) draw(); this.refresh(true); };
        }
      }
      const r = el("div", "kbg-mi kbg-mi-cmd", list, "Reset");
      r.onclick = () => { if (kind === "types") this.filters.types.clear(); else { this.filters.modules.clear(); this.filters.tags.clear(); this.filters.statuses.clear(); } draw(); this.refresh(true); };
    };
    q.oninput = draw;
    draw();
    setTimeout(() => q.focus(), 0);
  }

  private openViewMenu(anchor: HTMLElement) {
    const m = this.openMenuAt(anchor);
    const tog = (label: string, get: () => boolean, set: (v: boolean) => void) => {
      const it = el("label", "kbg-mi kbg-mi-check", m);
      const cbx = el("input", "", it) as HTMLInputElement; cbx.type = "checkbox"; cbx.checked = get();
      el("span", "kbg-mi-label", it, label);
      cbx.onchange = () => { set(cbx.checked); this.cb.saveSettings(); this.refresh(true); };
    };
    tog("Jumps (links in note body)", () => this.st.showJumps, (v) => (this.st.showJumps = v));
    tog("Siblings", () => this.st.showSiblings, (v) => (this.st.showSiblings = v));
    tog("Follow the active note", () => this.st.followActiveNote, (v) => (this.st.followActiveNote = v));
  }

  private renderSearch() {
    this.searchList.innerHTML = "";
    const res = searchNodes(this.graph, this.searchInput.value);
    this.searchList.style.display = res.length ? "block" : "none";
    res.forEach((n, i) => {
      const it = el("div", "kbg-search-item" + (i === 0 ? " is-sel" : ""), this.searchList);
      const dot = el("span", "kbg-dot", it); dot.style.background = colorFor(n.type, this.st);
      el("span", "kbg-search-name", it, n.name);
      el("span", "kbg-search-type", it, n.type);
      it.onmousedown = (e) => { e.preventDefault(); this.focus(n.id); this.searchInput.value = ""; this.searchList.style.display = "none"; };
    });
  }

  private visible(id: string): boolean {
    const n = this.graph.nodes.get(id);
    if (!n) return false;
    const f = this.filters;
    if (f.types.has(n.type) || this.st.hiddenTypes.includes(n.type)) return false;
    if (f.modules.size && n.modules.length && !n.modules.some((m) => f.modules.has(m))) return false;
    if (f.tags.size && !n.tags.some((t) => f.tags.has(t))) return false;
    if (f.statuses.size && n.status && !f.statuses.has(n.status)) return false;
    return true;
  }

  // ================= navigation =================
  focus(id: string, fromHistory = false) {
    if (!this.graph.nodes.has(id)) return;
    if (this.active) this.visited.add(this.active);
    if (!fromHistory && id !== this.active) {
      this.history = this.history.slice(0, this.hIndex + 1);
      this.history.push(id);
      this.hIndex = this.history.length - 1;
    }
    this.active = id;
    this.expanded.clear();
    if (this.mode === "tree") this.revealInTree(id);
    this.refresh(true);
    this.cb.onFocus?.(id);
  }
  back() { if (this.hIndex > 0) { this.hIndex--; this.focus(this.history[this.hIndex], true); } }
  forward() { if (this.hIndex < this.history.length - 1) { this.hIndex++; this.focus(this.history[this.hIndex], true); } }
  get activeId() { return this.active; }

  private togglePin() {
    if (!this.active) return;
    const i = this.st.pins.indexOf(this.active);
    i >= 0 ? this.st.pins.splice(i, 1) : this.st.pins.push(this.active);
    this.cb.saveSettings();
    this.renderBars();
  }

  private chip(n: GNode, parent: HTMLElement) {
    const c = el("span", "kbg-chip", parent, n.name);
    c.style.setProperty("--kbg-c", colorFor(n.type, this.st));
    if (this.visited.has(n.id)) c.classList.add("is-visited");
    if (n.id === this.active) c.classList.add("is-active");
    c.title = `${n.name} · ${n.type}\nDrag onto a node or its gate to link`;
    c.dataset.id = n.id;
    c.onmousedown = (ev) => this.startDrag(ev, n.id, null, c);
    c.onclick = () => { if (this.clickSuppressed()) return; this.focus(n.id); };
    c.ondblclick = () => this.cb.openNote(n.id, false);
    return c;
  }

  private renderBars() {
    this.pinsBar.innerHTML = "";
    for (const id of this.st.pins) { const n = this.graph.nodes.get(id); if (n) this.chip(n, this.pinsBar); }
    this.pinsBar.style.display = this.st.pins.length ? "" : "none";
    this.historyBar.innerHTML = "";
    const nav = el("span", "kbg-hist-nav", this.historyBar);
    const b1 = el("button", "kbg-mini", nav, "◀"); b1.onclick = () => this.back();
    const b2 = el("button", "kbg-mini", nav, "▶"); b2.onclick = () => this.forward();
    const list = el("span", "kbg-hist-list", this.historyBar);
    const seen = new Set<string>();
    const recent: string[] = [];
    for (let i = this.history.length - 1; i >= 0 && recent.length < 20; i--) {
      const id = this.history[i];
      if (seen.has(id)) continue;
      seen.add(id); recent.push(id);
    }
    for (const id of recent.reverse()) { const n = this.graph.nodes.get(id); if (n) this.chip(n, list); }
    list.scrollLeft = list.scrollWidth;
  }

  private async renderNotePane(force = false) {
    if (!this.showNote || !this.active) return;
    const id = this.active;
    if (!force && this.noteFor === id) return;
    this.noteFor = id;
    const n = this.graph.nodes.get(id)!;
    const p = this.notePane;
    p.innerHTML = "";
    const head = el("div", "kbg-note-head", p);
    el("h1", "kbg-note-title", head, n.name);
    const meta = el("div", "kbg-note-meta", head);
    const t = el("span", "kbg-note-type", meta, n.type); t.style.setProperty("--kbg-c", colorFor(n.type, this.st));
    for (const m of n.modules) el("span", "kbg-note-tag", meta, m);
    if (n.status) el("span", "kbg-note-tag", meta, n.status);
    for (const tg of n.tags.slice(0, 8)) el("span", "kbg-note-tag is-hash", meta, "#" + tg);
    const body = el("div", "kbg-note-body markdown-rendered", p);
    if (this.cb.renderNote) await this.cb.renderNote(id, body);
    else body.textContent = n.excerpt;
    const foot = el("div", "kbg-note-foot", p);
    const link = el("span", "kbg-note-open", foot, "Open in editor ↗");
    link.onclick = () => this.cb.openNote(id, false);
  }

  // ================= tree =================
  private revealInTree(id: string) {
    let cur: string | undefined = id; const guard = new Set<string>();
    while (cur && !guard.has(cur)) { guard.add(cur); const p: string | undefined = [...(this.graph.parents.get(cur) ?? [])][0]; if (p) this.treeOpen.add(p); cur = p; }
  }

  private renderTree() {
    const t = this.treeEl;
    t.innerHTML = "";
    const section = (title: string, ids: string[]) => {
      if (!ids.length) return;
      el("div", "kbg-tree-title", t, title);
      for (const id of ids) this.treeRow(t, id, 0, new Set());
    };
    section("Home", this.roots().filter((i) => this.visible(i)));
    section("Pinned", this.st.pins.filter((i) => this.graph.nodes.has(i)));
    t.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
  }

  private treeRow(parent: HTMLElement, id: string, depth: number, path: Set<string>) {
    const n = this.graph.nodes.get(id)!;
    const kids = this.sortIds([...(this.graph.children.get(id) ?? [])].filter((k) => this.visible(k)));
    const row = el("div", "kbg-tree-row" + (id === this.active ? " is-active" : ""), parent);
    row.style.paddingLeft = 6 + depth * 18 + "px";
    const tw = el("span", "kbg-tree-tw", row, kids.length ? (this.treeOpen.has(id) ? "▾" : "▸") : "");
    tw.onclick = (e) => { e.stopPropagation(); this.treeOpen.has(id) ? this.treeOpen.delete(id) : this.treeOpen.add(id); this.renderTree(); };
    const d = el("span", "kbg-dot", row); d.style.background = colorFor(n.type, this.st);
    el("span", "kbg-tree-label", row, n.name);
    if (kids.length) el("span", "kbg-tree-n", row, String(kids.length));
    row.onclick = () => this.focus(id);
    row.ondblclick = () => this.setMode("map");
    if (this.treeOpen.has(id) && !path.has(id)) {
      const p2 = new Set(path); p2.add(id);
      for (const k of kids) this.treeRow(parent, k, depth + 1, p2);
    }
  }

  // ================= plex =================
  private typeRank(t: string) {
    const i = Object.keys(this.st.typeColors).indexOf(t);
    return i < 0 ? 999 : i;
  }
  private sortIds(ids: string[]) {
    return ids.sort((a, b) => {
      const na = this.graph.nodes.get(a)!, nb = this.graph.nodes.get(b)!;
      return this.typeRank(na.type) - this.typeRank(nb.type) || na.type.localeCompare(nb.type) || na.name.localeCompare(nb.name, undefined, { numeric: true });
    });
  }

  render(animate: boolean) {
    if (!this.active || this.mode !== "map") return;
    const g = this.graph, a = this.active;
    const vis = (ids: Iterable<string>) => this.sortIds([...ids].filter((i) => i !== a && this.visible(i)));
    const parents = vis(g.parents.get(a) ?? []);
    const children = vis(g.children.get(a) ?? []);
    const shown = new Set([a, ...parents, ...children]);
    const jumps = this.st.showJumps ? vis(g.jumps.get(a) ?? []).filter((i) => !shown.has(i)) : [];
    jumps.forEach((j) => shown.add(j));
    const sibs = this.st.showSiblings ? vis(siblingsOf(g, a)).filter((i) => !shown.has(i)) : [];

    const W = this.stage.clientWidth || 900, H = this.stage.clientHeight || 600;
    this.lastW = W; this.lastH = H; this.lastSig = this.signature();
    this.lastOW = this.left.clientWidth; this.lastOH = this.left.clientHeight;
    this.hoverId = null; this.hideCardNow();
    const cap = (ids: string[], zone: Zone, max: number) =>
      this.expanded.has(zone) || ids.length <= max ? { ids, more: 0 } : { ids: ids.slice(0, max - 1), more: ids.length - (max - 1) };
    const P = cap(parents, "parent", 6);
    const C = cap(children, "child", this.st.maxChildren);
    const J = cap(jumps, "jump", 12);
    const S = cap(sibs, "sibling", this.st.maxSiblings);

    type Want = { id: string; zone: Zone; key: string; more?: number; moreZone?: Zone };
    const want: Want[] = [{ id: a, zone: "active", key: a }];
    P.ids.forEach((id) => want.push({ id, zone: "parent", key: id }));
    C.ids.forEach((id) => want.push({ id, zone: "child", key: id }));
    J.ids.forEach((id) => want.push({ id, zone: "jump", key: id }));
    S.ids.forEach((id) => want.push({ id, zone: "sibling", key: id }));
    for (const [z, m] of [["parent", P.more], ["child", C.more], ["jump", J.more], ["sibling", S.more]] as [Zone, number][])
      if (m > 0) want.push({ id: "__more_" + z, zone: "more", key: "__more_" + z, more: m, moreZone: z });

    const prev = this.placed;
    const keep = new Set(want.map((w) => w.key));
    for (const [k, e] of this.nodeEls) if (!keep.has(k)) {
      e.classList.add("is-leaving"); this.nodeEls.delete(k);
      setTimeout(() => e.remove(), animate ? ANIM_MS : 0);
    }
    const from = prev.get(a);
    for (const w of want) {
      let e = this.nodeEls.get(w.key);
      if (!e) {
        e = el("div", "kbg-node", this.layer);
        this.nodeEls.set(w.key, e);
        const f = from ?? { x: W / 2, y: H / 2, w: 0, h: 0 };
        e.style.left = f.x + "px"; e.style.top = f.y + "px"; e.style.opacity = "0";
        e.dataset.new = "1";
      }
      this.fillNode(e, w.id, w.zone, w.more, w.moreZone);
    }

    // --- layout ---
    const size = (k: string) => { const e = this.nodeEls.get(k)!; return { w: e.offsetWidth, h: e.offsetHeight }; };
    const placed = new Map<string, Placed>();
    const put = (k: string, zone: Zone, x: number, y: number) => { const s = size(k); placed.set(k, { id: k, zone, x, y, w: s.w, h: s.h }); };
    const fs = SIZES[this.sizeIdx];
    const rowH = fs * 1.6 + 14;
    // long active name — shrink the font so there is room for jumps on the left
    {
      const ae = this.nodeEls.get(a)!;
      const w0 = ae.offsetWidth, lim = W * 0.4;
      if (w0 > lim) ae.style.fontSize = Math.max(fs * 1.1, (fs * 1.6 * lim) / w0) + "px";
    }
    const as = size(a);
    const cx = W * 0.47, cy = Math.max(rowH * 2.6 + as.h, H * 0.4);
    put(a, "active", cx - as.w / 2, cy - as.h / 2);

    // parents: a row above the active node
    const pKeys = [...P.ids, ...(P.more ? ["__more_parent"] : [])];
    const pY = cy - as.h / 2 - rowH * 2.2;
    {
      const gap = 28;
      const tw = pKeys.reduce((t, k) => t + size(k).w + gap, -gap);
      let x = cx - tw / 2;
      for (const k of pKeys) { put(k, "parent", x, pY); x += size(k).w + gap; }
    }
    const childTop = cy + as.h / 2 + rowH * 1.9;
    const limitW = (keys: string[], w: number) => { for (const k of keys) { const e = this.nodeEls.get(k)!; e.style.maxWidth = Math.max(80, w) + "px"; } };
    // siblings: a column on the right, from the parent row down (connected to the parent)
    const sKeys = [...S.ids, ...(S.more ? ["__more_sibling"] : [])];
    const sx = Math.max(cx + as.w / 2 + 60, W * 0.64);
    limitW(sKeys, W - sx - 14);
    {
      let y = pY + rowH * 0.9;
      for (const k of sKeys) { put(k, "sibling", sx, y); y += rowH * 0.92; }
    }
    // jumps: a column left of the active node, kept above the children
    const jKeys = [...J.ids, ...(J.more ? ["__more_jump"] : [])];
    let jxr = cx - as.w / 2 - 60;
    const step = rowH * 0.92;
    if (jxr >= 230 || !jKeys.length) {
      limitW(jKeys, jxr - 14);
      const total = jKeys.length * step;
      let y = cy - total / 2;
      if (y + total > childTop - 6) y = childTop - 6 - total;
      if (y < 6) y = 6;
      for (const k of jKeys) { put(k, "jump", Math.max(12, jxr - size(k).w), y); y += step; }
    } else if ((() => {
      // is there room top-left for a jump grid with columns at least 170px wide
      const pLeft = pKeys.length ? Math.min(...pKeys.map((k) => placed.get(k)!.x)) : W;
      const right = Math.min(pLeft - 24, cx - 40);
      const rowsFit = Math.max(1, Math.floor((cy - as.h / 2 - 18) / step));
      const cols = Math.ceil(jKeys.length / rowsFit);
      return right >= 200 && (right - 12) / cols >= 170;
    })()) {
      // wide active node: jumps as a grid in the top-left corner, above the active row
      const pLeft = pKeys.length ? Math.min(...pKeys.map((k) => placed.get(k)!.x)) : W;
      const right = Math.min(pLeft - 24, cx - 40);
      const bottom = cy - as.h / 2 - 12;
      const rowsFit = Math.max(1, Math.floor((bottom - 6) / step));
      const cols = Math.ceil(jKeys.length / rowsFit);
      const rows = Math.ceil(jKeys.length / cols);
      const colW = (right - 12) / cols;
      limitW(jKeys, colW - 22);
      jKeys.forEach((k, i) => {
        const c = Math.floor(i / rows), r = i % rows;
        put(k, "jump", 12 + c * colW + 10, bottom - (rows - r) * step);
      });
    }
    // children: columns below the active node (filled column by column), left of the siblings
    const cKeys = [...C.ids, ...(C.more ? ["__more_child"] : [])];
    if (cKeys.length) {
      const n = cKeys.length;
      const jPlaced = jKeys.filter((k) => placed.has(k));
      const jBottom = jPlaced.length ? Math.max(...jPlaced.map((k) => placed.get(k)!.y + size(k).h)) : 0;
      const sBottom = sKeys.length ? Math.max(...sKeys.map((k) => placed.get(k)!.y + size(k).h)) : 0;
      const xL = 12, xR = sKeys.length && sBottom > childTop ? sx - 24 : W - 12;
      const avail = Math.max(200, xR - xL);
      let colW = Math.min(360, Math.max(...cKeys.map((k) => size(k).w)) + 40);
      const maxCols = Math.max(1, Math.floor(avail / Math.min(colW, 260)));
      let cols = n === 1 ? 1 : Math.min(maxCols, Math.max(2, Math.ceil(n / 6)));
      const rows = Math.ceil(n / cols);
      cols = Math.ceil(n / rows);
      colW = Math.min(colW, avail / cols);
      limitW(cKeys, colW - 24);
      const totalW = cols * colW;
      const x0 = Math.max(xL, Math.min(cx - totalW / 2, xR - totalW));
      const y0 = Math.max(childTop, jBottom > childTop - 6 ? jBottom + 10 : childTop);
      cKeys.forEach((k, i) => {
        const c = Math.floor(i / rows), r = i % rows;
        const mid = x0 + c * colW + colW / 2;
        put(k, "child", mid - size(k).w / 2, y0 + r * rowH * 0.95);
      });
    }

    // jumps that did not fit on the left — rows below the children
    const unplacedJ = jKeys.filter((k) => !placed.has(k));
    if (unplacedJ.length) {
      let y = cy + as.h / 2 + rowH * 1.2;
      for (const p of placed.values()) if (p.zone === "child" || p.id === "__more_child") y = Math.max(y, p.y + p.h + rowH * 0.6);
      limitW(unplacedJ, Math.min(260, W - 40));
      let x = 12;
      for (const k of unplacedJ) {
        const w = size(k).w;
        if (x > 12 && x + w > W - 12) { x = 12; y += rowH * 0.92; }
        put(k, "jump", x, y); x += w + 22;
      }
    }

    // --- apply ---
    this.stage.classList.toggle("no-anim", !animate);
    for (const [k, p] of placed) {
      const e = this.nodeEls.get(k)!;
      if (e.dataset.new) { void e.offsetWidth; delete e.dataset.new; }
      e.style.left = p.x + "px"; e.style.top = p.y + "px"; e.style.opacity = "1";
    }
    this.placed = placed;
    let maxY = 0, maxX = 0;
    for (const p of placed.values()) { maxY = Math.max(maxY, p.y + p.h); maxX = Math.max(maxX, p.x + p.w); }
    const LH = Math.max(H, maxY + 30), LW = Math.max(W, maxX + 20);
    this.layer.style.height = LH + "px";
    this.svg.setAttribute("height", String(LH)); this.svg.setAttribute("width", String(LW));
    this.animUntil = performance.now() + (animate ? ANIM_MS + 80 : 0);
    this.loopLines();
  }

  private fillNode(e: HTMLElement, id: string, zone: Zone, more?: number, moreZone?: Zone) {
    e.innerHTML = "";
    e.style.maxWidth = "";
    e.style.fontSize = "";
    e.className = "kbg-node kbg-zone-" + zone;
    if (zone === "more") {
      el("span", "kbg-label", e, `+${more}`);
      e.title = "Show all";
      e.onclick = () => { this.expanded.add(moreZone!); this.render(true); };
      e.ondblclick = null; e.onmouseenter = null; e.onmouseleave = null; e.onmousedown = null; e.oncontextmenu = null;
      delete e.dataset.id;
      return;
    }
    const n = this.graph.nodes.get(id)!;
    const g = this.graph;
    e.style.setProperty("--kbg-c", colorFor(n.type, this.st));
    if (this.visited.has(id) && zone !== "active") e.classList.add("is-visited");
    if (n.stub) e.classList.add("is-stub");
    if (n.type === "Error") e.classList.add("is-error");
    if (zone === "active") el("span", "kbg-halo", e);
    // gates: top — parents, bottom — children, left — jumps. Empty gates show on the active node and on hover.
    // Click a gate to add a node, drag from a gate to link to another node.
    e.dataset.id = id;
    const gate = (gt: Gate, has: boolean, extra = "") => {
      const ge = el("span", `kbg-gate kbg-gate-${gt}${has ? "" : " is-empty"}${extra}`, e);
      ge.dataset.gate = gt;
      ge.title = { top: "Parent gate: click to add, drag to link", bottom: "Child gate: click to add, drag to link", left: "Jump gate: click to add, drag to link" }[gt];
      ge.onmousedown = (ev) => { ev.stopPropagation(); this.startDrag(ev, id, gt, ge); };
      ge.onclick = (ev) => ev.stopPropagation();
    };
    gate("top", !!g.parents.get(id)?.size);
    gate("bottom", !!g.children.get(id)?.size, zone !== "active" && g.children.get(id)?.size ? " is-kids" : "");
    gate("left", !!g.jumps.get(id)?.size);
    e.onmousedown = (ev) => this.startDrag(ev, id, null, e);
    e.oncontextmenu = (ev) => { ev.preventDefault(); this.nodeMenu(ev, id, zone); };
    const tdot = el("span", "kbg-tdot", e); tdot.title = n.type;
    el("span", "kbg-label", e, n.name);
    e.onclick = (ev) => {
      if (this.clickSuppressed()) return;
      if (ev.ctrlKey || ev.metaKey) { this.cb.openNote(id, true); return; }
      if (id !== this.active) this.focus(id);
    };
    e.ondblclick = () => this.cb.openNote(id, false);
    e.onmouseenter = () => {
      if (this.drag?.moved) return;
      this.cancelHide();
      if (this.cardFor === id && this.card.classList.contains("is-open")) return;
      this.hoverId = id; this.drawLines(); this.showCard(id, e);
    };
    e.onmouseleave = () => this.scheduleHide();
  }

  // preview card: opens on hover; the mouse can move into it and scroll to the end
  private hideTimer: number | null = null;
  private cardFor = "";
  private cancelHide() { if (this.hideTimer !== null) { window.clearTimeout(this.hideTimer); this.hideTimer = null; } }
  private scheduleHide() {
    this.cancelHide();
    this.hideTimer = window.setTimeout(() => {
      this.hideTimer = null;
      this.card.classList.remove("is-open"); this.cardFor = "";
      this.hoverId = null; this.drawLines();
    }, 350);
  }
  private hideCardNow() { this.cancelHide(); this.card.classList.remove("is-open"); this.cardFor = ""; }

  private async showCard(id: string, anchor: HTMLElement) {
    if (id === this.active) { this.hideCardNow(); return; }
    const n = this.graph.nodes.get(id)!;
    const c = this.card;
    this.cardFor = id;
    c.innerHTML = "";
    c.onmouseenter = () => this.cancelHide();
    c.onmouseleave = () => this.scheduleHide();
    const head = el("div", "kbg-card-head", c);
    el("div", "kbg-card-title", head, n.name);
    el("div", "kbg-card-type", head, [n.type, ...n.modules, n.status].filter(Boolean).join(" · "));
    const body = el("div", "kbg-card-body markdown-rendered", c);
    const clean = (t: string) => t.replace(/\*\*|__|`/g, "").replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
    // position: below the node, or above if it does not fit; height limited to the visible area
    const r = anchor.getBoundingClientRect(), s = this.left.getBoundingClientRect();
    const below = s.bottom - r.bottom - 16, above = r.top - s.top - 16;
    const maxH = Math.max(160, Math.min(420, Math.max(below, above)));
    c.style.maxHeight = maxH + "px";
    let x = r.left - s.left;
    if (x + 380 > s.width) x = s.width - 386;
    c.style.left = Math.max(6, x) + "px";
    if (below >= Math.min(maxH, 260) || below >= above) { c.style.top = r.bottom - s.top + 4 + "px"; c.style.bottom = ""; }
    else { c.style.top = ""; c.style.bottom = s.bottom - r.top + 4 + "px"; }
    c.classList.add("is-open");
    if (this.cb.renderNote) {
      await this.cb.renderNote(id, body);
    } else {
      body.textContent = clean(n.excerpt);
      if (!n.excerpt && this.cb.readExcerpt) {
        const t = await this.cb.readExcerpt(id);
        if (this.cardFor === id) body.textContent = clean(t);
      }
    }
  }

  // ================= lines =================
  private loopLines = () => {
    this.drawLines();
    if (performance.now() < this.animUntil) requestAnimationFrame(this.loopLines);
  };

  private box(k: string) {
    const e = this.nodeEls.get(k);
    if (!e) return null;
    const s = this.layer.getBoundingClientRect(), r = e.getBoundingClientRect();
    return { x: r.left - s.left, y: r.top - s.top, w: r.width, h: r.height };
  }

  private drawLines() {
    const a = this.active;
    if (!a) return;
    const svg = this.svg;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const A = this.box(a);
    if (!A) return;
    const curve = (x1: number, y1: number, x2: number, y2: number, vertical: boolean, cls: string) => {
      const p = document.createElementNS(SVGNS, "path");
      const d = vertical
        ? `M${x1},${y1} C${x1},${(y1 + y2) / 2} ${x2},${(y1 + y2) / 2} ${x2},${y2}`
        : `M${x1},${y1} C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2},${y2}`;
      p.setAttribute("d", d); p.setAttribute("class", cls);
      svg.appendChild(p);
      return p;
    };
    // invisible wide line on top — for the right-click "Remove link"
    const hit = (vis: SVGPathElement, other: string) => {
      const h = document.createElementNS(SVGNS, "path");
      h.setAttribute("d", vis.getAttribute("d")!); h.setAttribute("class", "kbg-hit");
      h.onmouseenter = () => vis.classList.add("is-hot");
      h.onmouseleave = () => { if (this.hoverId !== other) vis.classList.remove("is-hot"); };
      h.oncontextmenu = (ev) => { ev.preventDefault(); this.unlinkMenu(ev, a, other); };
      svg.appendChild(h);
    };
    const label = (x: number, y: number, text: string) => {
      const t = document.createElementNS(SVGNS, "text");
      t.setAttribute("x", String(x)); t.setAttribute("y", String(y));
      t.setAttribute("class", "kbg-link-label"); t.textContent = text;
      svg.appendChild(t);
    };
    const an = this.graph.nodes.get(a)!;
    const items = [...this.placed.values()].filter((p) => p.id !== a);
    // first visible parent — sibling lines start from it
    const firstParent = items.find((p) => p.zone === "parent" && !p.id.startsWith("__"));
    const PB = firstParent ? this.box(firstParent.id) : null;
    const hoverChain = new Set<string>();
    if (this.hoverId) hoverChain.add(this.hoverId);
    for (const p of items) {
      const B = this.box(p.id);
      if (!B) continue;
      const hot = hoverChain.has(p.id);
      const cls = "kbg-link" + (hot ? " is-hot" : "") + (p.zone === "jump" ? " is-jump" : "");
      const n = this.graph.nodes.get(p.id);
      const zone = p.zone === "more" ? (p.id.replace("__more_", "") as Zone) : p.zone;
      const real = !p.id.startsWith("__");
      if (zone === "parent") {
        const v = curve(A.x + A.w / 2, A.y, B.x + B.w / 2, B.y + B.h, true, cls);
        if (real) hit(v, p.id);
        if (hot && n) { const t = this.st.linkLabels[`${n.type}>${an.type}`]; if (t) label((A.x + B.x + A.w / 2 + B.w / 2) / 2, (A.y + B.y + B.h) / 2, t); }
      } else if (zone === "child") {
        const v = curve(A.x + A.w / 2, A.y + A.h, B.x + B.w / 2, B.y, true, cls);
        if (real) hit(v, p.id);
        if (hot && n) { const t = this.st.linkLabels[`${an.type}>${n.type}`]; if (t) label(B.x + B.w / 2, B.y - 6, t); }
      } else if (zone === "jump") {
        const v = curve(A.x, A.y + A.h / 2, B.x + B.w, B.y + B.h / 2, false, cls);
        if (real) hit(v, p.id);
      } else if (zone === "sibling") {
        if (PB) curve(PB.x + PB.w / 2, PB.y + PB.h, B.x + B.w / 2, B.y, true, cls);
      }
    }
    if (this.qaState && !this.drag?.moved) this.drawQaLine();
  }

  // ================= drag to link =================
  private clickSuppressed() { return performance.now() < this.suppressClickUntil; }

  private startDrag(ev: MouseEvent, src: string, gate: Gate | null, from: HTMLElement) {
    if (ev.button !== 0 || !this.cb.link) return;
    const L = this.left.getBoundingClientRect(), r = from.getBoundingClientRect();
    const sx = gate ? r.left + r.width / 2 - L.left : ev.clientX - L.left;
    const sy = gate ? r.top + r.height / 2 - L.top : ev.clientY - L.top;
    this.drag = { src, gate, x0: ev.clientX, y0: ev.clientY, sx, sy, moved: false };
    if (gate) ev.preventDefault();
  }

  private dropTarget(x: number, y: number): { id: string; gate: Gate | null; el: HTMLElement } | null {
    const hitEl = document.elementFromPoint(x, y) as HTMLElement | null;
    if (!hitEl || !this.root.contains(hitEl)) return null;
    const host = hitEl.closest<HTMLElement>(".kbg-node[data-id], .kbg-chip[data-id]");
    if (!host) return null;
    const g = hitEl.closest<HTMLElement>(".kbg-gate");
    return { id: host.dataset.id!, gate: (g?.dataset.gate as Gate) ?? null, el: host };
  }

  // what happens on drop: attach other to owner's gate
  private resolveDrop(t: { id: string; gate: Gate | null }, d = this.drag!): { owner: string; gate: Gate; other: string } | null {
    if (t.id === d.src) return null;
    if (d.gate) return { owner: d.src, gate: d.gate, other: t.id };
    return { owner: t.id, gate: t.gate ?? "bottom", other: d.src };
  }

  private describe(r: { owner: string; gate: Gate; other: string }) {
    const nm = (id: string) => `"${this.graph.nodes.get(id)?.name ?? id}"`;
    if (r.gate === "bottom") return `${nm(r.other)} becomes a child of ${nm(r.owner)}`;
    if (r.gate === "top") return `${nm(r.other)} becomes a parent of ${nm(r.owner)}`;
    return `${nm(r.other)} ↔ jump with ${nm(r.owner)}`;
  }

  private onDragMove = (ev: MouseEvent) => {
    const d = this.drag;
    if (!d) return;
    if (!d.moved && Math.hypot(ev.clientX - d.x0, ev.clientY - d.y0) < 8) return;
    if (!d.moved) { d.moved = true; this.closeQa(); this.root.classList.add("is-dragging"); this.hideCardNow(); }
    const L = this.left.getBoundingClientRect();
    const x = ev.clientX - L.left, y = ev.clientY - L.top;
    const svg = this.dragSvg;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const p = document.createElementNS(SVGNS, "path");
    p.setAttribute("d", `M${d.sx},${d.sy} C${d.sx},${(d.sy + y) / 2} ${x},${(d.sy + y) / 2} ${x},${y}`);
    p.setAttribute("class", "kbg-drag-line");
    svg.appendChild(p);
    this.root.querySelectorAll(".is-drop").forEach((e) => e.classList.remove("is-drop"));
    const t = this.dropTarget(ev.clientX, ev.clientY);
    const r = t ? this.resolveDrop(t) : null;
    if (t && r) {
      t.el.classList.add("is-drop");
      this.dragHint.textContent = this.describe(r);
      this.dragHint.style.left = Math.min(x + 14, L.width - 260) + "px";
      this.dragHint.style.top = y + 16 + "px";
      this.dragHint.classList.add("is-on");
    } else this.dragHint.classList.remove("is-on");
  };

  private onDragUp = (ev: MouseEvent) => {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    while (this.dragSvg.firstChild) this.dragSvg.removeChild(this.dragSvg.firstChild);
    this.dragHint.classList.remove("is-on");
    this.root.classList.remove("is-dragging");
    this.root.querySelectorAll(".is-drop").forEach((e) => e.classList.remove("is-drop"));
    if (!d.moved) {
      if (d.gate) this.openQa(d.src, d.gate);
      return;
    }
    this.suppressClickUntil = performance.now() + 300;
    const t = this.dropTarget(ev.clientX, ev.clientY);
    const r = t ? this.resolveDrop(t, d) : null;
    if (r) { this.cb.link?.(r.owner, r.gate, r.other); return; }
    // a gate line dropped on empty space — the input appears at the end of the line
    if (d.gate && !t) {
      const L = this.left.getBoundingClientRect();
      this.openQa(d.src, d.gate, { x: ev.clientX - L.left, y: ev.clientY - L.top });
    }
  };

  // ================= quick add =================
  private closeQaOutside = (e: MouseEvent) => {
    if (!this.qaState) return;
    const t = e.target as Node;
    if (this.qa.contains(t) || this.menu.contains(t) || (t as HTMLElement).closest?.(".kbg-gate")) return;
    this.closeQa();
  };
  private closeQa() {
    this.qaState = null; this.qa.classList.remove("is-open");
    while (this.dragSvg.firstChild) this.dragSvg.removeChild(this.dragSvg.firstChild);
  }

  // line from the gate to the input while it is open
  private drawQaLine() {
    const st = this.qaState;
    const svg = this.dragSvg;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    if (!st) return;
    const ne = this.nodeEls.get(st.owner) ?? (this.root.querySelector(`[data-id="${CSS.escape(st.owner)}"]`) as HTMLElement | null);
    const ge = ne?.querySelector<HTMLElement>(`.kbg-gate-${st.gate}`);
    if (!ge) return;
    const L = this.left.getBoundingClientRect(), g = ge.getBoundingClientRect(), q = this.qa.getBoundingClientRect();
    const x1 = g.left + g.width / 2 - L.left, y1 = g.top + g.height / 2 - L.top;
    let x2: number, y2: number;
    if (st.gate === "left") { x2 = q.right - L.left; y2 = q.top - L.top + 24; }
    else { x2 = Math.min(Math.max(x1, q.left - L.left + 20), q.right - L.left - 20); y2 = st.gate === "bottom" ? q.top - L.top : q.bottom - L.top; }
    const p = document.createElementNS(SVGNS, "path");
    p.setAttribute("d", st.gate === "left"
      ? `M${x1},${y1} C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2},${y2}`
      : `M${x1},${y1} C${x1},${(y1 + y2) / 2} ${x2},${(y1 + y2) / 2} ${x2},${y2}`);
    p.setAttribute("class", "kbg-drag-line is-qa");
    svg.appendChild(p);
  }

  private placeQa() {
    const st = this.qaState;
    if (!st) return;
    const L = this.left.getBoundingClientRect();
    const ne = this.nodeEls.get(st.owner) ?? (this.root.querySelector(`[data-id="${CSS.escape(st.owner)}"]`) as HTMLElement | null);
    const r = ne ? ne.getBoundingClientRect() : { left: L.left + L.width / 2 - 200, right: L.left + L.width / 2, top: L.top + L.height / 2, bottom: L.top + L.height / 2, width: 0 } as DOMRect;
    const W = 420;
    let x: number, y: number;
    if (st.at) {
      x = st.at.x - W / 2;
      y = st.gate === "top" ? st.at.y - this.qa.offsetHeight : st.gate === "left" ? st.at.y - 20 : st.at.y;
      if (st.gate === "left") x = st.at.x - W;
    } else if (st.gate === "left") { x = r.left - L.left - W - 14; y = r.top - L.top - 6; if (x < 6) { x = 6; y = r.bottom - L.top + 10; } }
    else { x = r.left - L.left + r.width / 2 - W / 2; y = st.gate === "bottom" ? r.bottom - L.top + 14 : r.top - L.top - 14 - this.qa.offsetHeight; }
    x = Math.max(6, Math.min(x, L.width - W - 6));
    y = Math.max(6, Math.min(y, L.height - this.qa.offsetHeight - 6));
    this.qa.style.left = x + "px"; this.qa.style.top = y + "px";
    this.drawQaLine();
  }

  private openQa(owner: string, gate: Gate, at?: { x: number; y: number }) {
    if (!this.cb.create) return;
    const rel = gate === "bottom" ? "child" : gate === "top" ? "parent" : "jump";
    this.qaState = { owner, gate, type: suggestType(this.graph, owner, rel), sel: 0, at };
    const q = this.qa;
    q.innerHTML = "";
    const on = this.graph.nodes.get(owner)!;
    el("div", "kbg-qa-title", q, { top: "Parent of", bottom: "Child of", left: "Jump from" }[gate] + ` "${on.name}"`);
    const row = el("div", "kbg-qa-row", q);
    const inp = el("input", "kbg-qa-input", row) as HTMLInputElement;
    inp.placeholder = { top: "Parent note name", bottom: "Child note name", left: "Jump note name" }[gate];
    const tbtn = el("button", "kbg-qa-type", row);
    const tags = el("input", "kbg-qa-tags", row) as HTMLInputElement;
    tags.placeholder = "#tags";
    const list = el("div", "kbg-qa-list", q);
    el("div", "kbg-qa-help", q, "Enter — create (field stays open for the next one) or link · ↑↓ — select · Esc — close");
    const drawType = () => {
      tbtn.innerHTML = "";
      const d = el("span", "kbg-dot", tbtn); d.style.background = colorFor(this.qaState!.type, this.st);
      el("span", "", tbtn, this.qaState!.type + " ▾");
    };
    tbtn.onclick = (ev) => {
      ev.stopPropagation();
      const m = this.openMenuAt(tbtn);
      const f = el("input", "kbg-mi-search", m) as HTMLInputElement; f.placeholder = "Type";
      const box = el("div", "", m);
      const draw = () => {
        box.innerHTML = "";
        const all = allTypes(this.graph, this.st).filter((t) => t.toLowerCase().includes(f.value.toLowerCase()));
        if (f.value.trim() && !all.includes(f.value.trim())) all.unshift(f.value.trim());
        for (const t of all) {
          const it = el("div", "kbg-mi", box);
          const d = el("span", "kbg-dot", it); d.style.background = colorFor(t, this.st);
          el("span", "kbg-mi-label", it, t);
          it.onclick = () => { this.qaState!.type = t; drawType(); this.closeMenu(); inp.focus(); };
        }
      };
      f.oninput = draw;
      f.onkeydown = (e) => { if (e.key === "Enter") (box.firstElementChild as HTMLElement | null)?.click(); };
      draw(); setTimeout(() => f.focus(), 0);
    };
    type Opt = { kind: "create" | "link"; id?: string; name: string };
    let opts: Opt[] = [];
    const drawList = () => {
      list.innerHTML = "";
      const v = inp.value.trim();
      opts = [];
      if (v) {
        const exact = this.graph.byName.get(v.toLowerCase());
        if (!exact) opts.push({ kind: "create", name: v });
        for (const n of searchNodes(this.graph, v, 8)) if (n.id !== owner) opts.push({ kind: "link", id: n.id, name: n.name });
      }
      const st = this.qaState!;
      st.sel = Math.min(st.sel, Math.max(0, opts.length - 1));
      opts.forEach((o, i) => {
        const it = el("div", "kbg-qa-item" + (i === st.sel ? " is-sel" : ""), list);
        if (o.kind === "create") {
          el("span", "kbg-qa-plus", it, "＋");
          el("span", "kbg-mi-label", it, `Create "${o.name}"`);
          el("span", "kbg-mi-extra", it, st.type);
        } else {
          const n = this.graph.nodes.get(o.id!)!;
          const d = el("span", "kbg-dot", it); d.style.background = colorFor(n.type, this.st);
          el("span", "kbg-mi-label", it, n.name);
          const dup = [...this.graph.nodes.values()].filter((x) => x.name.toLowerCase() === n.name.toLowerCase()).length > 1;
          const folder = n.id.includes("/") ? n.id.slice(0, n.id.lastIndexOf("/")).split("/").slice(-2).join("/") : "";
          el("span", "kbg-mi-extra", it, "link · " + n.type + (dup && folder ? " · " + folder : ""));
        }
        it.onmousedown = (e) => { e.preventDefault(); st.sel = i; run(); };
      });
      list.style.display = opts.length ? "" : "none";
      this.placeQa();
    };
    const run = async () => {
      const st = this.qaState;
      if (!st) return;
      const o = opts[st.sel];
      if (!o) return;
      if (o.kind === "create") {
        if (BAD_NAME.test(o.name)) { this.cb.notice?.('A name cannot contain \\ / : * ? " < > | # ^ [ ]'); return; }
        const tg = tags.value.split(/[\s,]+/).map((t) => t.replace(/^#/, "")).filter(Boolean);
        await this.cb.create!(st.owner, st.gate, o.name, st.type, tg);
      } else {
        // linked an existing note — close the field; after creating a new one keep it open for the next
        await this.cb.link!(st.owner, st.gate, o.id!);
        this.closeQa(); this.root.focus();
        return;
      }
      inp.value = ""; st.sel = 0; drawList(); inp.focus();
    };
    inp.oninput = () => { this.qaState!.sel = 0; drawList(); };
    const keys = (e: KeyboardEvent) => {
      const st = this.qaState!;
      if (e.key === "ArrowDown") { e.preventDefault(); st.sel = Math.min(opts.length - 1, st.sel + 1); drawList(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); st.sel = Math.max(0, st.sel - 1); drawList(); }
      else if (e.key === "Enter") { e.preventDefault(); run(); }
      else if (e.key === "Escape") { e.preventDefault(); this.closeQa(); this.root.focus(); }
      e.stopPropagation();
    };
    inp.onkeydown = keys;
    tags.onkeydown = (e) => { if (e.key === "Enter" || e.key === "Escape") keys(e); else e.stopPropagation(); };
    drawType();
    q.classList.add("is-open");
    drawList();
    setTimeout(() => inp.focus(), 0);
  }

  // ================= context menus =================
  private openMenuAtPoint(ev: MouseEvent) {
    const R = this.root.getBoundingClientRect();
    this.menu.style.left = Math.min(ev.clientX - R.left, R.width - 330) + "px";
    this.menu.style.top = ev.clientY - R.top + 2 + "px";
    this.menu.innerHTML = "";
    this.menu.classList.add("is-open");
    this.hideCardNow();
    // after filling: move up if it does not fit below
    requestAnimationFrame(() => this.fitMenu(ev.clientY - R.top));
    return this.menu;
  }
  private fitMenu(y: number) {
    const R = this.root.getBoundingClientRect(), h = this.menu.offsetHeight;
    if (y + 2 + h > R.height - 4) this.menu.style.top = Math.max(4, Math.min(y - h - 2, R.height - h - 4)) + "px";
  }

  private linked(a: string, b: string) {
    const g = this.graph;
    return !!(g.parents.get(a)?.has(b) || g.children.get(a)?.has(b) || g.jumps.get(a)?.has(b));
  }

  private nodeMenu(ev: MouseEvent, id: string, zone: Zone) {
    const n = this.graph.nodes.get(id)!;
    const m = this.openMenuAtPoint(ev);
    el("div", "kbg-mi-title", m, n.name);
    const cmd = (label: string, fn: () => void) => { const it = el("div", "kbg-mi kbg-mi-cmd", m, label); it.onclick = () => { this.closeMenu(); fn(); }; };
    cmd("Add child", () => this.openQa(id, "bottom"));
    cmd("Add parent", () => this.openQa(id, "top"));
    cmd("Add jump", () => this.openQa(id, "left"));
    el("div", "kbg-mi-sep", m);
    cmd("Open in editor", () => this.cb.openNote(id, true));
    cmd(this.st.pins.includes(id) ? "Unpin" : "Pin", () => {
      const i = this.st.pins.indexOf(id);
      i >= 0 ? this.st.pins.splice(i, 1) : this.st.pins.push(id);
      this.cb.saveSettings(); this.renderBars();
    });
    const a = this.active;
    if (a && id !== a && zone !== "sibling" && this.linked(a, id) && this.cb.unlink) {
      el("div", "kbg-mi-sep", m);
      const it = el("div", "kbg-mi kbg-mi-cmd is-danger", m, `Remove link with "${this.graph.nodes.get(a)!.name}"`);
      it.onclick = () => this.confirmUnlink(m, a, id);
    }
  }

  private unlinkMenu(ev: MouseEvent, a: string, b: string) {
    if (!this.cb.unlink) return;
    const m = this.openMenuAtPoint(ev);
    const it = el("div", "kbg-mi kbg-mi-cmd is-danger", m,
      `Remove link "${this.graph.nodes.get(a)!.name}" — "${this.graph.nodes.get(b)!.name}"`);
    it.onclick = () => this.confirmUnlink(m, a, b);
  }

  private confirmUnlink(m: HTMLElement, a: string, b: string) {
    const top = parseFloat(m.style.top) || 0, bottom = top + m.offsetHeight;
    m.innerHTML = "";
    requestAnimationFrame(() => { const R = this.root.getBoundingClientRect(); if (top + m.offsetHeight > R.height - 4) m.style.top = Math.max(4, bottom - m.offsetHeight) + "px"; });
    el("div", "kbg-mi-title", m, "Remove this link? Both notes stay; only the frontmatter property is edited.");
    el("div", "kbg-confirm-names", m, `"${this.graph.nodes.get(a)!.name}" — "${this.graph.nodes.get(b)!.name}"`);
    const row = el("div", "kbg-confirm-row", m);
    const yes = el("button", "kbg-btn is-danger", row, "Remove");
    const no = el("button", "kbg-btn", row, "Cancel");
    yes.onclick = () => { this.closeMenu(); this.cb.unlink!(a, b); };
    no.onclick = () => this.closeMenu();
  }
}
