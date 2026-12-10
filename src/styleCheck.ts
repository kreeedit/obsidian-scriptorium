import { App, Editor, Modal, Notice, TFile } from "obsidian";
import { spawn } from "child_process";
import { getModelSafe } from "./organizerView";

/**
 * Stílus-ellenőrzés — egy külső, bekezdés-szintű Tier1 ellenőrző szkript
 * vékony UI-rétege. A kurzor alatti bekezdést (vagy a teljes jegyzetet)
 * ellenőrzi; az eredmény-modal „JSON másolása (LLM-hurok)" gombja a nyers
 * hibalistát teszi vágólapra a sebészi szerkesztési körhöz.
 */

export interface StyleCheckHost {
  pythonPath: string;
  scriptPath: string;
  /** Az LLM-javaslatok provider-beállítása (suggest_llm.py "llm" mezője). */
  llm?: LlmConfig;
}

/** LLM-provider beállítás — a suggest_llm.py providerei. A "default" a
 *  stílus-szkript saját, szerveroldali alapmotorját jelenti (a plugin ilyenkor
 *  nem küld provider-mezőt). */
export interface LlmConfig {
  provider: "default" | "deepinfra" | "openai" | "gemini" | "claude" | "local";
  model: string;
  apiKey: string;
  baseUrl: string;
}

export const LLM_PROVIDERS: LlmConfig["provider"][] = [
  "default", "deepinfra", "openai", "gemini", "claude", "local",
];

export interface Finding {
  rule: string;
  sentence: number | null;
  excerpt: string;
  msg: string;
  suggest?: string;
  /** gépi csere-lista; "" = törlés */
  replace?: string[];
  /** a csere által felváltott szövegrész, ha nem azonos az excerpttel (pl. az egész mondat) */
  target?: string;
  /** a csere-javaslatok címkéi (ritmus-variációk: „S5 összevonás (;)”) */
  labels?: string[];
}

export interface CheckProfile {
  sentences: number;
  words_no_citations: number;
  s1_words: number;
  burstiness_ok_ratio: number;
  max_band_run?: number;
  fronted_subordinate: number;
  archetypes: string[];
  [k: string]: unknown;
}

export interface CheckResult {
  ok: boolean;
  hard_fails: Finding[];
  warnings: Finding[];
  info: Finding[];
  profile: CheckProfile;
}

function runChecker(
  host: StyleCheckHost,
  text: string,
  split: boolean,
): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const args = [host.scriptPath, ...(split ? ["--split"] : [])];
    const child = spawn(host.pythonPath || "python3", args);
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", (e: Error) => resolve({ code: -1, out, err: String(e) }));
    child.on("close", (code: number | null) => resolve({ code, out, err }));
    child.stdin.write(text, "utf-8");
    child.stdin.end();
  });
}

/** A kurzor alatti bekezdés tartománya (offsetek + szöveg) — az organizer
 *  blokkmodelljéből; tartalékként üres soros határolással. */
export function paragraphRangeAtCursor(
  app: App,
  file: TFile,
  editor: Editor,
): { from: number; to: number; text: string } | null {
  const model = getModelSafe(app, file, editor);
  const raw = editor.getValue();
  const off = editor.posToOffset(editor.getCursor());
  if (model) {
    for (const u of model.units) {
      if (u.type === "paragraph" && off >= u.start && off <= u.end && u.end <= raw.length) {
        return { from: u.start, to: u.end, text: raw.slice(u.start, u.end) };
      }
    }
  }
  // tartalék: üres soros határolás
  const before = raw.lastIndexOf("\n\n", off);
  const after = raw.indexOf("\n\n", off);
  const from = before < 0 ? 0 : before + 2;
  const to = after < 0 ? raw.length : after;
  const text = raw.slice(from, to);
  return text.trim() ? { from, to, text } : null;
}

/** A kurzor alatti bekezdés szövege (az organizer blokkmodelljéből). */
function paragraphAtCursor(
  app: App,
  file: TFile,
  editor: Editor,
): string | null {
  return paragraphRangeAtCursor(app, file, editor)?.text.trim() || null;
}

/** Nyers ellenőrzés egyetlen bekezdésre — az élő metrika-sáv használja. */
export async function runStyleCheckRaw(
  host: StyleCheckHost,
  text: string,
): Promise<CheckResult | { engineError: string }> {
  const res = await runChecker(host, text, false);
  if (res.code === -1) {
    console.error("[scriptorium] style_check spawn:", host.pythonPath, host.scriptPath, res.err);
    return { engineError: res.err.slice(0, 200) };
  }
  if (!res.out) {
    console.error("[scriptorium] style_check üres kimenet (exit:", res.code + "):", res.err.slice(0, 400));
    return { engineError: `exit ${res.code}: ${res.err.slice(0, 200)}` };
  }
  try {
    return JSON.parse(res.out) as CheckResult;
  } catch (e) {
    console.error("[scriptorium] style_check parse:", e, res.out.slice(0, 400));
    return { engineError: "értelmezhetetlen kimenet (lásd konzol)" };
  }
}

/** LLM-es mondat-javaslatok (vault-tools/style/suggest_llm.py, a stílus-szkript mellől). */
export function runSuggest(
  host: StyleCheckHost,
  req: object,
): Promise<{ variants?: { label: string; text: string }[]; error?: string }> {
  return new Promise((resolve) => {
    const script = `${host.scriptPath.replace(/[^/\\]+$/, "")}style/suggest_llm.py`;
    const child = spawn(host.pythonPath || "python3", [script]);
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", (e: Error) => resolve({ error: String(e) }));
    child.on("close", () => {
      try {
        resolve(JSON.parse(out));
      } catch {
        console.error("[scriptorium] suggest_llm:", out.slice(0, 300), err.slice(0, 400));
        resolve({ error: err.trim().split("\n").pop() || "értelmezhetetlen kimenet (lásd konzol)" });
      }
    });
    // A provider-beállítás a kérés "llm" mezőjeként utazik (suggest_llm.py).
    // "default" esetén nem küldünk provider-mezőt: a szkript a saját
    // alapmotorját használja.
    const llm = host.llm
      ? {
          provider:
            host.llm.provider && host.llm.provider !== "default"
              ? host.llm.provider
              : undefined,
          model: host.llm.model || undefined,
          api_key: host.llm.apiKey || undefined,
          base_url: host.llm.baseUrl || undefined,
        }
      : undefined;
    child.stdin.write(JSON.stringify(llm ? { ...req, llm } : req), "utf-8");
    child.stdin.end();
  });
}

/** Bekezdés/kijelölés fordítása akadémiai angolra a beállított LLM-providerrel
 *  (vault-tools/style/translate_llm.py). A Markdown, a wikilinkek és a
 *  citációk megőrzése a prompt dolga; itt csak a transzport él. */
export function runTranslate(
  host: StyleCheckHost,
  text: string,
): Promise<{ text?: string; error?: string }> {
  return new Promise((resolve) => {
    const script = `${host.scriptPath.replace(/[^/\\]+$/, "")}style/translate_llm.py`;
    const child = spawn(host.pythonPath || "python3", [script]);
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", (e: Error) => resolve({ error: String(e) }));
    child.on("close", () => {
      try {
        resolve(JSON.parse(out));
      } catch {
        console.error("[scriptorium] translate_llm:", out.slice(0, 300), err.slice(0, 400));
        resolve({ error: err.trim().split("\n").pop() || "értelmezhetetlen kimenet (lásd konzol)" });
      }
    });
    const llm = host.llm
      ? {
          provider:
            host.llm.provider && host.llm.provider !== "default"
              ? host.llm.provider
              : undefined,
          model: host.llm.model || undefined,
          api_key: host.llm.apiKey || undefined,
          base_url: host.llm.baseUrl || undefined,
        }
      : undefined;
    child.stdin.write(JSON.stringify(llm ? { text, llm } : { text }), "utf-8");
    child.stdin.end();
  });
}

/** Teljes jegyzet bekezdésenként (--split) — az élő aláhúzás használja. */
export async function runStyleCheckDoc(
  host: StyleCheckHost,
  text: string,
): Promise<{ paragraphs: CheckResult[] } | { engineError: string }> {
  const res = await runChecker(host, text, true);
  try {
    return JSON.parse(res.out) as { paragraphs: CheckResult[] };
  } catch {
    console.error("[scriptorium] style_check --split:", res.code, res.err.slice(0, 400));
    return { engineError: `exit ${res.code}: ${res.err.slice(0, 200)}` };
  }
}

export async function checkStyle(
  app: App,
  host: StyleCheckHost,
  editor: Editor,
  wholeNote: boolean,
): Promise<void> {
  const file = app.workspace.getActiveFile();
  if (!file) return;
  const text = wholeNote
    ? editor.getValue()
    : paragraphAtCursor(app, file, editor);
  if (!text || !text.trim()) {
    new Notice("Nincs ellenőrizhető bekezdés a kurzornál.");
    return;
  }

  const res = await runChecker(host, text, wholeNote);
  if (res.code === -1 || (!res.out && res.err)) {
    new Notice("A stílus-ellenőrző nem futott le (lásd konzol).");
    console.error("[scriptorium] style_check:", res.err);
    return;
  }
  try {
    const parsed = JSON.parse(res.out) as
      | CheckResult
      | { ok: boolean; paragraphs: CheckResult[] };
    new StyleCheckModal(app, parsed, res.out, wholeNote).open();
  } catch (e) {
    console.error("[scriptorium] style_check parse:", e, res.out.slice(0, 400));
    new Notice("Értelmezhetetlen ellenőrző-kimenet (lásd konzol).");
  }
}

class StyleCheckModal extends Modal {
  constructor(
    app: App,
    private result: CheckResult | { ok: boolean; paragraphs: CheckResult[] },
    private rawJson: string,
    private wholeNote: boolean,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("pp-style-modal");
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("div", {
      cls: "pp-picker-title",
      text: this.wholeNote
        ? "Stílus — teljes jegyzet"
        : "Stílus — aktuális bekezdés",
    });

    const paras: CheckResult[] =
      "paragraphs" in this.result ? this.result.paragraphs : [this.result];

    const body = contentEl.createDiv({ cls: "pp-style-body" });
    paras.forEach((r, pi) => {
      if (paras.length > 1) {
        const anyIssue = r.hard_fails.length + r.warnings.length > 0;
        if (!anyIssue) return;
        body.createEl("h4", { text: `Bekezdés ${pi}` });
      }
      const prof = r.profile as Record<string, unknown>;
      body.createDiv({
        cls: "pp-hist-muted",
        text:
          `${prof.sentences} mondat · ${prof.words_no_citations} szó · ` +
          `S-típusok: ${(prof.archetypes as string[])?.join("–") ?? "?"} · ` +
          `leghosszabb egysávos sorozat: ${prof.max_band_run ?? "n/a"}`,
      });
      for (const f of r.hard_fails) {
        const row = body.createDiv({ cls: "pp-style-row pp-style-hard" });
        row.createSpan({
          cls: "pp-style-rule",
          text: `✖ [${f.sentence ?? "¶"}] ${f.rule}`,
        });
        row.createSpan({
          text: ` „${f.excerpt}” — ${f.msg}` + (f.suggest ? ` → ${f.suggest}` : ""),
        });
      }
      for (const f of r.warnings) {
        const row = body.createDiv({ cls: "pp-style-row pp-style-warn" });
        row.createSpan({
          cls: "pp-style-rule",
          text: `⚠ [${f.sentence ?? "¶"}] ${f.rule}`,
        });
        row.createSpan({
          text: ` ${f.msg}` + (f.excerpt ? ` — „${f.excerpt}”` : ""),
        });
      }
      for (const f of r.info ?? []) {
        body.createDiv({ cls: "pp-style-row pp-hist-muted" }).setText(
          `ℹ ${f.msg}`,
        );
      }
      if (r.hard_fails.length === 0 && r.warnings.length === 0) {
        body.createDiv({ cls: "pp-style-ok", text: "✔ Tier1: tiszta." });
      }
    });

    const footer = contentEl.createDiv({ cls: "pp-picker-footer" });
    const nHard = paras.reduce((s, r) => s + r.hard_fails.length, 0);
    const nWarn = paras.reduce((s, r) => s + r.warnings.length, 0);
    footer.createSpan({
      cls: "pp-picker-status",
      text: `${nHard} hard fail · ${nWarn} figyelmeztetés`,
    });
    const btns = footer.createDiv();
    const copyB = btns.createEl("button", {
      text: "JSON másolása (LLM-hurok)",
      cls: "mod-cta",
    });
    copyB.onclick = () => {
      void navigator.clipboard.writeText(this.rawJson);
      new Notice("Hibalista-JSON a vágólapon — add át a szerkesztési körnek.");
    };
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
