# Memory Viewer

Browse Hindsight memories, source documents, pages, and workspace instructions in the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) sidebar. The viewer never edits stored memories.

```sh
dsh plugin --profile web add dsh-memory-viewer
```

Restart DSH and refresh the page. Open **Memory Viewer → Settings** to set the Hindsight URL, token, and default bank if needed. Workspace instructions do not require Hindsight.

With the [Hindsight integration](https://www.npmjs.com/package/@vectorize-io/hindsight-coding-agents) installed, the switch next to **Memory** turns that integration on or off for the entire Web profile. The icon beside the workspace name on the new chat screen shows its policy, not server health. Neither control edits workspace rules. Resuming a conversation after re-enabling Hindsight can upload earlier turns, including those sent while it was off.

**Viewer reads require a DSH owner session**, including on localhost. Use a Hindsight token scoped to the banks you intend to show. The default bank only sets the initial selection.

For failures, look for `[memory-viewer]` in DSH host stderr. Each warning contains only fixed `purpose`, `stage`, and `code` labels.

Development: Node.js 22+, `npm ci`, `npm test`. Run `npm run build` after changing the frontend.

Entirely vibe-coded: the code was written by AI and has not been fully security-audited. Licensed under [MITNC-1.0 (MIT + NO CLAUDE)](LICENSE) starting with 0.2.0.
