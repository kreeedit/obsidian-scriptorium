import { StateEffect, StateField, Text } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView } from "@codemirror/view";
import { Menu, Notice } from "obsidian";
import type { CheckResult, Finding } from "./styleCheck";
import { diffPreviewExtension, openPreview, Variant } from "./diffPreview";

/**
 * Élő stílus-aláhúzás: a Tier1 ellenőrző szóhoz köthető találatait pontozott
 * vonallal húzza alá a szerkesztőben; kattintásra menü a csere-javaslatokkal
 * (a motor `replace` listája), elfogadáskor a szó kicserélődik.
 */

export interface Mark {
  from: number;
  to: number;
  kind: "hard" | "warn" | "info" | "flow" | "phrase";
  msg: string;
  /** csere-javaslatok; a felváltott tartomány (pl. passzívnál az egész mondat) eltérhet az aláhúzástól */
  replace: Replacement[];
}

export interface Replacement {
  text: string; // "" = törlés
  from: number;
  to: number;
  orig: string; // a felváltandó szöveg a jelöléskor
  label?: string; // pl. „S5 összevonás (;)”
}

// csak a szóhoz/kifejezéshez köthető szabályok (a bekezdés-szintűek a metrika-sávban maradnak)
const MARK_RULES = new Set([
  "hard-ban", "uk-spelling", "soft-ban", "hedge", "passive?",
  "light-verb", "bare-demonstrative", "italics", "flow", "phrasebank",
]);
const RANK = { hard: 0, warn: 1, info: 2, flow: 3, phrase: 4 };

/** Marks for [from,to] are replaced by `marks` (positions in the new document). */
export const setMarks = StateEffect.define<{ from: number; to: number; marks: Mark[] }>();
export const clearMarks = StateEffect.define<null>();

export const marksField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(clearMarks)) deco = Decoration.none;
      if (e.is(setMarks)) {
        const { from, to, marks } = e.value;
        deco = deco.update({
          filter: (f, t) => t <= from || f >= to,
          add: marks.map((m) =>
            Decoration.mark({ class: `pp-sm pp-sm-${m.kind}`, attributes: { title: m.msg }, mark: m })
              .range(m.from, m.to),
          ),
          sort: true,
        });
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** A motor szó-szintű találatai → aláhúzások a bekezdés szövegében (offset: a bekezdés kezdete). */
export function marksFor(text: string, offset: number, r: CheckResult): Mark[] {
  const byRange = new Map<string, Mark>();
  const used = new Set<string>();
  const placed = new Map<string, number>(); // egy mondat azonos kivonatú találatai (pl. flow-variánsok) egy helyre
  const take = (f: Finding, kind: Mark["kind"]) => {
    if (!MARK_RULES.has(f.rule) || !f.excerpt) return;
    const ex = f.rule === "bare-demonstrative" ? f.excerpt.split(/\s/)[0] : f.excerpt;
    // shortcut: azonos kivonat többször → a még nem jelölt első előfordulás; a mondatszámot nem követi
    const pk = `${f.rule}:${f.sentence}:${ex}`;
    let i = placed.get(pk) ?? text.indexOf(ex);
    if (!placed.has(pk)) {
      while (i >= 0 && used.has(`${f.rule}:${i}`)) i = text.indexOf(ex, i + 1);
      if (i < 0) return; // pl. citáció-maszkot tartalmazó kivonat
      used.add(`${f.rule}:${i}`);
      placed.set(pk, i);
    }
    if (f.rule === "flow") kind = "flow";
    if (f.rule === "phrasebank") kind = "phrase"; // Phrasebank-ajánlat: magenta, a többi jelzéstől megkülönböztetve
    // a felváltandó rész: a target azon előfordulása, amely az aláhúzott szót tartalmazza
    const target = f.target ?? ex;
    let ti = text.indexOf(target);
    while (ti >= 0 && !(ti <= i && i + ex.length <= ti + target.length)) ti = text.indexOf(target, ti + 1);
    const replace: Replacement[] =
      ti < 0 ? [] : (f.replace ?? []).map((t, k) => ({
            text: t, from: offset + ti, to: offset + ti + target.length, orig: target, label: f.labels?.[k],
          }));
    const key = `${i}:${ex.length}`;
    const old = byRange.get(key);
    if (old) {
      if (!old.msg.split("\n").includes(f.msg)) old.msg += `\n${f.msg}`;
      old.replace.push(...replace.filter((r) => !old.replace.some((o) => o.text === r.text)));
      if (RANK[kind] < RANK[old.kind]) old.kind = kind;
    } else {
      byRange.set(key, { from: offset + i, to: offset + i + ex.length, kind, msg: f.msg, replace });
    }
  };
  r.hard_fails.forEach((f) => take(f, "hard"));
  r.warnings.forEach((f) => take(f, "warn"));
  (r.info ?? []).forEach((f) => take(f, "info"));
  return [...byRange.values()];
}

/** A dokumentum bekezdései a motor --split módjával azonos határolással (címsor kihagyva). */
export function blocks(raw: string): { start: number; text: string }[] {
  const out: { start: number; text: string }[] = [];
  const push = (start: number, text: string) => {
    if (text.trim() && !text.trimStart().startsWith("#")) out.push({ start, text });
  };
  let last = 0;
  for (const m of raw.matchAll(/\n\s*\n/g)) {
    push(last, raw.slice(last, m.index));
    last = (m.index ?? 0) + m[0].length;
  }
  push(last, raw.slice(last));
  return out;
}

/** Nem prózai blokk (frontmatter, kódblokk): nem kap aláhúzást. */
export const skipBlock = (text: string) => /^\s*(---|```|~~~)/.test(text);

function atSentenceStart(doc: Text, pos: number): boolean {
  const before = doc.sliceString(doc.lineAt(pos).from, pos);
  return /^\s*$/.test(before) || /[.!?]["”’)]?\s+$/.test(before);
}

/** Csere: a nagy kezdőbetű megmarad; törlésnél egy szomszédos szóköz is megy, és a mondat új első szava nagybetűs lesz. */
export function replacementChanges(doc: Text, from: number, to: number, rep: string) {
  const orig = doc.sliceString(from, to);
  const cap = /^[A-Z]/.test(orig);
  if (rep !== "") {
    return [{ from, to, insert: cap ? rep[0].toUpperCase() + rep.slice(1) : rep }];
  }
  let f = from, t = to;
  if (doc.sliceString(t, t + 1) === " ") t++;
  else if (doc.sliceString(f - 1, f) === " ") f--;
  const changes = [{ from: f, to: t, insert: "" }];
  const next = doc.sliceString(t, t + 1);
  if (cap && /[a-z]/.test(next) && atSentenceStart(doc, from)) {
    changes.push({ from: t, to: t + 1, insert: next.toUpperCase() });
  }
  return changes;
}

type Suggester = (req: object) => Promise<{ variants?: { label: string; text: string }[]; error?: string }>;
let suggester: Suggester | null = null;
/** A plugin adja meg (a Python-szkript hívása); nélküle nincs LLM-menüpont. */
export function setSuggester(fn: Suggester): void {
  suggester = fn;
}

const SENT_RE = /(?<=[.!?])[)"”’]*\s+(?=["“(\[A-Z0-9])/g;

/** A pozíciót tartalmazó mondat és szomszédai (a motor mondathatár-szabályával). */
export function sentenceAt(raw: string, pos: number) {
  const b = blocks(raw).find((x) => pos >= x.start && pos <= x.start + x.text.length);
  if (!b) return null;
  const spans: [number, number][] = [];
  let last = 0;
  for (const m of b.text.matchAll(SENT_RE)) {
    const end = (m.index ?? 0) + (m[0].match(/^[)"”’]*/)?.[0].length ?? 0);
    spans.push([last, end]);
    last = (m.index ?? 0) + m[0].length;
  }
  spans.push([last, b.text.trimEnd().length]);
  const k = spans.findIndex(([f, t]) => pos - b.start >= f && pos - b.start <= t);
  if (k < 0) return null;
  const at = (j: number) => (spans[j] ? b.text.slice(spans[j][0], spans[j][1]) : "");
  // a bekezdés mondathosszai (szó) + a célmondat helye: a javaslatkérő bekezdésszintű ritmusához
  const lengths = spans.map(([f, t]) => b.text.slice(f, t).split(/\s+/).filter(Boolean).length);
  return { from: b.start + spans[k][0], to: b.start + spans[k][1], text: at(k), prev: at(k - 1), next: at(k + 1), lengths, index: k };
}

async function llmMenu(view: EditorView, pos: number, hits: { m: Mark }[], at: { x: number; y: number }): Promise<void> {
  if (!suggester) return;
  const s = sentenceAt(view.state.doc.toString(), pos);
  if (!s) return;
  const reasons = [...new Set(hits.flatMap((h) => h.m.msg.split("\n")))];
  const seq = reasons.join(" ").match(/bekezdés: (S[0-9S-]+)/)?.[1] ?? "";
  const wait = new Notice("Javaslatok kérése…", 0);
  const res = await suggester({ sentence: s.text, prev: s.prev, next: s.next, reasons, seq, lengths: s.lengths, index: s.index });
  wait.hide();
  if (res.error || !res.variants?.length) {
    new Notice(res.error ? `LLM-javaslat: ${res.error}` : "Az LLM nem adott használható változatot.");
    return;
  }
  const menu = new Menu();
  const all: Variant[] = res.variants.map((v) => ({ label: `✨ ${v.label}`.trim(), from: s.from, to: s.to, orig: s.text, text: v.text }));
  all.forEach((v, k) => {
    menu.addItem((i) => i.setTitle(`${v.label}: ${short(v.text)}`).setIcon("sparkles").onClick(() => openPreview(view, all, k)));
  });
  menu.addSeparator();
  for (const line of reasons) menu.addItem((i) => i.setTitle(line).setDisabled(true));
  menu.showAtPosition(at);
}

const short = (t: string) => (t.length > 110 ? `${t.slice(0, 107)}…` : t);

/** Szabályalapú csere → teljes mondatos változat (a diff a mondat környezetében látszik). */
function ruleVariant(view: EditorView, pos: number, r: Replacement, shift: number): Variant | null {
  const doc = view.state.doc;
  const rf = r.from + shift, rt = r.to + shift;
  if (doc.sliceString(rf, rt) !== r.orig) return null; // a szöveg a jelölés óta változott
  const changes = replacementChanges(doc, rf, rt, r.text);
  const sent = sentenceAt(doc.toString(), pos);
  const from = Math.min(sent?.from ?? rf, ...changes.map((c) => c.from));
  const to = Math.max(sent?.to ?? rt, ...changes.map((c) => c.to));
  let text = doc.sliceString(from, to);
  for (const c of [...changes].sort((x, y) => y.from - x.from)) {
    text = text.slice(0, c.from - from) + c.insert + text.slice(c.to - from);
  }
  const label = r.text === "" ? "Törlés" : r.label ?? `→ ${r.text}`;
  return { label, from, to, orig: doc.sliceString(from, to), text };
}

function addMarkItems(
  menu: Menu, view: EditorView, pos: number, from: number, to: number, m: Mark, all: Variant[],
): void {
  const shift = from - m.from; // a dokumentum a jelölés óta eltolódhatott (a mark map-elődik, a spec nem)
  for (const r of m.replace) {
    const v = ruleVariant(view, pos, r, shift);
    if (!v) continue;
    const k = all.push(v) - 1;
    const title = r.text === "" ? "Törlés" : r.label ? `${r.label}: ${short(r.text)}` : `→ ${short(r.text)}`;
    menu.addItem((i) =>
      i.setTitle(title).setIcon(r.text === "" ? "eraser" : "replace").onClick(() => openPreview(view, all, k)),
    );
  }
  if (m.replace.length) menu.addSeparator();
  for (const line of m.msg.split("\n")) {
    menu.addItem((i) => i.setTitle(line).setDisabled(true));
  }
  menu.addItem((i) =>
    i.setTitle("Elvetés").setIcon("x").onClick(() => {
      view.dispatch({ effects: setMarks.of({ from, to, marks: [] }) });
    }),
  );
}

const clickMenu = EditorView.domEventHandlers({
  click(e, view) {
    if (!(e.target as HTMLElement).closest?.(".pp-sm")) return false;
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
    if (pos == null) return false;
    const hits: { from: number; to: number; m: Mark }[] = [];
    view.state.field(marksField).between(pos, pos, (from, to, v) => {
      hits.push({ from, to, m: v.spec.mark as Mark });
    });
    if (!hits.length) return false;
    const at = { x: e.clientX, y: e.clientY };
    if (suggester && hits.every((h) => !h.m.replace.length)) {
      void llmMenu(view, pos, hits, at); // nincs szabályalapú csere: rögtön az LLM-javaslatok
      return false;
    }
    const menu = new Menu();
    const all: Variant[] = []; // a menü összes változata: az előnézetben lapozható
    hits.forEach(({ from, to, m }, h) => {
      if (h) menu.addSeparator();
      addMarkItems(menu, view, pos, from, to, m, all);
    });
    if (suggester) {
      menu.addSeparator();
      menu.addItem((i) =>
        i.setTitle("✨ További javaslatok (LLM)").setIcon("sparkles").onClick(() => void llmMenu(view, pos, hits, at)),
      );
    }
    menu.showAtMouseEvent(e);
    return false; // a kurzor elhelyezése megmarad
  },
});

export function styleMarksExtension() {
  return [marksField, clickMenu, diffPreviewExtension()];
}
