import { Editor, Notice, Plugin, PluginSettingTab, Setting, TFile } from "obsidian";
import { spawn } from "child_process";
import { dirname } from "path";
import { ExportModal } from "./exportModal";
import { openInsertNoteContentModal } from "./insertNoteContent";
import {
  applyReorder,
  getModelSafe,
  ORGANIZER_VIEW_TYPE,
  OrganizerView,
  unitIndexAtOffset,
  unitRunLength,
} from "./organizerView";
import {
  extractParagraphs,
  HistoryStore,
  snapshotParagraphs,
} from "./paragraphHistory";
import {
  applyFocusMode,
  FocusMode,
  FOCUS_MODE_LABELS,
  focusModeExtension,
} from "./focusMode";

/**
 * Pandoc Publish — vékony Obsidian integráció a publish.py CLI-hez.
 *
 * Jobb klikk ("Exportálás (pandoc)…") bármely markdown-jegyzeten → modal:
 * formátum-jelölők (tex/docx/pdf), CSL-legördülő (a csl/ könyvtárból),
 * output-mappa, "csak validáció" kapcsoló. A CLI spawn-nal fut; az eredmény
 * (és az idézet-validációs jelentés) a modalban jelenik meg.
 *
 * Elvi építészet (a paraphraser-plugin mintája): a Python CLI az
 * egyszálú-igazság; a plugin csak UI-réteg.
 */

export default class PandocPublishPlugin extends Plugin {
  settings!: PandocSettings;
  store!: HistoryStore;
  private snapTimers = new Map<string, number>();

  async onload(): Promise<void> {
    await this.loadSettings();
    this.addSettingTab(new PandocSettingTab(this.app, this));
    this.store = new HistoryStore(this.app);

    // Történet-események: szerkesztés/külső módosulás után (3 mp nyugalom),
    // illetve átnevezéskor a történetfájl követi a jegyzetet.
    this.registerEvent(
      this.app.metadataCache.on("changed", (f) => {
        if (f.extension === "md") this.requestSnapshot(f, false);
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (f, oldPath) => {
        if (f instanceof TFile && f.extension === "md")
          void this.store.handleRename(oldPath, f.path);
      }),
    );

    // Jobb klikk az editorban az aktív jegyzetre (menüpont)
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu: any, editor: any) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return;
        menu.addItem((item: any) => {
          item
            .setTitle("Exportálás (pandoc)…")
            .setIcon("file-output")
            .onClick(() => this.openFor(file));
        });
        menu.addItem((item: any) => {
          item
            .setTitle("Jegyzet-tartalom beszúrása…")
            .setIcon("file-input")
            .onClick(() => openInsertNoteContentModal(this.app, editor as Editor));
        });
      })
    );

    // Jobb klikk a fájlkezelőben (explorer) a fájlon
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu: any, file) => {
        if (!(file instanceof TFile) || file.extension !== "md") return;
        menu.addItem((item: any) => {
          item
            .setTitle("Exportálás (pandoc)…")
            .setIcon("file-output")
            .onClick(() => this.openFor(file));
        });
      })
    );

    // Parancs (Ctrl+P) is
    this.addCommand({
      id: "export-pandoc-active-file",
      name: "Pandoc Publish: aktív jegyzet exportálása (tex/docx/pdf)",
      callback: () => {
        const file = this.app.workspace.getActiveFile();
        if (file) this.openFor(file);
      },
    });

    // Jegyzet-tartalom beszúrása másik jegyzetből (szerkeszthető szövegként)
    this.addCommand({
      id: "insert-note-content",
      name: "Jegyzet-tartalom beszúrása a kurzorhoz…",
      editorCallback: (editor) => openInsertNoteContentModal(this.app, editor),
    });

    // ── Bekezdésrendező oldalsáv ──
    this.registerView(
      ORGANIZER_VIEW_TYPE,
      (leaf) =>
        new OrganizerView(leaf, {
          store: this.store,
          histDepth: () => this.settings.histDepth ?? 5,
          requestSnapshot: (file, immediate) =>
            this.requestSnapshot(file, immediate),
        }),
    );

    this.addCommand({
      id: "open-organizer",
      name: "Bekezdésrendező panel megnyitása",
      callback: () => void this.activateOrganizer(),
    });

    this.addCommand({
      id: "block-move-up",
      name: "Blokk mozgatása felfelé",
      editorCallback: (editor) => this.moveBlock(editor, -1),
    });

    this.addCommand({
      id: "block-move-down",
      name: "Blokk mozgatása lefelé",
      editorCallback: (editor) => this.moveBlock(editor, +1),
    });

    // ── Író-fókusz („zen") mód ──
    this.registerEditorExtension(focusModeExtension());

    const focusCmd = (id: string, mode: FocusMode, name: string) =>
      this.addCommand({
        id,
        name,
        editorCallback: (editor) => this.setFocus(editor, mode),
      });
    focusCmd("focus-off", "off", "Fókusz: kikapcsolás");
    focusCmd("focus-para", "para", "Fókusz: bekezdés");
    focusCmd("focus-flow", "flow", "Fókusz: bekezdés + átvezetés");
    focusCmd("focus-section", "section", "Fókusz: fejezet");
    this.addCommand({
      id: "focus-cycle",
      name: "Fókusz mód váltása (ki → bekezdés → átvezetés → fejezet)",
      editorCallback: (editor) => {
        const order: FocusMode[] = ["off", "para", "flow", "section"];
        const next = order[(order.indexOf(this.focusMode) + 1) % order.length];
        this.setFocus(editor, next);
      },
    });
  }

  focusMode: FocusMode = "off";

  setFocus(editor: Editor, mode: FocusMode): void {
    const cm = (editor as any).cm;
    if (!cm) return;
    this.focusMode = mode;
    applyFocusMode(cm, mode);
    new Notice(`Fókusz: ${FOCUS_MODE_LABELS[mode]}`, 1500);
  }

  /**
   * Bekezdés-snapshot kérése. Csak olyan jegyzetre fut, amely nyitva van egy
   * szerkesztőben, vagy már van története (így a pipeline-generálta többi
   * jegyzethez nem keletkezik fölösleges történetfájl).
   */
  requestSnapshot(file: TFile, immediate: boolean): void {
    const prev = this.snapTimers.get(file.path);
    if (prev !== undefined) window.clearTimeout(prev);
    if (immediate) {
      this.snapTimers.delete(file.path);
      void this.snapshotNow(file);
      return;
    }
    this.snapTimers.set(
      file.path,
      window.setTimeout(() => {
        this.snapTimers.delete(file.path);
        void this.snapshotNow(file);
      }, 3000),
    );
  }

  private openEditorFor(file: TFile): Editor | null {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const v = leaf.view as any;
      if (v?.file?.path === file.path && v.editor) return v.editor as Editor;
    }
    return null;
  }

  async snapshotNow(file: TFile): Promise<void> {
    const editor = this.openEditorFor(file);
    if (!editor && !(await this.store.hasHistory(file.path))) return;
    const raw = editor ? editor.getValue() : await this.app.vault.cachedRead(file);
    const paras = extractParagraphs(this.app, file, raw);
    if (!paras) return; // a cache még nem konzisztens — a következő esemény újrapróbálja
    const hist = await this.store.load(file.path);
    if (snapshotParagraphs(hist, paras, Date.now())) {
      this.store.scheduleSave(file.path);
    }
  }

  /** A panel megnyitása/előhozása — zen/fókusz módban is kibontja a jobb sávot. */
  async activateOrganizer(): Promise<void> {
    let leaf = this.app.workspace.getLeavesOfType(ORGANIZER_VIEW_TYPE)[0];
    if (!leaf) {
      const right = this.app.workspace.getRightLeaf(false);
      if (!right) return;
      leaf = right;
      await leaf.setViewState({ type: ORGANIZER_VIEW_TYPE, active: true });
    }
    // @ts-ignore — rightSplit.expand nem publikus API, de zen módban ez hozza elő
    this.app.workspace.rightSplit?.expand?.();
    await this.app.workspace.revealLeaf(leaf);
  }

  /** Kurzor alatti blokk (címsornál: teljes szakasz) léptetése egy szekcióval. */
  moveBlock(editor: Editor, dir: -1 | 1): void {
    const file = this.app.workspace.getActiveFile();
    if (!file) return;
    const model = getModelSafe(this.app, file, editor);
    if (!model || model.units.length === 0) return;

    const off = editor.posToOffset(editor.getCursor());
    const idx = unitIndexAtOffset(model, off);
    const u = model.units[idx];
    const isHeadingLine = u.headingLevel !== null && off <= u.end && off >= u.start;
    const count = isHeadingLine ? unitRunLength(model, idx) : 1;

    const gap = dir < 0 ? idx - 1 : idx + count + 1;
    if (gap < 0 || gap > model.units.length) return;

    applyReorder(editor, model, idx, count, gap, file.path);
  }

  /** A CLI-t elindítja a modal a választott beállításokkal. */
  openFor(file: TFile): void {
    const adapter = this.app.vault.adapter as any;
    let fullPath = file.path;
    if (typeof adapter.getFullPath === "function") {
      try {
        fullPath = adapter.getFullPath(file.path);
      } catch {
        fullPath = file.path;
      }
    }
    new ExportModal(this.app, {
      fileName: file.basename,
      absPath: fullPath,
      cslDir: this.settings.cslDir,
      configPath: dirname(this.settings.scriptPath) + "/publish_config.json",
      pythonPath: this.settings.pythonPath,
      scriptPath: this.settings.scriptPath,
      runner: (args: string[]) => this.runCli(args),
    }).open();
  }

  /** spawn a Python CLI-vel (shell nélkül); a stdout+stderr szöveget adja vissza. */
  runCli(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
    return new Promise((resolve) => {
      const cwd = dirname(this.settings.scriptPath);
      const child = spawn(this.settings.pythonPath, args, { cwd });
      let out = "";
      let err = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      child.on("error", (e: Error) => {
        console.error("[pandoc-publish] spawn hiba:", e);
        resolve({ code: -1, out, err: String(e) });
      });
      child.on("close", (code: number | null) => resolve({ code, out, err }));
    });
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}

interface PandocSettings {
  pythonPath: string;
  scriptPath: string;
  cslDir: string;
  histDepth: number;
}

const DEFAULT_SETTINGS: PandocSettings = {
  pythonPath: "python3",
  scriptPath: "/home/kredit/Insync/kovacstamas@outlook.com/OneDrive/obsidian/75_work_admin/publish/publish.py",
  cslDir: "/home/kredit/Insync/kovacstamas@outlook.com/OneDrive/obsidian/75_work_admin/publish/csl",
  histDepth: 5,
};

class PandocSettingTab extends PluginSettingTab {
  plugin: PandocPublishPlugin;

  constructor(app: any, plugin: PandocPublishPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Pandoc Publish" });

    new Setting(containerEl)
      .setName("Python tolmács")
      .setDesc("A python3 futtató (a PATH-ból, vagy abszolút út).")
      .addText((t) =>
        t.setPlaceholder("python3").setValue(this.plugin.settings.pythonPath).onChange(async (v) => {
          this.plugin.settings.pythonPath = v.trim();
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("CLI szkript (publish.py)")
      .setDesc("A publish.py elérési útja (a vault 75_work_admin/publish/ mappájában).")
      .addText((t) =>
        t.setPlaceholder("/…/75_work_admin/publish/publish.py").setValue(this.plugin.settings.scriptPath).onChange(async (v) => {
          this.plugin.settings.scriptPath = v.trim();
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Csere-jelölés mélysége")
      .setDesc(
        "Hány korábbi változathoz képest jelölje a bekezdés-történet panel a cseréket (alapérték: 5).",
      )
      .addText((t) =>
        t
          .setPlaceholder("5")
          .setValue(String(this.plugin.settings.histDepth ?? 5))
          .onChange(async (v) => {
            const n = parseInt(v.trim(), 10);
            if (Number.isFinite(n) && n > 0) {
              this.plugin.settings.histDepth = n;
              await this.plugin.saveSettings();
            }
          }),
      );

    new Setting(containerEl)
      .setName("CSL könyvtár")
      .setDesc("A .csl stílusfájlok mappája (a modal legördülője ezt listázza).")
      .addText((t) =>
        t.setPlaceholder("/…/75_work_admin/publish/csl").setValue(this.plugin.settings.cslDir).onChange(async (v) => {
          this.plugin.settings.cslDir = v.trim();
          await this.plugin.saveSettings();
        })
      );
  }
}
