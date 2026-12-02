import { outline } from "../../lib/markdown.js";

function normalize(value) {
    return value.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
}

export function indexDocs(pages) {
    return pages.map(({ slug, title, markdown = "" }) => {
        const lines = markdown.split("\n");
        const headings = outline(markdown);
        const sections = headings.map((heading, i) => {
            const rows = lines.slice(heading.lineNumber + 1, headings[i + 1]?.lineNumber ?? lines.length)
                .filter((line) => line.trim() && !/^\s*```/.test(line))
                .map((line) => {
                    const text = line.replace(/^\s*(?:\?{3}|!{3})\+?(?:\s+\w+)?\s+"(.+)"\s*$/, "$1")
                        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[`*|]/g, " ").replace(/\s+/g, " ").trim();
                    const cell = line.trim().match(/^\|\s*([^|]+)\|/);
                    const label = cell ? normalize(cell[1].replace(/[`*]/g, "")) : "";
                    return { text, value: normalize(text), label };
                });
            return { anchor: heading.level === 1 ? "" : heading.id, heading: heading.text, value: normalize(heading.text), rows };
        });
        return { slug, title, name: normalize(title), path: normalize(slug.split("/").pop()), sections };
    });
}

export function searchDocs(index, query) {
    const phrase = normalize(query);
    if (!phrase) return [];
    const words = phrase.split(" ");
    function score(value) {
        if (value === phrase) return 3;
        if (value.includes(phrase)) return 2;
        return words.every((word) => value.includes(word)) ? 1 : 0;
    }
    const hits = [];
    for (const page of index) {
        let rank = Math.max(score(page.name), score(page.path)) * 4;
        let match = { anchor: "", heading: "", snippet: "" };
        for (const section of page.sections) {
            const headingRank = section.anchor ? score(section.value) * 3 : 0;
            if (headingRank > rank) {
                rank = headingRank;
                match = { anchor: section.anchor, heading: section.heading, snippet: "" };
            }
            for (const row of section.rows) {
                const rowRank = row.label === phrase ? 4 : score(row.value);
                if (rowRank <= rank) continue;
                rank = rowRank;
                const offset = row.value.indexOf(phrase);
                const start = Math.max(0, (offset >= 0 ? offset : row.value.indexOf(words[0])) - 35);
                match = { anchor: section.anchor, heading: section.anchor ? section.heading : "",
                    snippet: (start ? "…" : "") + row.text.slice(start, start + 125).trim() + (row.text.length > start + 125 ? "…" : "") };
            }
        }
        if (rank) hits.push({ slug: page.slug, title: page.title, rank, ...match });
    }
    return hits.sort((a, b) => b.rank - a.rank || a.title.localeCompare(b.title, undefined, { numeric: true }));
}
