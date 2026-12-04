# DSH Memory Viewer

A read-only [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) sidebar for browsing Hindsight memories, source documents, synthesized pages, and DSH workspace instructions.

There is no npm release yet. From a checkout, run `npm pack --ignore-scripts` and pass the resulting `.tgz` file's absolute path to `dsh plugin --profile web add`.

Restart DSH and refresh the page. Open **Memory viewer → Settings** to set the Hindsight URL, token, and default bank if needed. Workspace instructions do not require Hindsight.

**Viewer reads require a DSH owner session**, including on localhost. Use a Hindsight token scoped to the banks you intend to show. The default bank only sets the initial selection. Tested on DSH `0.2.2-rc.5`.

Development: Node.js 22+, `npm ci`, `npm test`. Run `npm run build` after changing the frontend.

Entirely vibe-coded: the code was written by AI and has not been fully security-audited. [MIT](LICENSE).
