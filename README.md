# KB Graph

An interactive graph view for [Obsidian](https://obsidian.md), inspired by TheBrain's "plex". It shows one note at a time with everything connected to it:

- **parents** above,
- **children** below, in columns,
- **siblings** (other children of the same parent) on the right,
- **jumps** (side links) on the left.

Click any node and the graph smoothly re-centers on it. You can create and link notes directly in the graph. Every link is stored as a plain frontmatter property, so your notes stay readable and portable.

![Plex view](docs/plex.png)

## Features

- **Plex view:** parents, children, siblings and jumps around the active note, with animated transitions.
- **Hover preview:** hover a node to read the rendered note. You can move the mouse into the card and scroll it.
- **Note pane:** the active note is rendered on the right. Clicking an internal link there moves the graph; Ctrl+click opens the note.
- **Quick add:** click a gate, or drag a line from it into empty space, type a name and press Enter. The field stays open for the next note.
- **Drag to link:** drag from a gate onto another node. You can also drag a pinned or recent chip onto a node or one of its gates.
- **Remove link:** right-click a line or a node. Only the frontmatter entry is removed; both notes stay.
- **Undo:** Ctrl+Z in the graph reverts the last create, link or unlink.
- **Filters:** by type (with an "All types" switch), group, status and tags.
- **Also:** a Tree view, pins, back/forward history, adjustable text size, and link labels by type pair.

![Quick add](docs/quick-add.png)

![Drag to link](docs/drag-link.png)

## How the graph is built

KB Graph reads a few frontmatter properties. All property names can be changed in the settings.

| Property | Default | Meaning |
|---|---|---|
| Type | `type` | Node type. Used for colors, the sort order of children, and filters. |
| Parent | `parent` | One or more parents. Each one creates a parent → child link. |
| Related | `related` | Extra side links (jumps). |
| Group | `group` | Optional grouping, such as an area, project or module. Used as a filter and inherited by new children. |
| Status | `status` | Optional, used as a filter. |

Jumps are also created from ordinary `[[links]]` in the note body.

```yaml
---
type: Feature
parent:
  - "[[Mobile App]]"
related:
  - "[[Sync endpoint]]"
group:
  - Product
status: active
---
```

A parent can be written in any of these forms:

- a wikilink, `"[[Note]]"`;
- a path, `"[[Folder/Note]]"`, which is needed when several notes share a name;
- a plain note name;
- an issue key such as `ABC-123`, which matches a note whose name starts with `ABC-123 `.

A note can have several parents.

### What the plugin writes

When you create or link notes in the graph, KB Graph edits only the lines of the one property it changes (`parent` or `related`). The rest of the frontmatter is left untouched; nothing is reformatted or re-quoted.

New notes get these properties:

- `type`;
- `parent` (or `related` for a jump);
- the parent's `group`;
- `stub: true` and the tags `kb-graph`, `stub`;
- `updated`.

A new note goes into the folder that holds the most notes of its type. If there are no such notes yet, it goes into the parent's folder.

The default type for a new child is the most common child type under parents of the same type. For example, under a `Project` it will suggest `Feature` if that is what projects usually contain.

## Using it

| Action | How |
|---|---|
| Focus a note | Click a node, a chip, or search (`/` or Ctrl+F) |
| Open in editor | Double-click, Ctrl+click, or the ↗ button |
| Add a child / parent / jump | Click the bottom / top / left gate. You can also drag a line from it into empty space. |
| Link two existing notes | Drag from a gate onto another node, or drag a node or chip onto a gate |
| Remove a link | Right-click the line or the node → **Remove link** → confirm |
| Undo | Ctrl+Z (while the graph has focus) |
| Back / forward | Alt+← / Alt+→ |

Empty gates are visible on the active node and appear on the other nodes when you hover them. Linking that would create a cycle in the parent hierarchy is refused.

## Installation

KB Graph is not in the Community plugins directory yet.

**With BRAT**

1. Install [BRAT](https://github.com/TfTHacker/obsidian42-brat) from Community plugins.
2. Run **BRAT: Add a beta plugin for testing** and enter `mmukhanov/kb-graph`.
3. Enable **KB Graph** in Settings → Community plugins.

**Manually**

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/mmukhanov/kb-graph/releases/latest).
2. Put them in `<your vault>/.obsidian/plugins/kb-graph/`.
3. Reload Obsidian and enable **KB Graph** in Settings → Community plugins.

To open the graph, use the network icon in the ribbon or the command **KB Graph: Open graph**.

## Setting up your vault

1. Choose your types, for example `Area`, `Project`, `Task`, `Person`, `Meeting`, and add `type:` to your notes.
2. Add `parent:` to each note that belongs under another one.
3. In Settings → KB Graph:
   - set the property names if yours differ;
   - optionally set a **Home note**, which the ⌂ button opens;
   - optionally add **Type colors**, one `Type=#color` per line. The order of these lines is also the order in which children are grouped on screen.
   - optionally add **Link labels**, one `ParentType>ChildType=label` per line. Labels appear on links when you hover a node.

Notes without these properties still appear in the graph, connected by their body links as jumps. You can therefore start with nothing and add structure gradually from the graph itself.

### Example vault

[`example-vault/`](example-vault) is a small fictional product team vault with areas, projects, features, tasks, bugs, decisions, people and meetings. It includes ready-made plugin settings. To try it, open the folder as a vault in Obsidian and install the plugin there.

## Development

```bash
npm install
npm run build   # type-check and build main.js
npm run dev     # rebuild on change
npm run demo    # dev/demo.html: the UI on demo data in a browser, without Obsidian
```

To develop against a vault, symlink or copy `main.js`, `manifest.json` and `styles.css` into the vault's `.obsidian/plugins/kb-graph/`.

## Notes and limits

- Tested on desktop only. Drag-to-link needs a mouse.
- Undo history is kept until Obsidian is closed or reloaded.
- A link that comes from a `[[link]]` in the note body cannot be removed from the graph. Edit the note text instead.

## License

[MIT](LICENSE)
