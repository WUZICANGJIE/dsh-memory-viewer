# Memory Viewer

Read Hindsight records and workspace instructions in DSH Web. The viewer never edits stored memories.

## Source and behavior

- `index.js` owns host routes and credentials. `shared/routes.js` defines the endpoints. Edit `src/client/` and run `npm run build` to regenerate `client.js`.
- Use exact owner-only DSH routes, including on localhost. Reject restricted peers before credential lookup, upstream requests or file reads. The default bank is not an access list.
- Keep the Hindsight switch at the right of the viewer tabs, never in the sidebar. Opening Memory must not toggle Hindsight. The switch covers the Web profile; the icon describes workspace policy, not server health. Neither edits workspace rules.
- Show one icon between the current workspace name and chevron, never in workspace lists. Resolve the main directory through `registry.environments.mainDirectory`. A failed lookup means unknown.
- Recheck policy when the main directory changes under the same workspace ID. Never send local paths in the policy request or response.

## Changes and documentation

- Target only the latest DSH Web release (currently 0.4). Use its public APIs. Remove old host shims, not saved settings, permission checks or recovery from service failures.
- Reproduce bugs first. For performance changes, compare the published and packed builds on the same workload. Prefer clear, maintainable code over smaller diffs or faster benchmarks. Skip optimizations that require new cache invalidation, private host APIs or extra lifecycle state.
- Use DSH controls and theme tokens. Update Chinese and English UI copy together wherever both are supported. Verify changed controls in a browser in light and dark themes, not just in DOM mocks.
- Keep [Chinese](README.md) and [English](docs/README.en.md) aligned and linked. Write for first use; keep license, attribution and data-sharing notices. Keep the English file under `docs/` to avoid npm auto-packing a second root README. Refresh `docs/images/overview.png` from the real UI with sample data after material visual changes.
- Use synthetic credentials and local fixtures. No real accounts, billed calls or telemetry by default. Only log sanitized failure categories, never content, IDs, raw errors or credentials.

## Verification

- Install with `npm ci --ignore-scripts`. Run `npm test` and `python3 .github/scripts/test_pack_gate.py`. Validate the real archive with `python3 .github/scripts/pack_gate.py --root . --tarball <archive.tgz>`.
- Test the packed `.tgz` on the latest running DSH Web in disposable profiles. Check fresh install, hot update from npm’s previous release, saved settings and a cold restart. Exercise the changed action, not just activation.
- Check owner and restricted access, independent sidebar actions, and a same-ID directory reorder from allowed to excluded and back. Check both the API result and the visible icon.

## Releases

- Preparing a runtime change for `main`? Bump `package.json` and `package-lock.json` together with `npm version patch --no-git-tag-version` for fixes, compatibility, tuning and small features. Do not follow DSH version numbers.
- Discuss larger features, major refactors or breaking changes before choosing a larger version bump. No separate release for documentation, tests alone or compatibility checks that change no runtime behavior.
- Never push, tag, publish or change a live installation without explicit approval. A stable `vX.Y.Z` tag on an approved `main` commit triggers npm Trusted Publishing.
- Use the validation-only run of `.github/workflows/publish.yml` on `main` before tagging. Verify `dsh-memory-viewer` at the exact version and `latest` against the approved tarball. Retry registry reads, not publication.
