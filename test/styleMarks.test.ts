// Önellenőrzés: node test/run.mjs (az obsidian csonkolva; a motor élőben fut)
import { spawnSync } from "child_process";
import { homedir } from "os";
import { Text } from "@codemirror/state";
import { buildDecorations } from "../src/diffPreview";
import { blocks, marksFor, replacementChanges, sentenceAt, skipBlock } from "../src/styleMarks";

let failed = 0;
const ok = (c: boolean, m: string) => { console.log(`${c ? "✓" : "✗"} ${m}`); if (!c) failed++; };

const doc = "---\ntags: [x]\n---\n\n# Head\n\nThese erasures highlight the practice. The registers were organised by the scribes.\n\nMoreover, the corpus is very large and the saiones obeyed.";
const out = JSON.parse(spawnSync("python3", [`${homedir()}/github/vault-tools/style_check.py`, "--split"], { input: doc }).stdout.toString());
const bs = blocks(doc);
ok(bs.length === out.paragraphs.length, `blokkszám = motor bekezdésszám (${bs.length}/${out.paragraphs.length})`);
const marks = bs.flatMap((b, i) => (skipBlock(b.text) ? [] : marksFor(b.text, b.start, out.paragraphs[i])));
const at = (w: string) => marks.find((m) => doc.slice(m.from, m.to) === w);
ok(!!at("highlight") && at("highlight")!.replace.some((r) => r.text === "reveal"), "highlight aláhúzva, reveal javaslat");
ok(at("organised")?.replace[0]?.text === "organized", "organised → organized");
ok(at("saiones")?.replace[0]?.text === "*saiones*", "saiones → dőlt");
ok(at("Moreover,")?.kind === "hard", "Moreover, hard");
ok(!marks.some((m) => m.from < doc.indexOf("# Head")), "frontmatter jelöletlen");
const pas = marks.find((m) => doc.slice(m.from, m.to).startsWith("were organised"));
const sent = "The registers were organised by the scribes.";
ok(!!pas && doc.slice(pas.replace[0].from, pas.replace[0].to) === sent, "passzív: a csere az egész mondatot fedi");
ok(pas?.replace[0].text === "The scribes organised the registers.", `passzív → cselekvő (${pas?.replace[0]?.text})`);

const doc2 = "This register survived in Rome until 1200. This copy went to the chancery of Hungary.";
const out2 = JSON.parse(spawnSync("python3", [`${homedir()}/github/vault-tools/style_check.py`], { input: doc2 }).stdout.toString());
const flow = marksFor(doc2, 0, out2).find((m) => m.kind === "flow");
ok(!!flow && doc2.slice(flow.from, flow.to) === "This copy", "ritmus: a mondat eleje aláhúzva");
ok(flow?.replace[0]?.label === "S5 összevonás (;)" && flow.replace[0].orig === doc2, "ritmus: S5 összevonás a két mondatra");

{
  const d = "The chancery plays a pivotal role in the spread. It grew.";
  const pm = marksFor(d, 0, { ok: true, hard_fails: [], warnings: [], info: [{ rule: "phrasebank", sentence: 0,
    excerpt: "plays a pivotal role in", msg: "Phrasebank", target: "The chancery plays a pivotal role in the spread.",
    replace: ["The chancery is central to the spread."], labels: ["Phrasebank · Importance"] }], profile: {} } as never);
  ok(pm.length === 1 && pm[0].kind === "phrase" && pm[0].replace[0]?.orig === "The chancery plays a pivotal role in the spread.",
     "Phrasebank-ajánlat: külön jelölésfajta, a csere az egész mondatot fedi");
}

const sa = sentenceAt("Intro.\n\nThe registers survive (Kehr 1901). They were copied in Rome. Then lost.", 45);
ok(sa?.text === "They were copied in Rome." && sa.prev === "The registers survive (Kehr 1901)." && sa.next === "Then lost.",
   `sentenceAt: mondat + szomszédok (${sa?.text})`);
ok(JSON.stringify(sa?.lengths) === "[5,5,2]" && sa?.index === 1, `sentenceAt: bekezdés-hosszok + hely (${JSON.stringify(sa?.lengths)}, ${sa?.index})`);

{
  const orig = "The registers were copied by the scribes in 1200.";
  const deco = buildDecorations({ idx: 0, variants: [{ label: "x", from: 10, to: 10 + orig.length, orig, text: "The scribes copied the registers in 1200." }] });
  const dels: string[] = [], ins: string[] = [];
  deco.between(0, 1000, (f, t, d) => {
    if (f < t) dels.push(orig.slice(f - 10, t - 10));
    else if ((d.spec.widget as any)?.text) ins.push((d.spec.widget as any).text);
  });
  ok(dels.join("|") === "registers were|by|scribes", `diff: törölt részek (${dels.join(" | ")})`);
  ok(ins.join("|") === "scribes|registers", `diff: beszúrt részek (${ins.join(" | ")})`);
  ok(dels.every((d) => !d.includes("1200")), "diff: a változatlan rész (in 1200) érintetlen");
}

const t = Text.of(["Moreover, the corpus is very large."]);
const apply = (from: number, to: number, rep: string) => {
  let s = t.toString();
  for (const c of replacementChanges(t, from, to, rep).sort((a, b) => b.from - a.from)) s = s.slice(0, c.from) + c.insert + s.slice(c.to);
  return s;
};
ok(apply(0, 9, "") === "The corpus is very large.", "mondatnyitó törlése + nagybetű");
ok(apply(24, 28, "") === "Moreover, the corpus is large.", "very törlése egy szóközzel");
const t2 = Text.of(["Highlights matter."]);
ok(replacementChanges(t2, 0, 10, "shows")[0].insert === "Shows", "nagy kezdőbetű megmarad");
if (failed) process.exit(1);
