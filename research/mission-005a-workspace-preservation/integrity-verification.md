# Backup Integrity Verification Report

**Companion to:** `mission-005a-report.md`
**Date:** 2026-12-25 (UTC)
**Backup location:** `/tmp/m005a-backup/` (outside the repository)

---

## 1. Artifacts produced

| Artifact | Size | SHA-256 |
| --- | --- | --- |
| `workspace-full.tar.gz` | 22,337,117 B | `3ed1e7ed42602af1a57306d51153d1c3dd11b626a82d0a8402b87f37997ac2cf` |
| `repo-all-refs.bundle` | — | `b9034e46d38aab0b6dc109c5451bad92df52d56a0341a38e7929ccda1c563a10` |
| `SHA256SUMS.txt` | 194,282 B | 1,783 entries |
| `inventory-tracked.txt` | — | 1,740 paths |
| `inventory-untracked.txt` | — | 43 paths |
| `diff-unstaged.patch` | 156,897 B | 14 files, 575+/324− |
| `diff-staged.patch` | 0 B | nothing staged |

---

## 2. Archive checksum — **VERIFIED**

```
$ sha256sum workspace-full.tar.gz
3ed1e7ed42602af1a57306d51153d1c3dd11b626a82d0a8402b87f37997ac2cf  workspace-full.tar.gz
```

## 3. Archive is listable and readable — **VERIFIED**

```
$ tar -tzf workspace-full.tar.gz | wc -l
2056

$ gzip -t workspace-full.tar.gz && echo GZIP_OK
GZIP_OK
```

2,056 entries (files plus directories). Both listing and decompression succeed.

## 4. Manifest self-check against the live workspace — **VERIFIED**

```
$ sha256sum -c SHA256SUMS.txt | grep -c ": OK"
1783
```

**1,783 of 1,783 files OK. Zero failures. Zero missing.**

The manifest was built from `git ls-files` (1,740) plus `git status --porcelain -uall` untracked entries (43), giving 1,783 unique paths. Every tracked and untracked file in the working tree is covered.

## 5. Restoration into a separate directory — **VERIFIED**

Restored to `/tmp/m005a-restore-test/`. **The original workspace was never touched.**

```
$ tar -xzf workspace-full.tar.gz -C /tmp/m005a-restore-test
exit=0

$ git -C /tmp/m005a-restore-test rev-parse HEAD
89432ec75bc0215ebfff5f4ed570a9f62ea99d95

$ git -C /tmp/m005a-restore-test branch --show-current
arena/4775f617-freellmapi

$ git -C /tmp/m005a-restore-test status --porcelain | md5sum
6d14538a948c88497f91a4207c200583  -

$ cd /home/user/freellmapi && git status --porcelain | md5sum
6d14538a948c88497f91a4207c200583  -
```

**Status hashes are identical.**

### Structural comparison

| Property | Original | Restored | Match |
| --- | --- | --- | --- |
| HEAD | `89432ec7…` | `89432ec7…` | yes |
| Branch | `arena/4775f617-freellmapi` | `arena/4775f617-freellmapi` | yes |
| Modified tracked files | 14 | 14 | yes |
| Untracked files | 43 | 43 | yes |
| Staged changes | 0 | 0 | yes |
| Status hash | `6d14538a…` | `6d14538a…` | yes |
| Tree size | 41 MB | 41 MB | yes |

### File-level comparison

```
$ cd /tmp/m005a-restore-test && sha256sum -c SHA256SUMS.txt | grep -c ": OK"
1783

$ sha256sum -c SHA256SUMS.txt | grep -v ": OK" | head -5
(none)
```

**All 1,783 file hashes match in the restored copy.** Both `research/bqp-integration-readiness/` (38 files) and `research/mission-004-repository-audit/` (1 file) are present in the restore.

## 6. Untracked and staged content represented — **VERIFIED**

| Requirement | Result |
| --- | --- |
| Untracked files represented | **yes** — 43 files, all hashed and all restored |
| Staged changes represented | **n/a** — nothing staged; `diff-staged.patch` is empty by construction |
| Unstaged changes represented | **yes** — 14 modified files, full diff in `diff-unstaged.patch` |
| Git metadata and history | **yes** — `.git` included in the archive; HEAD, branch and refs restored correctly |
| Reflog | **yes** — included in `.git` |
| Stash information | **n/a** — no stashes exist |
| Worktree configuration | **yes** — single worktree, restored |
| Remote configuration | **yes** — `.git/config` restored |
| Environment templates | **yes** — `.env.example` included (placeholders only, no secrets) |
| Research artifacts | **yes** — 38 + 1 files |

## 7. Bundle verification — **FAILED**

```
$ git bundle verify repo-all-refs.bundle
The bundle contains these 5 refs:
89432ec75bc0215ebfff5f4ed570a9f62ea99d95 refs/heads/arena/4775f617-freellmapi
89432ec75bc0215ebfff5f4ed570a9f62ea99d95 refs/heads/main
89432ec75bc0215ebfff5f4ed570a9f62ea99d95 refs/remotes/origin/HEAD
89432ec75bc0215ebfff5f4ed570a9f62ea99d95 refs/remotes/origin/main
89432ec75bc0215ebfff5f4ed570a9f62ea99d95 HEAD
The bundle records a complete history.
The bundle uses this hash algorithm: sha1
```

`verify` passes, but a clone from the bundle fails:

```
$ git clone repo-all-refs.bundle m005a-bundle-test
error: Could not read b7ce8831e1a76623147088b1bbca15f8f0e0fa93
fatal: Failed to traverse parents of commit 89432ec75bc0215ebfff5f4ed570a9f62ea99d95
fatal: remote did not send all necessary objects
```

**Root cause:** the repository is shallow. `89432ec7` is the shallow boundary; its parent `b7ce8831` is not in the object store, so it cannot be in the bundle. `git bundle verify` reports "complete history" because from the shallow clone's own perspective the history is complete — but a fresh clone requires the parent, which does not exist anywhere.

**Classification: FAILED — bundle is not a usable recovery path.**

**Impact:** none on the mission's outcome, because the tar archive is the authoritative recovery mechanism and was proven to restore exactly. The bundle is retained for reference only.

**Remediation (not performed):** a full clone with history (`git clone` without `--depth`) is required to produce a clonable bundle. This is a repository-level property, not a defect introduced by this mission.

## 8. Repository HEAD unchanged — **VERIFIED**

```
$ git rev-parse HEAD
89432ec75bc0215ebfff5f4ed570a9f62ea99d95
$ git rev-list --count HEAD
1
$ git status --porcelain | md5sum
6d14538a948c88497f91a4207c200583  -
```

Identical to the pre-mission capture.

## 9. Original working tree unchanged — **VERIFIED**

| Check | Before | After | Match |
| --- | --- | --- | --- |
| `git status --porcelain` md5 | `6d14538a…` | `6d14538a…` | yes |
| Modified tracked files | 14 | 14 | yes |
| Untracked files | 43 | 43 | yes |
| Staged | 0 | 0 | yes |
| HEAD | `89432ec7…` | `89432ec7…` | yes |
| Commit count | 1 | 1 | yes |

The only writes performed were new files under `research/mission-005a-workspace-preservation/` and the backup under `/tmp/m005a-backup/`.

> `.git`'s own mtime advanced during the mission because read commands (`git status`, `git diff`) refresh the index. This is a normal, non-destructive side effect. No tracked file content changed and the status hash is identical.

## 10. Secret exposure check — **VERIFIED CLEAN**

| Scan | Result |
| --- | --- |
| `.env` files | only `.env.example`, placeholders only (`ENCRYPTION_KEY=your-64-char-hex-key-here`) |
| Credential-shaped filenames | 2 source/test files, not credential stores |
| `sk-cp-…` / `sk-…` / `ghp_…` / `AKIA…` / PEM private keys | 1 match: `bqp-integration-proof.test.ts:221`, literal fixture `sk-cp-deadbeefdeadbeefdeadbeef` |
| Secret patterns in `diff-unstaged.patch` | 0 |

**No secrets are present in the workspace, so no redaction was necessary and nothing was withheld from the backup.**

---

## 11. Summary

| Verification | Result |
| --- | --- |
| Archive SHA-256 recorded | **VERIFIED** |
| Archive listable (2,056 entries) | **VERIFIED** |
| Archive readable (`gzip -t`) | **VERIFIED** |
| Manifest self-check (1,783/1,783) | **VERIFIED** |
| Restoration into separate directory | **VERIFIED** |
| Restored status hash identical | **VERIFIED** |
| Restored file hashes identical (1,783/1,783) | **VERIFIED** |
| Untracked content represented | **VERIFIED** |
| Staged content represented | **n/a — nothing staged** |
| Git metadata and history represented | **VERIFIED** |
| Repository HEAD unchanged | **VERIFIED** |
| Original working tree unchanged | **VERIFIED** |
| No secrets exposed | **VERIFIED** |
| Bundle cloneable | **FAILED** (shallow repository) |

**Overall: the backup is verified recoverable via the tar archive. The bundle is not a usable recovery path and must not be relied upon.**
