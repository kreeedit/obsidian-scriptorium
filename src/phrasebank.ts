import { App, Editor, FuzzyMatch, FuzzySuggestModal, Notice } from "obsidian";

/** A helyi, házi stílusra szűrt Academic Phrasebank (vault-tools/phrasebank/phrasebank.py build írja).
 *  A plugin nem tartalmaz kifejezést: a lista a University of Manchester szellemi tulajdona,
 *  csak a felhasználó saját, helyi példányát olvassuk. */
export const PHRASEBANK_PATH = ".vault_runs/phrasebank/phrasebank.json";

export interface Phrase {
  kind: string; // "section" | "general"
  function: string; // pl. "Introducing work"
  move: string; // a retorikai lépés
  phrase: string;
  type: string; // S1–S6
  words: number;
  passive: boolean;
  warn: string[];
}

/** A keresett szöveg: funkció + lépés + kifejezés, hogy a lépés nevére is lehessen szűrni. */
export const phraseText = (p: Phrase): string => `${p.function} › ${p.move} — ${p.phrase}`;

class PhraseModal extends FuzzySuggestModal<Phrase> {
  constructor(app: App, private items: Phrase[], private editor: Editor) {
    super(app);
    this.setPlaceholder("Funkció, retorikai lépés vagy kifejezés… (pl. „gap”, „results”, „contrast”)");
    this.limit = 60;
  }
  getItems(): Phrase[] {
    return this.items;
  }
  getItemText(p: Phrase): string {
    return phraseText(p);
  }
  renderSuggestion(m: FuzzyMatch<Phrase>, el: HTMLElement): void {
    const p = m.item;
    el.createDiv({ text: p.phrase });
    const tags = [p.type, `${p.words} szó`, ...(p.passive ? ["szenvedő"] : []), ...p.warn];
    el.createEl("small", { text: `${p.function} › ${p.move} · ${tags.join(" · ")}`, cls: "pp-hist-muted" });
  }
  onChooseItem(p: Phrase): void {
    this.editor.replaceSelection(p.phrase);
  }
}

export async function openPhrasebank(app: App, editor: Editor): Promise<void> {
  let items: Phrase[] = [];
  try {
    items = JSON.parse(await app.vault.adapter.read(PHRASEBANK_PATH)).items ?? [];
  } catch {
    // hiányzó vagy sérült fájl: nevesített ok, nem üres lista
  }
  if (!items.length) {
    new Notice(`Nincs helyi Phrasebank (${PHRASEBANK_PATH}). Építés: vault-tools/phrasebank/phrasebank.py build`, 10000);
    return;
  }
  new PhraseModal(app, items, editor).open();
}
