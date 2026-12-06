import { App, Modal, Notice, Setting } from "obsidian";
import * as fs from "fs";
import * as path from "path";

export interface ExportOptions {
  fileName: string;
  absPath: string;
  cslDir: string;
  configPath: string;   // publish_config.json (a scriptPath mappájában)
  pythonPath: string;
  scriptPath: string;
  runner: (args: string[]) => Promise<{ code: number | null; out: string; err: string }>;
}

type Mode = "csl" | "template";

/**
 * Exportáló modal: CSL (docx/tex/pdf) VAGY publisher-LaTeX sablon (natbib).
 * - CSL-mód: formátum-jelölők + CSL-legördülő (a csl/ könyvtárból).
 * - Sablon-mód: sablon-legördülő (a publish_config.json templates kulcsaiból)
 *   + "--final" kapcsoló; a build main.tex-et és main.pdf-et ad.
 * Mindkettő: output-mappa, "csak validáció". A publish.py CLI-t hívja.
 */
export class ExportModal extends Modal {
  private opts: ExportOptions;

  private mode: Mode = "csl";

  private formatTex = true;
  private formatDocx = true;
  private formatPdf = true;
  private validateOnly = false;
  private final = false;

  private cslPath: string;
  private cslChoices: string[] = [];
  private templateName = "";
  private templateChoices: string[] = [];

  private outDir = "";
  private resultEl!: HTMLElement;
  private btnConvert!: HTMLButtonElement;
  private cslSection!: HTMLElement;
  private tplSection!: HTMLElement;

  private lastOutDir = "";

  constructor(app: App, opts: ExportOptions) {
    super(app);
    this.opts = opts;

    // CSL-ek a csl könyvtárból
    try {
      this.cslChoices = fs
        .readdirSync(opts.cslDir)
        .filter((f) => f.endsWith(".csl"))
        .sort();
    } catch {
      this.cslChoices = [];
    }
    this.cslPath = this.cslChoices.includes("association-for-computational-linguistics.csl")
      ? path.join(opts.cslDir, "association-for-computational-linguistics.csl")
      : this.cslChoices[0] || "";

    // Publisher-sablonok a publish_config.json "templates" kulcsaiból
    try {
      const cfg = JSON.parse(fs.readFileSync(opts.configPath, "utf-8")) as {
        templates?: Record<string, string>;
      };
      this.templateChoices = Object.keys(cfg.templates ?? {}).sort();
    } catch {
      this.templateChoices = [];
    }
    this.templateName = this.templateChoices[0] || "";
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pp-modal");
    contentEl.createEl("h3", { text: `Exportálás — ${this.opts.fileName}` });

    // ── mód ──
    new Setting(contentEl)
      .setName("Mód")
      .setDesc("CSL = docx/tex/pdf általános; Publisher-sablon = natbib LaTeX build (pl. ACL).")
      .addDropdown((dd) =>
        dd
          .addOption("csl", "CSL (docx/tex/pdf)")
          .addOption("template", "Publisher-sablon (natbib LaTeX)")
          .setValue(this.mode)
          .onChange((v) => {
            this.mode = v as Mode;
            this.redraw();
          })
      );

    // ── CSL-mód opciói ──
    const cslSection = contentEl.createDiv();
    this.cslSection = cslSection;
    new Setting(cslSection).setName("Formátumok").setDesc("Mely kimenetek készüljenek (CSL-mód).");
    this.addFormatToggle(cslSection, "tex", "LaTeX (.tex)", () => (this.formatTex = !this.formatTex));
    this.addFormatToggle(cslSection, "docx", "Word (.docx)", () => (this.formatDocx = !this.formatDocx));
    this.addFormatToggle(cslSection, "pdf", "PDF (XeLaTeX)", () => (this.formatPdf = !this.formatPdf));
    new Setting(cslSection)
      .setName("CSL-stílus")
      .setDesc(this.cslChoices.length ? "Citeproc formázás a kiválasztott stílussal." : "Nincs .csl a könyvtárban.")
      .addDropdown((dd) => {
        for (const c of this.cslChoices) dd.addOption(path.join(this.opts.cslDir, c), c);
        if (this.cslChoices.length) dd.setValue(this.cslPath);
        dd.onChange((v) => (this.cslPath = v));
      });

    // ── Sablon-mód opciói ──
    const tplSection = contentEl.createDiv();
    this.tplSection = tplSection;
    new Setting(tplSection)
      .setName("Sablon")
      .setDesc(this.templateChoices.length ? "A publisher-LaTeX sablon (publish_config.json templates)." : "Nincs sablon a configban.")
      .addDropdown((dd) => {
        for (const t of this.templateChoices) dd.addOption(t, t);
        if (this.templateChoices.length) dd.setValue(this.templateName);
        dd.onChange((v) => (this.templateName = v));
      });
    new Setting(tplSection)
      .setName("Végső változat (--final)")
      .setDesc("Kipi — anonim/review; bekapcsolva — szerzői blokkal.")
      .addToggle((t) => t.setValue(this.final).onChange((v) => (this.final = v)));

    // ── közös: output mappa + validáció ──
    new Setting(contentEl)
      .setName("Kimeneti mappa")
      .setDesc("Üresen hagyva: <jegyzet mappája>/publish-out/<cím> (sablon: …/build).")
      .addText((t) => t.setPlaceholder("(alap)").setValue(this.outDir).onChange((v) => (this.outDir = v.trim())));

    new Setting(contentEl)
      .setName("Csak validáció")
      .setDesc("--validate-only: idézet-jelentés konverzió nélkül.")
      .addToggle((t) => t.setValue(this.validateOnly).onChange((v) => (this.validateOnly = v)));

    // ── gombok ──
    const btns = contentEl.createDiv({ cls: "pp-buttons" });
    this.btnConvert = btns.createEl("button", { text: "Konvertálás" });
    this.btnConvert.addEventListener("click", () => void this.exec(false));
    const btnValidate = btns.createEl("button", { text: "Csak validáció" });
    btnValidate.addEventListener("click", () => void this.exec(true));
    const btnOpen = btns.createEl("button", { text: "Mappa megnyitása" });
    btnOpen.addEventListener("click", () => this.openOutDir());

    this.resultEl = contentEl.createEl("pre", { cls: "pp-result" });
    this.resultEl.setText("Kattints a Konvertálás / Csak validáció gombra.");

    this.applyVisibility(cslSection, tplSection);
  }

  /** A módváltás a releváns szekciókat mutatja/elrejti (a kapcsolók állapota megmarad). */
  private applyVisibility(cslSection: HTMLElement, tplSection: HTMLElement): void {
    cslSection.style.display = this.mode === "csl" ? "" : "none";
    tplSection.style.display = this.mode === "template" ? "" : "none";
  }

  private redraw(): void {
    if (this.cslSection && this.tplSection) {
      this.applyVisibility(this.cslSection, this.tplSection);
    }
  }

  private addFormatToggle(container: HTMLElement, _key: string, label: string, onChange: () => void): void {
    new Setting(container).setName(label).addToggle((t) => t.setValue(true).onChange(onChange));
  }

  private buildArgs(validateOnly: boolean): string[] {
    const args: string[] = [this.opts.scriptPath, this.opts.absPath];
    if (validateOnly) args.push("--validate-only");
    else if (this.mode === "template") {
      args.push("-T", this.templateName);
      if (this.final) args.push("--final");
      if (this.outDir) args.push("--out", this.outDir);
    } else {
      args.push("--csl", this.cslPath);
      const f: string[] = [];
      if (this.formatTex) f.push("tex");
      if (this.formatDocx) f.push("docx");
      if (this.formatPdf) f.push("pdf");
      if (f.length !== 3) args.push("-f", f.join(","));
      if (this.outDir) args.push("--out", this.outDir);
    }
    return args;
  }

  private async exec(validateOnly: boolean): Promise<void> {
    this.resultEl.removeClass("pp-ok", "pp-err");
    this.resultEl.setText("Futás…");
    this.btnConvert.disabled = true;
    const res = await this.opts.runner(this.buildArgs(validateOnly));
    this.btnConvert.disabled = false;
    const body = (res.out + (res.err ? "\n[stderr]\n" + res.err : "")).trim();
    if (res.code === 0) {
      this.resultEl.addClass("pp-ok");
      this.resultEl.setText(body || "✓ kész");
      new Notice(`Export kész (${this.opts.fileName}).`);
    } else {
      this.resultEl.addClass("pp-err");
      this.resultEl.setText(body || `Hiba (exit ${res.code}).`);
      new Notice(`Export hiba (exit ${res.code}).`);
    }
    // a tényleges output mappa (sablon-módban a build almappa)
    const base = this.outDir
      ? this.outDir
      : path.join(path.dirname(this.opts.absPath), "publish-out", this.opts.fileName);
    this.lastOutDir = this.mode === "template" ? path.join(base, "build") : base;
  }

  private openOutDir(): void {
    if (!this.lastOutDir) {
      new Notice("Előbb futtasd a konverziót.");
      return;
    }
    try {
      const electron = (window as any).require?.("electron");
      if (electron?.shell) void electron.shell.openPath(this.lastOutDir);
      else new Notice("Nincs elérhető shell (futtasd asztali Obsidianban).");
    } catch (e) {
      new Notice(`Mappa megnyitása hiba: ${String(e)}`);
    }
  }

  onClose(): void {
    const { contentEl } = this;
    contentEl.empty();
  }
}
