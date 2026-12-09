import { Editor, FileSystemAdapter, normalizePath, Plugin, TFile } from "obsidian";
import * as fs from "fs";
import * as path from "path";
import {
  compile as compileTemplate,
  TemplateDelegate as Template,
} from "handlebars";

import CitationEvents from "./events";
import {
  InsertCitationModal,
  InsertNoteLinkModal,
  InsertNoteContentModal,
  OpenNoteModal,
} from "./modals";
import type { VaultExt } from "./obsidian-extensions.d";
import {
  Entry,
  EntryData,
  EntryBibLaTeXAdapter,
  EntryCSLAdapter,
  DatabaseType,
  IIndexable,
  Library,
} from "./types";
import {
  createBlobWorker,
  DISALLOWED_FILENAME_CHARACTERS_RE,
  Notifier,
  WorkerManager,
  WorkerManagerBlocked,
} from "./util";
import workerSource from "worker:citation-database";

/** A hivatkozás-modul beállításai (a suite-beállítások részhalmaza). */
export interface CitationsSettings {
  citationExportPath: string;
  citationExportFormat: DatabaseType;
  literatureNoteTitleTemplate: string;
  literatureNoteFolder: string;
  literatureNoteContentTemplate: string;
  markdownCitationTemplate: string;
  alternativeMarkdownCitationTemplate: string;
}

export const CITATIONS_DEFAULTS: CitationsSettings = {
  citationExportPath: "",
  citationExportFormat: "biblatex",
  literatureNoteTitleTemplate: "@{{citekey}}",
  literatureNoteFolder: "10_literature",
  literatureNoteContentTemplate:
    "---\ntitle: {{title}}\nauthors: {{authorString}}\nyear: {{year}}\n---\n\n",
  markdownCitationTemplate: "[@{{citekey}}]",
  alternativeMarkdownCitationTemplate: "@{{citekey}}",
};

/**
 * Hivatkozás-modul — a Citations Revived (saját forkunk) beolvasztott mása:
 * BibLaTeX/CSL-JSON könyvtár betöltés háttér-workerben (WASM-parser),
 * fuzzy-kereső modálok, literature note nyitás/létrehozás, citáció-beszúrás,
 * fájlfigyelő a referenciafájlon.
 */
export class CitationsModule {
  library: Library | null = null;
  events = new CitationEvents();

  private plugin: Plugin;
  private getSettings: () => CitationsSettings;
  private loadWorker: WorkerManager | null = null;
  private watcher: fs.FSWatcher | null = null;
  private reloadTimer: number | null = null;
  private templateOpts = { noEscape: true };

  loadErrorNotifier = new Notifier(
    "Nem sikerült betölteni a hivatkozásokat — ellenőrizd a Scriptorium beállításait.",
  );
  literatureNoteErrorNotifier = new Notifier(
    "Nem érhető el a literature note — ellenőrizd a mappát a beállításokban.",
  );

  constructor(plugin: Plugin, getSettings: () => CitationsSettings) {
    this.plugin = plugin;
    this.getSettings = getSettings;
  }

  get app() {
    return this.plugin.app;
  }

  init(): void {
    this.loadWorker = new WorkerManager(createBlobWorker(workerSource), {
      blockingChannel: true,
    });

    this.plugin.addCommand({
      id: "citations-open-literature-note",
      name: "Hivatkozás: literature note megnyitása",
      callback: () => new OpenNoteModal(this.app, this).open(),
    });
    this.plugin.addCommand({
      id: "citations-refresh-database",
      name: "Hivatkozás: adatbázis újratöltése",
      callback: () => void this.loadLibrary(),
    });
    this.plugin.addCommand({
      id: "citations-insert-note-link",
      name: "Hivatkozás: literature note link beszúrása",
      editorCallback: (editor) =>
        new InsertNoteLinkModal(this.app, this, editor).open(),
    });
    this.plugin.addCommand({
      id: "citations-insert-note-content",
      name: "Hivatkozás: literature note tartalom beszúrása",
      editorCallback: (editor) =>
        new InsertNoteContentModal(this.app, this, editor).open(),
    });
    this.plugin.addCommand({
      id: "citations-insert-markdown",
      name: "Hivatkozás: Markdown-citáció beszúrása",
      editorCallback: (editor) =>
        new InsertCitationModal(this.app, this, editor).open(),
    });

    this.app.workspace.onLayoutReady(() => {
      if (this.getSettings().citationExportPath) {
        void this.loadLibrary();
        this.watchDatabase();
      }
    });
  }

  unload(): void {
    this.unwatchDatabase();
    this.loadWorker?.terminate();
    this.loadErrorNotifier.unload();
    this.literatureNoteErrorNotifier.unload();
  }

  get isLibraryLoading(): boolean {
    return this.loadWorker?.blocked ?? false;
  }

  resolveLibraryPath(rawPath: string): string {
    const vaultRoot =
      this.app.vault.adapter instanceof FileSystemAdapter
        ? this.app.vault.adapter.getBasePath()
        : "/";
    return path.resolve(vaultRoot, rawPath);
  }

  watchDatabase(): void {
    this.unwatchDatabase();
    const s = this.getSettings();
    if (!s.citationExportPath) return;
    try {
      const filePath = this.resolveLibraryPath(s.citationExportPath);
      const dirPath = path.dirname(filePath);
      const fileName = path.basename(filePath);
      this.watcher = fs.watch(dirPath, (_ev, changed) => {
        if (changed && changed !== fileName) return;
        if (this.reloadTimer !== null) window.clearTimeout(this.reloadTimer);
        this.reloadTimer = window.setTimeout(() => {
          this.reloadTimer = null;
          void this.loadLibrary();
        }, 500);
      });
    } catch (e) {
      console.error("[scriptorium] watch hiba:", e);
      this.loadErrorNotifier.show();
    }
  }

  unwatchDatabase(): void {
    if (this.reloadTimer !== null) {
      window.clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
    this.watcher?.close();
    this.watcher = null;
  }

  async loadLibrary(): Promise<Library | null> {
    const s = this.getSettings();
    if (!s.citationExportPath || !this.loadWorker) return null;
    const filePath = this.resolveLibraryPath(s.citationExportPath);

    this.events.trigger("library-load-start");
    this.library = null;
    try {
      const buffer = await FileSystemAdapter.readLocalFile(filePath);
      this.loadErrorNotifier.hide();
      const value = new TextDecoder("utf8").decode(new DataView(buffer));
      const entries = await this.loadWorker.post<EntryData[]>({
        databaseRaw: value,
        databaseType: s.citationExportFormat,
      });

      const adapter =
        s.citationExportFormat === "biblatex"
          ? EntryBibLaTeXAdapter
          : EntryCSLAdapter;
      const idKey = s.citationExportFormat === "biblatex" ? "key" : "id";
      this.library = new Library(
        Object.fromEntries(
          entries.map((e) => {
            const id = (e as unknown as IIndexable)[idKey];
            return [
              typeof id === "string" ? id : "",
              new (adapter as new (d: EntryData) => Entry)(e),
            ];
          }),
        ),
      );
      console.debug(
        `[scriptorium] hivatkozás-könyvtár betöltve: ${this.library.size} tétel`,
      );
      this.events.trigger("library-load-complete");
      return this.library;
    } catch (e) {
      if (e instanceof WorkerManagerBlocked) return null;
      console.error(e);
      this.loadErrorNotifier.show();
      return null;
    }
  }

  // ── Sablonok ────────────────────────────────────────────────────────────

  private tpl(src: string): Template {
    return compileTemplate(src, this.templateOpts);
  }

  getTitleForCitekey(citekey: string): string {
    const unsafe = this.tpl(this.getSettings().literatureNoteTitleTemplate)(
      this.library!.getTemplateVariablesForCitekey(citekey),
    );
    return unsafe.replace(DISALLOWED_FILENAME_CHARACTERS_RE, "_");
  }

  getPathForCitekey(citekey: string): string {
    return path.join(
      this.getSettings().literatureNoteFolder,
      `${this.getTitleForCitekey(citekey)}.md`,
    );
  }

  getInitialContentForCitekey(citekey: string): string {
    return this.tpl(this.getSettings().literatureNoteContentTemplate)(
      this.library!.getTemplateVariablesForCitekey(citekey),
    );
  }

  getMarkdownCitationForCitekey(citekey: string): string {
    return this.tpl(this.getSettings().markdownCitationTemplate)(
      this.library!.getTemplateVariablesForCitekey(citekey),
    );
  }

  getAlternativeMarkdownCitationForCitekey(citekey: string): string {
    return this.tpl(this.getSettings().alternativeMarkdownCitationTemplate)(
      this.library!.getTemplateVariablesForCitekey(citekey),
    );
  }

  /** Markdown-citáció egy fájlnévhez, HA az a bibliográfia egy citekey-e
   *  (a literature-jegyzet konvenció: fájlnév = citekey); különben null. */
  markdownCitationForBasename(basename: string): string | null {
    if (!this.library || !(basename in this.library.entries)) return null;
    try {
      return this.getMarkdownCitationForCitekey(basename);
    } catch (e) {
      console.error("[scriptorium] citáció-feloldás:", e);
      return null;
    }
  }

  // ── Műveletek (a modálok hívják) ────────────────────────────────────────

  async getOrCreateLiteratureNoteFile(citekey: string): Promise<TFile> {
    const p = this.getPathForCitekey(citekey);
    const normalizedPath = normalizePath(p);
    const file = this.app.vault.getAbstractFileByPath(normalizedPath);
    if (file instanceof TFile) return file;
    const matches = this.app.vault
      .getMarkdownFiles()
      .filter((f) => f.path.toLowerCase() == normalizedPath.toLowerCase());
    if (matches.length > 0) return matches[0];
    try {
      return await this.app.vault.create(
        p,
        this.getInitialContentForCitekey(citekey),
      );
    } catch (exc) {
      this.literatureNoteErrorNotifier.show();
      throw exc;
    }
  }

  async openLiteratureNote(citekey: string, newPane: boolean): Promise<void> {
    try {
      const file = await this.getOrCreateLiteratureNoteFile(citekey);
      await this.app.workspace.getLeaf(newPane).openFile(file);
    } catch (e) {
      console.error(e);
    }
  }

  async insertLiteratureNoteLink(
    citekey: string,
    editor: Editor,
  ): Promise<void> {
    try {
      const file = await this.getOrCreateLiteratureNoteFile(citekey);
      const useMarkdown =
        (this.app.vault as VaultExt).getConfig("useMarkdownLinks") === true;
      const title = this.getTitleForCitekey(citekey);
      let linkText: string;
      if (useMarkdown) {
        const uri = encodeURI(
          this.app.metadataCache.fileToLinktext(file, "", false),
        );
        linkText = `[${title}](${uri})`;
      } else {
        linkText = `[[${title}]]`;
      }
      editor.replaceSelection(linkText);
    } catch (e) {
      console.error(e);
    }
  }

  async insertLiteratureNoteContent(
    citekey: string,
    editor: Editor,
  ): Promise<void> {
    // A beszúrt tartalom végére automatikusan odakerül a Markdown-citáció is.
    const content = this.getInitialContentForCitekey(citekey);
    const citation = this.getMarkdownCitationForCitekey(citekey);
    editor.replaceRange(
      `${content.trimEnd()} ${citation}\n`,
      editor.getCursor(),
    );
  }

  async insertMarkdownCitation(
    citekey: string,
    editor: Editor,
    alternative = false,
  ): Promise<void> {
    const citation = alternative
      ? this.getAlternativeMarkdownCitationForCitekey(citekey)
      : this.getMarkdownCitationForCitekey(citekey);
    editor.replaceRange(citation, editor.getCursor());
  }
}
