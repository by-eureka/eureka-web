# Use the workbench and prover

Use **Check** when you have Lean code and want diagnostics. Use **Prove with Eureka** when you want an agent to work on a theorem, improve a proof or propose a formalization. An interactive check and a prover job have separate histories.

## Check a theorem

1. [Sign in with TACC](https://by-eureka.org/app/signin) and open the [workbench](https://by-eureka.org/app/). If prompted, choose **Just show me the editor**.
2. Pick an available environment that matches your file. The [environment catalog](https://by-eureka.org/app/environments) lists compilers, libraries and imports.
3. Paste the example below and choose **Check**. It should succeed. Change `2` to `3` and check again to see the diagnostic at the failing line.

```lean
example : 1 + 1 = 2 := by decide
```

If the sign-in page says it could not finish, choose **Sign in with TACC** again. The portal keeps the link you opened before signing in.

A file containing `sorry` can elaborate while still containing unfinished declarations. To check a proposed solution against a separate statement, use the Engine proof verification tool. [Engine tool guides](https://by-eureka.org/app/docs) · [Your tool runs](https://by-eureka.org/app/runs)

To check a project, open it in the workbench and choose **Tools → Check all files**. Each file uses the edits that were open when you started the check, including changes to modules it imports. Open **Problems** to see failures grouped by file. **Cancel** stops the remaining checks.

## Start a project from saved files

Open **Projects → New project**, enter a name and select the saved files to include. Use the arrows to set their order, then choose **Create**. Open the project’s **+ file** link to manage its files. [Projects](https://by-eureka.org/app/projects)

If a selected file was deleted, clear its checkbox and submit again. If Git setup is interrupted, choose **Retry Git setup**. After reopening the page, choose **Set up Git** on the saved project to finish its first version.

## Compare proof progress

Open a project and choose **Analyze now** to save its declarations and proof status. After editing and saving a proof, choose **Analyze again**. Under **Snapshots**, choose **compare** beside the earlier version to see which theorems changed. You can leave the project page while the analysis runs in the open workbench.

Choose **Graph** to follow a declaration to the proofs that use it. **Blueprint .md** exports the current declarations and dependencies. **Snapshot .json** includes their saved source locations and diagnostics.

Local imports use the saved Lean files in the project. If a file could not be analysed, expand **analysis problems** under **Theorems** to see the file and the reason.

## Submit a prover job

1. Open [Prove with Eureka](https://by-eureka.org/app/prove). If prompted, choose **Ask for access**. Prover approval is tied to your TACC username.
2. Check the serving status. If you need your own model, choose **Choose your model**, enter a gateway, model ID and API key, and wait for the connection check. The gateway must support the Responses API. A model key pays for prover work. An [Engine API key](https://by-eureka.org/app/api) is for calling Lean tools from a script.
3. Choose a proof workflow and paste the file below. Select `add_zero_demo` as the theorem and submit. The form shows the harness toolchain used for jobs.
4. Open the job from the list. Follow the agents, file versions and timeline. The finished job shows the proof or report, along with the files it produced.

```lean
import Mathlib

theorem add_zero_demo (n : Nat) : n + 0 = n := by sorry
```

| If your input is… | Choose a workflow |
| --- | --- |
| A theorem with missing proof steps | `autoprove`, `prove` or `checkpoint`. Use `disprove` for a search for a refutation. |
| An existing proof to shorten or reorganize | `golf` or `refactor`. Supply a proof that already checks. |
| Informal text, a paper or a proposed statement | `draft`, `formalize` or `autoformalize`. Review the proposed Lean against the source. |
| Code to inspect or explain | `review`, `diagnose` or `learn`. Read the report. |

## Read the result

**Verified** means the independent verifier accepted the submitted candidate against the supplied statements. **Reported** means there is a report, draft or inconclusive result to inspect. **Failed** and **Cancelled** jobs can still have a saved candidate. Check its status before reusing it. [Your proofs](https://by-eureka.org/app/proofs)

Under **Lean files**, select a version to see the source at that edit. When Lean checked the file before its next edit in the same attempt, the version shows the error count. Choose **Show the file as it stands** to return to the delivered result.

In a proof timeline, expand a Lean check to read its commands and diagnostics. A dot marks a response without a Lean verdict. A shortened preview keeps the verdict that Beam returned.

## Review project changes

Open a project from [Projects](https://by-eureka.org/app/projects). Saving a file records a project commit. You can switch tabs while a save finishes. Further edits stay in their own tab as an unsaved draft. If someone edits the same file after you open it, saving or deleting it from the Explorer reports a conflict. Copy any draft you want to keep, then review the latest file before retrying.

To share one proof separately, choose **File → Save a copy…**. The personal copy starts private. **Make public** lets other signed-in TACC users read the saved copy. **Make private** revokes that public access. Files in a Git project follow the project’s sharing settings.

Select a declaration, passage or file and choose **Ask Eureka** in the workbench. The job starts from the project revision you saw. Its edits go to a thread branch. While the request is sending, **Dismiss** closes the dialog. You can find the submitted request in the project’s **Eureka** tab. Open **Review** to compare the suggestion with the current project, inspect any changed statement, and choose which changes to accept. Accepting writes a new commit. If the project owner enables automatic acceptance, qualifying verified proofs and golfs can be committed when the affected files still match.

For a paper, add it under **Sources**, select a passage and choose **Formalize this**. The dialog shows the selected source blocks. If someone edits the passage before you send it, reload the source and select it again. Check that the proposed statement expresses the passage before accepting it. Under **Sources**, select a linked declaration to open its line in the Lean file. A partial acceptance links only new declarations in the changes you kept.

Open **Versions** to inspect Git history. The file checkbox narrows the list to commits that changed the selected file. **Restore this version** restores the whole project as a new commit. If someone saves first, Eureka refreshes the history so you can review the new revision before retrying.

## Get help

If a job waits, check your approval, model settings and [service status](https://by-eureka.org/app/status). To report a problem, include the page, the step you tried and the result you saw. The landing page lists the project contacts. [Contact Eureka](https://by-eureka.org/#contact-title)
