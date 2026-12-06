// Client-side checks that mirror worker.py (harness_jobs.py) and the jobs table, so
// problems show up before submitting rather than as a failed job.

// Lean identifiers: letters (any script), digits, _ ' ! ? and subscripts, with
// dotted parts, or anything between « ».
export const LEAN_IDENTIFIER = /^(?:«[^»]*»|[\p{L}_][\p{L}\p{N}_'!?₀-₉ᵢ-ᵪⱼ]*)(?:\.(?:«[^»]*»|[\p{L}_][\p{L}\p{N}_'!?₀-₉ᵢ-ᵪⱼ]*))*/u;

// Only a check of a single name can establish whether that declaration exists.
export function checkedDeclaration(command) {
    if (typeof command !== "string") return null;
    const prefix = /^\s*#check\s+@?/.exec(command);
    if (!prefix) return null;
    const operand = command.slice(prefix[0].length);
    const name = LEAN_IDENTIFIER.exec(operand)?.[0];
    if (!name) return null;
    return /^\s*(?:--[^\n]*\s*)?$/u.test(operand.slice(name.length)) ? name : null;
}

// worker.py accepts only plain Lean identifiers as theorem names.
export const NAME = /^[A-Za-z_][A-Za-z0-9_'.!?]*$/;
export const MAX_FILE = 100_000; // jobs.lean length check
export const MAX_NAMES = 200; // jobs.theorems cardinality check (schema-live.sql)

// The worker scans theorem and lemma declarations before building the harness template.
// It tracks namespaces and accepts a binder or colon immediately after the name.
export function harnessTheorems(source) {
    const names = [];
    const spaces = [];
    for (const raw of source.split("\n")) {
        const words = raw.split(/\s+/).filter(Boolean);
        const [first, second] = words;
        if (first === "namespace" && second) spaces.push(second);
        else if (first === "end" && second && spaces.at(-1) === second) spaces.pop();
        else if ((first === "theorem" || first === "lemma") && second) {
            const name = second.split(/[:({\[]/, 1)[0];
            if (name) names.push([...spaces, name].join("."));
        }
    }
    return [...new Set(names)];
}

// Theorems the file declares in a form the harness does not see: an attribute, `private`,
// `protected` or `noncomputable` before `theorem` on the same line. Each with the line number.
export function hiddenTheorems(source) {
    const visible = new Set(harnessTheorems(source));
    const out = [];
    const spaces = [];
    source.split("\n").forEach((raw, i) => {
        const line = raw.replace(/--.*$/, "").trim();
        let m;
        if ((m = line.match(/^namespace\s+([^\s]+)/))) spaces.push(m[1]);
        else if ((m = line.match(/^end\s+([^\s]+)/)) && spaces.at(-1) === m[1]) spaces.pop();
        else if ((m = line.match(/^((?:@\[[^\]]*\]\s*|private\s+|protected\s+|noncomputable\s+)+)(?:theorem|lemma)\s+([^\s:({[]+)/))) {
            const name = [...spaces, m[2]].join(".");
            if (!visible.has(name)) out.push({ name, line: i + 1, prefix: m[1].trim() });
        }
    });
    return out;
}

// Fully qualified names of the theorems the prover can be asked for: the harness's view.
export function declaredTheorems(source) {
    return harnessTheorems(source);
}

export function parseNames(text) {
    return text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

// The harness's Lean workflows (harness/src/workflow.rs), as the Prove page offers them.
//   names:  "required" | "one" (exactly one, the theorem to refute) | "optional" | "none"
//   sorry:  true = the files must contain a sorry, false = they must not, null = either
//   source: "required" = an informal prompt or a paper is the input, "optional" = extra instructions
//   ends:   what a finished job is: "verified" (kernel-checked), "report", or "either"
export const WORKFLOWS = [
    { id: "autoprove", group: "Prove", label: "Prove", verb: "Prove with Eureka", names: "required", sorry: true, source: "optional", ends: "verified",
      blurb: "Fill every sorry on its own. The proof comes back only after Lean's kernel has checked it against your statements." },
    { id: "prove", group: "Prove", label: "Guided proof", verb: "Start the guided proof", names: "required", sorry: true, source: "optional", ends: "either",
      blurb: "One careful cycle: a verified proof, or a saved candidate with the question that needs your decision before the next step." },
    { id: "disprove", group: "Prove", label: "Disprove", verb: "Look for a refutation", names: "one", sorry: true, source: "optional", ends: "either",
      blurb: "Try to prove the negation of one theorem. A refutation is kernel-checked like any proof; an inconclusive search is reported." },
    { id: "checkpoint", group: "Prove", label: "Checkpoint", verb: "Checkpoint", names: "required", sorry: null, source: "optional", ends: "either",
      blurb: "Verify a finished proof, or save a partial one with a report of the obligations still open." },
    { id: "draft", group: "Formalize", label: "Draft statements", verb: "Draft in Lean", names: "none", sorry: null, source: "required", ends: "report",
      blurb: "Lean declarations from an informal description, each proof left as an explicit sorry for you to review and then prove." },
    { id: "formalize", group: "Formalize", label: "Formalize a claim", verb: "Formalize", names: "none", sorry: null, source: "required", ends: "report",
      blurb: "State one informal claim in Lean and work through its proof." },
    { id: "autoformalize", group: "Formalize", label: "Autoformalize a text", verb: "Autoformalize", names: "none", sorry: null, source: "required", ends: "report",
      blurb: "A longer text or a whole paper (an arXiv id works): its claims are queued, stated in Lean across your modules, and proved where the agent can." },
    { id: "golf", group: "Improve", label: "Golf", verb: "Golf the proof", names: "required", sorry: false, source: "optional", ends: "verified",
      blurb: "Shorten a proof that already checks. The statements stay fixed and the shorter proof is verified again." },
    { id: "refactor", group: "Improve", label: "Refactor", verb: "Refactor the proof", names: "required", sorry: false, source: "optional", ends: "verified",
      blurb: "Restructure a working proof (helper lemmas, clearer steps, across files) and verify that the same theorems still hold." },
    { id: "review", group: "Understand", label: "Review", verb: "Review", names: "optional", sorry: null, source: "optional", ends: "report",
      blurb: "A read-only review of the source with Lean evidence: what is fragile, unclear or unfinished." },
    { id: "diagnose", group: "Understand", label: "Diagnose", verb: "Diagnose", names: "optional", sorry: null, source: "optional", ends: "report",
      blurb: "Find out why the files do not build or a proof does not go through, without changing them." },
    { id: "learn", group: "Understand", label: "Explain", verb: "Explain", names: "optional", sorry: null, source: "optional", ends: "report",
      blurb: "A lesson on the supplied Lean, with hints grounded in what Lean actually reports." },
];
export const WORKFLOW = Object.fromEntries(WORKFLOWS.map((w) => [w.id, w]));
export const workflowOf = (job) => WORKFLOW[job?.workflow ?? "autoprove"] ?? WORKFLOW.autoprove;

// Projects of several files (harness_jobs.py has the same rules).
export const FILE_PATH = /^[A-Za-z][A-Za-z0-9_]*(\/[A-Za-z_][A-Za-z0-9_]*)*\.lean$/;
export const MAX_FILES = 200;
export const MAX_PROJECT = 1_000_000;
export const MAX_PROMPT = 20_000;
export const MAX_PAPER = 1_500_000;
export const ARXIV = /^(\d{4}\.\d{4,5}|[a-z-]+(\.[A-Z]{2})?\/\d{7})(v\d+)?$/;
export const moduleOf = (path) => path.replace(/\.lean$/, "").replaceAll("/", ".");

// An arXiv identifier from an id, `arXiv:id` or an arxiv.org address; "" when it is none.
export function arxivId(text) {
    const id = (text ?? "").trim().replace(/^https?:\/\/(www\.|export\.)?arxiv\.org\/(abs|pdf|e-print|html)\//i, "").replace(/^arxiv:/i, "").replace(/\.pdf$/, "").replace(/^\/+|\/+$/g, "");
    return ARXIV.test(id) ? id : "";
}

// Theorems of every file of a project, as the harness finds them.
export function projectTheorems(files) {
    return [...new Set(files.flatMap((f) => harnessTheorems(f.content)))];
}

// PostgreSQL length(text) and Python len(str) count Unicode code points.
export function characterCount(text) {
    if (!/[\uD800-\uDBFF]/.test(text)) return text.length;
    let count = 0;
    for (const _ of text) count++;
    return count;
}

// Problems that would make the job fail straight away, in the worker's words. `job`:
// { workflow, files: [{path, content}], project (several files), names, prompt, paper: {arxiv, text} }.
export function jobProblems({ workflow = "autoprove", files = [], project = false, names = [], prompt = "", paper = null }) {
    const w = WORKFLOW[workflow] ?? WORKFLOW.autoprove;
    const out = [];
    const all = files.map((f) => f.content).join("\n");
    const hasSorry = /\bsorry\b/.test(all);
    const drafting = w.group === "Formalize";
    if (!project) {
        if (!all.trim() && !drafting) out.push("Paste a Lean file.");
        if (characterCount(all) > MAX_FILE) out.push(`The file is over ${MAX_FILE.toLocaleString()} characters.`);
    } else {
        if (files.length > MAX_FILES) out.push(`A project has at most ${MAX_FILES} files.`);
        const seen = new Set();
        let total = 0;
        for (const f of files) {
            if (!FILE_PATH.test(f.path)) out.push(`“${f.path || "(no name)"}” is not a usable file path: use letters, digits and underscores, end in .lean (like Demo/Basic.lean).`);
            else if (f.path.split("/")[0].replace(/\.lean$/, "") === "Proofs") out.push("The folder Proofs is reserved for the verifier; rename it.");
            if (seen.has(f.path.toLowerCase())) out.push(`Two files are named ${f.path}.`);
            seen.add(f.path.toLowerCase());
            const size = characterCount(f.content);
            total += size;
            if (size > MAX_FILE) out.push(`${f.path} is over ${MAX_FILE.toLocaleString()} characters.`);
        }
        if (total > MAX_PROJECT) out.push(`The project is over ${MAX_PROJECT.toLocaleString()} characters in all.`);
        if (!all.trim() && !drafting) out.push("The project's files are empty.");
    }
    if (w.sorry === true && all.trim() && !hasSorry) out.push(project ? "No file has a sorry for Eureka to fill in." : "The file has no sorry for Eureka to fill in.");
    if (w.sorry === false && hasSorry) out.push(`${w.label} improves a proof that already checks, and this one still has a sorry. Prove it first.`);
    if ((w.names === "required" || w.names === "one") && !names.length) out.push(w.sorry === false ? "Name the theorems whose statements must stay as they are." : "Name at least one theorem.");
    if (w.names === "one" && names.length > 1) out.push("Choose the one theorem to disprove.");
    if (names.length > MAX_NAMES) out.push(`At most ${MAX_NAMES} theorems per job.`);
    const bad = names.filter((n) => !NAME.test(n));
    if (bad.length) out.push(`Not a plain Lean name: ${bad.join(", ")}`);
    if (all.trim() && names.length && w.names !== "none") {
        const visible = new Set(projectTheorems(files));
        const hidden = new Map(files.flatMap((f) => hiddenTheorems(f.content)).map((h) => [h.name, h]));
        for (const n of names.filter((n) => NAME.test(n) && !visible.has(n))) {
            const h = hidden.get(n);
            if (h) out.push(`${n} (line ${h.line}) starts with \`${h.prefix}\`: the prover only recognises a line that begins with \`theorem\` or \`lemma\`. Put \`${h.prefix}\` on its own line above it.`);
            else out.push(`${n} is not declared as a theorem or lemma in ${project ? "the project" : "the file"}.`);
        }
    }
    if (characterCount(prompt) > MAX_PROMPT) out.push(`The description is over ${MAX_PROMPT.toLocaleString()} characters; put a long source in the paper field instead.`);
    const hasPaper = !!(paper && (paper.arxiv || (paper.text ?? "").trim()));
    if (w.source === "required" && !prompt.trim() && !hasPaper) out.push("Describe what to formalize, or give a paper.");
    if (paper?.arxivInput && !paper.arxiv) out.push("That does not look like an arXiv identifier (expected something like 2401.01234).");
    if (characterCount(paper?.text ?? "") > MAX_PAPER) out.push(`The paper's text is over ${MAX_PAPER.toLocaleString()} characters.`);
    return out;
}

// Single-file proving, as before.
export function problems(source, names) {
    return jobProblems({ workflow: "autoprove", files: [{ path: "", content: source }], names });
}

export const EXAMPLE = `import Mathlib

namespace Demo

theorem sum_sq_nonneg (a b : ℝ) : 0 ≤ a ^ 2 + b ^ 2 := by
  sorry

theorem two_mul_eq (n : ℕ) : 2 * n = n + n := by
  sorry

end Demo
`;

export const DRAFT_EXAMPLE = "State that the sum of two even natural numbers is even, and that the product of an even natural number with any natural number is even.";
export const STARTER = "import Mathlib\n";

// Theorems whose proof contains a sorry, by a text scan (a declaration runs to the next one).
export function theoremsWithSorry(source) {
    const names = [];
    const spaces = [];
    let current = null;
    for (const raw of source.split("\n")) {
        const line = raw.replace(/--.*$/, "");
        const [first, second] = line.split(/\s+/).filter(Boolean);
        if (first === "namespace" && second) { spaces.push(second); current = null; }
        else if (first === "end" && second && spaces.at(-1) === second) { spaces.pop(); current = null; }
        else if ((first === "theorem" || first === "lemma") && second) current = [...spaces, second.split(/[:({[]/)[0]].join(".");
        else if (/^(def|instance|example|structure|inductive|abbrev|class|axiom|opaque|section|open|variable|@\[|private|protected|noncomputable)\b/.test(line.trim()) && !/^\s/.test(line)) current = null;
        if (current && /\bsorry\b/.test(line)) names.push(current);
    }
    return [...new Set(names)];
}

// A usable project path from a file name someone uploaded or saved ("my lemmas.lean" -> "My_lemmas.lean").
export function projectPath(name) {
    if (typeof name === "string" && FILE_PATH.test(name) && name.split("/")[0].replace(/\.lean$/, "") !== "Proofs") return name;
    const parts = String(name ?? "").replace(/\.lean$/i, "").split("/").map((p) => p.replace(/[^A-Za-z0-9_]/g, "_")).filter(Boolean);
    if (!parts.length) parts.push("File");
    if (!/^[A-Za-z]/.test(parts[0])) parts[0] = "F" + parts[0];
    parts[0] = parts[0][0].toUpperCase() + parts[0].slice(1);
    if (parts[0] === "Proofs") parts[0] = "Project";
    return parts.map(p => /^[0-9]/.test(p) ? "M" + p : p).join("/") + ".lean";
}

// Top-level modules the prover's runtime provides (Mathlib and what it brings along).
export const PROVIDED = new Set(["Mathlib", "Batteries", "Aesop", "Qq", "ProofWidgets", "Plausible", "LeanSearchClient", "ImportGraph", "Cli", "Lean", "Std", "Init", "Lake"]);

// Why a project's Lean file cannot be worked on as it is (project_git.py's preflight says the
// same): {kind: "name", suggestion} when its path is not a module name, {kind: "imports",
// missing: [...]} when it imports something neither the project nor Mathlib provides; else null.
export function fileProblem(path, text, projectPaths) {
    if (!path?.endsWith(".lean")) return null;
    if (!FILE_PATH.test(path) || path.split("/")[0].replace(/\.lean$/, "") === "Proofs") return { kind: "name", suggestion: projectPath(path) };
    const modules = new Set(projectPaths.filter((p) => FILE_PATH.test(p)).map(moduleOf));
    const missing = [];
    for (const line of (text ?? "").split("\n")) {
        const m = /^\s*(?:public\s+|private\s+)?import\s+(?:all\s+)?(\S+)\s*$/.exec(line);
        if (m) { if (!PROVIDED.has(m[1].split(".")[0]) && !modules.has(m[1])) missing.push(m[1]); }
        else if (line.trim() && !/^\s*(--|\/-|module\b)/.test(line)) break;
    }
    return missing.length ? { kind: "imports", missing } : null;
}
