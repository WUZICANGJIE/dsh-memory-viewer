# Memory Viewer

[简体中文](../README.md) · **English**

See what Hindsight remembers, check the source documents and browse pages in the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) sidebar. The viewer never edits stored memories.

![Memory list and detail view with sample records](images/overview.png)

## Install

You need a DSH owner session to view content, even on localhost.

```sh
dsh plugin --profile web add dsh-memory-viewer
```

Restart DSH and reload the page.

## Get started

1. Open **Plugins → Memory Viewer → Settings** or click the gear in the **Memory** panel. Older DSH versions show the form directly on the plugin details page. Set the Hindsight URL, API token and default bank if needed. Click **Save and test**.
2. Open **Memory** in the sidebar and select a record. You can also read workspace files such as `AGENTS.md` under **Instructions** without connecting to Hindsight.

## What do the switch and icon mean?

With the [Hindsight integration](https://www.npmjs.com/package/@vectorize-io/hindsight-coding-agents) installed, open **Memory** and use the **Hindsight** switch to the right of the tabs. It controls the integration for the entire Web profile. The viewer stays available when the switch is off. The icon beside the workspace name in a new chat shows that workspace’s memory policy, not server health. Neither control changes workspace rules.

**If you turn Hindsight back on and resume a chat, it may upload earlier messages, including those sent while it was off.** The default bank only sets the initial view. Limit access with a token scoped to the intended banks.

---

[npm](https://www.npmjs.com/package/dsh-memory-viewer) · [MITNC-1.0 (MIT + NO CLAUDE)](https://github.com/WUZICANGJIE/dsh-memory-viewer/blob/main/LICENSE)

AI wrote the code. It has not had a full security audit.
