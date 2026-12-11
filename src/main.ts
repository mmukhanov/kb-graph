import { App, ItemView, MarkdownRenderer, Notice, Plugin, PluginSettingTab, Setting, TFile, WorkspaceLeaf, debounce, normalizePath } from "obsidian";
import { buildGraph, DEFAULT_SETTINGS, Graph, KBSettings, NoteInfo, editFmList, wikiLink, yamlScalar, folderFor, BAD_NAME } from "./graph";
import { Plex, Gate } from "./plex";

interface Edit { path: string; before: string; after: string }
interface UndoEntry { label: string; edits: Edit[]; created: string[] }

const VIEW_TYPE = "kb-graph-plex";

export default class KBGraphPlugin extends Plugin {
  settings!: KBSettings;
  graph!: Graph;
  private noteLeaf: WorkspaceLeaf | null = null;
  private undoStack: UndoEntry[] = [];

  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.settings.typeColors = Object.assign({}, DEFAULT_SETTINGS.typeColors, this.settings.typeColors);
    this.settings.linkLabels = Object.assign({}, DEFAULT_SETTINGS.linkLabels, this.settings.linkLabels);
    this.registerView(VIEW_TYPE, (leaf) => new PlexView(leaf, this));
    this.addRibbonIcon("network", "KB Graph", () => this.activateView());
    this.addCommand({ id: "open", name: "Open graph", callback: () => this.activateView() });
    this.addCommand({
      id: "focus-current", name: "Reveal current note in graph",
      callback: async () => {
        const f = this.app.workspace.getActiveFile();
        const v = await this.activateView();
        if (f && v) v.plex?.focus(f.path);
      },
    });
    this.addSettingTab(new KBSettingTab(this.app, this));

    const rebuild = debounce(() => this.rebuild(), 500, true);
    this.app.workspace.onLayoutReady(() => {
      this.rebuild();
      this.registerEvent(this.app.metadataCache.on("resolved", rebuild));
      this.registerEvent(this.app.vault.on("rename", rebuild));
      this.registerEvent(this.app.vault.on("delete", rebuild));
      this.registerEvent(this.app.workspace.on("file-open", (f) => {
        if (!f || !this.settings.followActiveNote) return;
        for (const v of this.views()) if (v.plex && v.plex.activeId !== f.path) v.plex.focus(f.path);
      }));
    });
  }

  views(): PlexView[] {
    return this.app.workspace.getLeavesOfType(VIEW_TYPE).map((l) => l.view as PlexView).filter((v) => v instanceof PlexView);
  }

  collect(): NoteInfo[] {
    const out: NoteInfo[] = [];
    const resolved = this.app.metadataCache.resolvedLinks;
    for (const f of this.app.vault.getMarkdownFiles()) {
      const cache = this.app.metadataCache.getFileCache(f);
      out.push({
        id: f.path,
        name: f.basename,
        fm: (cache?.frontmatter as Record<string, any>) ?? {},
        links: Object.keys(resolved[f.path] ?? {}).filter((p) => p.endsWith(".md")),
      });
    }
    return out;
  }

  rebuild() {
    this.graph = buildGraph(this.collect(), this.settings, (name, from) =>
      this.app.metadataCache.getFirstLinkpathDest(name, from)?.path ?? null);
    for (const v of this.views()) v.plex?.setGraph(this.graph);
  }

  async activateView(): Promise<PlexView | null> {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = ws.getLeaf("tab");
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    ws.revealLeaf(leaf);
    return leaf.view instanceof PlexView ? leaf.view : null;
  }

  async openNote(path: string, newTab: boolean) {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) return;
    const ws = this.app.workspace;
    let leaf: WorkspaceLeaf;
    if (newTab) leaf = ws.getLeaf("tab");
    else {
      const alive = this.noteLeaf && ws.getLeavesOfType("markdown").includes(this.noteLeaf);
      if (!alive) this.noteLeaf = ws.getLeaf("split", "vertical");
      leaf = this.noteLeaf!;
    }
    await leaf.openFile(f, { active: false });
  }

  async readExcerpt(path: string): Promise<string> {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) return "";
    const t = await this.app.vault.cachedRead(f);
    return t.replace(/^---\n[\s\S]*?\n---\n?/, "").replace(/^#.*$/m, "").replace(/\s+/g, " ").trim().slice(0, 420);
  }

  async saveSettings() { await this.saveData(this.settings); }

  // ================= link editing =================
  private name(id: string) { return this.graph.nodes.get(id)?.name ?? id; }
  // link text: the name, or the path without .md when several notes share the name
  private linkName(id: string) {
    const n = this.name(id).toLowerCase();
    let k = 0;
    for (const x of this.graph.nodes.values()) if (x.name.toLowerCase() === n) k++;
    return k > 1 ? id.replace(/\.md$/, "") : this.name(id);
  }

  // changes only the lines of one frontmatter property
  private async editList(path: string, key: string, op: "add" | "remove", target: string): Promise<Edit | null> {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) return null;
    let before = "", after = "";
    await this.app.vault.process(f, (t) => {
      before = t;
      after = editFmList(t, key, op, target, wikiLink(target)) ?? t;
      return after;
    });
    return before !== after ? { path, before, after } : null;
  }

  private isAncestor(a: string, b: string): boolean {
    // is a an ancestor of b?
    const seen = new Set<string>(); const st = [b];
    while (st.length) { const x = st.pop()!; for (const p of this.graph.parents.get(x) ?? []) { if (p === a) return true; if (!seen.has(p)) { seen.add(p); st.push(p); } } }
    return false;
  }

  private already(owner: string, gate: Gate, other: string): boolean {
    const g = this.graph;
    if (gate === "bottom") return !!g.parents.get(other)?.has(owner);
    if (gate === "top") return !!g.parents.get(owner)?.has(other);
    return !!g.jumps.get(owner)?.has(other);
  }

  private async linkEdits(owner: string, gate: Gate, other: string): Promise<Edit[] | null> {
    if (owner === other) return null;
    if (this.already(owner, gate, other)) { new Notice("Already linked"); return null; }
    const P = this.settings.parentProperty, R = this.settings.relatedProperty;
    if (gate === "bottom") {
      if (this.isAncestor(other, owner)) { new Notice(`"${this.name(other)}" is already above in the hierarchy — this would create a cycle`); return null; }
      const e = await this.editList(other, P, "add", this.linkName(owner)); return e ? [e] : [];
    }
    if (gate === "top") {
      if (this.isAncestor(owner, other)) { new Notice(`"${this.name(owner)}" is already above in the hierarchy — this would create a cycle`); return null; }
      const e = await this.editList(owner, P, "add", this.linkName(other)); return e ? [e] : [];
    }
    const e = await this.editList(owner, R, "add", this.linkName(other)); return e ? [e] : [];
  }

  async link(owner: string, gate: Gate, other: string) {
    const edits = await this.linkEdits(owner, gate, other);
    if (!edits) return;
    if (!edits.length) { new Notice("Link already written"); return; }
    this.undoStack.push({ label: "link", edits, created: [] });
    new Notice(`Linked: "${this.name(other)}" ${gate === "bottom" ? "→ child of" : gate === "top" ? "→ parent of" : "↔ jump with"} "${this.name(owner)}"`);
  }

  async create(owner: string, gate: Gate, name: string, type: string, tags: string[]): Promise<string | null> {
    name = name.trim();
    if (!name || BAD_NAME.test(name)) { new Notice("Invalid note name"); return null; }
    const ex = this.graph.byName.get(name.toLowerCase());
    if (ex) { await this.link(owner, gate, ex); return ex; }
    const folder = folderFor(this.graph, type, owner);
    const path = normalizePath((folder ? folder + "/" : "") + name + ".md");
    if (this.app.vault.getAbstractFileByPath(path)) { new Notice("File already exists: " + path); return null; }
    const on = this.graph.nodes.get(owner)!;
    const today = window.moment ? window.moment().format("YYYY-MM-DD") : new Date().toISOString().slice(0, 10);
    const fm: string[] = ["---", `type: ${yamlScalar(type)}`, `name: ${JSON.stringify(name)}`];
    if (gate === "bottom") fm.push(`${this.settings.parentProperty}:`, `  - ${wikiLink(this.linkName(owner))}`);
    if (gate === "left") fm.push(`${this.settings.relatedProperty}:`, `  - ${wikiLink(this.linkName(owner))}`);
    if (on.modules.length) fm.push(`${this.settings.moduleProperty}:`, ...on.modules.map((m) => `  - ${yamlScalar(m)}`));
    const tg = ["kb-graph", "stub", ...tags.filter((t) => t !== "kb-graph" && t !== "stub")];
    fm.push("stub: true", `tags: [${tg.map(yamlScalar).join(", ")}]`, `updated: ${today}`, "---", `# ${name}`, "");
    if (folder && !this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
    await this.app.vault.create(path, fm.join("\n"));
    const edits: Edit[] = [];
    if (gate === "top") { const e = await this.editList(owner, this.settings.parentProperty, "add", name); if (e) edits.push(e); }
    this.undoStack.push({ label: "creating \"" + name + "\"", edits, created: [path] });
    new Notice(`Created "${name}" (${type}) in ${folder || "/"}`);
    return path;
  }

  async unlink(a: string, b: string) {
    const P = this.settings.parentProperty, R = this.settings.relatedProperty, g = this.graph;
    const edits: Edit[] = [];
    const push = (e: Edit | null) => { if (e) edits.push(e); };
    if (g.parents.get(b)?.has(a)) push(await this.editList(b, P, "remove", this.name(a)));
    if (g.parents.get(a)?.has(b)) push(await this.editList(a, P, "remove", this.name(b)));
    if (g.jumps.get(a)?.has(b)) {
      push(await this.editList(a, R, "remove", this.name(b)));
      push(await this.editList(b, R, "remove", this.name(a)));
    }
    if (!edits.length) {
      new Notice("This link is not in the frontmatter. It is probably a link in the note body — remove it there.");
      return;
    }
    this.undoStack.push({ label: "removing link", edits, created: [] });
    new Notice(`Link removed: "${this.name(a)}" — "${this.name(b)}". Press Ctrl+Z in the graph to undo.`);
  }

  async undo() {
    const u = this.undoStack.pop();
    if (!u) { new Notice("Nothing to undo"); return; }
    let skipped = 0;
    for (const e of [...u.edits].reverse()) {
      const f = this.app.vault.getAbstractFileByPath(e.path);
      if (!(f instanceof TFile)) { skipped++; continue; }
      let ok = false;
      await this.app.vault.process(f, (t) => { if (t === e.after) { ok = true; return e.before; } return t; });
      if (!ok) skipped++;
    }
    for (const p of u.created) {
      const f = this.app.vault.getAbstractFileByPath(p);
      if (f instanceof TFile) await this.app.fileManager.trashFile(f);
    }
    new Notice(`Undone: ${u.label}` + (skipped ? ` (${skipped} note(s) changed since then and were left as is)` : ""));
  }
}

class PlexView extends ItemView {
  plex: Plex | null = null;
  constructor(leaf: WorkspaceLeaf, private plugin: KBGraphPlugin) { super(leaf); }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return "KB Graph"; }
  getIcon() { return "network"; }
  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass("kbg-view");
    if (!this.plugin.graph) this.plugin.rebuild();
    this.plex = new Plex(this.contentEl, this.plugin.graph, this.plugin.settings, {
      openNote: (id, nl) => this.plugin.openNote(id, nl),
      saveSettings: () => this.plugin.saveSettings(),
      readExcerpt: (id) => this.plugin.readExcerpt(id),
      link: (o, g, x) => this.plugin.link(o, g, x),
      create: (o, g, n, t, tg) => this.plugin.create(o, g, n, t, tg),
      unlink: (a, b) => this.plugin.unlink(a, b),
      undo: () => this.plugin.undo(),
      notice: (m) => { new Notice(m); },
      renderNote: async (id, el) => {
        const f = this.app.vault.getAbstractFileByPath(id);
        if (!(f instanceof TFile)) return;
        const t = (await this.app.vault.cachedRead(f)).replace(/^---\n[\s\S]*?\n---\n?/, "");
        await MarkdownRenderer.render(this.app, t, el, f.path, this);
        // links in the note pane: internal — focus the node in the graph (Ctrl+click opens the note),
        // external — open in the browser
        el.addEventListener("click", (ev) => {
          const a = (ev.target as HTMLElement).closest("a") as HTMLAnchorElement | null;
          if (!a) return;
          if (a.classList.contains("internal-link")) {
            ev.preventDefault(); ev.stopPropagation();
            const href = (a.getAttribute("data-href") ?? a.getAttribute("href") ?? "").split("#")[0];
            const dest = this.app.metadataCache.getFirstLinkpathDest(href, f.path);
            if (!dest) return;
            if (ev.ctrlKey || ev.metaKey || !this.plugin.graph.nodes.has(dest.path)) this.plugin.openNote(dest.path, true);
            else this.plex?.focus(dest.path);
          } else if (a.classList.contains("external-link") || /^https?:/.test(a.getAttribute("href") ?? "")) {
            ev.preventDefault(); ev.stopPropagation();
            window.open(a.getAttribute("href") ?? "", "_blank");
          }
        });
      },
    });
    const f = this.app.workspace.getActiveFile();
    if (f && this.plugin.graph.nodes.has(f.path)) this.plex.focus(f.path); else this.plex.focusHome();
  }
  async onClose() { this.plex?.destroy(); this.plex = null; }
}

class KBSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: KBGraphPlugin) { super(app, plugin); }
  display() {
    const { containerEl: c } = this;
    const s = this.plugin.settings;
    c.empty();
    const save = async () => { await this.plugin.saveSettings(); this.plugin.rebuild(); };
    const text = (name: string, desc: string, key: keyof KBSettings) =>
      new Setting(c).setName(name).setDesc(desc).addText((t) => t.setValue(String(s[key])).onChange(async (v) => { (s as any)[key] = v.trim(); await save(); }));
    text("Type property", "Frontmatter property with the node type (used for color, sorting and filters).", "typeProperty");
    text("Parent property", "List of parents: [[links]], note names, or issue keys like ABC-123.", "parentProperty");
    text("Related property", "Extra jump links in addition to links in the note body.", "relatedProperty");
    text("Group property", "Optional grouping (e.g. module, area, project). Inherited by new child notes and available as a filter.", "moduleProperty");
    text("Status property", "Optional, available as a filter.", "statusProperty");
    text("Home note", "Note name for the ⌂ button. Empty: the root note with the most children.", "homeNote");
    new Setting(c).setName("Max children on screen").addText((t) => t.setValue(String(s.maxChildren)).onChange(async (v) => { s.maxChildren = Math.max(5, parseInt(v) || 40); await save(); }));
    new Setting(c).setName("Hidden types").setDesc("Comma-separated.").addText((t) => t.setValue(s.hiddenTypes.join(", ")).onChange(async (v) => { s.hiddenTypes = v.split(",").map((x) => x.trim()).filter(Boolean); await save(); }));
    const kv = (rec: Record<string, string>) => Object.entries(rec).map(([k, v]) => `${k}=${v}`).join("\n");
    const parseKv = (v: string) => Object.fromEntries(v.split("\n").map((l) => l.split("=")).filter((p) => p.length >= 2 && p[0].trim()).map(([k, ...r]) => [k.trim(), r.join("=").trim()]));
    new Setting(c).setName("Type colors").setDesc("One per line: Type=#color. Line order is also the order of children on screen.")
      .addTextArea((t) => { t.setValue(kv(s.typeColors)).onChange(async (v) => { s.typeColors = parseKv(v); await save(); }); t.inputEl.rows = 10; });
    new Setting(c).setName("Link labels").setDesc("One per line: ParentType>ChildType=label. Shown on hover.")
      .addTextArea((t) => { t.setValue(kv(s.linkLabels)).onChange(async (v) => { s.linkLabels = parseKv(v); await save(); }); t.inputEl.rows = 8; });
  }
}
