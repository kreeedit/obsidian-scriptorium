import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView } from "@codemirror/view";

/**
 * Író-fókusz mód („zen"): a szerkesztőben minden elhalványul, kivéve az
 * aktuális hatókört. Hatókörök:
 *   - 'para'    — csak a kurzor bekezdése;
 *   - 'flow'    — a kurzor bekezdése + az ELŐZŐ bekezdés utolsó sora
 *                 (félig halványan), hogy az átvezetés/flow látható maradjon;
 *   - 'section' — a kurzor fejezete (címsortól a következő azonos/magasabb
 *                 szintű címsorig).
 *
 * Csak megjelenítés (CM6 sor-dekorációk) — a szöveghez nem nyúl.
 */

export type FocusMode = "off" | "para" | "flow" | "section";

export const setFocusMode = StateEffect.define<FocusMode>();

const focusModeField = StateField.define<FocusMode>({
  create: () => "off",
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setFocusMode)) value = e.value;
    return value;
  },
});

const dimLine = Decoration.line({ class: "pp-focus-dim" });
const ctxLine = Decoration.line({ class: "pp-focus-ctx" });

const HEADING_RE = /^#{1,6}\s/;
const BLANK_RE = /^\s*$/;

interface LineRange {
  from: number; // 1-alapú sorszám (befoglaló)
  to: number;
}

/** A kurzor bekezdésének sorhatárai (üres sorokig; címsor önálló egység). */
function paragraphRange(view: EditorView, cursorLine: number): LineRange {
  const doc = view.state.doc;
  const lineText = (n: number) => doc.line(n).text;
  if (BLANK_RE.test(lineText(cursorLine))) {
    return { from: cursorLine, to: cursorLine };
  }
  if (HEADING_RE.test(lineText(cursorLine))) {
    return { from: cursorLine, to: cursorLine };
  }
  let from = cursorLine;
  while (from > 1 && !BLANK_RE.test(lineText(from - 1)) && !HEADING_RE.test(lineText(from - 1)))
    from--;
  let to = cursorLine;
  while (to < doc.lines && !BLANK_RE.test(lineText(to + 1)) && !HEADING_RE.test(lineText(to + 1)))
    to++;
  return { from, to };
}

/** Az előző nem üres blokk utolsó sora (átvezetés-kontextus), ha van. */
function prevBlockLastLine(view: EditorView, paraFrom: number): number | null {
  const doc = view.state.doc;
  let n = paraFrom - 1;
  while (n >= 1 && BLANK_RE.test(doc.line(n).text)) n--;
  if (n < 1) return null;
  if (HEADING_RE.test(doc.line(n).text)) return n; // a fejezetcím is jó kontextus
  return n;
}

/** A kurzor fejezetének sorhatárai (címsortól a köv. azonos/magasabb címig). */
function sectionRange(view: EditorView, cursorLine: number): LineRange {
  const doc = view.state.doc;
  let from = cursorLine;
  let level = 7;
  for (let n = cursorLine; n >= 1; n--) {
    const m = doc.line(n).text.match(/^(#{1,6})\s/);
    if (m) {
      from = n;
      level = m[1].length;
      break;
    }
    if (n === 1) from = 1;
  }
  let to = doc.lines;
  for (let n = (level === 7 ? cursorLine : from) + 1; n <= doc.lines; n++) {
    const m = doc.line(n).text.match(/^(#{1,6})\s/);
    if (m && m[1].length <= level) {
      to = n - 1;
      break;
    }
  }
  return { from, to };
}

function buildDecorations(view: EditorView): DecorationSet {
  const mode = view.state.field(focusModeField, false) ?? "off";
  if (mode === "off") return Decoration.none;

  const doc = view.state.doc;
  const cursorLine = doc.lineAt(view.state.selection.main.head).number;

  let visible: LineRange;
  let ctx: number | null = null;
  if (mode === "section") {
    visible = sectionRange(view, cursorLine);
  } else {
    visible = paragraphRange(view, cursorLine);
    if (mode === "flow") ctx = prevBlockLastLine(view, visible.from);
  }

  const builder: { from: number; deco: Decoration }[] = [];
  for (let n = 1; n <= doc.lines; n++) {
    if (n >= visible.from && n <= visible.to) continue;
    if (ctx !== null && n === ctx) {
      builder.push({ from: doc.line(n).from, deco: ctxLine });
      continue;
    }
    builder.push({ from: doc.line(n).from, deco: dimLine });
  }
  return Decoration.set(builder.map((b) => b.deco.range(b.from)));
}

const focusDecorations = EditorView.decorations.compute(
  ["doc", "selection", focusModeField],
  (state) => {
    // a compute státikus state-tel dolgozik — a view-t a buildhez egy
    // minimál-wrapperrel pótoljuk (csak state.doc/selection kell)
    const fakeView = { state } as unknown as EditorView;
    return buildDecorations(fakeView);
  },
);

/** Az Obsidian registerEditorExtension-nek átadandó kiterjesztés. */
export function focusModeExtension() {
  return [focusModeField, focusDecorations];
}

/** Mód állítása egy adott editor-view-n. */
export function applyFocusMode(cm: EditorView, mode: FocusMode): void {
  cm.dispatch({ effects: setFocusMode.of(mode) });
}

export const FOCUS_MODE_LABELS: Record<FocusMode, string> = {
  off: "kikapcsolva",
  para: "bekezdés",
  flow: "bekezdés + átvezetés",
  section: "fejezet",
};
