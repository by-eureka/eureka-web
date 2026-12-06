// The page head sets the initial theme before paint. Both controls change the same preference.
export const theme = $state({ name: document.documentElement.dataset.theme || "dark" });

export function toggleTheme() {
    theme.name = theme.name === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = theme.name;
    try { localStorage.setItem("theme", theme.name); } catch { /* keep the choice for this page */ }
}
