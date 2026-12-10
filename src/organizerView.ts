import {
  App,
  Editor,
  ItemView,
  MarkdownView,
  Menu,
  Notice,
  setTooltip,
  TFile,
  WorkspaceLeaf,
} from "obsidian";
import {
  computeChangeSites,
  diffTokens,
  HistoryStore,
  NoteHistory,
  ParaHistory,
  similarity,
  tokenize,
} from "./paragraphHistory";

// ── Metrika-sáv i18n (az Obsidian felület-nyelvét követi) ──────────────────

type GmKey =
  | "sentences" | "words" | "s1" | "rhythm" | "fronted"
  | "runon" | "banlist" | "trailing" | "us" | "arch"
  | "aux" | "passive" | "weak";

const GM_I18N: Record<"hu" | "en", {
  title: string;
  standInParagraph: string;
  engineMissing: string;
  labels: Record<GmKey, string>;
  tips: Record<GmKey, string>;
}> = {
  hu: {
    title: "Metrika",
    standInParagraph: "Metrika: állj bekezdésbe",
    engineMissing: "Metrika: az ellenőrző-motor nem elérhető",
    labels: {
      sentences: "Mondat",
      words: "Szó",
      s1: "S1-hossz",
      rhythm: "Ritmus",
      fronted: "Elölálló mellékm.",
      runon: "Run-on",
      banlist: "Tiltólista",
      trailing: "Kötőszó-vég / dash",
      us: "US-helyesírás",
      arch: "Ismételt nyitás",
      aux: "Segédige/100 szó",
      passive: "Passzív?",
      weak: "Gyenge ige / hedge",
    },
    tips: {
      sentences: "Mondatok száma a bekezdésben. Cél: 4–7 — egy gondolat, teljes ív.",
      words: "Szószám a zárójeles/pandoc-citációk nélkül. Cél: 90–180.",
      s1: "A nyitó (téma)mondat hossza. Cél: ≤18 szó — rövid, állításszerű belépő.",
      rhythm: "A leghosszabb sorozat, amelyben az egymást követő mondatok egy hosszsávba esnek (rövid ≤15, közepes 16–35, hosszú ≥36 szó). Zöld, ha 5-nél rövidebb. A szomszédos mondatok hosszát nem kell váltogatni.",
      fronted: "Although/While/Because/Whereas kezdetű mondatok száma. Max 1 bekezdésenként.",
      runon: "Túlfutó mondatok: >34 szó, >4 vessző vagy >1 tagmondat-koordinátor (and/but/so).",
      banlist: "Tiltott kifejezések: hype (groundbreaking), töltelék (in order to), dummy subject (It is clear that…), redundáns párok (end result).",
      trailing: "Mondatvégi however/though/therefore (citáció előtt is) és em/en-dash tagolásra.",
      us: "Brit helyesírás (-ise, -our, -re, labelled…) és idéző jelen kívüli írásjel.",
      arch: "Két szomszédos mondat ugyanolyan nyitással: ellentétes kötőszó (But/Yet/However…) vagy This/These. Az azonos S-típusú szomszéd önmagában nem hiba.",
      aux: "be/have/can/could/would/should/may/might 100 szóra (skill 3.1). Cél: ≤8.",
      passive: "Lehetséges passzív szerkezetek (regex — a melléknévi használat is találat). Cél: ≤1.",
      weak: "Gyenge ige + főnév (conduct an investigation), hedge (probably, seems) és csupasz This/These alany.",
    },
  },
  en: {
    title: "Metrics",
    standInParagraph: "Metrics: place the cursor in a paragraph",
    engineMissing: "Metrics: checker engine unavailable",
    labels: {
      sentences: "Sentences",
      words: "Words",
      s1: "S1 length",
      rhythm: "Rhythm",
      fronted: "Fronted clauses",
      runon: "Run-ons",
      banlist: "Ban list",
      trailing: "Trailing conn./dash",
      us: "US spelling",
      arch: "Repeated opener",
      aux: "Auxiliaries/100 w",
      passive: "Passive?",
      weak: "Weak verb / hedge",
    },
    tips: {
      sentences: "Sentences in the paragraph. Target: 4–7 — one idea, full arc.",
      words: "Word count excluding parenthetical/pandoc citations. Target: 90–180.",
      s1: "Length of the opening (topic) sentence. Target: ≤18 words.",
      rhythm: "Longest run of consecutive sentences in one length band (short ≤15, mid 16–35, long ≥36 words). Green when shorter than 5. Neighbouring sentences need not alternate.",
      fronted: "Sentences opening with Although/While/Because/Whereas. Max 1 per paragraph.",
      runon: "Run-on candidates: >34 words, >4 commas, or >1 clause-level coordinator (and/but/so).",
      banlist: "Banned phrases: hype (groundbreaking), filler (in order to), dummy subjects (It is clear that…), redundant pairs (end result).",
      trailing: "Sentence-final however/though/therefore (even before a citation) and em/en dashes as punctuation.",
      us: "British spellings (-ise, -our, -re, labelled…) and punctuation outside closing quotes.",
      arch: "Two adjacent sentences with the same kind of opener: a contrast connective (But/Yet/However…) or This/These. Same-archetype neighbours alone are fine.",
      aux: "be/have/can/could/would/should/may/might per 100 words (skill 3.1). Target: ≤8.",
      passive: "Possible passive constructions (regex; adjectival uses also match). Target: ≤1.",
      weak: "Light verb + noun (conduct an investigation), hedges (probably, seems), and bare This/These subjects.",
    },
  },
};

function gmLang(): "hu" | "en" {
  // Az Obsidian tényleges UI-nyelve az i18next-ből jön (akkor is helyes, ha a
  // nyelv a rendszer-locale-ból öröklődik és a localStorage-kulcs üres).
  const l =
    (window as unknown as { i18next?: { language?: string } }).i18next
      ?.language ??
    window.localStorage.getItem("language") ??
    navigator.language ??
    "en";
  return String(l).toLowerCase().startsWith("hu") ? "hu" : "en";
}

/** A plugin által a nézetnek átadott szolgáltatások. */
export interface OrganizerHost {
  store: HistoryStore;
  histDepth(): number;
  requestSnapshot(file: TFile, immediate: boolean): void;
  /** Tier1 stílus-ellenőrzés egy bekezdésen (null = motor nem elérhető). */
  styleCheck?(text: string): Promise<StyleCheckLike | { engineError: string } | null>;
}

/** A stílus-ellenőrző kimenetének a metrika-sávhoz szükséges szelete. */
export interface StyleCheckLike {
  hard_fails: { rule: string }[];
  warnings: { rule: string }[];
  profile: {
    sentences: number;
    words_no_citations: number;
    s1_words: number;
    burstiness_ok_ratio: number;
    max_band_run?: number;
    fronted_subordinate: number;
    aux_per_100w?: number | null;
    archetypes: string[];
  };
}

/**
 * Bekezdésrendező oldalsáv („Organizer").
 *
 * Az aktív jegyzet blokkjait (Obsidian metadataCache `sections` + `headings`)
 * kártyákként listázza; húzással vagy billentyűparanccsal átrendezhetők.
 * Címsor-kártya a teljes szakaszával (al-blokkok + alcímek) együtt mozog.
 *
 * Elvek (a specifikáció szerint):
 *  - a fájlba SEMMILYEN jelölő nem kerül; a panel mindig a szövegből számol;
 *  - a blokkok szövege bájtra azonos marad, csak a sorrend és a blokkok
 *    közti elválasztás változik (pontosan egy üres sor);
 *  - a frontmatter nem kártya és nem mozdul;
 *  - egy átrendezés = egyetlen szerkesztői tranzakció (1× Ctrl+Z vonja vissza).
 */

export const ORGANIZER_VIEW_TYPE = "pandoc-publish-organizer";

const SNIPPET_LEN = 80;

// ── Tiszta (tesztelhető) modell-függvények ──────────────────────────────────

export interface UnitRange {
  start: number;
  end: number;
}

export interface BlockModel {
  /** szekciók (yaml nélkül), dokumentum-sorrendben */
  units: {
    start: number;
    end: number;
    type: string;
    headingLevel: number | null; // csak heading-szekciónál
    headingText: string | null;
    indent: number; // a befoglaló címsor szintje (0 = cím előtt)
  }[];
  /** a frontmatter vége (0, ha nincs) */
  fmEnd: number;
}

/** A metadataCache-ből épített blokkmodell. */
export function buildModel(app: App, file: TFile): BlockModel | null {
  const cache = app.metadataCache.getFileCache(file);
  if (!cache || !cache.sections) return null;

  const headings = cache.headings ?? [];
  const byOffset = new Map<number, { level: number; heading: string }>();
  headings.forEach((h) =>
    byOffset.set(h.position.start.offset, { level: h.level, heading: h.heading }),
  );

  let fmEnd = 0;
  const units: BlockModel["units"] = [];
  let currentLevel = 0;

  for (const s of cache.sections) {
    if (s.type === "yaml") {
      fmEnd = s.position.end.offset;
      continue;
    }
    const h = byOffset.get(s.position.start.offset);
    if (s.type === "heading" && h) {
      units.push({
        start: s.position.start.offset,
        end: s.position.end.offset,
        type: "heading",
        headingLevel: h.level,
        headingText: h.heading,
        indent: Math.max(0, h.level - 1),
      });
      currentLevel = h.level;
    } else {
      units.push({
        start: s.position.start.offset,
        end: s.position.end.offset,
        type: s.type,
        headingLevel: null,
        headingText: null,
        indent: currentLevel,
      });
    }
  }
  return { units, fmEnd };
}

/**
 * Egy egység (blokk vagy címsor-szakasz) kiterjedése szekció-indexekben:
 * blokk → 1; címsor → a következő azonos/magasabb szintű címig tartó run.
 */
export function unitRunLength(model: BlockModel, index: number): number {
  const u = model.units[index];
  if (u.headingLevel === null) return 1;
  let count = 1;
  for (let i = index + 1; i < model.units.length; i++) {
    const v = model.units[i];
    if (v.headingLevel !== null && v.headingLevel <= u.headingLevel) break;
    count++;
  }
  return count;
}

/**
 * Átrendezett teljes szöveg előállítása.
 * @param raw   a jegyzet jelenlegi teljes szövege
 * @param model a blokkmodell (a cache-ből)
 * @param from  a mozgatott egység első szekció-indexe
 * @param count a mozgatott szekciók száma (run)
 * @param toGap cél-rés szekció-indexben (0..units.length), a kivágás ELŐTTI
 *              indexeléssel; a [from, from+count) belsejébe nem eshet
 * @returns az új szöveg, vagy null, ha a modell inkonzisztens a szöveggel
 */
export function reorderText(
  raw: string,
  model: BlockModel,
  from: number,
  count: number,
  toGap: number,
): string | null {
  const n = model.units.length;
  if (from < 0 || count < 1 || from + count > n) return null;
  if (toGap < 0 || toGap > n) return null;
  if (toGap > from && toGap < from + count) return null;

  // Konzisztencia-őr: a cache-pozíciók illeszkednek-e a jelenlegi szövegre.
  // Elavult (régi offszetű) cache ellen: a blokkok közti réseknek és a
  // frontmatter utáni szakasznak csak whitespace-t szabad tartalmazniuk.
  for (const u of model.units) {
    if (u.end > raw.length || u.start >= u.end) return null;
    if (u.headingLevel !== null && raw[u.start] !== "#") return null;
  }
  const isWs = (s: string) => /^\s*$/.test(s);
  if (!isWs(raw.slice(model.fmEnd, model.units[0].start))) return null;
  for (let i = 1; i < model.units.length; i++) {
    if (!isWs(raw.slice(model.units[i - 1].end, model.units[i].start)))
      return null;
  }
  if (!isWs(raw.slice(model.units[model.units.length - 1].end))) return null;

  const slices = model.units.map((u) => raw.slice(u.start, u.end));
  const moved = slices.splice(from, count);
  let gap = toGap;
  if (gap > from) gap -= count;
  slices.splice(gap, 0, ...moved);

  // Frontmatter változatlanul (a lezáró --- utáni első üres sorokkal együtt
  // normalizálunk: frontmatter után pontosan egy üres sor).
  const prefix = model.fmEnd > 0 ? raw.slice(0, model.fmEnd) + "\n\n" : "";
  return prefix + slices.join("\n\n") + "\n";
}

/** A kurzor-offszetet tartalmazó egység indexe (run-kezdetre normalizálva nem). */
export function unitIndexAtOffset(model: BlockModel, offset: number): number {
  for (let i = 0; i < model.units.length; i++) {
    const u = model.units[i];
    if (offset >= u.start && offset <= u.end) return i;
    if (offset < u.start) return Math.max(0, i - 1);
  }
  return model.units.length - 1;
}

/**
 * Az átrendezés UTÁNI modell determinisztikus újraszámítása — így a következő
 * mozgatás nem függ attól, hogy a metadataCache már újraindexelt-e.
 */
export function modelAfterReorder(
  model: BlockModel,
  from: number,
  count: number,
  toGap: number,
): BlockModel {
  const units = model.units.map((u) => ({ ...u, len: u.end - u.start }));
  const moved = units.splice(from, count);
  let gap = toGap;
  if (gap > from) gap -= count;
  units.splice(gap, 0, ...moved);

  let cur = model.fmEnd > 0 ? model.fmEnd + 2 : 0;
  let currentLevel = 0;
  const next: BlockModel["units"] = units.map((u) => {
    const start = cur;
    const end = start + u.len;
    cur = end + 2; // pontosan egy üres sor a blokkok között
    if (u.headingLevel !== null) currentLevel = u.headingLevel;
    return {
      start,
      end,
      type: u.type,
      headingLevel: u.headingLevel,
      headingText: u.headingText,
      indent:
        u.headingLevel !== null ? Math.max(0, u.headingLevel - 1) : currentLevel,
    };
  });
  return { units: next, fmEnd: model.fmEnd };
}

/**
 * A legutóbb általunk előállított (szöveg, modell) pár fájlonként — amíg a
 * szerkesztő tartalma ezzel azonos, a cache frissülését nem kell megvárni.
 */
const lastApplied = new Map<string, { text: string; model: BlockModel }>();

/** Biztonságos modell: friss saját modell, ha a szöveg egyezik; különben cache. */
export function getModelSafe(
  app: App,
  file: TFile,
  editor: Editor | null,
): BlockModel | null {
  const cached = lastApplied.get(file.path);
  if (cached && editor && editor.getValue() === cached.text) {
    return cached.model;
  }
  return buildModel(app, file);
}

// ── Mozgatás alkalmazása egy editorra (egyetlen tranzakció) ────────────────

export function applyReorder(
  editor: Editor,
  model: BlockModel,
  from: number,
  count: number,
  toGap: number,
  filePath?: string,
): boolean {
  const raw = editor.getValue();
  const next = reorderText(raw, model, from, count, toGap);
  if (next === null) {
    new Notice("A jegyzet elemzése még frissül — próbáld újra egy pillanat múlva.");
    return false;
  }
  if (next === raw) return true;

  // A mozgatott blokk új kezdő-offszetének kiszámítása a kurzorhoz.
  const movedText = raw.slice(model.units[from].start, model.units[from].end);
  const cursorOld = editor.posToOffset(editor.getCursor());
  const inMoved =
    cursorOld >= model.units[from].start &&
    cursorOld <= model.units[from + count - 1].end;

  const lastLine = editor.lastLine();
  editor.replaceRange(
    next,
    { line: 0, ch: 0 },
    { line: lastLine, ch: editor.getLine(lastLine).length },
  );

  if (filePath) {
    lastApplied.set(filePath, {
      text: next,
      model: modelAfterReorder(model, from, count, toGap),
    });
  }

  const newStart = next.indexOf(movedText);
  if (newStart >= 0) {
    const target = inMoved
      ? newStart + (cursorOld - model.units[from].start)
      : newStart;
    editor.setCursor(editor.offsetToPos(Math.min(target, next.length)));
    editor.scrollIntoView(
      { from: editor.offsetToPos(newStart), to: editor.offsetToPos(newStart) },
      true,
    );
  }
  return true;
}

// ── A nézet ────────────────────────────────────────────────────────────────

export class OrganizerView extends ItemView {
  private trackedFile: TFile | null = null;
  private model: BlockModel | null = null;
  private listEl!: HTMLElement;
  private histEl!: HTMLElement;
  private collapsed = new Set<string>();
  private renderTimer: number | null = null;
  private dragFrom: number | null = null;
  private dragCount = 0;
  private host: OrganizerHost | null;

  // élő stílus-metrika sáv állapota
  private metricsEl!: HTMLElement;
  private gmTimer: number | null = null;
  private gmLastText: string | null = null;
  private gmCollapsed =
    window.localStorage.getItem("scriptorium-gm-collapsed") === "1";

  // történet-panel állapota
  private lastCursorUnit = -1;
  private histMode: "sites" | "diff" = "sites";
  private histPageIdx = -1; // diff-lapozó: -1 = legutolsó
  private histParaText: string | null = null;

  constructor(leaf: WorkspaceLeaf, host?: OrganizerHost) {
    super(leaf);
    this.host = host ?? null;
  }

  getViewType(): string {
    return ORGANIZER_VIEW_TYPE;
  }
  getDisplayText(): string {
    return "Bekezdésrendező";
  }
  getIcon(): string {
    return "list-tree";
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("pp-organizer");
    this.metricsEl = this.contentEl.createDiv({ cls: "pp-gm" });
    this.listEl = this.contentEl.createDiv({ cls: "pp-organizer-list" });
    this.histEl = this.contentEl.createDiv({ cls: "pp-hist" });

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => this.retrack()),
    );
    this.registerEvent(
      this.app.metadataCache.on("changed", (f) => {
        if (f.path === this.trackedFile?.path) this.scheduleRender();
      }),
    );
    // kurzor-követés (nincs dedikált esemény — időzített frissítés)
    this.registerInterval(
      window.setInterval(() => this.highlightCursorCard(), 400),
    );
    this.retrack();
  }

  /** Az utoljára aktív markdown-nézet jegyzete (sidebar-fókusznál megmarad). */
  private retrack(): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view?.file) {
      if (view.file.path !== this.trackedFile?.path) {
        this.trackedFile = view.file;
        this.collapsed.clear();
      }
      this.scheduleRender();
    } else if (!this.trackedFile) {
      this.render();
    }
  }

  /** A követett jegyzet szerkesztője. Ha a jegyzet több panelben is nyitva van,
   *  az aktív, különben a szerkesztő (nem olvasó) módú panelé — az olvasó nézet
   *  kurzora mozdulatlan, és beragasztaná a metrika-sávot. */
  private trackedEditor(): Editor | null {
    const path = this.trackedFile?.path;
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active && active.file?.path === path && active.getMode() === "source") {
      return active.editor;
    }
    let fallback: Editor | null = null;
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const v = leaf.view;
      if (v instanceof MarkdownView && v.file?.path === path) {
        if (v.getMode() === "source") return v.editor;
        fallback ??= v.editor;
      }
    }
    return fallback;
  }

  private scheduleRender(): void {
    if (this.renderTimer !== null) window.clearTimeout(this.renderTimer);
    this.renderTimer = window.setTimeout(() => {
      this.renderTimer = null;
      this.render();
    }, 150);
  }

  private collapseKey(index: number): string {
    const u = this.model?.units[index];
    if (!u || u.headingLevel === null) return "";
    let ordinal = 0;
    for (let i = 0; i < index; i++) {
      const v = this.model!.units[i];
      if (v.headingText === u.headingText && v.headingLevel === u.headingLevel)
        ordinal++;
    }
    return `${u.headingLevel}:${u.headingText}:${ordinal}`;
  }

  render(): void {
    this.listEl.empty();
    if (!this.trackedFile) {
      this.listEl.createDiv({
        cls: "pp-organizer-empty",
        text: "Nincs aktív markdown-jegyzet.",
      });
      return;
    }
    this.model = getModelSafe(this.app, this.trackedFile, this.trackedEditor());
    if (!this.model || this.model.units.length === 0) {
      this.listEl.createDiv({
        cls: "pp-organizer-empty",
        text: "Üres jegyzet, vagy az elemzés még nem áll készen.",
      });
      return;
    }

    const raw = this.trackedEditor()?.getValue() ?? "";
    let hideUntil = -1; // összecsukott run vége (szekció-index)
    const m = this.model;

    m.units.forEach((u, i) => {
      const isHeading = u.headingLevel !== null;
      const run = isHeading ? unitRunLength(m, i) : 1;
      const key = isHeading ? this.collapseKey(i) : "";
      const isCollapsed = isHeading && this.collapsed.has(key);

      if (i <= hideUntil && !isHeading) return;
      if (i <= hideUntil && isHeading) {
        // összecsukott run belsejében lévő alcím is rejtve
        return;
      }

      const card = this.listEl.createDiv({
        cls: `pp-card ${isHeading ? "pp-card-heading" : "pp-card-block"}`,
      });
      card.style.marginLeft = `${u.indent * 14}px`;
      card.setAttribute("draggable", "true");
      card.dataset.index = String(i);
      card.dataset.run = String(run);

      if (isHeading) {
        const chev = card.createSpan({
          cls: `pp-chevron ${isCollapsed ? "is-collapsed" : ""}`,
          text: isCollapsed ? "▸" : "▾",
        });
        chev.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (this.collapsed.has(key)) this.collapsed.delete(key);
          else this.collapsed.add(key);
          this.render();
        });
        card.createSpan({
          cls: "pp-card-title",
          text: `H${u.headingLevel} · ${u.headingText ?? ""}`,
        });
        if (isCollapsed) hideUntil = i + run - 1;
      } else {
        const snippet =
          raw && u.end <= raw.length
            ? raw.slice(u.start, u.end).replace(/\s+/g, " ").trim()
            : "";
        card.createSpan({
          cls: "pp-card-text",
          text:
            (u.type !== "paragraph" ? `[${u.type}] ` : "") +
            (snippet.length > SNIPPET_LEN
              ? snippet.slice(0, SNIPPET_LEN) + "…"
              : snippet || "(üres blokk)"),
        });
      }

      card.addEventListener("click", () => this.jumpTo(i));
      this.bindDnD(card, i, run);
    });
  }

  private jumpTo(index: number): void {
    const editor = this.trackedEditor();
    const u = this.model?.units[index];
    if (!editor || !u) return;
    const pos = editor.offsetToPos(u.start);
    editor.setCursor(pos);
    editor.scrollIntoView({ from: pos, to: pos }, true);
    editor.focus();
  }

  private highlightCursorCard(): void {
    const editor = this.trackedEditor();
    if (!editor || !this.model) return;
    const off = editor.posToOffset(editor.getCursor());
    const idx = unitIndexAtOffset(this.model, off);
    this.listEl.querySelectorAll(".pp-card").forEach((el) => {
      const i = Number((el as HTMLElement).dataset.index);
      el.toggleClass("is-active", i === idx);
    });

    // kurzor elhagyta az előző blokkot → snapshot
    if (idx !== this.lastCursorUnit) {
      if (this.lastCursorUnit >= 0 && this.trackedFile && this.host) {
        this.host.requestSnapshot(this.trackedFile, true);
      }
      this.lastCursorUnit = idx;
      this.histPageIdx = -1;
      void this.renderHistory(idx);
      this.scheduleMetrics(idx);
    } else if (this.model.units[idx]?.type === "paragraph") {
      // ugyanaz a blokk — csak ha a szövege változott, frissítünk
      const u = this.model.units[idx];
      const raw = editor.getValue();
      const text = u.end <= raw.length ? raw.slice(u.start, u.end) : null;
      if (text !== null && text !== this.histParaText) {
        void this.renderHistory(idx);
        this.scheduleMetrics(idx);
      }
    }
  }

  // ── Élő stílus-metrika sáv ───────────────────────────────────────────────

  private scheduleMetrics(unitIdx: number): void {
    if (!this.host?.styleCheck) return;
    if (this.gmTimer !== null) window.clearTimeout(this.gmTimer);
    this.gmTimer = window.setTimeout(() => {
      this.gmTimer = null;
      void this.renderMetrics(unitIdx);
    }, 1200);
  }

  private async renderMetrics(unitIdx: number): Promise<void> {
    if (!this.host?.styleCheck || !this.model) return;
    const editor = this.trackedEditor();
    const u = this.model.units[unitIdx];
    const T = GM_I18N[gmLang()];
    if (!editor || !u || u.type !== "paragraph") {
      this.metricsEl.empty();
      this.metricsEl.createDiv({
        cls: "pp-gm-row pp-hist-muted",
        text: T.standInParagraph,
      });
      this.gmLastText = null;
      return;
    }
    const raw = editor.getValue();
    if (u.end > raw.length) return;
    const text = raw.slice(u.start, u.end);
    if (text === this.gmLastText) return;

    const res = await this.host.styleCheck(text);
    this.gmLastText = text;
    this.metricsEl.empty();
    if (!res || "engineError" in res) {
      const reason = res && "engineError" in res ? res.engineError : "";
      this.metricsEl.createDiv({
        cls: "pp-gm-row pp-hist-muted",
        text: reason ? `${T.engineMissing} — ${reason}` : T.engineMissing,
      });
      return;
    }

    const p = res.profile;
    const count = (ch: { rule: string }[], ...rules: string[]) =>
      ch.filter((f) => rules.includes(f.rule)).length;
    const bandRun = p.max_band_run; // régebbi motor nem küldi: ilyenkor „–”, nem 0

    const rows: { key: GmKey; val: string; target: string; ok: boolean }[] = [
      { key: "sentences", val: String(p.sentences), target: "4–7",
        ok: p.sentences >= 4 && p.sentences <= 7 },
      { key: "words", val: String(p.words_no_citations), target: "90–180",
        ok: p.words_no_citations >= 90 && p.words_no_citations <= 180 },
      { key: "s1", val: `${p.s1_words}`, target: "≤18",
        ok: p.s1_words > 0 && p.s1_words <= 18 },
      { key: "rhythm", val: bandRun == null ? "–" : String(bandRun),
        target: "<5", ok: bandRun != null && bandRun < 5 },
      { key: "fronted", val: String(p.fronted_subordinate),
        target: "≤1", ok: p.fronted_subordinate <= 1 },
      { key: "runon", val: String(count(res.hard_fails, "run-on")),
        target: "0", ok: count(res.hard_fails, "run-on") === 0 },
      { key: "banlist", val: String(count(res.hard_fails, "hard-ban")),
        target: "0", ok: count(res.hard_fails, "hard-ban") === 0 },
      { key: "trailing",
        val: String(count(res.hard_fails, "trailing-connector", "em-dash", "en-dash")),
        target: "0",
        ok: count(res.hard_fails, "trailing-connector", "em-dash", "en-dash") === 0 },
      { key: "us",
        val: String(count(res.hard_fails, "uk-spelling", "quote-punct")),
        target: "0",
        ok: count(res.hard_fails, "uk-spelling", "quote-punct") === 0 },
      { key: "arch",
        val: String(count(res.warnings, "repeat-opener")), target: "0",
        ok: count(res.warnings, "repeat-opener") === 0 },
      { key: "aux", val: p.aux_per_100w == null ? "–" : String(p.aux_per_100w),
        target: "≤8", ok: p.aux_per_100w != null && p.aux_per_100w <= 8 },
      { key: "passive", val: String(count(res.warnings, "passive?")),
        target: "≤1", ok: count(res.warnings, "passive?") <= 1 },
      { key: "weak",
        val: String(count(res.warnings, "light-verb", "hedge", "bare-demonstrative")),
        target: "0",
        ok: count(res.warnings, "light-verb", "hedge", "bare-demonstrative") === 0 },
    ];

    const okCount = rows.filter((r) => r.ok).length;
    const head = this.metricsEl.createDiv({ cls: "pp-gm-head pp-gm-toggle" });
    head.createSpan({
      cls: "pp-chevron",
      text: this.gmCollapsed ? "▸ " : "▾ ",
    });
    head.createSpan({ text: T.title });
    head.createSpan({
      cls: okCount === rows.length ? "pp-gm-allok" : "pp-hist-muted",
      text: ` ${okCount}/${rows.length}`,
    });
    head.onclick = () => {
      this.gmCollapsed = !this.gmCollapsed;
      window.localStorage.setItem(
        "scriptorium-gm-collapsed",
        this.gmCollapsed ? "1" : "0",
      );
      this.gmLastText = null; // újrarender kényszerítése
      void this.renderMetrics(this.lastCursorUnit);
    };

    if (this.gmCollapsed) return; // csukva csak az összegző fejléc marad

    const grid = this.metricsEl.createDiv({ cls: "pp-gm-grid" });
    for (const r of rows) {
      const row = grid.createDiv({
        cls: `pp-gm-row ${r.ok ? "pp-gm-ok" : "pp-gm-miss"}`,
      });
      row.createSpan({ cls: "pp-gm-dot", text: r.ok ? "●" : "○" });
      row.createSpan({ cls: "pp-gm-label", text: T.labels[r.key] });
      row.createSpan({ cls: "pp-gm-val", text: `${r.val} (${r.target})` });
      setTooltip(row, T.tips[r.key], { placement: "left" });
    }
    this.metricsEl.createDiv({
      cls: "pp-gm-arch pp-hist-muted",
      text: (p.archetypes ?? []).join("–") || "",
    });
  }

  // ── Bekezdés-történet panel ──────────────────────────────────────────────

  private async renderHistory(unitIdx: number): Promise<void> {
    if (!this.host || !this.trackedFile || !this.model) return;
    const editor = this.trackedEditor();
    const u = this.model.units[unitIdx];
    this.histEl.empty();
    if (!editor || !u || u.type !== "paragraph") {
      this.histParaText = null;
      await this.renderDeletedSection();
      return;
    }
    const raw = editor.getValue();
    if (u.end > raw.length) return;
    const text = raw.slice(u.start, u.end);
    this.histParaText = text;

    const history = await this.host.store.load(this.trackedFile.path);
    const para = this.findPara(history, text);

    const head = this.histEl.createDiv({ cls: "pp-hist-head" });
    head.createSpan({
      cls: "pp-hist-title",
      text: para
        ? `Bekezdés-történet · ${para.versions.length} változat`
        : "Bekezdés-történet · (még nincs)",
    });
    if (para && para.versions.length > 0) {
      const modes = head.createDiv({ cls: "pp-hist-modes" });
      const bSites = modes.createEl("button", { text: "Cserék" });
      const bDiff = modes.createEl("button", { text: "Diff" });
      bSites.toggleClass("is-on", this.histMode === "sites");
      bDiff.toggleClass("is-on", this.histMode === "diff");
      bSites.onclick = () => {
        this.histMode = "sites";
        void this.renderHistory(unitIdx);
      };
      bDiff.onclick = () => {
        this.histMode = "diff";
        void this.renderHistory(unitIdx);
      };
    }

    if (para && para.versions.length > 0) {
      if (this.histMode === "sites") {
        this.renderSites(editor, u.start, text, para);
      } else {
        this.renderDiffPager(editor, u.start, u.end, text, para);
      }
    }
    await this.renderDeletedSection();
  }

  /** A kurzor alatti bekezdéshez tartozó történet-bejegyzés megkeresése. */
  private findPara(history: NoteHistory, text: string): ParaHistory | null {
    let best: ParaHistory | null = null;
    let bestScore = 0;
    for (const p of history.paragraphs) {
      if (p.deleted) continue;
      const last = p.versions[p.versions.length - 1]?.text ?? "";
      if (last === text) return p;
      const s = similarity(last, text);
      if (s > bestScore) {
        best = p;
        bestScore = s;
      }
    }
    return bestScore >= 0.5 ? best : null;
  }

  private fmtTime(t: number): string {
    const d = new Date(t);
    const p = (x: number) => String(x).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  /** „Cserék" nézet: a jelenlegi szöveg, kattintható csere-helyekkel. */
  private renderSites(
    editor: Editor,
    paraStart: number,
    text: string,
    para: ParaHistory,
  ): void {
    const depth = this.host?.histDepth() ?? 5;
    const prior = para.versions.filter((v) => v.text !== text);
    const sites = computeChangeSites(text, prior, depth);

    const body = this.histEl.createDiv({ cls: "pp-hist-body" });
    if (sites.length === 0) {
      body.createSpan({
        cls: "pp-hist-muted",
        text: "Nincs jelölhető csere az utolsó változatokban.",
      });
      return;
    }
    let cur = 0;
    for (const s of sites) {
      if (s.from > cur) body.createSpan({ text: text.slice(cur, s.from) });
      const span = body.createSpan({
        cls: "pp-hist-site",
        text: text.slice(s.from, s.to) || "∅",
      });
      span.onclick = (ev) => {
        const menu = new Menu();
        for (const alt of s.alternatives) {
          menu.addItem((it) =>
            it
              .setTitle(`„${alt.text || "∅"}" · ${this.fmtTime(alt.t)}`)
              .onClick(() => {
                editor.replaceRange(
                  alt.text,
                  editor.offsetToPos(paraStart + s.from),
                  editor.offsetToPos(paraStart + s.to),
                );
                if (this.trackedFile && this.host)
                  this.host.requestSnapshot(this.trackedFile, true);
              }),
          );
        }
        menu.showAtMouseEvent(ev);
      };
      cur = s.to;
    }
    if (cur < text.length) body.createSpan({ text: text.slice(cur) });
  }

  /** „Diff" nézet: lapozható, két egymást követő változat szódiffje. */
  private renderDiffPager(
    editor: Editor,
    paraStart: number,
    paraEnd: number,
    currentText: string,
    para: ParaHistory,
  ): void {
    const versions = [...para.versions];
    const n = versions.length;
    let k = this.histPageIdx < 0 ? n - 1 : Math.min(this.histPageIdx, n - 1);

    const nav = this.histEl.createDiv({ cls: "pp-hist-nav" });
    const prevB = nav.createEl("button", { text: "←" });
    const label = nav.createSpan({
      cls: "pp-hist-muted",
      text: `${k + 1}/${n} · ${this.fmtTime(versions[k].t)}`,
    });
    const nextB = nav.createEl("button", { text: "→" });
    prevB.disabled = k <= 0;
    nextB.disabled = k >= n - 1;
    prevB.onclick = () => {
      this.histPageIdx = k - 1;
      void this.renderHistory(this.lastCursorUnit);
    };
    nextB.onclick = () => {
      this.histPageIdx = k + 1;
      void this.renderHistory(this.lastCursorUnit);
    };

    const body = this.histEl.createDiv({ cls: "pp-hist-body" });
    const oldText = k > 0 ? versions[k - 1].text : "";
    const a = tokenize(oldText);
    const b = tokenize(versions[k].text);
    const ops = diffTokens(a, b);
    if (!ops) {
      body.createSpan({ cls: "pp-hist-muted", text: "(túl hosszú a diffhez)" });
    } else {
      for (const o of ops) {
        if (o.type === "equal") {
          const from = o.bFrom < b.length ? b[o.bFrom].start : 0;
          const to = o.bTo > o.bFrom ? b[o.bTo - 1].end : from;
          body.createSpan({ text: versions[k].text.slice(from, to) + " " });
        } else {
          if (o.aTo > o.aFrom) {
            const f = a[o.aFrom].start;
            const t = a[o.aTo - 1].end;
            body.createEl("del", { cls: "pp-del", text: oldText.slice(f, t) + " " });
          }
          if (o.bTo > o.bFrom) {
            const f = b[o.bFrom].start;
            const t = b[o.bTo - 1].end;
            body.createEl("ins", {
              cls: "pp-add",
              text: versions[k].text.slice(f, t) + " ",
            });
          }
        }
      }
    }

    const act = this.histEl.createDiv({ cls: "pp-hist-actions" });
    const restoreB = act.createEl("button", { text: "Ez a változat vissza" });
    restoreB.onclick = () => {
      editor.replaceRange(
        versions[k].text,
        editor.offsetToPos(paraStart),
        editor.offsetToPos(paraStart + currentText.length),
      );
      if (this.trackedFile && this.host)
        this.host.requestSnapshot(this.trackedFile, true);
    };
    const copyB = act.createEl("button", { text: "Másolás" });
    copyB.onclick = () => {
      void navigator.clipboard.writeText(versions[k].text);
      new Notice("Változat a vágólapon.");
    };
  }

  /** Törölt bekezdések — visszahozhatók a kurzorhoz. */
  private async renderDeletedSection(): Promise<void> {
    if (!this.host || !this.trackedFile) return;
    const history = await this.host.store.load(this.trackedFile.path);
    const deleted = history.paragraphs.filter((p) => p.deleted);
    if (deleted.length === 0) return;
    const det = this.histEl.createEl("details", { cls: "pp-hist-deleted" });
    det.createEl("summary", { text: `Törölt bekezdések (${deleted.length})` });
    for (const p of deleted) {
      const last = p.versions[p.versions.length - 1];
      const row = det.createDiv({ cls: "pp-hist-delrow" });
      row.createSpan({
        cls: "pp-hist-muted",
        text: (last?.text ?? "").slice(0, 70) + "…",
      });
      const b = row.createEl("button", { text: "Beszúrás" });
      b.onclick = () => {
        const editor = this.trackedEditor();
        if (!editor || !last) return;
        editor.replaceSelection(last.text + "\n");
        if (this.trackedFile && this.host)
          this.host.requestSnapshot(this.trackedFile, true);
      };
    }
  }

  // ── Drag & drop ──────────────────────────────────────────────────────────

  private bindDnD(card: HTMLElement, index: number, run: number): void {
    card.addEventListener("dragstart", (ev) => {
      this.dragFrom = index;
      this.dragCount = run;
      card.addClass("is-dragging");
      ev.dataTransfer?.setData("text/plain", String(index));
      if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "move";
    });
    card.addEventListener("dragend", () => {
      this.dragFrom = null;
      this.listEl
        .querySelectorAll(".is-dragging, .pp-drop-before, .pp-drop-after")
        .forEach((el) =>
          el.removeClasses(["is-dragging", "pp-drop-before", "pp-drop-after"]),
        );
    });
    card.addEventListener("dragover", (ev) => {
      if (this.dragFrom === null) return;
      ev.preventDefault();
      const rect = card.getBoundingClientRect();
      const before = ev.clientY < rect.top + rect.height / 2;
      card.toggleClass("pp-drop-before", before);
      card.toggleClass("pp-drop-after", !before);
    });
    card.addEventListener("dragleave", () => {
      card.removeClasses(["pp-drop-before", "pp-drop-after"]);
    });
    card.addEventListener("drop", (ev) => {
      ev.preventDefault();
      if (this.dragFrom === null || !this.model) return;
      const rect = card.getBoundingClientRect();
      const before = ev.clientY < rect.top + rect.height / 2;
      // cél-rés: a kártya szekció-indexe előtt vagy a kártya EGYSÉGE után
      const targetRun = Number(card.dataset.run) || 1;
      const gap = before ? index : index + targetRun;
      const from = this.dragFrom;
      const count = this.dragCount;
      this.dragFrom = null;
      if (gap >= from && gap <= from + count) return; // önmagára ejtés
      const editor = this.trackedEditor();
      if (!editor) return;
      if (
        applyReorder(editor, this.model, from, count, gap, this.trackedFile?.path)
      ) {
        this.scheduleRender();
      }
    });
  }
}
