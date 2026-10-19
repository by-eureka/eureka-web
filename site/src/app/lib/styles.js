// Class strings shared by the workbench. Denser than /app/: 32 px controls,
// small radii, hairline borders. Every colour is a palette variable so light
// mode (app.css) remaps them.
export const focus = "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky-400";

// Inputs
export const input = "block h-8 w-full rounded-md border-0 bg-white/5 px-2.5 text-sm text-white ring-1 ring-white/10 placeholder:text-zinc-600 ring-inset focus:ring-2 focus:ring-sky-400 focus:outline-none disabled:opacity-60";
export const select = input + " pr-7 appearance-none wb-select";
export const textarea = "block w-full rounded-md border-0 bg-zinc-950/80 p-2.5 font-mono text-[13px] leading-5 text-zinc-100 ring-1 ring-white/10 placeholder:text-zinc-600 ring-inset focus:ring-2 focus:ring-sky-400 focus:outline-none";
export const checkbox = "size-4 rounded border-white/20 bg-white/5 accent-sky-400 " + focus;

// Buttons
export const btn = "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md border border-white/10 bg-white/[0.03] px-2.5 text-sm font-medium text-zinc-200 transition hover:border-white/20 hover:bg-white/[0.07] hover:text-white disabled:cursor-not-allowed disabled:opacity-50 " + focus;
export const primary = "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md bg-white px-3 text-sm font-semibold text-zinc-900 transition hover:bg-zinc-200 disabled:cursor-not-allowed disabled:opacity-50 " + focus;
export const ghost = "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-sm text-zinc-400 transition hover:bg-white/5 hover:text-white disabled:cursor-not-allowed disabled:opacity-50 " + focus;
export const icon = "inline-flex size-8 shrink-0 items-center justify-center rounded-md text-zinc-400 transition hover:bg-white/5 hover:text-white disabled:opacity-50 " + focus;
export const danger = "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md border border-rose-400/30 px-2.5 text-sm font-medium text-rose-300 transition hover:bg-rose-400/10 disabled:opacity-50 " + focus;
export const link = "rounded text-sky-300 underline-offset-2 hover:text-sky-200 hover:underline " + focus;
export const small = "inline-flex h-7 items-center rounded px-1.5 text-xs text-zinc-400 transition hover:bg-white/5 hover:text-white " + focus;
export const menuItem = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm text-zinc-200 hover:bg-white/[0.07] hover:text-white disabled:opacity-50 " + focus;

// Surfaces
export const card = "rounded-lg border border-white/10 bg-white/[0.02]";
export const panel = "rounded-lg border border-white/10 bg-zinc-950/40";
export const kbd = "inline-flex h-5 min-w-5 items-center justify-center rounded border border-white/15 bg-white/5 px-1 font-mono text-[10px] text-zinc-400";

// Badges: tone in emerald | rose | amber | sky | zinc | fuchsia
export function badge(tone = "zinc") {
    const tones = {
        emerald: "bg-emerald-400/10 text-emerald-300 ring-emerald-400/30",
        rose: "bg-rose-400/10 text-rose-300 ring-rose-400/30",
        amber: "bg-amber-300/10 text-amber-300 ring-amber-300/30",
        sky: "bg-sky-400/10 text-sky-300 ring-sky-400/30",
        fuchsia: "bg-fuchsia-400/10 text-fuchsia-400 ring-fuchsia-400/20",
        zinc: "bg-zinc-400/10 text-zinc-300 ring-zinc-400/20",
    };
    return "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ring-1 ring-inset " + (tones[tone] ?? tones.zinc);
}

// Table bits
export const th = "px-3 py-2 text-left text-[11px] font-semibold tracking-wide text-zinc-500 uppercase";
export const td = "px-3 py-2 align-top text-sm text-zinc-300";
