import {
  App,
  Editor,
  FuzzySuggestModal,
  Modal,
  Notice,
  TFile,
} from "obsidian";

/**
 * „Jegyzet-tartalom beszúrása" — valódi, szerkeszthető szöveg bemásolása egy
 * másik vault-jegyzetből a kurzorhoz, a jegyzet elhagyása nélkül.
 *
 * Két lépcső:
 *   1. jegyzetválasztó (fuzzy, a citáció-beszúrás UX-mintája),
 *   2. TELJES-JEGYZET ELŐNÉZET felugró ablakban: a jegyzet blokkjai
 *      (metadataCache sections) végiglapozhatók (↑/↓), kattintással vagy
 *      szóközzel kijelölhetők (címsorra kattintva a teljes szakasza),
 *      Enter beszúrja a kijelölést (vagy a fókuszált blokkot).
 *
 * A beszúrt szövegből lemarad: YAML frontmatter, a fájl eleji `Kulcs: érték`
 * metaadat-sorok (halvány, dőlt blokként látszanak), és a vízszintes
 * elválasztók (---, ***, ___).
 */

/** A beszúrt tartalom végére fűzendő Markdown-citáció a forrásfájlhoz
 *  (null = a fájl nem bibliográfiai tétel, nincs citáció). */
export type CitationResolver = (file: TFile) => string | null;

export function openInsertNoteContentModal(
  app: App,
  editor: Editor,
  citationFor?: CitationResolver,
): void {
  new NoteSelectModal(app, editor, citationFor).open();
}

class NoteSelectModal extends FuzzySuggestModal<TFile> {
  private editor: Editor;
  private citationFor?: CitationResolver;

  constructor(app: App, editor: Editor, citationFor?: CitationResolver) {
    super(app);
    this.editor = editor;
    this.citationFor = citationFor;
    this.setPlaceholder("Jegyzet kiválasztása (tartalom-beszúrás)…");
    this.setInstructions([
      { command: "↑↓", purpose: "navigálás" },
      { command: "↵", purpose: "jegyzet megnyitása előnézetben" },
      { command: "esc", purpose: "mégse" },
    ]);
  }

  getItems(): TFile[] {
    const active = this.app.workspace.getActiveFile();
    return this.app.vault
      .getMarkdownFiles()
      .filter((f) => f.path !== active?.path)
      .sort((a, b) => b.stat.mtime - a.stat.mtime);
  }

  getItemText(file: TFile): string {
    return `${file.basename} ${file.parent?.path ?? ""}`;
  }

  onChooseItem(file: TFile): void {
    new ContentPickerModal(this.app, this.editor, file, this.citationFor).open();
  }
}

interface PickBlock {
  text: string; // a blokk nyers szövege
  isHeading: boolean;
  level: number; // címsor-szint (0 = nem címsor)
  skip: boolean; // metaadat-blokk (alapból nem beszúrandó)
}

/** Teljes-jegyzet előnézet bekezdés-kijelöléssel. */
class ContentPickerModal extends Modal {
  private editor: Editor;
  private file: TFile;
  private blocks: PickBlock[] = [];
  private els: HTMLElement[] = [];
  private selected = new Set<number>();
  private focusIdx = 0;
  private statusEl!: HTMLElement;

  constructor(
    app: App,
    editor: Editor,
    file: TFile,
    private citationFor?: CitationResolver,
  ) {
    super(app);
    this.editor = editor;
    this.file = file;
  }

  async onOpen(): Promise<void> {
    this.modalEl.addClass("pp-picker-modal");
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("div", {
      cls: "pp-picker-title",
      text: this.file.basename,
    });

    const raw = await this.app.vault.cachedRead(this.file);
    this.blocks = this.parseBlocks(raw);

    const list = contentEl.createDiv({ cls: "pp-picker-list" });
    this.blocks.forEach((b, i) => {
      const el = list.createDiv({
        cls: `pp-pick ${b.isHeading ? "pp-pick-heading" : ""} ${b.skip ? "pp-pick-meta" : ""}`,
      });
      if (b.level > 1) el.style.marginLeft = `${(b.level - 1) * 12}px`;
      el.setText(b.text);
      el.addEventListener("click", () => {
        this.focusTo(i);
        if (b.isHeading) this.toggleSection(i);
        else this.toggle(i);
      });
      el.addEventListener("dblclick", () => {
        this.selected.clear();
        if (b.isHeading) this.toggleSection(i);
        else this.toggle(i);
        this.insertSelection();
      });
      this.els.push(el);
    });

    const footer = contentEl.createDiv({ cls: "pp-picker-footer" });
    this.statusEl = footer.createSpan({ cls: "pp-picker-status" });
    const btns = footer.createDiv();
    const allB = btns.createEl("button", { text: "Teljes jegyzet" });
    allB.onclick = () => {
      this.selected = new Set(
        this.blocks.map((_, i) => i).filter((i) => !this.blocks[i].skip),
      );
      this.insertSelection();
    };
    const okB = btns.createEl("button", { text: "Beszúrás", cls: "mod-cta" });
    okB.onclick = () => this.insertSelection();

    // billentyűk: ↑/↓ lapozás, szóköz kijelölés, Enter beszúrás
    this.scope.register([], "ArrowDown", (e) => {
      e.preventDefault();
      this.focusTo(Math.min(this.focusIdx + 1, this.blocks.length - 1));
    });
    this.scope.register([], "ArrowUp", (e) => {
      e.preventDefault();
      this.focusTo(Math.max(this.focusIdx - 1, 0));
    });
    this.scope.register([], " ", (e) => {
      e.preventDefault();
      const b = this.blocks[this.focusIdx];
      if (b.isHeading) this.toggleSection(this.focusIdx);
      else this.toggle(this.focusIdx);
    });
    this.scope.register([], "Enter", (e) => {
      e.preventDefault();
      this.insertSelection();
    });

    const firstReal = this.blocks.findIndex((b) => !b.skip);
    this.focusTo(firstReal >= 0 ? firstReal : 0);
    this.updateStatus();
  }

  /** Blokkok az Obsidian-elemzésből (yaml és elválasztók kihagyva). */
  private parseBlocks(raw: string): PickBlock[] {
    const cache = this.app.metadataCache.getFileCache(this.file);
    const headings = cache?.headings ?? [];
    const byOffset = new Map<number, number>();
    headings.forEach((h) => byOffset.set(h.position.start.offset, h.level));

    const out: PickBlock[] = [];
    let first = true;
    for (const s of cache?.sections ?? []) {
      if (s.type === "yaml" || s.type === "thematicBreak") continue;
      if (s.position.end.offset > raw.length) continue;
      const sectionText = raw
        .slice(s.position.start.offset, s.position.end.offset)
        .replace(/^\s*(-{3,}|\*{3,}|_{3,})\s*$/gm, "");
      const level = byOffset.get(s.position.start.offset) ?? 0;

      // Az Obsidian a laza listákat (üres sorral elválasztott tételek) és
      // hasonló szerkezeteket EGY szekcióként adja vissza — az előnézethez a
      // szekción belül is szétvágunk minden üres sornál, hogy tényleg
      // bekezdés-szintű egységeket lehessen kijelölni. (Szoros lista — üres
      // sor nélkül — egyben marad.)
      const parts =
        level > 0
          ? [sectionText.trim()]
          : sectionText
              .split(/\n[ \t]*\n+/)
              .map((t) => t.trim())
              .filter((t) => t.length > 0);

      const metaRe = /^\s*[\p{L}_][\p{L}\p{N} _().-]{0,40}:\s*(\S.*)?$/u;
      for (let text of parts) {
        if (!text) continue;
        // A fájl LEGELEJÉN álló `Kulcs: érték` metaadat-sorok leválasztása —
        // akkor is, ha nincs üres sor köztük és a főszöveg között (a review-
        // fájlok tipikus alakja), tehát egy blokkba olvadtak össze.
        if (first && level === 0) {
          const lines = text.split("\n");
          let k = 0;
          while (
            k < lines.length &&
            metaRe.test(lines[k]) &&
            !lines[k].trimStart().startsWith("#")
          )
            k++;
          if (k > 0) {
            out.push({
              text: lines.slice(0, k).join("\n"),
              isHeading: false,
              level,
              skip: true,
            });
            text = lines.slice(k).join("\n").trim();
            first = false;
            if (!text) continue;
          }
        }
        out.push({ text, isHeading: level > 0, level, skip: false });
        first = false;
      }
    }
    return out;
  }

  private focusTo(i: number): void {
    if (i < 0 || i >= this.els.length) return;
    this.els[this.focusIdx]?.removeClass("is-focused");
    this.focusIdx = i;
    this.els[i].addClass("is-focused");
    this.els[i].scrollIntoView({ block: "nearest" });
  }

  private toggle(i: number): void {
    if (this.selected.has(i)) this.selected.delete(i);
    else this.selected.add(i);
    this.els[i].toggleClass("is-selected", this.selected.has(i));
    this.updateStatus();
  }

  /** Címsor: a teljes szakasza (a következő azonos/magasabb szintű címig). */
  private toggleSection(i: number): void {
    const level = this.blocks[i].level;
    const idxs = [i];
    for (let k = i + 1; k < this.blocks.length; k++) {
      const b = this.blocks[k];
      if (b.isHeading && b.level <= level) break;
      idxs.push(k);
    }
    const allSelected = idxs.every((k) => this.selected.has(k));
    idxs.forEach((k) => {
      if (allSelected) this.selected.delete(k);
      else this.selected.add(k);
      this.els[k].toggleClass("is-selected", this.selected.has(k));
    });
    this.updateStatus();
  }

  private updateStatus(): void {
    this.statusEl.setText(
      this.selected.size > 0
        ? `${this.selected.size} blokk kijelölve`
        : "Kattintás/szóköz: kijelölés · Enter: beszúrás · dupla katt: azonnali",
    );
  }

  private insertSelection(): void {
    let idxs = [...this.selected].sort((a, b) => a - b);
    if (idxs.length === 0) idxs = [this.focusIdx]; // kijelölés nélkül a fókuszált blokk
    const text = idxs
      .map((i) => this.blocks[i].text)
      .join("\n\n")
      .trim();
    if (!text) {
      new Notice("Nincs beszúrható szöveg.");
      return;
    }
    // Ha a forrásjegyzet bibliográfiai tétel (fájlneve citekey), a beszúrás
    // végére automatikusan odakerül a Markdown-citáció is.
    const citation = this.citationFor?.(this.file) ?? null;
    this.close();
    this.editor.replaceSelection(citation ? `${text} ${citation}\n` : text + "\n");
    this.editor.focus();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
