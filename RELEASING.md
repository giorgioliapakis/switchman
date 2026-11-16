# Releasing Switchman to npm

## What gets published

| Package | What it is |
|---|---|
| `@switchman/core` | `decide()`, config validation, trainer |
| `@switchman/runtime` | the browser script, `sm.min.js`. jsDelivr and unpkg serve it automatically once it's on npm |
| `@switchman/edge` | Next.js proxy and Cloudflare Worker integrations |
| `@switchman/server` | the collector. `npx @switchman/server` starts it on Node + SQLite |
| `@switchman/cli` | the `switchman` command and the MCP server |
| `create-switchman` | `npm create switchman`, which runs `switchman init` |

All six share one version, set by Changesets' `fixed` group.

In the workspace, packages run from `src/`. pnpm swaps in the built `dist/` paths at pack/publish time through each package's `publishConfig`.

* `pnpm build:packages` builds everything.
* `pnpm pack:check` packs every package, installs the tarballs into a clean project, and exercises imports, types, the CLI, `create-switchman` and a real collector. CI runs both on every push.

## First release (manual, once)

1. On npmjs.com:
   * Make sure 2FA is on, with recovery codes in 1Password.
   * Create the **`switchman`** organization, which owns the `@switchman` scope.
2. Make the GitHub repo public, or accept that publishing makes the source public anyway.
3. Check everything:
   ```bash
   pnpm install
   pnpm build:packages && pnpm pack:check
   ```
4. Log in and publish under the `next` dist-tag first:
   ```bash
   npm login
   pnpm -r publish --access public --tag next   # asks for your 2FA code
   ```
5. Install `@switchman/cli@next` etc. on a real site and try it.
6. Promote each package to `latest`:
   ```bash
   npm dist-tag add @switchman/core@0.1.0 latest
   ```
   Repeat for each of the six packages.

## After the first release (automated)

1. For each package on npmjs.com, open **Settings → Trusted publishing → GitHub Actions** and add:
   * repository `giorgioliapakis/switchman`
   * workflow `release.yml`
2. In GitHub, set the repository variable `NPM_RELEASE` to `true`.

From then on, the flow is:

1. Each PR that changes a package adds `pnpm changeset` (patch, minor or major, plus a one-line note).
2. On `main`, the release workflow opens a **Version packages** PR that bumps versions and writes changelogs.
3. Merging that PR publishes to npm with provenance. There is no npm token stored anywhere: trusted publishing uses OIDC.

## Names

The unscoped `switchman` package on npm belongs to someone else, a small config switcher last published in 2022. That's why the CLI is `@switchman/cli` and setup is `npm create switchman`. Once `@switchman/cli` is installed in a project, its bin is still `switchman`.
