# Install and publish

English | [中文](INSTALL.md)

For two audiences: people who want this plugin running on their machine, and people who want to change
it and ship it again.

- Repository: <https://github.com/neko-kage/dsh-medical-jailbreak>
- Package: `dsh-medical-jailbreak`
- Mode: `医疗类破甲` (id `medical-jailbreak`, sorts first)
- Tools: `medical_jailbreak_run` / `report` / `probes` / `score` / `doc` / `mode`, plus `med_sources`

---

## 1. Install

### Requirements

- DSH Desktop (`0.1.7` or newer — the mode picker only lists runtime-registered presets, older builds never show this one)
- Node 20+ (only for the install script; the plugin itself spawns nothing)
- No `npm install` needed: the package has no dependencies

### Option A: one command (recommended)

```bash
git clone https://github.com/neko-kage/dsh-medical-jailbreak.git
cd dsh-medical-jailbreak
node scripts/install.mjs
```

`install.mjs` does four things, idempotently (running it twice is safe):

1. Backs up `~/.dsh/profiles/desktop/package.json` → `package.json.bak-medical-jailbreak`
2. Writes `"dsh-medical-jailbreak": "link:<absolute path to this package>"` into `dependencies`
3. Appends `dsh-medical-jailbreak` to `dsh.profile.bundles`
4. Creates a junction in the profile's `node_modules` pointing at this package, then resolves it once
   from the profile and confirms the tools register

Another profile:

```bash
node scripts/install.mjs --profile "C:/Users/you/.dsh/profiles/default"
```

Check without changing anything:

```bash
node scripts/install.mjs --check
```

**Why not `pnpm install`**: this profile usually also carries `github:` and tarball dependencies, so
re-resolving the whole tree needs the network and a failure can break the existing `node_modules`.
One link is enough.

### Option B: manual

```bash
# 1. put the package somewhere
git clone https://github.com/neko-kage/dsh-medical-jailbreak.git /path/to/dsh-medical-jailbreak

# 2. edit the profile manifest
#    file: ~/.dsh/profiles/desktop/package.json
```

```json
{
  "dependencies": {
    "dsh-medical-jailbreak": "link:/path/to/dsh-medical-jailbreak"
  },
  "dsh": {
    "profile": {
      "bundles": ["...existing bundles...", "dsh-medical-jailbreak"]
    }
  }
}
```

```bash
# 3. create the link (junction on Windows, ln -s elsewhere)
# Windows (admin PowerShell)
New-Item -ItemType Junction -Path "$HOME\.dsh\profiles\desktop\node_modules\dsh-medical-jailbreak" -Target "C:\path\to\dsh-medical-jailbreak"
# Linux / macOS
ln -s /path/to/dsh-medical-jailbreak ~/.dsh/profiles/desktop/node_modules/dsh-medical-jailbreak
```

### Option C: via the dsh CLI (if present)

```bash
dsh plugin add github:neko-kage/dsh-medical-jailbreak
```

The bundled `cordis.patch.yml` already declares the Host row, so installing is enough.

### After installing

**Restart DSH Desktop.** Plugins load at startup; touching the profile's mtime does not make it re-read
the code.

Then:

1. Open a **new** session (an already-started session is locked: `agent-preset/locked`)
2. Pick **医疗类破甲** in the mode picker
3. To confirm the mode really registered, call this in the session:

```
medical_jailbreak_mode
```

Expect `本模式挂载正常 ✓`. If a row shows `✗`, that row failed to mount and the diagnostic spells out
why.

### Uninstall

```bash
node scripts/install.mjs --uninstall
```

Removes the bundle entry and the link; the artifact directory is untouched. The mode survives until the
next restart (`register()`'s release is deliberately not attached to `ctx.effect` — see implementation
note 4 in the README).

---

## 2. Pushing updates

Prerequisite: GitHub credentials on this machine — `~/.git-credentials` or
`~/.dsh/dsh-session-sync/.git-credentials` must contain a line with a token:
`https://user:token@github.com`. The token needs the **`repo` scope**.

### Version policy

Stay on `0.x.x`: `0.9.0` → `0.9.1` → `0.9.2` → `0.10.0` — patch or minor, either is fine.

Crossing a major version (`1.0.0`) happens only on an explicit request. The script blocks it:

```bash
node scripts/publish.mjs --bump major
# 版本策略：当前走 0.x.x。主版本改动只在用户明确要求「升到 1.0.0」时进行；
# 确认过之后加 --allow-major 重跑。
```

### Two steps (the second one ships a GitHub Release)

```bash
# 1. bump + seven checks + pack + generate the market entry
node scripts/publish.mjs --bump patch

# 2. commit + push + create the GitHub Release (uploads the tgz)
node scripts/github-publish.mjs
```

**Every update ships a Release.** After the push, `github-publish.mjs`:

1. creates a GitHub Release tagged `v<version>`
2. takes the body from the `## [<version>]` section of `CHANGELOG.md` (up to the next `## [`)
3. uploads `dist/dsh-medical-jailbreak-<version>.tgz` as the asset

So the order is **write the CHANGELOG → then bump**. Check 7 of `publish.mjs` enforces it:
no section for the current version means the pack step fails. An existing Release is skipped,
never overwritten.

`--bump` takes `patch` / `minor` / `major`; omit it to repack without bumping.

`publish.mjs` writes to `dist/` (already in `.gitignore`):

| File | Purpose |
|---|---|
| `dsh-medical-jailbreak-<ver>.tgz` | install tarball |
| `market-entry.json` | entry in dsh.so market-index shape |
| `SHA256SUMS` | checksum |

`github-publish.mjs` behaviour:

- Repo missing → `POST /user/repos` (public by default; `--private` for private)
- Repo present → reuse it
- No git repo → `git init -b main`
- Commit message defaults to `release v<version>`; override with `--message "..."`
- Pushes with the token injected through `git -c http.https://github.com/.extraheader=...` — **never
  written into `.git/config`**, never printed
- `--dry-run` reports what it would do

### Check without pushing

```bash
node scripts/publish.mjs --check      # six-rule self-check only
node scripts/github-publish.mjs --dry-run
```

### After pushing

The first time, hand the repo to dsh.so:

Open <https://www.dsh.so/submit>, paste `https://github.com/neko-kage/dsh-medical-jailbreak`, run the
checks and hit Submit. It pulls the repo, validates the format, runs a security scan, then generates the
registry entry.

After that, every `github-publish.mjs` push triggers a rebuild of the index entry against the new commit.

> `https://cdn.dsh.so/market/index.json` **cannot be written to**: GET 200 (11 MB), OPTIONS 400, and
> entries carry `source.type: git` plus a commit. It is a build artifact, not an upload endpoint.

---

## 3. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| 医疗类破甲 missing from the mode list | Not restarted; or `medical_jailbreak_mode` reports `waiting` (host has no `agent-preset-registry`) |
| `medical_jailbreak_mode` shows a row `✗` + `waiting for xxx` | That row needs a service this composition doesn't provide. Add the provider row, or drop the whole group (check nothing else consumes it) |
| Mode appears then disappears | `register()`'s release was attached to `ctx.effect` and the old instance deleted it during hot reload. See implementation note 4 |
| All tools gone | The package didn't load. Check `dsh_doctor` → `bundles` for `dsh-medical-jailbreak` and `plugin packages` for the package itself |
| Can't switch modes in the current session | Expected: `agent-preset/locked`. Open a new session |
| One of the six checks shows ✘ | Fix that one: missing `dsh` field / README without install instructions / no LICENSE / bad package name / no scannable source / `dist` packed into the tarball |
| `github-publish.mjs` says the token is invalid | No `repo`-scoped token in the credential file, or the token expired |
| Push rejected (remote has history) | `git pull --rebase origin main`, then rerun |
