import { defineConfig } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";
import { svelte } from "@sveltejs/vite-plugin-svelte";

export default defineConfig({
    plugins: [svelte()],
    optimizeDeps: {
        include: [
            "@codemirror/autocomplete", "@codemirror/commands", "@codemirror/language", "@codemirror/lint",
            "@codemirror/search", "@codemirror/state", "@codemirror/view", "@lezer/highlight",
            "@supabase/supabase-js", "katex",
        ],
    },
    test: {
        include: ["test/**/*.component.test.js"],
        browser: {
            enabled: true,
            headless: true,
            provider: playwright({ launchOptions: { executablePath: process.env.CHROME_BIN || undefined } }),
            instances: [{ browser: "chromium" }],
        },
        coverage: {
            provider: "v8",
            include: ["src/**/*.svelte", "src/**/*.svelte.js", "src/app/editor/{setup,abbreviation-ext,completion}.js"],
            thresholds: {
                "src/app/editor/abbreviation-ext.js": { lines: 100, functions: 100 },
                "src/app/editor/setup.js": { lines: 100, functions: 100 },
                "src/app/editor/completion.js": { lines: 100, functions: 100 },
                "src/app/editor/LeanEditor.svelte": { lines: 100, functions: 100 },
                "src/app/components/Field.svelte": { lines: 100 },
                "src/app/components/ToolPanel.svelte": { lines: 100 },
                "src/app/routes/Api.svelte": { lines: 100, functions: 100 },
                "src/app/components/ApiKeys.svelte": { lines: 100, functions: 100 },
                "src/app/components/Snippets.svelte": { lines: 100, functions: 100 },
                "src/app/routes/Docs.svelte": { lines: 100, functions: 100 },
                "src/app/routes/Environments.svelte": { lines: 100 },
                "src/app/routes/Files.svelte": { lines: 100, functions: 100 },
                "src/app/routes/Workbench.svelte": { lines: 83, functions: 75 },
                "src/app/components/Explorer.svelte": { lines: 96 },
                "src/app/components/Results.svelte": { lines: 100, functions: 100 },
                "src/app/components/Messages.svelte": { lines: 100, functions: 100 },
                "src/app/components/SourcePane.svelte": { lines: 100 },
                "src/app/components/Review.svelte": { lines: 100 },
                "src/app/components/EurekaRail.svelte": { lines: 100, functions: 100 },
                "src/app/components/AskBox.svelte": { lines: 100 },
                "src/app/components/ModelKey.svelte": { lines: 100 },
                "src/app/routes/Status.svelte": { lines: 100, functions: 100 },
                "src/app/components/ProverStatus.svelte": { lines: 100 },
                "src/app/routes/Job.svelte": { lines: 78 },
                "src/app/routes/Runs.svelte": { lines: 100 },
                "src/app/routes/RunDetail.svelte": { lines: 100 },
                "src/app/routes/Proofs.svelte": { lines: 100 },
                "src/app/routes/Projects.svelte": { lines: 100, functions: 100 },
                "src/app/routes/Project.svelte": { lines: 76 },
                "src/app/routes/Prove.svelte": { lines: 100, functions: 100 },
            },
            reporter: ["text-summary", "json-summary", "lcovonly"],
            reportsDirectory: "coverage/components",
        },
    },
});
