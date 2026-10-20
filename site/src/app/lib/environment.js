// What an environment contains, in words: the gateway records, from inside each
// built image, the real Lean version, the Mathlib revision and every Lake
// package (`lean_version`, `mathlib`, `dependencies` on /v1/environments and
// /v1/catalog; null until the image was built once). Libraries also carry
// `repo_url`, `revision` and `subdir`. Pure helpers used by every page that
// names an environment.

const SHORT = 10;

function isSha(s) {
    return typeof s === "string" && /^[0-9a-f]{12,40}$/i.test(s);
}

// "v4.34.1" or the short sha of the Mathlib in the image; null when unrecorded.
export function mathlibLabel(env) {
    const m = env?.mathlib;
    if (!m?.rev) return null;
    return m.input_rev && !isSha(m.input_rev) ? m.input_rev : m.rev.slice(0, SHORT);
}

export function mathlibUrl(env) {
    const m = env?.mathlib;
    if (!m?.rev) return "https://github.com/leanprover-community/mathlib4";
    return `https://github.com/leanprover-community/mathlib4/tree/${m.rev}`;
}

// The library's display name from its repository ("physlib", "PrimeGapsLib", "aeneas").
export function libraryName(env) {
    if (!env?.repo_url) return null;
    const last = env.repo_url.replace(/\/+$/, "").replace(/\.git$/, "").split("/").pop();
    return last || null;
}

export function libraryUrl(env) {
    if (!env?.repo_url) return null;
    const base = env.repo_url.replace(/\/+$/, "").replace(/\.git$/, "");
    if (!env.revision) return base;
    return `${base}/tree/${env.revision}${env.subdir ? `/${env.subdir}` : ""}`;
}

// The toolchain actually in the image, else the catalog's toolchain string.
export function leanLabel(env) {
    if (env?.lean_version) return env.lean_version;
    const m = /:v?([\w.-]+)$/.exec(env?.lean_toolchain ?? "");
    return m ? m[1] : null;
}

export const recorded = (env) => !!env?.lean_version;

// "Lean 4.34.1 · Mathlib v4.34.1 · physlib" (or, unrecorded, "Lean 4.34.1 · contents recorded after the first build").
export function describeEnvironment(env) {
    if (!env) return "";
    const lean = leanLabel(env);
    const parts = [];
    if (lean) parts.push(`Lean ${lean}`);
    const ml = mathlibLabel(env);
    if (ml) parts.push(`Mathlib ${ml}`);
    else if (!recorded(env)) parts.push("contents recorded after the first build");
    const lib = libraryName(env);
    if (lib) parts.push(lib + (env.revision ? ` @ ${env.revision.slice(0, 7)}` : ""));
    return parts.join(" · ");
}

// The muted suffix after an environment's name: "Mathlib v4.34.1" (libraries: "Lean 4.34.1, Mathlib v4.34.1").
export function environmentSuffix(env) {
    if (!env) return "";
    const ml = mathlibLabel(env);
    const lean = leanLabel(env);
    if (!ml) return recorded(env) ? (lean ? `Lean ${lean}` : "") : "";
    return env.repo_url && lean ? `Lean ${lean}, Mathlib ${ml}` : `Mathlib ${ml}`;
}

// The run bar's <option> text: "lean-4.35.0 — Mathlib v4.35.0", "physlib — Lean 4.34.1, Mathlib v4.34.1".
export function optionLabel(env) {
    const suffix = environmentSuffix(env);
    return suffix ? `${env.name} — ${suffix}` : env.name;
}

// Umbrella libraries (TauCeti): modules left out of the default header because a name they
// define already exists in Mathlib; each entry has module, declaration, conflicts_with and the
// library modules importing it (dependents), which are left out as well.
export function excludedModules(env) {
    return Array.isArray(env?.excluded_modules) ? env.excluded_modules : [];
}

export function excludedCount(env) {
    return excludedModules(env).reduce((n, x) => n + 1 + (x.dependents?.length ?? 0), 0);
}

// Packages in the image, Mathlib first, each with a short rev and its input (tag or branch).
export function packages(env) {
    const deps = Array.isArray(env?.dependencies) ? env.dependencies : [];
    return [...deps].sort((a, b) => (a.name === "mathlib" ? -1 : b.name === "mathlib" ? 1 : a.name.localeCompare(b.name)));
}
