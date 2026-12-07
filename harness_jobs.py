#!/usr/bin/env python3
"""What worker.py needs to turn a job row into a run of the dev harness and back.

  * build(job, base, eureka)   the problem template for the job's workflow: one Lean file or a
                               project of several, an informal prompt, a paper (pasted or fetched
                               from arXiv) as Paper.txt; returns the extra harness arguments
  * collect(out, log)          what the run produced: verified files, a report, a candidate
  * FileTracker                the declared proof files as the agent edits them (write_file and
                               apply_patch), for the live view
  * fetch_arxiv(id)            a paper's TeX source from arXiv, flattened to one text

Uses only the standard library. Nothing here talks to Supabase or starts a process.
"""

import gzip
import io
import json
import re
import tarfile
import urllib.error
import urllib.request
from pathlib import Path

# Workflows of the harness (harness/src/workflow.rs), by what they need and return.
PROVE = {"autoprove", "prove", "checkpoint", "disprove"}   # fill sorries, kernel-checked
IMPROVE = {"refactor", "golf"}                             # a working proof in, a checked one out
INSPECT = {"review", "diagnose", "learn"}                  # read-only, a report out
DRAFT = {"draft", "formalize", "autoformalize"}            # informal source in, Lean out
WORKFLOWS = PROVE | IMPROVE | INSPECT | DRAFT
# These end with a report instead of (or as well as) a verified proof.
REPORTS = WORKFLOWS - {"autoprove", "refactor", "golf"}

NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_'.!?]*$")
# A project file whose path is a module name, so `A/B.lean` is module `A.B`.
PATH = re.compile(r"^[A-Za-z][A-Za-z0-9_]*(/[A-Za-z_][A-Za-z0-9_]*)*\.lean$")
ARXIV = re.compile(r"^(\d{4}\.\d{4,5}|[a-z-]+(\.[A-Z]{2})?/\d{7})(v\d+)?$")
MAX_FILES = 200
MAX_FILE = 100_000          # characters per Lean file (jobs.lean has the same check)
MAX_PROJECT = 1_000_000     # characters over all files
MAX_PROMPT = 20_000
MAX_PAPER = 1_500_000       # characters of Paper.txt
MAX_TEX_FILE = 8_000_000    # bytes from one TeX archive member
MAX_TEX_TOTAL = 30_000_000  # bytes across extracted TeX sources
MAX_RESULT_FILE = 200_000
PLACEHOLDER = "no_trusted_theorem"
PAPER_FILE = "Paper.txt"
SINGLE = "Proofs/Solution.lean"


class JobError(Exception):
    """The job cannot run as submitted; the message is shown to its owner."""


def sorry(text: str) -> bool:
    return re.search(r"\bsorry\b", text) is not None


def declared_theorems(source: str) -> list[str]:
    """Theorem and lemma names as the site's text scan finds them (namespaces tracked)."""
    names, spaces = [], []
    for raw in source.split("\n"):
        words = raw.split()
        if len(words) < 2:
            continue
        first, second = words[0], words[1]
        if first == "namespace":
            spaces.append(second)
        elif first == "end" and spaces and spaces[-1] == second:
            spaces.pop()
        elif first in ("theorem", "lemma"):
            name = re.split(r"[:({\[]", second, maxsplit=1)[0]
            if name:
                names.append(".".join([*spaces, name]))
    return list(dict.fromkeys(n for n in names if n))


def module(path: str) -> str:
    return path[:-5].replace("/", ".")


def project_files(job: dict) -> list[dict] | None:
    """The job's Lean files when it is a project (spec.files), validated; None for one file."""
    files = (job.get("spec") or {}).get("files")
    if not files:
        return None
    if not isinstance(files, list) or len(files) > MAX_FILES:
        raise JobError(f"a project has at most {MAX_FILES} Lean files")
    seen, total = set(), 0
    for f in files:
        path, content = (f or {}).get("path"), (f or {}).get("content")
        if not isinstance(path, str) or not isinstance(content, str) or not PATH.match(path):
            raise JobError(f"not a project file path: {path!r} (use paths like Demo/Basic.lean: letters, digits "
                           "and underscores)")
        if path.split("/")[0].removesuffix(".lean") == "Proofs":
            raise JobError("the folder Proofs is reserved for the verifier's own modules; rename it")
        if path.lower() in seen:
            raise JobError(f"two files are named {path}")
        seen.add(path.lower())
        if len(content) > MAX_FILE:
            raise JobError(f"{path} is over {MAX_FILE:,} characters")
        total += len(content)
    if total > MAX_PROJECT:
        raise JobError(f"the project is over {MAX_PROJECT:,} characters in all")
    return files


# -- arXiv ---------------------------------------------------------------------------------

def _strip_comments(tex: str) -> str:
    return re.sub(r"(?m)(?<!\\)%.*$", "", tex)


def flatten_tex(files: dict[str, str]) -> tuple[str, str]:
    """(text, title) of a TeX project: the main file with its \\input and \\include expanded."""
    mains = [n for n, t in files.items() if "\\documentclass" in t]
    mains.sort(key=lambda n: ("\\begin{document}" not in files[n], -len(files[n])))
    if not mains:
        mains = sorted(files, key=lambda n: -len(files[n]))
    if not mains:
        raise JobError("the arXiv source has no TeX file")

    def expand(name: str, depth: int) -> str:
        text = _strip_comments(files[name])
        if depth >= 6:
            return text

        def include(match):
            target = match.group(2).strip()
            base = str(Path(name).parent / target) if "/" in name else target
            for candidate in (base, base + ".tex", target, target + ".tex"):
                candidate = candidate.removeprefix("./")
                if candidate in files and candidate != name:
                    return "\n" + expand(candidate, depth + 1) + "\n"
            return match.group(0)
        return re.sub(r"\\(input|include|subfile)\{([^}]+)\}", include, text)

    text = expand(mains[0], 0)
    title = re.search(r"\\title(?:\[[^\]]*\])?\{((?:[^{}]|\{[^{}]*\})*)\}", text)
    text = re.sub(r"\n{4,}", "\n\n\n", text).strip() + "\n"
    return text, re.sub(r"\s+", " ", title.group(1)).strip()[:300] if title else ""


def read_eprint(raw: bytes) -> dict[str, str]:
    """The TeX files of an arXiv e-print (a gzipped tar, or one gzipped file), in memory."""
    if raw[:4] == b"%PDF":
        raise JobError("arXiv has only a PDF for this paper, no TeX source; paste the paper's text instead")
    files: dict[str, str] = {}
    try:
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:*") as archive:
            total = 0
            for member in archive:
                if not member.isfile() or not member.name.lower().endswith((".tex", ".ltx")):
                    continue
                if member.size > MAX_TEX_FILE or total + member.size > MAX_TEX_TOTAL:
                    continue
                total += member.size
                files[member.name.removeprefix("./")] = archive.extractfile(member).read().decode("utf-8", "replace")
    except tarfile.ReadError:
        try:
            text = gzip.decompress(raw).decode("utf-8", "replace")
        except OSError:
            text = raw.decode("utf-8", "replace")
        if "\\begin{document}" not in text and "\\documentclass" not in text:
            raise JobError("arXiv's source for this paper is not TeX; paste the paper's text instead")
        files["main.tex"] = text
    return files


def fetch_arxiv(ident: str, timeout: int = 90) -> tuple[str, str]:
    """(text, title) of an arXiv paper from its TeX source."""
    ident = normalize_arxiv(ident)
    request = urllib.request.Request("https://arxiv.org/e-print/" + ident, headers={"User-Agent": "Mozilla/5.0 (compatible; tex-reader)"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read(60_000_000)
    except urllib.error.HTTPError as error:
        raise JobError(f"arXiv has no source for {ident} (HTTP {error.code})") from None
    except Exception as error:
        raise JobError(f"could not fetch arXiv:{ident} ({type(error).__name__}); try again, or paste the text") from None
    return flatten_tex(read_eprint(raw))


def normalize_arxiv(text: str) -> str:
    """An arXiv identifier from an id, `arXiv:id`, or an arxiv.org URL."""
    ident = re.sub(r"^https?://(www\.|export\.)?arxiv\.org/(abs|pdf|e-print|html)/", "", (text or "").strip(), flags=re.I)
    ident = re.sub(r"^arxiv:", "", ident, flags=re.I).removesuffix(".pdf").strip("/ ")
    if not ARXIV.match(ident):
        raise JobError(f"not an arXiv identifier: {text!r} (expected something like 2401.01234)")
    return ident


# -- Templates -----------------------------------------------------------------------------

def paper_text(job: dict, fetch=fetch_arxiv) -> tuple[str, str] | None:
    """(text, description) of the job's paper, or None. Fetches from arXiv when asked to."""
    paper = (job.get("spec") or {}).get("paper")
    if not paper:
        return None
    if job.get("workflow") not in DRAFT | INSPECT:
        raise JobError("a paper is the informal source for draft, formalize and autoformalize jobs")
    text, about = paper.get("text"), paper.get("name") or "the supplied text"
    if not text and paper.get("arxiv"):
        ident = normalize_arxiv(paper["arxiv"])
        text, title = fetch(ident)
        about = f"arXiv:{ident}" + (f", “{title}”" if title else "")
    if not isinstance(text, str) or not text.strip():
        raise JobError("the paper is empty")
    if len(text) > MAX_PAPER:
        text = text[:MAX_PAPER] + "\n\n[The source was cut here: it is longer than this service reads.]\n"
    return text, about


def build(job: dict, problem: Path, eureka: Path, fetch=fetch_arxiv) -> dict:
    """Write the harness template for `job` to `problem` (which must not exist).

    Returns {"args": extra harness arguments, "files": the declared proof paths (primary
    first), "sources": {path: starting content}, "paper": description or None}."""
    workflow = job.get("workflow") or "autoprove"
    if workflow not in WORKFLOWS:
        raise JobError(f"unknown workflow: {workflow}")
    spec = job.get("spec") or {}
    names = list(job.get("theorems") or [])
    if not all(isinstance(n, str) and NAME.match(n) for n in names):
        raise JobError("invalid theorem name")
    prompt = spec.get("prompt") or ""
    if not isinstance(prompt, str) or len(prompt) > MAX_PROMPT:
        raise JobError(f"the instructions are over {MAX_PROMPT:,} characters; put a long source in the paper field")
    files = project_files(job)
    lean = job.get("lean") or ""
    sources = {f["path"]: f["content"] for f in files} if files else {SINGLE: lean}
    everything = "\n".join(sources.values())
    paper = paper_text(job, fetch)

    # What each kind of workflow needs from the submission.
    if workflow in PROVE - {"checkpoint"}:
        if not names:
            raise JobError("name at least one theorem to prove" if not spec.get("partial") else "there is no theorem with a sorry in what you selected")
        if not sorry(everything):
            raise JobError("the file has no sorry to prove" if not files else "no file has a sorry to prove")
    elif workflow in IMPROVE:
        if not names:
            raise JobError("name the theorems whose statements must stay as they are")
        # In a project, other declarations may still be open: only the named theorems are checked.
        if sorry(everything) and not spec.get("partial"):
            raise JobError(f"{workflow} improves a proof that already checks; this one still has a sorry "
                           "(prove it first)")
    elif workflow in DRAFT:
        if not prompt.strip() and not paper:
            raise JobError("describe what to formalize, or supply a paper")
    if workflow == "checkpoint" and not names:
        raise JobError("name the theorems the checkpoint should verify")
    refute = spec.get("refute")
    if workflow == "disprove":
        refute = refute or (names[0] if len(names) == 1 else None)
        if not refute or refute not in names:
            raise JobError("choose the one theorem to disprove")

    template = eureka / "examples/simple"
    (problem / "Proofs").mkdir(parents=True)
    for name in ("lake-manifest.json", "lean-toolchain", "Proofs.lean"):
        (problem / name).write_text((template / name).read_text())
    lakefile = (template / "lakefile.toml").read_text()
    config = json.loads((template / "config.json").read_text())
    config["theorem_names"] = names or [PLACEHOLDER]
    drafting = workflow in DRAFT
    no_challenge = ("-- This run has no trusted challenge: it works from an informal source and hands back\n"
                    "-- proposed Lean for a person to review. `theorem_names` in config.json is a placeholder.\n")

    if files:
        paths = [f["path"] for f in files]
        primary = spec.get("primary")
        if primary not in paths:
            primary = next((p for p in paths if sorry(sources[p])), paths[-1] if drafting else paths[0])
        ordered = [primary] + [p for p in paths if p != primary]
        for path in paths:
            dest = problem / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(sources[path])
        imports = "".join(f"import {module(p)}\n" for p in paths)
        (problem / "Proofs/Challenge.lean").write_text(no_challenge if drafting else imports)
        (problem / "Proofs/Solution.lean").write_text(imports)
        (problem / "proof-files.json").write_text(json.dumps(ordered, indent=2) + "\n")
        libs = list(dict.fromkeys(p.split("/")[0].removesuffix(".lean") for p in paths))
        lines = lakefile.splitlines(keepends=True)
        lines.insert(1, 'defaultTargets = ["Proofs"]\n')
        lakefile = "".join(lines) + "".join(f"\n[[lean_lib]]\nname = {json.dumps(lib)}\n" for lib in libs)
    else:
        if not lean.strip():
            raise JobError("the Lean file is empty")
        ordered = [SINGLE]
        (problem / "Proofs/Challenge.lean").write_text(no_challenge if drafting else lean)
        (problem / SINGLE).write_text(lean)
    (problem / "lakefile.toml").write_text(lakefile)
    (problem / "config.json").write_text(json.dumps(config, indent=4) + "\n")

    about = None
    if paper:
        text, about = paper
        (problem / PAPER_FILE).write_text(text)

    args = ["--workflow", workflow]
    if workflow == "disprove":
        args += ["--refute", refute]
    listed = ", ".join(ordered)
    task = f"Run the {workflow} workflow on {listed}. Read the assigned files and use Lean to check your work."
    extra = []
    if paper:
        size = len((problem / PAPER_FILE).read_bytes())
        extra.append(f"The informal source is {about}, saved as {PAPER_FILE} in the project root ({size:,} bytes). "
                     f"Read it in order with read_file, starting at start_byte 0 and following each returned offset, "
                     "before you draft. Use the paper's own numbering when you report what is covered.")
    if prompt.strip():
        extra.append(("The informal source:\n" if drafting and not paper else "From the author of this job:\n") + prompt.strip())
    if drafting and files and len(files) > 1:
        extra.append("Distribute the declarations over the declared files as their names suggest (a later file may "
                     "import an earlier one); create no other files.")
    if spec.get("partial") or drafting:
        # The report is read by the author of the project, who knows nothing of the scaffolding.
        extra.append("Write your final note for the author of these files: what you did, what is checked and what "
                     "is open, in terms of their files and declarations. Leave out this workspace's own scaffolding "
                     "(Proofs/Challenge.lean, Proofs/Solution.lean, config.json, placeholder names).")
    if extra:
        args += ["--prompt", task + "\n\n" + "\n\n".join(extra)]
    return {"args": args, "files": ordered, "sources": {p: sources[p] for p in ordered}, "paper": about}


# -- Results -------------------------------------------------------------------------------

def _clip(text: str) -> str:
    return text if len(text) <= MAX_RESULT_FILE else text[:MAX_RESULT_FILE] + "\n-- [cut: the file is longer than is kept here]\n"


def declared(pool: Path, winner: Path | None = None) -> list[str]:
    """The run's proof paths, primary first (for a refutation, its generated solution file)."""
    paths = None
    projects = [pool / "source"]
    if winner is not None:
        projects.append(winner)
    for project in projects:
        try:
            names = json.loads((project / "proof-files.json").read_text(encoding="utf-8"))
        except FileNotFoundError:
            continue  # Legacy single-file runs have no manifest.
        except (OSError, ValueError) as error:
            raise JobError("Could not read proof-files.json.") from error
        if not isinstance(names, list) or not names or not all(
            isinstance(p, str) and p.endswith(".lean") and not any(part in ("", ".", "..") for part in p.split("/"))
            for p in names
        ) or len(set(names)) != len(names):
            raise JobError("Invalid proof paths in proof-files.json.")
        if paths is not None and paths != names:
            raise JobError("The source and winner disagree on proof-files.json.")
        paths = names
    return paths or [SINGLE]


def winner_files(project: Path, paths: list[str]) -> list[dict]:
    """Deliver all verified sources with their original characters and line endings."""
    files = []
    for path in paths:
        file = project / path
        if not file.is_file():
            raise JobError(f"The verified project is missing {path}.")
        try:
            with file.open(encoding="utf-8", newline="") as stream:
                text = stream.read(MAX_RESULT_FILE + 1)
        except (OSError, UnicodeError) as error:
            raise JobError(f"Could not read the verified source {path}.") from error
        if len(text) > MAX_RESULT_FILE:
            raise JobError(f"The verified source {path} exceeds the Web delivery limit of {MAX_RESULT_FILE:,} characters.")
        files.append({"path": path, "content": text})
    return files


def read_candidate(candidate, paths: list[str]) -> list[dict]:
    """[{path, content}] from a saved candidate: candidate.lean, or a candidate/ directory."""
    if not candidate or not paths:
        return []
    candidate = Path(candidate)
    out = []
    try:
        if candidate.is_dir():
            for path in paths:
                file = candidate / path
                if file.is_file():
                    out.append({"path": path, "content": _clip(file.read_text(errors="replace"))})
        elif candidate.is_file():
            out.append({"path": paths[0], "content": _clip(candidate.read_text(errors="replace"))})
    except OSError:
        pass
    return out


def collect(out: Path, log: str) -> dict:
    """What a finished run left: {"status": verified | reported | none, "files": [{path,
    content}], "report": text or None}. `none` still carries the lead's saved candidate and
    last words when there are any, so an unfinished run is not empty-handed."""
    pools = sorted((out / "store").glob("pool-*"))
    pool = pools[0] if pools else None
    paths = [SINGLE]
    if pool:
        try:
            for winner in sorted(pool.glob("results/**/winner/project")):
                files = winner_files(winner, declared(pool, winner))
                return {"status": "verified", "files": files, "report": lead_note(pool)}
            paths = declared(pool)
        except JobError as error:
            return {"status": "none", "files": [], "report": str(error)}
    reports = []
    for line in log.splitlines():
        if line.startswith("REPORT "):
            try:
                report = json.loads(Path(line[7:].strip()).read_text())
                if isinstance(report, dict):
                    reports.append(report)
            except (OSError, ValueError):
                continue
    if reports:
        notes = [r.get("note") or r.get("last_message") or "" for r in reports]
        text = notes[0] if len(notes) == 1 else "\n\n".join(f"## {r.get('label') or r.get('id')}\n{n}" for r, n in zip(reports, notes))
        return {"status": "reported", "files": read_candidate(reports[0].get("candidate"), paths), "report": text.strip() or None}
    result = lead_result(pool) if pool else {}
    return {"status": "none", "files": read_candidate(result.get("candidate"), paths),
            "report": (result.get("note") or result.get("last_message") or "").strip() or None}


def lead_result(pool: Path) -> dict:
    for file in sorted(pool.glob("attempts/attempt-*/result.json")):
        try:
            result = json.loads(file.read_text())
        except (OSError, ValueError):
            continue
        if isinstance(result, dict):
            return result
    return {}


def lead_note(pool: Path) -> str | None:
    return (lead_result(pool).get("note") or "").strip() or None


# -- The proof files as the agent edits them -------------------------------------------------

_PATCH_HEADER = "*** Update File: "


def patch_path(line: str) -> str | None:
    header = line.rstrip()
    return header[len(_PATCH_HEADER):] if header.startswith(_PATCH_HEADER) else None


def apply_patch(files: dict[str, str], patch: str) -> dict[str, str]:
    """Replay the Update File sections of a successful harness call."""
    changed: dict[str, str] = {}
    path, section = None, []

    def flush():
        if path is not None and section:
            source = changed.get(path, files.get(path))
            if source is None:
                raise ValueError(f"unknown file {path}")
            changed[path] = _patch_source(path, source, section)

    for line in patch.replace("\r\n", "\n").strip("\n").split("\n"):
        if line.startswith("*** ") and line.rstrip() != "*** End of File":
            flush()
            path, section = patch_path(line), []
        elif path is not None:
            section.append(line)
    flush()
    return changed


def _patch_source(path: str, source: str, section: list[str]) -> str:
    # Keep original terminators on context and untouched lines. Insertions use the
    # first ending in the source, independently of the patch's transport encoding.
    parts = re.split(r"(\r\n|\r|\n)", source)
    ending = parts[1] if len(parts) > 1 else "\n"
    lines = list(zip(parts[::2], parts[1::2]))
    if parts[-1]:
        lines.append((parts[-1], ending))
    texts = [text for text, _ in lines]
    edits = []
    cursor = 0
    anchor, rows = None, []

    def flush(eof=False):
        nonlocal cursor
        if not rows:
            return
        if anchor:
            match = _find(texts, [anchor], cursor)
            if match < 0:
                raise ValueError(f"context does not match {path}")
            cursor = match + 1
        old, new, context = [], [], []
        for line in rows:
            if line.startswith(" "):
                context.append((len(old), len(new)))
            if not line.startswith("+"):
                old.append(line[1:])
            if not line.startswith("-"):
                new.append((line[1:], ending))
        at = _find(texts, old, cursor, eof) if old else len(lines)
        if at < 0 and old[-1:] == [""]:
            old.pop()
            if new and new[-1][0] == "":
                new.pop()
            at = _find(texts, old, cursor, eof)
        if at < 0:
            raise ValueError(f"hunk does not apply to {path}")
        for old_offset, new_offset in context:
            if old_offset < len(old) and new_offset < len(new):
                new[new_offset] = lines[at + old_offset]
        edits.append((at, at + len(old), new))
        if old:
            cursor = at + len(old)

    for line in section:
        if line.startswith("@@"):
            flush()
            anchor, rows = line.rstrip()[3:], []
        elif line.rstrip() == "*** End of File":
            flush(eof=True)
            anchor, rows = None, []
        else:
            rows.append(line or " ")
    flush()
    for start, stop, replacement in reversed(sorted(edits, key=lambda edit: edit[0])):
        lines[start:stop] = replacement
    return "".join(text + sep for text, sep in lines)


def _find(lines: list[str], old: list[str], start: int, eof: bool = False) -> int:
    if not old:
        return start
    if eof:
        start = max(start, len(lines) - len(old))
    for normalize in (lambda s: s, str.rstrip, str.strip):
        want = [normalize(s) for s in old]
        for i in range(start, len(lines) - len(old) + 1):
            if [normalize(s) for s in lines[i:i + len(old)]] == want:
                return i
    return -1


class FileTracker:
    """The declared proof files of each attempt, followed through the trace's edit calls."""

    def __init__(self, sources: dict[str, str]):
        self.sources = dict(sources)
        self.attempts: dict[str, dict[str, str]] = {}
        self.unknown: dict[str, set[str]] = {}   # files whose content is no longer known

    def files(self, attempt: str) -> dict[str, str]:
        return self.attempts.setdefault(attempt, dict(self.sources))

    def edit(self, attempt: str, name: str, arguments: str) -> list[dict]:
        """Record a successful write_file or apply_patch; the files it changed, with their new
        content, [{path, content, sorries, lines}]."""
        try:
            args = json.loads(arguments or "{}")
        except ValueError:
            return []
        if not isinstance(args, dict):
            return []
        files, unknown = self.files(attempt), self.unknown.setdefault(attempt, set())
        changed: dict[str, str] = {}
        if name == "write_file":
            path, content = args.get("path"), args.get("content")
            if isinstance(path, str) and isinstance(content, str) and path in self.sources:
                changed[path] = content
                unknown.discard(path)
        elif name == "apply_patch" and isinstance(args.get("patch"), str):
            known = {p: t for p, t in files.items() if p not in unknown}
            try:
                changed = {p: t for p, t in apply_patch(known, args["patch"]).items() if p in self.sources}
            except ValueError:
                # The harness applied it (the call succeeded) but this copy has drifted.
                unknown.update(p for line in args["patch"].split("\n") if (p := patch_path(line)) in self.sources)
                return []
        files.update(changed)
        return [{"path": p, "content": t, "sorries": len(re.findall(r"\bsorry\b", t)), "lines": t.count("\n") + 1}
                for p, t in changed.items()]

    def seed(self, attempt: str, candidate: list[dict]) -> None:
        """Replace an attempt's files with a saved candidate (the truth at its end)."""
        files = self.files(attempt)
        for f in candidate:
            if f["path"] in self.sources:
                files[f["path"]] = f["content"]
                self.unknown.setdefault(attempt, set()).discard(f["path"])
