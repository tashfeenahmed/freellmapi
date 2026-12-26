# Recovery Instructions

**Companion to:** `mission-005a-report.md`
**Backup:** `/tmp/m005a-backup/workspace-full.tar.gz`
**Archive SHA-256:** `3ed1e7ed42602af1a57306d51153d1c3dd11b626a82d0a8402b87f37997ac2cf`

---

## ⚠️ Read this first

1. **The tar archive is the authoritative recovery path. Do not use the Git bundle.** The bundle cannot be cloned because the repository is a `--depth 1` shallow clone (see `integrity-verification.md` §7).
2. **`/tmp` is ephemeral.** This backup lives outside the persisted workspace root and will not survive the sandbox. Copy it to durable storage before relying on it.
3. **Never restore over a live workspace.** Always restore into a fresh directory and compare first.

---

## Procedure 1 — Verify the backup before use

```bash
cd /tmp/m005a-backup

# Confirm the archive is intact
sha256sum workspace-full.tar.gz
# expected: 3ed1e7ed42602af1a57306d51153d1c3dd11b626a82d0a8402b87f37997ac2cf

# Confirm it decompresses and lists
gzip -t workspace-full.tar.gz && echo GZIP_OK
tar -tzf workspace-full.tar.gz | wc -l
# expected: 2056
```

If the checksum does not match, **stop** — the archive is corrupt and must not be used.

## Procedure 2 — Restore into a scratch directory

```bash
RESTORE=/tmp/m005a-restore-verify
rm -rf "$RESTORE" && mkdir -p "$RESTORE"
tar -xzf /tmp/m005a-backup/workspace-full.tar.gz -C "$RESTORE"
```

## Procedure 3 — Compare against the manifest

```bash
cd "$RESTORE"
sha256sum -c /tmp/m005a-backup/SHA256SUMS.txt | grep -c ": OK"
# expected: 1783

sha256sum -c /tmp/m005a-backup/SHA256SUMS.txt | grep -v ": OK"
# expected: no output
```

## Procedure 4 — Compare Git state

```bash
cd "$RESTORE"
git rev-parse HEAD
# expected: 89432ec75bc0215ebfff5f4ed570a9f62ea99d95

git branch --show-current
# expected: arena/4775f617-freellmapi

git status --porcelain | md5sum
# expected: 6d14538a948c88497f91a4207c200583  -

git status --porcelain | grep -c "^ M"
# expected: 14

git status --porcelain -uall | grep -c "^??"
# expected: 43
```

If every check above matches, the restore is verified.

## Procedure 5 — Recovering a specific lost file

To recover one file without restoring everything:

```bash
# List matching entries
tar -tzf /tmp/m005a-backup/workspace-full.tar.gz | grep bounded-body

# Extract a single path into the current directory
tar -xzf /tmp/m005a-backup/workspace-full.tar.gz ./server/src/lib/bounded-body.ts

# Verify its hash
sha256sum server/src/lib/bounded-body.ts
grep "server/src/lib/bounded-body.ts" /tmp/m005a-backup/SHA256SUMS.txt
```

## Procedure 6 — Recovering the uncommitted changes as a patch

The complete unstaged diff is preserved as a patch:

```bash
cd /home/user/freellmapi          # the ORIGINAL repo, if it still exists
git apply --check /tmp/m005a-backup/diff-unstaged.patch
git apply /tmp/m005a-backup/diff-unstaged.patch
```

Use `--check` first. If it fails, the working tree has diverged and the patch must be applied manually.

---

## What the backup does and does not contain

### Contains

- All 1,740 tracked files in their current working-tree state
- All 43 untracked files, including the 38 Mission 003 deliverables
- Full `.git` directory: object store, refs, config, reflog, shallow marker, hooks
- HEAD and branch information
- The complete unstaged diff
- `.env.example` (placeholders only)

### Does not contain

- `node_modules` (excluded by design; absent from the workspace anyway)
- Any secrets (none exist in the workspace)
- The five Mission 003 commit objects — **they never existed in this clone** and cannot be reconstructed
- A clonable Git history (the repository is shallow)

---

## Recreating the Mission 003 commit state

The five reported commits cannot be recreated as identical objects — their exact tree hashes, timestamps and parent links are unknowable. But the **intended end state** is fully recoverable, because every file they would have contained is on disk.

To reproduce the intended state in a new repository:

```bash
cd "$RESTORE"          # the verified restore from Procedure 2

# The working tree already contains the Mission 003 content.
# To record it in history:
git add -A
git status             # review: expect 14 modified + 43 new files
git commit -m "Preserve Mission 003 workspace state"
```

This produces a commit whose *content* matches what Mission 003 intended, though its SHA will differ from any previously reported value.

---

## If the original workspace is lost

1. Restore from the archive into a fresh directory (Procedure 2).
2. Verify with Procedures 3 and 4. **All checks must pass.**
3. Only then copy the restored tree over the lost location.
4. Confirm `git status --porcelain | md5sum` equals `6d14538a948c88497f91a4207c200583` in the recovered location.

---

## Limitations

| Limitation | Consequence |
| --- | --- |
| Archive is in `/tmp` | Not durable across sandbox teardown. Copy to external storage. |
| Bundle is not clonable | Do not use it for recovery. The tar archive is authoritative. |
| Repository is shallow | Git history cannot be deepened from this clone alone. A full clone is needed. |
| No secrets in workspace | Nothing to redact — but also nothing to recover if a secret is ever added later. Re-run the secret scan before any future backup. |
