# Updates

The daemon (`penny-cua serve`, which the service runs) checks for a newer release two minutes after it starts and then every `update.intervalHours` (24). `penny-cua update` does the same on demand, `update --check` only looks, and `update --rollback` undoes the last one. Set `"autoUpdate": false` to turn the automatic checks off, or `update.pin` to stay on a version.

Two install types can update themselves; anything else (a copied directory, a project dependency, an `npx` copy, a package manager) is left alone and `doctor` says so. A global npm install updates only when the service's user can write to the npm prefix; with Node installed system-wide (`/usr/lib/node_modules`, as on Raspberry Pi OS) set an user prefix (`npm config set prefix ~/.npm-global`) or update by hand.

| | Global npm install | From-source git checkout |
| --- | --- | --- |
| Stable channel | the `latest` dist-tag | the newest `vX.Y.Z` tag |
| Edge channel | the `next` dist-tag | the newest commit on the remote's default branch |
| Verification | tarball checksum against the registry, `npm audit signatures`, and the provenance attestation, which every release must have and which has to name this exact package and version (`pkg:npm/penny-cua@x.y.z`, unscoped), cover that tarball, and have been built from this repository by `.github/workflows/publish.yml` | signed tags are checked with `git verify-tag`; with `update.verify: "require"` an unsigned tag is refused |
| Staging | tarball installed under `~/.penny-cua/update` | a git worktree under `.update/`, built with `pnpm install --frozen-lockfile` and `pnpm run build`; without pnpm the update stops with a message explaining how to install pnpm, and `doctor` warns beforehand |
| Swap | `npm install -g` of the verified tarball | `git merge --ff-only`, then `dist` and `node_modules` renamed into place |
| Rollback copy | the previous package directory | the previous commit and build output |

## Safety

* **Never mid-task.** The update waits until no task is running, waiting for input or queued, and checks again after building the new version. If a task starts in between it tries again later.
* **Nothing is touched until the new version is proven.** It is installed in a staging area, and its `self-test` (starts, accepts your current config) has to pass there first. Local changes, a checkout that cannot fast-forward, a checksum mismatch or a failed signature stop the update and leave the installed copy alone.
* **Health check after the swap.** The installed copy runs the same self-test; if it fails, the previous version is restored at once.
* **Crash-loop guard.** After an update the new version has to stay up for a minute. If it fails to start three times, the next start restores the previous version (and the service manager starts that). A new version that cannot even be loaded cannot run this check, which is what the post-swap test is for.
* **Restart.** Under the service the daemon exits with status 75 after an update, and `Restart=on-failure` or launchd's `KeepAlive` starts the new version; running tasks resume. Outside a service it only logs that a restart is needed.

`penny-cua doctor` shows the install type, the channel, the last check and whether an update is still awaiting confirmation. The first stable release has to be published (npm) or tagged (git) before there is anything to update to.
