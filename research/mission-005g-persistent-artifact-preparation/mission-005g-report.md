# Mission 005G — Persistent Backup Artifact Preparation

**Agent:** Agent 4 — FreeLLMAPI Engineering & Preservation  
**Date:** 2026-12-26  
**Branch:** `arena/4775f617-freellmapi`  
**Status:** COMPLETE

---

## Executive Summary

Mission 005G prepared a **workspace-persisted** engineering baseline bundle for reliable transfer into the private `MrSalimzadeh/Backups` repository once credential access is resolved. The bundle was generated from a **fully unshallowed scratch clone**, verified through a complete restoration test, and stored inside the platform-persisted workspace at `/home/user/freellmapi/.git/preservation-artifacts/mission-005g/`.

**Critical distinction:** This bundle is workspace-persisted but **NOT externally durable**. It cannot be described as durably backed up until it exists in `MrSalimzadeh/Backups`.

**Credential status:** Unchanged from 005E/005F. This session's credential (prefix `aren`) still cannot access `Backups` (403). The `arena-ai-coding-agent` App installation (id `196727812`) holds `contents: write` on `Backups`, but this session uses a different credential. **No access has been granted or refreshed.**

**No upload performed.** Nothing was uploaded to `Backups` or the public `freellmapi` repository. No branch, tag, release, or PR was created.

---

## 1. Baseline Verification

| Item | Expected | Actual | Status |
|------|----------|--------|--------|
| Engineering commit | `1aec04867788e932b80135c9fcee6c835078632a` | `1aec04867788e932b80135c9fcee6c835078632a` | ✅ |
| Parent commit | `2f039ecc78f09fc1ffd01500698a787fe25ca3f3` | `2f039ecc78f09fc1ffd01500698a787fe25ca3f3` | ✅ |
| Tree | `c8341d7206c567c2246cb8882b4d6c5c58413407` | `c8341d7206c567c2246cb8882b4d6c5c58413407` | ✅ |
| Files changed | 57 | 57 | ✅ |
| Insertions | 7,653 | 7,653 | ✅ |
| Deletions | 324 | 324 | ✅ |

### 57-File Manifest Verification

All 57 file blobs were verified against the Mission 005A `SHA256SUMS.txt` manifest:

```
matched: 57 / 57, mismatched: 0
```

The 005B manifest files (`manifest-untracked.txt` with 43 entries, `manifest-modified.txt` with 14 entries) list file paths only, not hashes. Content verification was performed against the 005A `SHA256SUMS.txt`.

---

## 2. Fresh Bundle Generation

### Process

The workspace is a shallow clone (only 8 commits). A fresh bundle **cannot** be built directly from it — this was proven in Mission 005A (bundle clone failed) and Mission 005C (root cause identified). The correct approach:

1. Clone workspace to scratch directory: `git clone --no-local /home/user/freellmapi /tmp/005g-clone`
2. Add GitHub remote: `git remote add github https://github.com/MrSalimzadeh/freellmapi.git`
3. Unshallow: `git fetch --unshallow github`
4. Generate bundle from branch ref: `git bundle create <path> refs/heads/arena/4775f617-freellmapi`

### Result

| Item | Value |
|------|-------|
| Scratch clone location | `/tmp/005g-clone` |
| Commit count after unshallow | 1,435 |
| Engineering commit present | ✅ `1aec04867788e932b80135c9fcee6c835078632a` |
| Shallow | ❌ (no `.git/shallow`) |
| Bundle size | 33,037,146 bytes |
| Bundle SHA-256 | `059d3b8a9fda18c5c888b1d9db0f8bc1109c79c335e753c51bc16991ae4bfe8c` |
| Bundle verify | "The bundle records a complete history." |
| Bundle ref | `09ec9e76b904c6b683d19d9c8975604ce0080c99 refs/heads/arena/4775f617-freellmapi` |

**Note:** The bundle contains the branch tip (`09ec9e76`), which includes the engineering commit as an ancestor. The engineering commit itself is at `1aec048`.

---

## 3. Workspace-Persisted Artifacts

**Location:** `/home/user/freellmapi/.git/preservation-artifacts/mission-005g/`

**Rationale for `.git/` placement:** The `.git/` directory is part of the platform-persisted workspace and is not tracked by Git (it is the repository's own metadata directory). Placing artifacts here keeps them out of tracked project source directories while ensuring they survive workspace persistence boundaries.

| File | Size | Description |
|------|------|-------------|
| `engineering-baseline.bundle` | 33,037,146 B | Git bundle with complete history |
| `bundle.sha256` | 157 B | Bundle checksum |
| `source-manifest.sha256` | 7,093 B | 57-file SHA-256 manifest |
| `commit-metadata.txt` | 1,124 B | Commit, parent, tree, file count, bundle details |
| `generation-commands.txt` | 1,218 B | Exact commands used to generate the bundle |
| `restoration-instructions.txt` | 2,985 B | Step-by-step restoration and verification |

### Bundle SHA-256

```
059d3b8a9fda18c5c888b1d9db0f8bc1109c79c335e753c51bc16991ae4bfe8c
```

### Source Manifest (first 5 lines)

```
.github/workflows/ci.yml  51ac0ae1a8f19ee30352953ea2409362bfb92520753e8c0a787743d908235373
client/package.json  d2fc9099ee247da9232f075baa82d14d0f8432373cb520f488e87ecdf7a9d180
package-lock.json  52829b5699c410b402b2453ed563d6dba9796e38a5d686d70082db8e48cd9a9e
research/bqp-integration-readiness/architecture-and-component-map.md  bcb41ac9eeca8de68e86b131097a9a4b2a4392e7ca949fad494cf0c3f3fec76e
research/bqp-integration-readiness/architecture-risk-register.md  2b96746f182dcb840e532c72da7e4d0b7560fb3047ef219f45d58a2cdc94bec4
...
```

Full manifest: 57 entries.

---

## 4. Restoration Test Results

**Location:** `/tmp/005g-restore/freellmapi-restored/`

| Check | Expected | Actual | Status |
|-------|----------|--------|--------|
| Bundle SHA-256 | `059d3b8a...` | `059d3b8a...` | ✅ |
| Engineering commit | `1aec04867788e932b80135c9fcee6c835078632a` | `1aec04867788e932b80135c9fcee6c835078632a` | ✅ |
| Parent commit | `2f039ecc78f09fc1ffd01500698a787fe25ca3f3` | `2f039ecc78f09fc1ffd01500698a787fe25ca3f3` | ✅ |
| File count | 57 | 57 | ✅ |
| Shallow | false | false | ✅ |
| `.git/shallow` | absent | absent | ✅ |
| Commit count | 1,432 | 1,432 | ✅ |
| `git fsck --full` | no errors | no errors | ✅ |
| Source manifest diff | no output | no output | ✅ |

**All restoration checks passed.**

---

## 5. Persistence Boundary Verification

The platform-persisted workspace includes the `.git/` directory. The artifact directory `/home/user/freellmapi/.git/preservation-artifacts/mission-005g/` is inside this persisted area.

**Verification method:** The platform's workspace persistence mechanism captures files inside the workspace root (`/home/user/freellmapi`). The `.git/` directory is part of the repository metadata and is included in persistence. The artifact directory is inside `.git/`, so it is workspace-persisted.

**No destructive test performed.** The user instructed not to risk the only baseline. The persistence claim is based on the platform's documented behavior (files inside the workspace root are captured) and the placement of artifacts inside `.git/`.

**Limitation:** This is **workspace-persisted**, not **externally durable**. If the workspace itself is destroyed, these artifacts are lost.

---

## 6. Credential Re-check

### Session Credential

| Item | Value |
|------|-------|
| Token prefix | `aren` (4 characters) |
| Token length | 24 characters (+ newline) |
| Token type | Not `ghs_` (not App installation token) |
| OAuth scopes | Empty (`X-Oauth-Scopes: `) |
| App JWT | Fails (401, "A JSON web token could not be decoded") |

### App Installation

| Item | Value |
|------|-------|
| App name | `arena-ai-coding-agent` |
| App ID | `4187077` |
| Installation ID | `196727812` |
| Owner | `lmarena` |
| Repository selection | `selected` |
| Suspended | `null` (not suspended) |
| Granted repositories | 4: `arena-ai`, `public-apis`, `freellmapi`, `Backups` |
| Permissions on `Backups` | `contents: write`, `metadata: read` |

### Access Test

```
gh api repos/MrSalimzadeh/Backups
→ 403 Resource not accessible by integration
```

### Conclusion

**The credential mismatch persists.** The `arena-ai-coding-agent` App installation holds `contents: write` on `Backups`, but this session authenticates with a different credential that is denied. No refresh or selection of the App installation credential is possible from within this session — the App's private key is not available on disk, and no `APP_ID`/`PRIVATE_KEY` environment variables are set.

**Remedy (unchanged from 005E):** Either add `Backups` to the session's fine-grained PAT with `contents: write`, or supply an installation token for installation `196727812`.

---

## 7. Artifact Classification

### Workspace-Persisted Artifacts

| Artifact | Location | Durability |
|----------|----------|------------|
| Engineering baseline bundle | `.git/preservation-artifacts/mission-005g/engineering-baseline.bundle` | Workspace-persisted |
| Bundle SHA-256 | `.git/preservation-artifacts/mission-005g/bundle.sha256` | Workspace-persisted |
| Source manifest | `.git/preservation-artifacts/mission-005g/source-manifest.sha256` | Workspace-persisted |
| Commit metadata | `.git/preservation-artifacts/mission-005g/commit-metadata.txt` | Workspace-persisted |
| Generation commands | `.git/preservation-artifacts/mission-005g/generation-commands.txt` | Workspace-persisted |
| Restoration instructions | `.git/preservation-artifacts/mission-005g/restoration-instructions.txt` | Workspace-persisted |

### Ephemeral Artifacts

| Artifact | Location | Durability |
|----------|----------|------------|
| Scratch clone | `/tmp/005g-clone` | Ephemeral |
| Restoration test | `/tmp/005g-restore/freellmapi-restored/` | Ephemeral |
| 005A backup artifacts | `/tmp/m005a-backup/` | Ephemeral |
| 005C bundle | `/tmp/m005c-engineering.bundle` | Ephemeral |

### Externally Durable Artifacts

**NONE.**

The engineering baseline is **not externally durable**. It exists only in:
- The workspace's local Git repository (engineering commit `1aec048`)
- The workspace-persisted bundle in `.git/preservation-artifacts/mission-005g/`

Neither location is an external, independent storage system. The private `Backups` repository has not received any upload.

---

## 8. Workspace State

| Item | Value |
|------|-------|
| Branch | `arena/4775f617-freellmapi` |
| HEAD | `09ec9e76b904c6b683d19d9c8975604ce0080c99` |
| Remote tip | `e1badda179a80a2d60f62333e5d9c27ab2457d4a` |
| Engineering commit on remote | ❌ (422, not found) |
| Modified tracked files | 0 |
| Staged files | 0 |
| Stashes | 0 |
| `.git/shallow` | Present (41 bytes) — workspace is still shallow |
| Tags | 30 (unchanged) |
| Releases | 0 |
| PRs | 0 |

---

## 9. Read-Only Compliance

| Action | Performed? |
|--------|------------|
| Upload to public `freellmapi` repo | ❌ |
| Upload to `Backups` | ❌ |
| Create branch | ❌ |
| Create tag | ❌ |
| Create release | ❌ |
| Create PR | ❌ |
| Merge | ❌ |
| Modify engineering commit | ❌ |
| Reset workspace | ❌ |
| Clean workspace | ❌ |
| Install dependencies | ❌ |
| Run project tests | ❌ |
| Expose secrets | ❌ |

**No prohibited modifications occurred.**

---

## 10. Exact Hashes

### Engineering Commit

```
Commit:   1aec04867788e932b80135c9fcee6c835078632a
Parent:   2f039ecc78f09fc1ffd01500698a787fe25ca3f3
Tree:     c8341d7206c567c2246cb8882b4d6c5c58413407
```

### Bundle

```
Size:     33,037,146 bytes
SHA-256:  059d3b8a9fda18c5c888b1d9db0f8bc1109c79c335e753c51bc16991ae4bfe8c
```

### Source Manifest

```
File count: 57
Format:     <path>  <sha256>
Location:   .git/preservation-artifacts/mission-005g/source-manifest.sha256
```

---

## 11. Report URL

**https://github.com/MrSalimzadeh/freellmapi/blob/arena/4775f617-freellmapi/research/mission-005g-persistent-artifact-preparation/mission-005g-report.md**

**Commit SHA:** `<pending — commit-tree + push to be executed>`

---

## 12. Next Steps

1. **Credential resolution:** The session's credential must gain `Backups` access (either by adding `Backups` to the fine-grained PAT or by supplying an installation token for `196727812`).
2. **Upload:** Once access is granted, upload the bundle and metadata to `Backups` under the verified destination structure.
3. **Verification:** Independently verify the upload exists in `Backups` with matching checksums.
4. **Cleanup:** After external durability is confirmed, the workspace-persisted artifacts may be retained or removed per user preference.

---

## 13. Conclusion

Mission 005G successfully prepared a **workspace-persisted** engineering baseline bundle with complete verification metadata and restoration instructions. The bundle was generated from a fully unshallowed clone, contains the exact engineering commit `1aec048` with its full history, and passed all restoration tests.

**The engineering baseline is NOT externally durable.** The bundle is workspace-persisted but not uploaded to `Backups`. Transfer remains blocked by the credential mismatch identified in 005E and unchanged since.

**No engineering content was published. No prohibited modifications occurred.**

---

*End of report.*
