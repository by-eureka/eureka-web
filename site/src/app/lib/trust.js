// How sure can one be of what Eureka handed back? Three states that must never look alike.
import { workflowOf } from "../../lib/lean.js";

export const TRUST = {
    checked: { label: "Checked by Lean's kernel", tone: "emerald", text: "Lean's kernel accepted this against your statements, with no new axioms and no sorry in the named theorems." },
    uncertified: { label: "Not certified", tone: "amber", text: "Nothing certifies that these statements say what you meant. Read them before you rely on them." },
    unfinished: { label: "Unfinished", tone: "rose", text: "The run ended before a result could be verified. This is how far it got." },
    report: { label: "Report only", tone: "sky", text: "The agent's findings. No file was changed." },
};
export function trustOf(request) {
    if (!request?.result_commit && request?.report) return TRUST.report;
    if (request?.verified) return TRUST.checked;
    const group = workflowOf(request).group;
    if (group === "Formalize" || group === "Understand") return TRUST.uncertified;
    return TRUST.unfinished;
}

// Declaration headers (name -> the text up to `:=`), to notice a statement that changed.
export function statements(text) {
    const out = new Map();
    const spaces = [];
    const lines = (text ?? "").split("\n");
    for (let i = 0; i < lines.length; i++) {
        const words = lines[i].replace(/--.*$/, "").split(/\s+/).filter(Boolean);
        const at = words.findIndex((w) => ["theorem", "lemma", "def", "abbrev", "structure", "inductive", "class", "instance", "axiom"].includes(w));
        if (words[0] === "namespace" && words[1]) spaces.push(words[1]);
        else if (words[0] === "end" && spaces.at(-1) === words[1]) spaces.pop();
        else if (at >= 0 && at <= 3 && words[at + 1] && /^(@\[|private|protected|noncomputable|theorem|lemma|def|abbrev|structure|inductive|class|instance|axiom)/.test(words[0])) {
            let header = "";
            for (let j = i; j < Math.min(lines.length, i + 40); j++) {
                const cut = lines[j].indexOf(":=");
                header += " " + (cut >= 0 ? lines[j].slice(0, cut) : lines[j]);
                if (cut >= 0 || /\bwhere\s*$/.test(lines[j])) break;
            }
            out.set([...spaces, words[at + 1].split(/[:({[]/)[0]].join("."), header.replace(/\s+/g, " ").trim());
        }
    }
    return out;
}
// Names whose statement differs between two versions of a file (changed or removed).
export function changedStatements(before, after) {
    const a = statements(before), b = statements(after);
    return [...a].filter(([name, header]) => b.get(name) !== header).map(([name]) => name);
}
// The declaration a line (1-based) is in.
export function declarationAt(text, line) {
    const lines = (text ?? "").split("\n");
    const spaces = [];
    let found = null;
    for (let i = 0; i < Math.min(lines.length, line); i++) {
        const [first, second] = lines[i].replace(/--.*$/, "").split(/\s+/).filter(Boolean);
        if (first === "namespace" && second) spaces.push(second);
        else if (first === "end" && spaces.at(-1) === second) spaces.pop();
        else if ((first === "theorem" || first === "lemma") && second) found = { name: [...spaces, second.split(/[:({[]/)[0]].join("."), line: i + 1 };
        else if (/^(def|instance|example|structure|inductive|abbrev|class|axiom)$/.test(first ?? "")) found = null;
    }
    return found;
}
