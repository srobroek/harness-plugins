# Publishing to npm

Publish from CI through trusted publishing (OIDC). Publish from a laptop only to create a new package.

## A new package

A workflow cannot create a package, so a person publishes its 1.0.0 by hand. npm supports trusted publishing only for a package that already exists. Until then, the workflow's OIDC publish fails with `E404 Not Found - PUT`. semantic-release tags the version before it publishes. When the publish fails, it does not retry, because the tag already exists.

1. Log in with the commands below. The second checks the login:

   ```sh
   npm login --auth-type=web
   npm whoami
   ```

   `npm whoami` must print your username. A stale `_authToken` in `~/.npmrc` also gives `E404` on `PUT`, since npm reports a missing permission as not found.
2. Publish the tagged version from a clean checkout of the tag:

   ```sh
   npm publish <dir> --access public --provenance=false
   ```

   Turn provenance off on a laptop. `publishConfig.provenance: true` works only inside a supported CI provider. Elsewhere npm stops with `EUSAGE Automatic provenance generation not supported for provider: null`.
3. Link the package to the workflow that publishes it:

   ```sh
   npm trust github <package> --repo <owner>/<repo> --file <workflow>.yml --allow-publish
   npm trust list <package>
   ```

   - `npm trust` needs npm 11.15 or later and 2FA on the account.
   - A granular token that bypasses 2FA does not work. Use a web login.
   - `--file` takes the file name of the caller workflow, not of a reusable workflow it calls.
   - npm keeps one trust configuration per package. To change it, run `npm trust revoke --id <id> <package>` first.
   - For many packages, pass `--yes` and loop. The first 2FA prompt lets you skip 2FA for 5 minutes, and a 2-second sleep between calls avoids rate limits.

## Later versions

- The workflow needs `id-token: write`. A token-free publish needs npm 11.5.1 or later in the job.
- Store no `NPM_TOKEN`. npm uses a stored token before OIDC, and you must rotate it.
- Keep `publishConfig.provenance: true`, so that each CI publish carries a provenance statement.
- Check the result with `npm view <package> version` and with the provenance badge on the package page.

## When it fails

| Error | Cause | Fix |
|---|---|---|
| `E404 Not Found - PUT` in CI | The package does not exist yet, or the trust names another workflow file | Publish by hand once, then check `npm trust list` |
| `E404 Not Found - PUT` on a laptop | No valid login | `npm login --auth-type=web`, then `npm whoami` |
| `EUSAGE ... provider: null` | Provenance outside CI | `--provenance=false` for the manual publish |
| `E403` | The version already exists, or the account lacks write access to the scope | Bump the version, or have a scope owner add you |
