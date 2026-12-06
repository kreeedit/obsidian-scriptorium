import { App, TFile } from "obsidian";
import { buildModel } from "./organizerView";

/**
 * Bekezdésenkénti történet — tárolás, bekezdés-azonosítás, szószintű diff.
 *
 * Elvek (a specifikáció szerint):
 *  - a történet a jegyzeten KÍVÜL él (plugin-adatmappa, jegyzetenként 1 fájl);
 *  - a jegyzetbe semmilyen azonosító nem kerül: a bekezdés-azonosság tartalmi
 *    hasonlóság + pozíció alapján követett;
 *  - automatikus törlés nincs (se darabszám, se idő alapján);
 *  - a visszacserélés is új változat;
 *  - szétválás: mindkét fél örökli az előzményt; összevonás: az új bekezdés
 *    mindkettőét; külső módosítás: új változatként kerül be;
 *  - törölt bekezdés története megmarad, visszahozható.
 */

// ── Unicode-biztos tokenizálás ──────────────────────────────────────────────

export interface Token {
  text: string;
  start: number; // offszet a bekezdésen belül
  end: number;
  isWord: boolean;
}

const TOKEN_RE =
  /[\p{L}\p{M}\p{N}]+(?:[-'’][\p{L}\p{M}\p{N}]+)*|[^\s\p{L}\p{M}\p{N}]/gu;

export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const t = m[0];
    out.push({
      text: t,
      start: m.index ?? 0,
      end: (m.index ?? 0) + t.length,
      isWord: /[\p{L}\p{M}\p{N}]/u.test(t[0]),
    });
  }
  return out;
}

// ── Szószintű diff (LCS) ───────────────────────────────────────────────────

export interface DiffOp {
  type: "equal" | "replace";
  aFrom: number;
  aTo: number; // token-indexek az A (régi) oldalt
  bFrom: number;
  bTo: number; // token-indexek a B (új/jelenlegi) oldalt
}

/** Klasszikus LCS DP token-szövegeken; nagy inputra null (túl költséges). */
export function diffTokens(a: Token[], b: Token[]): DiffOp[] | null {
  const n = a.length;
  const m = b.length;
  if (n * m > 400000) return null;

  // LCS-hossz tábla
  const dp: Int32Array[] = [];
  for (let i = 0; i <= n; i++) dp.push(new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        a[i].text === b[j].text
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  let ai = 0;
  let bj = 0; // az aktuális nem-egyező szakasz kezdete
  const flushReplace = () => {
    if (ai < i || bj < j)
      ops.push({ type: "replace", aFrom: ai, aTo: i, bFrom: bj, bTo: j });
  };
  while (i < n && j < m) {
    if (a[i].text === b[j].text) {
      flushReplace();
      const si = i;
      const sj = j;
      while (i < n && j < m && a[i].text === b[j].text && dp[i][j] === dp[i + 1][j + 1] + 1) {
        i++;
        j++;
      }
      ops.push({ type: "equal", aFrom: si, aTo: i, bFrom: sj, bTo: j });
      ai = i;
      bj = j;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  i = n;
  j = m;
  flushReplace();
  return ops;
}

/** Szóhalmaz-alapú hasonlóság (Dice), 0..1. */
export function similarity(a: string, b: string): number {
  const ta = tokenize(a).filter((t) => t.isWord).map((t) => t.text.toLowerCase());
  const tb = tokenize(b).filter((t) => t.isWord).map((t) => t.text.toLowerCase());
  if (ta.length === 0 && tb.length === 0) return 1;
  if (ta.length === 0 || tb.length === 0) return 0;
  const ca = new Map<string, number>();
  ta.forEach((w) => ca.set(w, (ca.get(w) ?? 0) + 1));
  let common = 0;
  tb.forEach((w) => {
    const c = ca.get(w) ?? 0;
    if (c > 0) {
      common++;
      ca.set(w, c - 1);
    }
  });
  return (2 * common) / (ta.length + tb.length);
}

// ── Történet-típusok és tároló ─────────────────────────────────────────────

export interface Version {
  t: number; // időbélyeg (ms)
  text: string;
}

export interface ParaHistory {
  pid: string;
  versions: Version[];
  lastIndex: number; // utolsó ismert bekezdés-sorszám a jegyzetben
  deleted?: number; // törlés időbélyege, ha már nincs a jegyzetben
}

export interface NoteHistory {
  path: string;
  paragraphs: ParaHistory[];
}

function hashPath(path: string): string {
  let h = 5381;
  for (let i = 0; i < path.length; i++) h = ((h << 5) + h + path.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

let pidCounter = 0;
function newPid(): string {
  return `${Date.now().toString(36)}-${(pidCounter++).toString(36)}`;
}

export class HistoryStore {
  private app: App;
  private dir: string;
  private cache = new Map<string, NoteHistory>();
  private saveTimers = new Map<string, number>();

  constructor(app: App, pluginDir: string) {
    this.app = app;
    this.dir = `${pluginDir}/history`;
  }

  private fileFor(path: string): string {
    return `${this.dir}/${hashPath(path)}.json`;
  }

  async hasHistory(path: string): Promise<boolean> {
    if (this.cache.has(path)) return true;
    return this.app.vault.adapter.exists(this.fileFor(path));
  }

  async load(path: string): Promise<NoteHistory> {
    const hit = this.cache.get(path);
    if (hit) return hit;
    const fp = this.fileFor(path);
    let data: NoteHistory = { path, paragraphs: [] };
    try {
      if (await this.app.vault.adapter.exists(fp)) {
        data = JSON.parse(await this.app.vault.adapter.read(fp)) as NoteHistory;
        data.path = path;
      }
    } catch (e) {
      console.error("[pandoc-publish] történet-betöltési hiba:", e);
    }
    this.cache.set(path, data);
    return data;
  }

  scheduleSave(path: string): void {
    const prev = this.saveTimers.get(path);
    if (prev !== undefined) window.clearTimeout(prev);
    this.saveTimers.set(
      path,
      window.setTimeout(() => {
        this.saveTimers.delete(path);
        void this.saveNow(path);
      }, 1500),
    );
  }

  async saveNow(path: string): Promise<void> {
    const data = this.cache.get(path);
    if (!data) return;
    try {
      if (!(await this.app.vault.adapter.exists(this.dir))) {
        await this.app.vault.adapter.mkdir(this.dir);
      }
      await this.app.vault.adapter.write(
        this.fileFor(path),
        JSON.stringify(data),
      );
    } catch (e) {
      console.error("[pandoc-publish] történet-mentési hiba:", e);
    }
  }

  /** Jegyzet átnevezése/áthelyezése: a történetfájl követi. */
  async handleRename(oldPath: string, newPath: string): Promise<void> {
    const data = this.cache.get(oldPath);
    if (data) {
      this.cache.delete(oldPath);
      data.path = newPath;
      this.cache.set(newPath, data);
    }
    const oldFp = this.fileFor(oldPath);
    const newFp = this.fileFor(newPath);
    try {
      if (await this.app.vault.adapter.exists(oldFp)) {
        if (!data) {
          const loaded = JSON.parse(
            await this.app.vault.adapter.read(oldFp),
          ) as NoteHistory;
          loaded.path = newPath;
          this.cache.set(newPath, loaded);
        }
        await this.app.vault.adapter.remove(oldFp).catch((): void => { /* nem kritikus */ });
      }
      await this.saveNow(newPath);
    } catch (e) {
      console.error("[pandoc-publish] történet-átnevezési hiba:", e);
    }
  }
}

// ── Bekezdés-követés (snapshot + azonosítás) ───────────────────────────────

const SIM_THRESHOLD = 0.5;

export interface CurrentParagraph {
  text: string;
  index: number; // hányadik bekezdés a jegyzetben
  start: number; // offszet a jegyzetben
  end: number;
}

/** A jegyzet jelenlegi bekezdései (csak `paragraph` típusú szekciók). */
export function extractParagraphs(
  app: App,
  file: TFile,
  raw: string,
): CurrentParagraph[] | null {
  const model = buildModel(app, file);
  if (!model || model.units.length === 0) return null;

  // Elavult cache elleni őr (mint a reorderText-ben): a blokkok közti
  // réseknek csak whitespace-t szabad tartalmazniuk.
  const isWs = (s: string) => /^\s*$/.test(s);
  for (const u of model.units) {
    if (u.end > raw.length || u.start >= u.end) return null;
    if (u.headingLevel !== null && raw[u.start] !== "#") return null;
  }
  if (!isWs(raw.slice(model.fmEnd, model.units[0].start))) return null;
  for (let i = 1; i < model.units.length; i++) {
    if (!isWs(raw.slice(model.units[i - 1].end, model.units[i].start)))
      return null;
  }
  if (!isWs(raw.slice(model.units[model.units.length - 1].end))) return null;

  const paras: CurrentParagraph[] = [];
  let idx = 0;
  for (const u of model.units) {
    if (u.type !== "paragraph") continue;
    paras.push({
      text: raw.slice(u.start, u.end),
      index: idx++,
      start: u.start,
      end: u.end,
    });
  }
  return paras;
}

function lastText(p: ParaHistory): string {
  return p.versions[p.versions.length - 1]?.text ?? "";
}

/**
 * A jelenlegi bekezdések hozzárendelése a tárolt történetekhez, új változatok
 * felvétele. Kezeli: pontos egyezés, hasonlóság+pozíció, szétválás (mindkét
 * fél örököl), összevonás (mindkettő történetének egyesítése), törlés,
 * feltámasztás (törölt történet folytatása).
 * @returns a módosult-e a történet
 */
export function snapshotParagraphs(
  history: NoteHistory,
  current: CurrentParagraph[],
  now: number,
): boolean {
  let changed = false;
  const live = history.paragraphs.filter((p) => !p.deleted);
  const matchedPrev = new Set<ParaHistory>();
  const matchedCur = new Set<number>();
  const assignment = new Map<number, ParaHistory>();

  const assign = (curIndex: number, p: ParaHistory) => {
    assignment.set(curIndex, p);
    matchedPrev.add(p);
    matchedCur.add(curIndex);
  };
  const unmatchedPrevList = () => live.filter((p) => !matchedPrev.has(p));
  const unmatchedCurList = () => current.filter((c) => !matchedCur.has(c.index));

  // 1) pontos szövegegyezés (pozíció-közelség szerint)
  for (const cur of current) {
    let best: ParaHistory | null = null;
    let bestDist = Infinity;
    for (const p of live) {
      if (matchedPrev.has(p)) continue;
      if (lastText(p) === cur.text) {
        const d = Math.abs(p.lastIndex - cur.index);
        if (d < bestDist) {
          best = p;
          bestDist = d;
        }
      }
    }
    if (best) assign(cur.index, best);
  }

  // 2) SZÉTVÁLÁS — a hasonlóság-párosítás ELŐTT, különben az egyik fél
  //    "elvinné" a történetet: egy régi ≈ két szomszédos új összefűzve.
  for (const p of unmatchedPrevList()) {
    const curs = unmatchedCurList();
    for (let k = 0; k + 1 < curs.length; k++) {
      const c1 = curs[k];
      const c2 = curs[k + 1];
      if (c2.index !== c1.index + 1) continue;
      const joined = `${c1.text} ${c2.text}`;
      const sJoined = similarity(lastText(p), joined);
      if (
        sJoined >= 0.7 &&
        sJoined >
          Math.max(similarity(lastText(p), c1.text), similarity(lastText(p), c2.text)) +
            0.1
      ) {
        // mindkét fél örökli az előzményt
        const clone: ParaHistory = {
          pid: newPid(),
          versions: p.versions.map((v) => ({ ...v })),
          lastIndex: c2.index,
        };
        history.paragraphs.push(clone);
        assign(c1.index, p);
        assign(c2.index, clone);
        changed = true;
        break;
      }
    }
  }

  // 3) ÖSSZEVONÁS — két szomszédos régi ≈ egy új; az új mindkettő történetét örökli.
  for (const c of unmatchedCurList()) {
    const prevs = unmatchedPrevList().sort((a, b) => a.lastIndex - b.lastIndex);
    for (let k = 0; k + 1 < prevs.length; k++) {
      const p1 = prevs[k];
      const p2 = prevs[k + 1];
      if (Math.abs(p2.lastIndex - p1.lastIndex) > 2) continue;
      const joined = `${lastText(p1)} ${lastText(p2)}`;
      const sJoined = similarity(joined, c.text);
      if (
        sJoined >= 0.7 &&
        sJoined >
          Math.max(similarity(lastText(p1), c.text), similarity(lastText(p2), c.text)) +
            0.1
      ) {
        p1.versions = [...p1.versions, ...p2.versions].sort((x, y) => x.t - y.t);
        assign(c.index, p1);
        p2.deleted = now;
        matchedPrev.add(p2);
        changed = true;
        break;
      }
    }
  }

  // 4) hasonlóság + pozíció
  for (const cur of current) {
    if (matchedCur.has(cur.index)) continue;
    let best: ParaHistory | null = null;
    let bestScore = 0;
    for (const p of live) {
      if (matchedPrev.has(p)) continue;
      const s =
        similarity(lastText(p), cur.text) -
        Math.min(0.2, Math.abs(p.lastIndex - cur.index) * 0.01);
      if (s > bestScore) {
        best = p;
        bestScore = s;
      }
    }
    if (best && bestScore >= SIM_THRESHOLD) assign(cur.index, best);
  }

  // 5) feltámasztás: töröltek közt hasonló?
  for (const c of unmatchedCurList()) {
    let best: ParaHistory | null = null;
    let bestScore = 0;
    for (const p of history.paragraphs) {
      if (!p.deleted) continue;
      const s = similarity(lastText(p), c.text);
      if (s > bestScore) {
        best = p;
        bestScore = s;
      }
    }
    if (best && bestScore >= 0.7) {
      delete best.deleted;
      assign(c.index, best);
      changed = true;
    }
  }

  // 6) maradék új bekezdések → új történet
  for (const c of unmatchedCurList()) {
    history.paragraphs.push({
      pid: newPid(),
      versions: [{ t: now, text: c.text }],
      lastIndex: c.index,
    });
    matchedCur.add(c.index);
    changed = true;
  }

  // 7) maradék régiek → törölt
  for (const p of unmatchedPrevList()) {
    p.deleted = now;
    changed = true;
  }

  // 8) a párosítottakhoz új változat, ha tényleg változott
  for (const [curIndex, p] of assignment) {
    const cur = current.find((c) => c.index === curIndex);
    if (!cur) continue;
    if (p.lastIndex !== cur.index) {
      p.lastIndex = cur.index;
      changed = true;
    }
    if (lastText(p) !== cur.text) {
      p.versions.push({ t: now, text: cur.text });
      changed = true;
    }
  }

  return changed;
}

// ── Csere-helyek a jelenlegi szövegben (az utolsó N változathoz képest) ────

export interface ChangeSite {
  from: number; // offszet a bekezdésen belül (jelenlegi szöveg)
  to: number;
  alternatives: { t: number; text: string }[]; // korábbi szövegek ezen a helyen
}

/**
 * A jelenlegi szöveg és az utolsó N KORÁBBI változat szódiffjeiből előállítja
 * a megjelölendő helyeket. Az egymást átfedő helyek összeolvadnak.
 * A túlságosan eltérő változatok (egyezési arány < 0.3) kimaradnak — azokat
 * a klasszikus diff/teljes-visszaállítás nézet fedi le.
 */
export function computeChangeSites(
  currentText: string,
  priorVersions: Version[],
  depth: number,
): ChangeSite[] {
  const bTok = tokenize(currentText);
  const sites: ChangeSite[] = [];

  const prior = priorVersions.slice(-depth);
  for (const v of prior) {
    if (v.text === currentText) continue;
    const aTok = tokenize(v.text);
    const ops = diffTokens(aTok, bTok);
    if (!ops) continue;
    const equal = ops
      .filter((o) => o.type === "equal")
      .reduce((s, o) => s + (o.bTo - o.bFrom), 0);
    if (bTok.length > 0 && equal / bTok.length < 0.3) continue; // túl eltérő

    for (const o of ops) {
      if (o.type !== "replace") continue;
      const from =
        o.bFrom < bTok.length
          ? bTok[o.bFrom].start
          : currentText.length;
      const to = o.bTo > o.bFrom ? bTok[o.bTo - 1].end : from;
      const oldFrom = o.aFrom < aTok.length ? aTok[o.aFrom].start : v.text.length;
      const oldTo = o.aTo > o.aFrom ? aTok[o.aTo - 1].end : oldFrom;
      sites.push({
        from,
        to,
        alternatives: [{ t: v.t, text: v.text.slice(oldFrom, oldTo) }],
      });
    }
  }

  // átfedő helyek összeolvasztása
  sites.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: ChangeSite[] = [];
  for (const s of sites) {
    const last = merged[merged.length - 1];
    if (last && s.from <= last.to) {
      last.to = Math.max(last.to, s.to);
      last.alternatives.push(...s.alternatives);
    } else {
      merged.push({ ...s, alternatives: [...s.alternatives] });
    }
  }
  // alternatívák: időrend + duplikátum-szűrés
  for (const s of merged) {
    s.alternatives.sort((a, b) => a.t - b.t);
    const seen = new Set<string>();
    s.alternatives = s.alternatives.filter((a) => {
      if (seen.has(a.text)) return false;
      seen.add(a.text);
      return true;
    });
  }
  return merged;
}
