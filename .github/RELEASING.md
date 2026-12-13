# Multi-Harness Hub Release and Maintenance Guide

Source code is maintained in the GitHub repository [`La5zY/multi-harness-hub`](https://github.com/La5zY/multi-harness-hub). Both extension registries publish under the canonical extension ID `open-harness.multi-harness-hub`. When handing over maintenance, verify GitHub repository write access, Microsoft Visual Studio Marketplace publisher access, and Open VSX namespace ownership separately. Always preserve `publisher` and `name` in `package.json` so existing users receive seamless in-place updates.

## Install Channels and Publishing Credentials

- **Install Channels**: Search `@id:open-harness.multi-harness-hub` in the VS Code Extensions view to install from the Microsoft Marketplace, or download the `.vsix` asset from [GitHub Releases](https://github.com/La5zY/multi-harness-hub/releases/latest) and choose **Extensions -> ... -> Install from VSIX...**.
- **Microsoft Marketplace**: Sign in to the [Visual Studio Marketplace Publisher Portal](https://marketplace.visualstudio.com/manage) with the publisher owner's personal Microsoft account, select the **Microsoft Account** directory, choose **Open Harness** (`open-harness`), and open **Trusted Publishing -> Manage**. The **Multi-Harness Hub releases** policy is bound to `La5zY/multi-harness-hub` and `.github/workflows/publish-marketplace.yml`. Routine releases exchange short-lived OIDC credentials automatically in GitHub Actions without storing any `VSCE_PAT` locally or in GitHub Secrets. Update the Trusted Publishing policy whenever the repository or workflow filename changes.
- **Open VSX** uses the Actions secret `OVSX_PAT`. The [namespace](https://open-vsx.org/api/open-harness) is verified. The [initial claim](https://github.com/EclipseFdn/open-vsx.org/issues/17007) is closed. The public [2.0.0](https://open-vsx.org/api/open-harness/multi-harness-hub/2.0.0) and [2.1.0](https://open-vsx.org/api/open-harness/multi-harness-hub/2.1.0) VSIX files matched their GitHub Release SHA-256 digests on 2026-12-12.
- **Open VSX Token Rotation**: Generate a new token in [Open VSX Access Tokens](https://open-vsx.org/user-settings/tokens), update `OVSX_PAT` in [Repository Actions Secrets](https://github.com/La5zY/multi-harness-hub/settings/secrets/actions), confirm a successful release run, and revoke the old token.

## Cutting a Release

1. Branch from current main. Update `package.json`, `CHANGELOG.md` and both guides. Capture screenshots with sample data and check the absolute HTTPS image URLs used by the Marketplace.
2. Run `npm run package:marketplace` and test the package in a clean profile with `node test/ui/installedExtension.ui.test.js dist/*.vsix` in a checkout containing only the intended VSIX. To test an upgrade pass the previous public VSIX first and the new one second. The prepublish hook runs the full regression suite.
3. Open a PR targeting `main`. Check the platform tests, packaged extension startup, UI runs and CodeQL before merging. Both tag and manual publication run the security-and-quality suite on the release commit. A missing report, missing required rules, failed analysis or any finding blocks publication.
4. Fast-forward local `main` to the verified merge and tag the exact version. Pushing the tag starts [both store jobs](https://github.com/La5zY/multi-harness-hub/actions/workflows/publish-marketplace.yml). For a single-store retry choose **Run workflow**, select the same tag and choose the affected registry.

```sh
tag="v$(node -p 'require("./package.json").version')"
git tag "$tag" && git push origin "$tag"
```

5. Download the tag run's `release-vsix` artifact and compare the published content on [Microsoft Marketplace](https://marketplace.visualstudio.com/items?itemName=open-harness.multi-harness-hub) and [Open VSX](https://open-vsx.org/extension/open-harness/multi-harness-hub). Verify the publisher, version, README images and package entries. A duplicate-upload message alone cannot verify availability. Attach the tag artifact to the [GitHub Release](https://github.com/La5zY/multi-harness-hub/releases) and include its SHA-256 in the notes.

```sh
gh run download "$RUN_ID" --name release-vsix --dir release
gh release create "$tag" release/*.vsix --verify-tag --title "$tag" --notes-file release-notes.md
```

## Troubleshooting and Rollbacks

- Open **Actions -> Package and publish extension** ([workflow runs](https://github.com/La5zY/multi-harness-hub/actions/workflows/publish-marketplace.yml)) to inspect the commit, tag, SHA-256 digest, and per-registry job logs. Fix test or tag mismatches before re-tagging; for authentication failures, inspect OIDC Trusted Publishing settings or `OVSX_PAT`. If only one registry failed, check whether the version was already accepted before re-running failed jobs or dispatching that single target.
- The Microsoft Marketplace OIDC step exchanges credentials first and skips duplicate versions gracefully (`--skip-duplicate`, logging `Skipping publish` when the target version is already live; see [`v2.0.0` verification run](https://github.com/La5zY/multi-harness-hub/actions/runs/48465908128)).
- If a published release introduces a regression, revert or fix the issue on `main`, bump the patch version, document the fix in `CHANGELOG.md`, and publish a new patch tag so users receive the fix automatically through standard VS Code extension updates.
