import { Editor, MarkdownView, Notice, Plugin, PluginSettingTab, Setting, TFile } from "obsidian";
import type { EditorView } from "@codemirror/view";
import { spawn } from "child_process";
import { homedir } from "os";
import { dirname, join } from "path";
import { ExportModal } from "./exportModal";
import { openInsertNoteContentModal } from "./insertNoteContent";
import { openPhrasebank } from "./phrasebank";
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
import {
  CITATIONS_DEFAULTS,
  CitationsModule,
  CitationsSettings,
} from "./citations/module";
import { checkStyle, LLM_PROVIDERS, paragraphRangeAtCursor, runStyleCheckDoc, runStyleCheckRaw, runSuggest, runTranslate } from "./styleCheck";
import type { LlmConfig } from "./styleCheck";
import { blocks, clearMarks, marksFor, setMarks, setSuggester, skipBlock, styleMarksExtension } from "./styleMarks";

/**
 * Scriptorium — akadémiai íróműhely.
 *
 * Moduljai: hivatkozások (beolvasztott Citations Revived; WASM BibTeX-parser
 * háttér-workerben), pandoc-export (publish.py UI), bekezdésrendező panel,
 * író-fókusz mód, bekezdés-történet szószintű visszacseréléssel,
 * jegyzet-tartalom beszúrás előnézeti választóval, stílus-ellenőrzés
 * (külső Tier1 motor).
 */

export default class ScriptoriumPlugin extends Plugin {
  settings!: ScriptoriumSettings;
  store!: HistoryStore;
  citations!: CitationsModule;
  focusMode: FocusMode = "off";
  private snapTimers = new Map<string, number>();
  private marksTimer: number | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.addSettingTab(new ScriptoriumSettingTab(this.app, this));

    // bekezdés-történet: migráció a pandoc-publish-korszakból, majd store
    const pluginDir =
      this.manifest.dir ?? `${this.app.vault.configDir}/plugins/scriptorium`;
    await this.migrateHistory(pluginDir);
    this.store = new HistoryStore(this.app, pluginDir);

    // ── Hivatkozás-modul ──
    this.citations = new CitationsModule(this, () => this.settings);
    this.citations.init();

    // történet-események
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

    // jobb klikk az editorban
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
            .onClick(() => openInsertNoteContentModal(this.app, editor as Editor, (f) => this.citations.markdownCitationForBasename(f.basename)));
        });
        menu.addItem((item: any) => {
          item
            .setTitle("Fordítás angolra (kijelölés/bekezdés)")
            .setIcon("languages")
            .onClick((): void => void this.translateSelectionOrParagraph(editor as Editor));
        });
      }),
    );

    // jobb klikk a fájlkezelőben
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu: any, file) => {
        if (!(file instanceof TFile) || file.extension !== "md") return;
        menu.addItem((item: any) => {
          item
            .setTitle("Exportálás (pandoc)…")
            .setIcon("file-output")
            .onClick(() => this.openFor(file));
        });
      }),
    );

    // ── Parancsok ──
    this.addCommand({
      id: "export-pandoc-active-file",
      name: "Aktív jegyzet exportálása (pandoc: tex/docx/pdf)",
      callback: () => {
        const file = this.app.workspace.getActiveFile();
        if (file) this.openFor(file);
      },
    });

    this.addCommand({
      id: "insert-phrasebank-phrase",
      name: "Phrasebank: akadémiai kifejezés beszúrása a kurzorhoz…",
      editorCallback: (editor) => void openPhrasebank(this.app, editor),
    });

    this.addCommand({
      id: "insert-note-content",
      name: "Jegyzet-tartalom beszúrása a kurzorhoz…",
      editorCallback: (editor) => openInsertNoteContentModal(this.app, editor, (f) => this.citations.markdownCitationForBasename(f.basename)),
    });

    this.addCommand({
      id: "translate-to-english",
      name: "Fordítás angolra: kijelölés vagy aktuális bekezdés",
      editorCallback: (editor) => void this.translateSelectionOrParagraph(editor),
    });

    // bekezdésrendező
    this.registerView(
      ORGANIZER_VIEW_TYPE,
      (leaf) =>
        new OrganizerView(leaf, {
          store: this.store,
          histDepth: () => this.settings.histDepth ?? 5,
          requestSnapshot: (file, immediate) =>
            this.requestSnapshot(file, immediate),
          styleCheck: (text) =>
            runStyleCheckRaw(
              {
                pythonPath: this.settings.pythonPath,
                scriptPath: this.settings.styleCheckPath,
              },
              text,
            ),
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

    // ── Stílus-ellenőrzés (külső Tier1 motor) ──
    this.addCommand({
      id: "style-check-paragraph",
      name: "Stílus-ellenőrzés: aktuális bekezdés",
      editorCallback: (editor) =>
        void checkStyle(
          this.app,
          {
            pythonPath: this.settings.pythonPath,
            scriptPath: this.settings.styleCheckPath,
          },
          editor,
          false,
        ),
    });
    this.addCommand({
      id: "style-check-note",
      name: "Stílus-ellenőrzés: teljes jegyzet",
      editorCallback: (editor) =>
        void checkStyle(
          this.app,
          {
            pythonPath: this.settings.pythonPath,
            scriptPath: this.settings.styleCheckPath,
          },
          editor,
          true,
        ),
    });

    // ── Élő stílus-aláhúzás (kattintásra csere) ──
    this.registerEditorExtension(styleMarksExtension());
    setSuggester((req) => runSuggest(this.styleHost, req));
    this.addCommand({
      id: "style-marks-toggle",
      name: "Stílus-aláhúzás be/ki (pontozott jelölés, kattintásra csere)",
      callback: () => void this.toggleStyleMarks(),
    });
    this.registerEvent(
      this.app.workspace.on("editor-change", (editor) => {
        if (this.settings.styleMarks) this.scheduleParaMarks(editor);
      }),
    );
    this.registerEvent(
      this.app.workspace.on("file-open", () => {
        if (this.settings.styleMarks) window.setTimeout((): void => void this.markNote(), 300);
      }),
    );
    this.app.workspace.onLayoutReady(() => {
      if (this.settings.styleMarks) void this.markNote();
    });

    // ── Író-fókusz mód ──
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

  onunload(): void {
    this.citations?.unload();
  }

  /** A kijelölés (vagy a kurzor alatti bekezdés) fordítása akadémiai angolra a
   *  beállított LLM-providerrel; az eredmény helyben cseréli a szöveget. */
  async translateSelectionOrParagraph(editor: Editor): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file) return;
    let from: number;
    let to: number;
    let text: string;
    const sel = editor.getSelection();
    if (sel && sel.trim()) {
      from = editor.posToOffset(editor.getCursor("from"));
      to = editor.posToOffset(editor.getCursor("to"));
      text = sel;
    } else {
      const r = paragraphRangeAtCursor(this.app, file, editor);
      if (!r) {
        new Notice("Nincs fordítható bekezdés a kurzornál.");
        return;
      }
      ({ from, to, text } = r);
    }
    const notice = new Notice("Fordítás angolra…", 0);
    try {
      const res = await runTranslate(this.styleHost, text);
      if (res.error || !res.text) {
        new Notice(`Fordítási hiba: ${res.error ?? "üres válasz"}`, 8000);
        return;
      }
      // Őr: ha a szöveg időközben megváltozott, nem írunk vakon vissza.
      const raw = editor.getValue();
      if (raw.slice(from, to) !== text) {
        new Notice("A szöveg időközben megváltozott — a fordítás nem lett beírva.", 8000);
        return;
      }
      editor.replaceRange(res.text, editor.offsetToPos(from), editor.offsetToPos(to));
    } finally {
      notice.hide();
    }
  }

  private get styleHost() {
    return {
      pythonPath: this.settings.pythonPath,
      scriptPath: this.settings.styleCheckPath,
      llm: {
        provider: this.settings.llmProvider ?? "default",
        model: this.settings.llmModel ?? "",
        apiKey: this.settings.llmApiKey ?? "",
        baseUrl: this.settings.llmBaseUrl ?? "",
      },
    };
  }

  async toggleStyleMarks(): Promise<void> {
    this.settings.styleMarks = !this.settings.styleMarks;
    await this.saveSettings();
    if (this.settings.styleMarks) {
      await this.markNote();
    } else {
      this.app.workspace.iterateAllLeaves((leaf) => {
        const cm = leaf.view instanceof MarkdownView ? ((leaf.view.editor as any).cm as EditorView) : null;
        cm?.dispatch({ effects: clearMarks.of(null) });
      });
    }
    new Notice(`Stílus-aláhúzás: ${this.settings.styleMarks ? "be" : "ki"}`, 1500);
  }

  /** A teljes aktív jegyzet aláhúzása (egy motorhívás, --split). */
  async markNote(): Promise<void> {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const cm = (view?.editor as any)?.cm as EditorView | undefined;
    if (!cm) return;
    const raw = cm.state.doc.toString();
    const res = await runStyleCheckDoc(this.styleHost, raw);
    if ("engineError" in res) {
      new Notice(`Stílus-aláhúzás: a motor nem futott — ${res.engineError}`);
      return;
    }
    if (cm.state.doc.toString() !== raw) return; // közben szerkesztett: a bekezdés-ellenőrzés pótolja
    const marks = blocks(raw).flatMap((b, i) =>
      skipBlock(b.text) || !res.paragraphs[i] ? [] : marksFor(b.text, b.start, res.paragraphs[i]),
    );
    cm.dispatch({ effects: [clearMarks.of(null), setMarks.of({ from: 0, to: 0, marks })] });
  }

  private scheduleParaMarks(editor: Editor): void {
    if (this.marksTimer) window.clearTimeout(this.marksTimer);
    this.marksTimer = window.setTimeout((): void => void this.markParagraph(editor), 1000);
  }

  /** Gépelés után csak a kurzor bekezdését ellenőrzi újra. */
  private async markParagraph(editor: Editor): Promise<void> {
    const cm = (editor as any).cm as EditorView | undefined;
    if (!cm) return;
    const raw = cm.state.doc.toString();
    const off = cm.state.selection.main.head;
    const b = blocks(raw).find((x) => off >= x.start && off <= x.start + x.text.length);
    if (!b || skipBlock(b.text)) return;
    const res = await runStyleCheckRaw(this.styleHost, b.text);
    if ("engineError" in res || cm.state.doc.toString() !== raw) return;
    const to = b.start + b.text.length;
    cm.dispatch({ effects: setMarks.of({ from: b.start, to, marks: marksFor(b.text, b.start, res) }) });
  }

  setFocus(editor: Editor, mode: FocusMode): void {
    const cm = (editor as any).cm;
    if (!cm) return;
    this.focusMode = mode;
    applyFocusMode(cm, mode);
    new Notice(`Fókusz: ${FOCUS_MODE_LABELS[mode]}`, 1500);
  }

  /** A pandoc-publish-korszak történetfájljainak átvétele. */
  async migrateHistory(pluginDir: string): Promise<void> {
    try {
      const oldDir = `${this.app.vault.configDir}/plugins/pandoc-publish/history`;
      const newDir = `${pluginDir}/history`;
      const a = this.app.vault.adapter;
      if ((await a.exists(oldDir)) && !(await a.exists(newDir))) {
        const files = await a.list(oldDir);
        if (!(await a.exists(pluginDir))) await a.mkdir(pluginDir);
        await a.mkdir(newDir);
        for (const f of files.files) {
          const base = f.split("/").pop();
          await a.copy(f, `${newDir}/${base}`);
        }
        console.log(
          `[scriptorium] bekezdés-történet migrálva: ${files.files.length} fájl`,
        );
      }
    } catch (e) {
      console.error("[scriptorium] történet-migrációs hiba:", e);
    }
  }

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
    if (!paras) return;
    const hist = await this.store.load(file.path);
    if (snapshotParagraphs(hist, paras, Date.now())) {
      this.store.scheduleSave(file.path);
    }
  }

  async activateOrganizer(): Promise<void> {
    let leaf = this.app.workspace.getLeavesOfType(ORGANIZER_VIEW_TYPE)[0];
    if (!leaf) {
      const right = this.app.workspace.getRightLeaf(false);
      if (!right) return;
      leaf = right;
      await leaf.setViewState({ type: ORGANIZER_VIEW_TYPE, active: true });
    }
    // @ts-ignore — rightSplit.expand nem publikus API; zen módban ez hozza elő
    this.app.workspace.rightSplit?.expand?.();
    await this.app.workspace.revealLeaf(leaf);
  }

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

  runCli(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
    return new Promise((resolve) => {
      const cwd = dirname(this.settings.scriptPath);
      const child = spawn(this.settings.pythonPath, args, { cwd });
      let out = "";
      let err = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      child.on("error", (e: Error) => {
        console.error("[scriptorium] spawn hiba:", e);
        resolve({ code: -1, out, err: String(e) });
      });
      child.on("close", (code: number | null) => resolve({ code, out, err }));
    });
  }

  async loadSettings(): Promise<void> {
    const data = (await this.loadData()) as Record<string, unknown> | null;
    // A szkriptek a ~/github/vault-tools repóban élnek; a $HOME gépenként más (laptop: /home/kredit, workstation: /home/tamask).
    this.settings = Object.assign({}, defaultSettings(join(homedir(), "github", "vault-tools")), data);
    // régi/ismeretlen provider-érték a data.json-ban → semleges alapértelmezés
    if (!LLM_PROVIDERS.includes(this.settings.llmProvider)) {
      this.settings.llmProvider = "default";
    }
    // korábbi beállítás-kulcs átvétele (régi mezőnév-változat)
    if (data && !data["styleCheckPath"]) {
      const legacyKey = Object.keys(data).find(
        (k) => k !== "styleCheckPath" && /stylepath$/i.test(k),
      );
      const legacy = legacyKey ? data[legacyKey] : undefined;
      if (typeof legacy === "string" && legacy) {
        this.settings.styleCheckPath = legacy;
      }
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}

interface ScriptoriumSettings extends CitationsSettings {
  pythonPath: string;
  scriptPath: string;
  cslDir: string;
  histDepth: number;
  styleCheckPath: string;
  styleMarks: boolean;
  llmProvider: LlmConfig["provider"];
  llmModel: string;
  llmApiKey: string;
  llmBaseUrl: string;
}

const defaultSettings = (tools: string): ScriptoriumSettings => ({
  pythonPath: "python3",
  scriptPath: `${tools}/publish/publish.py`,
  cslDir: `${tools}/publish/csl`,
  histDepth: 5,
  styleCheckPath: `${tools}/style_check.py`,
  styleMarks: false,
  llmProvider: "default",
  llmModel: "",
  llmApiKey: "",
  llmBaseUrl: "",
  ...CITATIONS_DEFAULTS,
  citationExportPath: "references.bib",
});

class ScriptoriumSettingTab extends PluginSettingTab {
  plugin: ScriptoriumPlugin;

  constructor(app: any, plugin: ScriptoriumPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Scriptorium" });

    new Setting(containerEl)
      .setName("Python tolmács")
      .addText((t) =>
        t.setValue(this.plugin.settings.pythonPath).onChange(async (v) => {
          this.plugin.settings.pythonPath = v.trim();
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Export CLI (publish.py)")
      .addText((t) =>
        t.setValue(this.plugin.settings.scriptPath).onChange(async (v) => {
          this.plugin.settings.scriptPath = v.trim();
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("CSL könyvtár")
      .addText((t) =>
        t.setValue(this.plugin.settings.cslDir).onChange(async (v) => {
          this.plugin.settings.cslDir = v.trim();
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Stílus-ellenőrző szkript")
      .addText((t) =>
        t.setValue(this.plugin.settings.styleCheckPath).onChange(async (v) => {
          this.plugin.settings.styleCheckPath = v.trim();
          await this.plugin.saveSettings();
        }),
      );

    // ── LLM-javaslatok (stílus-aláhúzás) ──
    containerEl.createEl("h3", { text: "LLM-javaslatok (stílus-aláhúzás)" });

    new Setting(containerEl)
      .setName("Provider")
      .setDesc(
        "A mondat-átírási javaslatok modellszolgáltatója. Az Alapértelmezett a " +
          "stílus-szkript saját motorját használja (konfiguráció a szkript " +
          "oldalán); a Lokális alapból Ollama a http://localhost:11434/v1 címen.",
      )
      .addDropdown((d) =>
        d
          .addOptions({
            default: "Alapértelmezett (a szkript saját motorja)",
            deepinfra: "DeepInfra",
            claude: "Claude (Anthropic)",
            openai: "OpenAI",
            gemini: "Gemini (Google)",
            local: "Lokális (Ollama / OpenAI-kompatibilis)",
          })
          .setValue(this.plugin.settings.llmProvider ?? "default")
          .onChange(async (v) => {
            this.plugin.settings.llmProvider = v as LlmConfig["provider"];
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Modell")
      .setDesc(
        "Üresen a provider alapértelmezése (Alapértelmezett: a szkript saját " +
          "alapmodellje; DeepInfra: deepseek-ai/DeepSeek-V4.1-Flash-1017; Claude " +
          "előfizetéssel: a Claude Code alapmodellje — alias is jó: " +
          "sonnet/opus/haiku; Claude API-kulccsal: claude-opus-5). " +
          "OpenAI/Gemini/Lokális providernél kötelező megadni.",
      )
      .addText((t) =>
        t
          .setPlaceholder("pl. claude-opus-5")
          .setValue(this.plugin.settings.llmModel ?? "")
          .onChange(async (v) => {
            this.plugin.settings.llmModel = v.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("API-kulcs")
      .setDesc(
        "Üresen hagyható: ilyenkor a környezeti változó (OPENAI_API_KEY / " +
          "DEEPINFRA_API_KEY / GEMINI_API_KEY / ANTHROPIC_API_KEY), majd a " +
          "~/.config/zettel-lit.env azonos nevű bejegyzése érvényesül. A " +
          "DeepInfra-kulcs már be van jegyezve a zettel-lit.env-be. Claude-nál " +
          "kulcs nélkül a Claude " +
          "Code bejelentkezése (Pro/Max ELŐFIZETÉS) viszi a hívást — ugyanaz az " +
          "auth, mint a terminálbeli Claude Code-ban, nem az API. Figyelem: az " +
          "ide beírt kulcs a vault data.json-jába kerül, amit az Insync " +
          "szinkronizál — biztonságosabb üresen hagyni (előfizetés) vagy a " +
          "zettel-lit.env.",
      )
      .addText((t) => {
        t.inputEl.type = "password";
        t.setValue(this.plugin.settings.llmApiKey ?? "").onChange(async (v) => {
          this.plugin.settings.llmApiKey = v.trim();
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("Végpont (base URL)")
      .setDesc(
        "Üresen a provider alapértelmezése. Lokális providernél pl. " +
          "http://localhost:11434/v1 (Ollama) vagy a saját vLLM/llama.cpp végpont.",
      )
      .addText((t) =>
        t
          .setPlaceholder("http://localhost:11434/v1")
          .setValue(this.plugin.settings.llmBaseUrl ?? "")
          .onChange(async (v) => {
            this.plugin.settings.llmBaseUrl = v.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Csere-jelölés mélysége (bekezdés-történet)")
      .setDesc("Hány korábbi változathoz képest jelölje a cseréket (alapérték: 5).")
      .addText((t) =>
        t
          .setValue(String(this.plugin.settings.histDepth ?? 5))
          .onChange(async (v) => {
            const n = parseInt(v.trim(), 10);
            if (Number.isFinite(n) && n > 0) {
              this.plugin.settings.histDepth = n;
              await this.plugin.saveSettings();
            }
          }),
      );

    // ── Hivatkozások ──
    containerEl.createEl("h3", { text: "Hivatkozások" });

    new Setting(containerEl)
      .setName("Bibliográfia-fájl")
      .setDesc("Abszolút út vagy a vault gyökeréhez képest (pl. references.bib).")
      .addText((t) =>
        t
          .setValue(this.plugin.settings.citationExportPath)
          .onChange(async (v) => {
            this.plugin.settings.citationExportPath = v.trim();
            await this.plugin.saveSettings();
            this.plugin.citations.watchDatabase();
            void this.plugin.citations.loadLibrary();
          }),
      );

    new Setting(containerEl)
      .setName("Bibliográfia-formátum")
      .addDropdown((d) =>
        d
          .addOptions({ biblatex: "BibLaTeX", "csl-json": "CSL-JSON" })
          .setValue(this.plugin.settings.citationExportFormat)
          .onChange(async (v) => {
            this.plugin.settings.citationExportFormat = v as
              | "biblatex"
              | "csl-json";
            await this.plugin.saveSettings();
            void this.plugin.citations.loadLibrary();
          }),
      );

    new Setting(containerEl)
      .setName("Markdown-citáció sablon (Enter)")
      .addText((t) =>
        t
          .setValue(this.plugin.settings.markdownCitationTemplate)
          .onChange(async (v) => {
            this.plugin.settings.markdownCitationTemplate = v;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Másodlagos citáció-sablon (Shift+Enter)")
      .addText((t) =>
        t
          .setValue(this.plugin.settings.alternativeMarkdownCitationTemplate)
          .onChange(async (v) => {
            this.plugin.settings.alternativeMarkdownCitationTemplate = v;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Literature note mappa")
      .addText((t) =>
        t
          .setValue(this.plugin.settings.literatureNoteFolder)
          .onChange(async (v) => {
            this.plugin.settings.literatureNoteFolder = v.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Literature note cím-sablon")
      .addText((t) =>
        t
          .setValue(this.plugin.settings.literatureNoteTitleTemplate)
          .onChange(async (v) => {
            this.plugin.settings.literatureNoteTitleTemplate = v;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Literature note tartalom-sablon")
      .addTextArea((t) =>
        t
          .setValue(this.plugin.settings.literatureNoteContentTemplate)
          .onChange(async (v) => {
            this.plugin.settings.literatureNoteContentTemplate = v;
            await this.plugin.saveSettings();
          }),
      );
  }
}
