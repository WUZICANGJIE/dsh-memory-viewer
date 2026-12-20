# Memory Viewer

A read-only [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) sidebar for browsing Hindsight memories, source documents, synthesized pages, and DSH workspace instructions.

```sh
dsh plugin --profile web add dsh-memory-viewer
```

Restart DSH and refresh the page. Open **Memory Viewer → Settings** to set the Hindsight URL, token, and default bank if needed. Workspace instructions do not require Hindsight.

**Viewer reads require a DSH owner session**, including on localhost. Use a Hindsight token scoped to the banks you intend to show. The default bank only sets the initial selection. Tested on DSH `0.2.2-rc.5`.

For failures, look for `[memory-viewer]` in DSH host stderr. Each warning contains only fixed `purpose`, `stage`, and `code` labels.

Development: Node.js 22+, `npm ci`, `npm test`. Run `npm run build` after changing the frontend.

Entirely vibe-coded: the code was written by AI and has not been fully security-audited. Licensed under [MITNC-1.0 (MIT + NO CLAUDE)](LICENSE) starting with 0.2.0.
