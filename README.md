# Scriptorium

Scriptorium is an academic writing suite for [Obsidian](https://obsidian.md) built for this specific research workflow. **Work in progress, not yet ready for general use.** It is built on top of an Eco-style Zettelkasten (slip-box) mix workflow built on a funnel principle: primary sources and literature notes are distilled through atomic ideas and permanent notes into drafts and finished papers, with every claim staying linked to its bibliography along the way. The plugin therefore assumes that workflow's conventions, literature notes named by their BibTeX citekey, a 'references.bib' (Better BibTeX) export (from Zotero), and companion Python scripts for style checking, enhanced with targeted LLM suggestions.

Modules:

- **Citations** — search a BibLaTeX / CSL-JSON library (e.g. a Better BibTeX export) by title, author, year, or BibTeX key (typing `authorYear` matches), insert pandoc citations and literature-note links, create literature notes from templates. Parsing runs in a background worker (WASM BibTeX parser).
- **Paragraph organizer** — a sidebar that lists the active note's blocks as cards; reorder paragraphs and whole sections by drag & drop or keyboard, as a single undoable transaction. No markers are ever written into the note. Includes a live style-metric strip for the paragraph under the cursor.
- **Focus mode** — dim everything except the current paragraph, the paragraph plus the end of the previous one (for flow), or the current section.
- **Paragraph history** — per-paragraph version history stored outside the note, with word-level diffs and one-click restore of earlier wordings. Survives moves, splits, merges and renames.
- **Content insert** — preview another note block-by-block and insert selected paragraphs as plain editable text. When the source note is a bibliography entry (its filename is a citekey), the Markdown citation is appended automatically.
- **Style check & live underlining** — paragraph-level prose checks via an external Python engine (`style_check.py`); dotted underlines on findings with click-to-replace suggestions, and in-text diff preview for accepting rewrites (←/→ pages through the variants, Enter accepts, Esc rejects).
- **LLM rewrites & translation** — when no rule-based replacement exists, sentence rewrites come from a configurable LLM provider (the style script's own default engine, DeepInfra, Claude via Pro/Max subscription or API key, OpenAI, Gemini, or a local OpenAI-compatible server such as Ollama). A right-click menu item translates the selection or current paragraph into academic English in place, preserving Markdown, wikilinks, and citations.
- **Phrasebank** — a searchable picker of generic academic phrases by rhetorical function and move (introducing work, reporting results, being critical, …), inserted at the cursor. It reads a local file that you build yourself from the [Manchester Academic Phrasebank](https://www.phrasebank.manchester.ac.uk/) with the companion script; the plugin ships no phrases, because the list is the University of Manchester's intellectual property.
- **Pandoc export** — UI for a pandoc + CSL export pipeline (external `publish.py` CLI).

## Build

```bash
npm install --legacy-peer-deps
npm run build   # produces main.js
```

Copy `main.js`, `manifest.json`, `styles.css` into `<vault>/.obsidian/plugins/scriptorium/`.

## License

Apache-2.0 (see [LICENSE](LICENSE)). The citations module (`src/citations/`) derives from the MIT-licensed [Citations Revived](https://github.com/kreeedit/obsidian-citation-plugin) plugin — see [NOTICE](NOTICE) for the retained attribution.
