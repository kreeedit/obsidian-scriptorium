// Önellenőrzés: node test/run.mjs (az obsidian csonkolva; a motor élőben fut)
import { spawnSync } from "child_process";
import { homedir } from "os";
import { Text } from "@codemirror/state";
import { blocks, marksFor, replacementChanges, skipBlock } from "../src/styleMarks";

let failed = 0;
const ok = (c: boolean, m: string) => { console.log(`${c ? "✓" : "✗"} ${m}`); if (!c) failed++; };

const doc = "---\ntags: [x]\n---\n\n# Head\n\nThese erasures highlight the practice. The registers were organised by the scribes.\n\nMoreover, the corpus is very large and the saiones obeyed.";
const out = JSON.parse(spawnSync("python3", [`${homedir()}/github/vault-tools/style_check.py`, "--split"], { input: doc }).stdout.toString());
const bs = blocks(doc);
ok(bs.length === out.paragraphs.length, `blokkszám = motor bekezdésszám (${bs.length}/${out.paragraphs.length})`);
const marks = bs.flatMap((b, i) => (skipBlock(b.text) ? [] : marksFor(b.text, b.start, out.paragraphs[i])));
const at = (w: string) => marks.find((m) => doc.slice(m.from, m.to) === w);
ok(!!at("highlight") && at("highlight")!.replace.includes("reveal"), "highlight aláhúzva, reveal javaslat");
ok(at("organised")?.replace[0] === "organized", "organised → organized");
ok(at("saiones")?.replace[0] === "*saiones*", "saiones → dőlt");
ok(at("Moreover,")?.kind === "hard", "Moreover, hard");
ok(!marks.some((m) => m.from < doc.indexOf("# Head")), "frontmatter jelöletlen");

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
