// Some archives contain source at write_file start as well as its completion.
// Use the recorded result when available and discard a rejected write before
// matching diagnostics, so the previous file remains eligible for its check.
function redundantWrites(events) {
    const open = new Map();
    const skip = new Set();
    for (const { event, attempt, seq, data } of events) {
        if (event === "attempt_end") open.delete(attempt);
        if (data?.name !== "write_file" || data.call_id == null) continue;
        if (event === "tool_start" && typeof data.content === "string") {
            if (!open.has(attempt)) open.set(attempt, new Map());
            open.get(attempt).set(data.call_id, seq);
        } else if (event === "tool") {
            const calls = open.get(attempt);
            const start = calls?.get(data.call_id);
            if (start !== undefined) {
                skip.add(data.error || (Array.isArray(data.changed) && data.changed.length) ? start : seq);
                calls.delete(data.call_id);
            }
        }
    }
    return skip;
}

// Worker events are ordered by seq. Each attempt edits its own copy of the project.
export function fileVersions(events, singlePath) {
    const skip = redundantWrites(events);
    const versions = [];
    const attempts = new Map();
    for (const { event, attempt, seq, ts, data } of events) {
        if (event === "attempt_end") attempts.delete(attempt);
        if ((event !== "tool" && event !== "tool_start") || skip.has(seq)) continue;
        const { name, summary, call_id: call } = data ?? {};
        if (!["lean_sync", "write_file", "apply_patch"].includes(name)) continue;
        if (!attempts.has(attempt)) attempts.set(attempt, { pending: new Map(), syncs: new Map() });
        const { pending, syncs } = attempts.get(attempt);
        if (name === "lean_sync") {
            if (event === "tool_start") {
                syncs.set(call, seq);
                continue;
            }
            const version = pending.get(summary?.path ?? singlePath);
            if (!data.error && version && version.seq < (syncs.get(call) ?? seq) && Number.isInteger(summary?.errors)) {
                version.verdict = summary;
                pending.delete(version.path);
            }
            syncs.delete(call);
            continue;
        }

        // Older workers stored write_file's source at the start of the call.
        let changes = Array.isArray(data.changed) ? data.changed : [];
        if (event === "tool_start" && name === "write_file" && typeof data.content === "string") {
            let path = summary?.path;
            if (!path) {
                try { path = JSON.parse(data.arguments).path; } catch { /* Older traces trim arguments. */ }
            }
            path ??= singlePath;
            if (path) changes = [{ path, content: data.content }];
        }
        if (data.error) continue;
        // A successful edit can leave an unknown file if the worker could not replay its patch.
        if (event === "tool") {
            for (const path of summary?.paths ?? []) pending.delete(path);
            if (summary?.path) pending.delete(summary.path);
        }
        for (const change of changes) {
            if (typeof change?.path !== "string" || typeof change.content !== "string") continue;
            const { path, content } = change;
            const version = { seq, key: `${seq}:${path}`, ts, path, content,
                sorries: change.sorries ?? (content.match(/\bsorry\b/g) ?? []).length, verdict: null };
            versions.push(version);
            pending.set(path, version);
        }
    }
    return versions;
}
