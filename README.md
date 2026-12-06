# Scriptorium

An academic writing suite for [Obsidian](https://obsidian.md). **Work in progress — not yet ready for general use.**

Modules:

- **Citations** — search a BibLaTeX / CSL-JSON library (e.g. a Better BibTeX export), insert pandoc citations and literature-note links, create literature notes from templates. Parsing runs in a background worker (WASM BibTeX parser).
- **Paragraph organizer** — a sidebar that lists the active note's blocks as cards; reorder paragraphs and whole sections by drag & drop or keyboard, as a single undoable transaction. No markers are ever written into the note.
- **Focus mode** — dim everything except the current paragraph, the paragraph plus the end of the previous one (for flow), or the current section.
- **Paragraph history** — per-paragraph version history stored outside the note, with word-level diffs and one-click restore of earlier wordings. Survives moves, splits, merges and renames.
- **Content insert** — preview another note block-by-block and insert selected paragraphs as plain editable text.
- **Pandoc export** — UI for a pandoc + CSL export pipeline (external `publish.py` CLI).

Built for a specific research workflow; expect rough edges and breaking changes.

## Build

```bash
npm install --legacy-peer-deps
npm run build   # produces main.js
```

Copy `main.js`, `manifest.json`, `styles.css` into `<vault>/.obsidian/plugins/scriptorium/`.

## License

Apache-2.0 (see [LICENSE](LICENSE)). The citations module (`src/citations/`) derives from the MIT-licensed [Citations Revived](https://github.com/kreeedit/obsidian-citation-plugin) plugin — see [NOTICE](NOTICE) for the retained attribution.
