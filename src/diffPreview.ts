import { Prec, StateEffect, StateField } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, keymap, WidgetType } from "@codemirror/view";
import { Notice } from "obsidian";
import { diffTokens, tokenize } from "./paragraphHistory";

/**
 * Csere-előnézet a szövegben: a választott változat szószintű diffje a helyén
 * (törölt szavak áthúzva, új szavak zölden), a mondat végén lapozó / elfogadó sáv.
 * A dokumentum csak elfogadáskor változik.
 */

export interface Variant {
  label: string;
  from: number;
  to: number;
  orig: string; // a felváltandó szöveg (őr: ha közben változott, nincs csere)
  text: string;
}

interface Preview {
  variants: Variant[];
  idx: number;
}

const setPreview = StateEffect.define<Preview | null>();

const previewField = StateField.define<Preview | null>({
  create: () => null,
  update(p, tr) {
    for (const e of tr.effects) if (e.is(setPreview)) return e.value;
    return tr.docChanged ? null : p; // szerkesztés közben az előnézet elavulna
  },
  provide: (f) => EditorView.decorations.from(f, (p) => (p ? buildDecorations(p) : Decoration.none)),
});

class InsWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  eq(o: InsWidget): boolean {
    return o.text === this.text;
  }
  toDOM(): HTMLElement {
    const s = document.createElement("span");
    s.className = "pp-ins";
    s.textContent = this.text;
    return s;
  }
}

class BarWidget extends WidgetType {
  constructor(readonly p: Preview) {
    super();
  }
  eq(o: BarWidget): boolean {
    return o.p === this.p;
  }
  toDOM(view: EditorView): HTMLElement {
    const { variants, idx } = this.p;
    const bar = document.createElement("span");
    bar.className = "pp-prev-bar";
    const btn = (label: string, title: string, fn: () => void) => {
      const b = bar.createEl("button", { text: label, attr: { title } });
      b.onmousedown = (e) => e.preventDefault(); // a kurzor ne ugorjon a sávra
      b.onclick = (e) => {
        e.preventDefault();
        fn();
      };
    };
    if (variants.length > 1) {
      btn("‹", "Előző változat (←)", () => step(view, -1));
      bar.createSpan({ text: `${idx + 1}/${variants.length}`, cls: "pp-prev-count" });
      btn("›", "Következő változat (→)", () => step(view, 1));
    }
    if (variants[idx].label) bar.createSpan({ text: variants[idx].label, cls: "pp-prev-label" });
    btn("✓ Elfogad", "Elfogad (Enter)", () => accept(view));
    btn("✗ Elvet", "Elvet (Esc)", () => show(view, null));
    return bar;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

/** A diff dekorációi: törölt tartomány áthúzva, beszúrt szöveg widgetként, a végén a sáv. */
export function buildDecorations(p: Preview): DecorationSet {
  const v = p.variants[p.idx];
  const a = tokenize(v.orig);
  const b = tokenize(v.text);
  const ops = diffTokens(a, b) ?? [{ type: "replace" as const, aFrom: 0, aTo: a.length, bFrom: 0, bTo: b.length }];
  const ranges = [];
  for (const op of ops) {
    if (op.type !== "replace") continue;
    // a törölt tokenek tartománya a dokumentumban; beszúrásnál a következő token elé kerül
    const delFrom = op.aFrom < a.length ? a[op.aFrom].start : v.orig.length;
    const delTo = op.aTo > op.aFrom ? a[op.aTo - 1].end : delFrom;
    if (delTo > delFrom) ranges.push(Decoration.mark({ class: "pp-del" }).range(v.from + delFrom, v.from + delTo));
    if (op.bTo > op.bFrom) {
      const ins = v.text.slice(b[op.bFrom].start, b[op.bTo - 1].end);
      ranges.push(Decoration.widget({ widget: new InsWidget(ins), side: 1 }).range(v.from + delTo));
    }
  }
  ranges.push(Decoration.widget({ widget: new BarWidget(p), side: 2 }).range(v.to));
  return Decoration.set(ranges, true);
}

function show(view: EditorView, p: Preview | null): void {
  view.dispatch({ effects: setPreview.of(p) });
}

/** Lapozás a változatok között (körbe); false, ha nincs nyitott előnézet. */
function step(view: EditorView, d: number): boolean {
  const p = view.state.field(previewField, false);
  if (!p) return false;
  const n = p.variants.length;
  if (n > 1) show(view, { variants: p.variants, idx: (p.idx + d + n) % n });
  return true; // nyitott előnézetnél a nyíl nem mozgatja a kurzort
}

function accept(view: EditorView): boolean {
  const p = view.state.field(previewField, false);
  if (!p) return false;
  const v = p.variants[p.idx];
  if (view.state.doc.sliceString(v.from, v.to) !== v.orig) {
    new Notice("A szöveg közben változott — kérj új javaslatot.");
    show(view, null);
    return true;
  }
  const ph = v.text.indexOf("[agent]"); // helyőrző: kijelöljük, hogy a szerző rögtön átírja
  view.dispatch({
    changes: { from: v.from, to: v.to, insert: v.text },
    selection: ph >= 0 ? { anchor: v.from + ph, head: v.from + ph + 7 } : undefined,
  });
  view.focus();
  return true;
}

/** Előnézet megnyitása a megadott változatokkal (idx: a kiválasztott). */
export function openPreview(view: EditorView, variants: Variant[], idx: number): void {
  if (variants.length) show(view, { variants, idx });
}

export function diffPreviewExtension() {
  return [
    previewField,
    Prec.highest(
      keymap.of([
        // nyitott előnézetnél: ←/→ lapoz, Enter elfogad, Esc elvet; különben a billentyű továbbmegy
        { key: "ArrowLeft", run: (v) => step(v, -1) },
        { key: "ArrowRight", run: (v) => step(v, 1) },
        { key: "Enter", run: (v) => accept(v) },
        { key: "Mod-Enter", run: (v) => accept(v) },
        { key: "Escape", run: (v) => (v.state.field(previewField, false) ? (show(v, null), true) : false) },
      ]),
    ),
  ];
}
