# Project instructions

## Versioning and npm releases

- Whenever a releasable change (fix, perf improvement, or feature) is prepared for or merged to `main`, bump `version` in both `package.json` and `package-lock.json` (`npm version X.Y.Z --no-git-tag-version`) so `main` does not stay ahead of npm on an old version.
- Run `npm test`, `python3 .github/scripts/test_pack_gate.py`, and verify `npm pack --ignore-scripts` against `.github/scripts/pack_gate.py` before pushing.
- Publishing runs via `.github/workflows/publish.yml` (npm Trusted Publishing) on stable `vX.Y.Z` tags reachable from `origin/main` whose version matches `package.json`. After `main` is updated and approved, push the matching `vX.Y.Z` tag and verify `dsh-memory-viewer@X.Y.Z` on npm. Never push or tag without explicit approval.
