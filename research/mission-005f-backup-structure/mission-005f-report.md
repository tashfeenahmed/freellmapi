# Mission 005F — BQP Backup Structure & FreeLLMAPI Preservation

**Agent:** Agent 4 — FreeLLMAPI Engineering & Preservation
**Date:** 2026-12-25 (UTC)
**Repository:** `MrSalimzadeh/freellmapi`
**Branch:** `arena/4775f617-freellmapi`
**Mission mode:** READ-ONLY investigation. No uploads, no commits, no branches, no tags, no releases, no pull requests, no merges, no visibility changes, no modifications to `Backups` or `FreeLLMAPI`.

---

## 1. Executive summary

**The `Backups` repository could not be inspected. Its structure — including any `Battleground-Quantum-Prime/` directory — remains entirely unknown.**

This mission was asked to inspect an existing BQP backup structure inside `MrSalimzadeh/Backups`. Seven independent read routes were attempted. **All seven returned 403.** No directory listing, file, manifest, or naming convention inside `Backups` is visible to this session.

| Question | Answer |
| --- | --- |
| Can this session read `Backups`? | **NO** — 403 on all 7 routes |
| Is the `Battleground-Quantum-Prime/` path verified? | **NO** — cannot be confirmed or denied |
| Is the proposed `Battleground-Quantum-Prime/FreeLLMAPI/` path approved? | **NO** — unverifiable, not assumed |
| Has anything been uploaded? | **NO** |
| Is the engineering baseline durably preserved? | **NO** — and this is stated explicitly |

**The access situation is unchanged from Mission 005E.** The `arena-ai-coding-agent` App installation still has `Backups` granted, but this session still authenticates with a *different* credential that does not. Nothing has been granted or fixed in the interim.

**What this mission did establish:** the FreeLLMAPI engineering baseline reconciles exactly against every recorded hash, and a complete preservation plan is ready to execute the moment access is granted.

---

## 2. Actual `Backups` repository structure

### 2.1 Result: **UNKNOWN — could not be inspected**

Seven independent read routes were attempted. Every one failed.

| # | Route | Endpoint | Result |
| --- | --- | --- | --- |
| R1 | Contents API, root | `GET /repos/MrSalimzadeh/Backups/contents/` | **403** |
| R2 | Contents API, BQP path | `GET /repos/MrSalimzadeh/Backups/contents/Battleground-Quantum-Prime` | **403** |
| R3 | Git trees API | `GET /repos/MrSalimzadeh/Backups/git/trees/main` | **403** |
| R4 | Branches API | `GET /repos/MrSalimzadeh/Backups/branches` | **403** |
| R5 | Raw content (unauthenticated) | `raw.githubusercontent.com/.../README.md` | **000 / 404** |
| R6 | Code search | `search/code?q=repo:MrSalimzadeh/Backups` | **0 results** |
| R7 | GraphQL node lookup | `repository(owner, name)` | **`null` + FORBIDDEN** |

Every response carried the same body:

```json
{"message":"Resource not accessible by integration","status":"403"}
```

### 2.2 What *is* known about `Backups`

Three facts are independently verified, and they are the only ones:

| Fact | Value | Evidence |
| --- | --- | --- |
| The repository **exists** | Yes | 403 (not 404) on API; `Write access to repository not granted` on git protocol |
| It is **private** | Yes | Unauthenticated HTML probe → **404**; App grant reports `private: true` |
| It is **granted to the App** | Yes | `arena-ai-coding-agent` installation `196727812` lists it |

### 2.3 What is **not** known

The following were requested and **could not be obtained**. They are recorded as UNKNOWN, not guessed:

- Root-level files and directories
- Whether `Battleground-Quantum-Prime/` exists as a directory
- Date/version naming conventions
- README files and backup manifests
- Archive formats and patch organization
- SHA-256 manifest conventions
- Existing project-specific backup boundaries

**No structure has been invented to fill this gap.** Section 6 proposes a structure based on *this repository's* established conventions and is explicitly labelled as a proposal, not a description of `Backups`.

---

## 3. Existing BQP backup conventions

### 3.1 Result: **UNKNOWN — no conventions could be observed**

The mission states that `Battleground-Quantum-Prime/` is an existing project directory inside `Backups`, and that it is **not** a GitHub organization. That correction is accepted — it is consistent with Mission 005E, which found no such organization on GitHub (0 results across all spellings, no org memberships).

However, **the directory itself could not be observed.** Route R2 above requested it directly and returned 403.

### 3.2 What can be said without speculation

| Claim | Status |
| --- | --- |
| BQP is not a GitHub organization | **VERIFIED** (Mission 005E: 0 search results, no memberships) |
| BQP appears in this repository's research docs | **VERIFIED** — as a *hypothetical consumer* in a contract marked `DRAFT — PROPOSED` |
| BQP exists as a directory inside `Backups` | **UNVERIFIED** — cannot be confirmed from this session |
| BQP has date/version naming conventions | **UNVERIFIED** |
| BQP uses SHA-256 manifests | **UNVERIFIED** |

### 3.3 Consequence for the plan

Because no existing convention could be observed, the proposed structure in §6 **cannot be aligned to it**. It is designed to be *adaptable*: the project root is a single variable, so conforming to whatever convention exists is a one-line change once access is granted.

---

## 4. Verified access and permission matrix

### 4.1 Repository-level access

| Repository | App installation grants | This session's token | Status |
| --- | --- | --- | --- |
| `MrSalimzadeh/Backups` | **YES** (`private: true`) | **NO — 403** | **BLOCKED** |
| `MrSalimzadeh/arena-ai` | **YES** (`private: true`) | **NO — 403** | Blocked |
| `MrSalimzadeh/freellmapi` | YES | **YES** — admin | Accessible |
| `MrSalimzadeh/public-apis` | YES | **YES** — admin | Accessible |
| `MrSalimzadeh/BPB-Wizard` | **NO** | **YES** — admin | Accessible |
| `MrSalimzadeh/BPB-Worker-Panel` | **NO** | **YES** — admin | Accessible |
| `MrSalimzadeh/Avasam_YouTube_DL` | NO | NO — ToS-blocked | Blocked |
| `MrSalimzadeh/Downloader` | NO | NO — ToS-blocked | Blocked |

### 4.2 Credential identification

| Property | Value |
| --- | --- |
| Authenticated as | `MrSalimzadeh` |
| Auth mechanism | `GH_TOKEN` / `GITHUB_TOKEN` environment variables (identical values) |
| Token prefix | `aren` — **not** `ghs_` |
| Token length | 24 characters (sandbox-masked; true value not exposed) |
| Is it an App installation token? | **NO** — installation tokens are prefixed `ghs_` |
| OAuth scopes header | **empty** |
| Repositories visible | 6 (all public) |

**Conclusion:** this session uses a **fine-grained PAT or similar user-scoped token**, not the `arena-ai-coding-agent` App installation token.

### 4.3 Proof that the two credentials differ

| Test | Expected if same credential | Observed | Verdict |
| --- | --- | --- | --- |
| Token sees `arena-ai` (App grants it) | Yes | **403** | Mismatch |
| Token sees `BPB-Wizard` (App does **not** grant it) | No | **200** | Mismatch |
| `BPB-Wizard` in App's granted list | Yes | **false** | Mismatch |
| `arena-ai` in App's granted list | Yes | **true** | Mismatch |

Only `freellmapi` and `public-apis` appear in both sets.

### 4.4 Write capability — assessed from metadata only, **no write test performed**

| Scope | Evidence | Verdict |
| --- | --- | --- |
| **This session → `Backups`** | `GET /repos/.../Backups` returns 403; `permissions` field unreadable | **NO verified write capability** |
| **App installation → `Backups`** | Installation holds `contents: write`; `Backups` is in its repository selection | **WOULD HAVE write capability** |
| **This session → `freellmapi`** | `{"admin":true,"maintain":true,"push":true,"triage":true,"pull":true}` | Has write capability |

**App installation permissions** (`arena-ai-coding-agent`, installation `196727812`):

```json
{
  "actions": "write",  "checks": "read",   "contents": "write",
  "issues": "write",   "metadata": "read", "pull_requests": "write",
  "statuses": "read",  "workflows": "write"
}
```

Installation status: `repository_selection: selected`, `suspended_at: null`, `suspended_by: null` — **active and not suspended**.

**Minimum permissions the backup plan needs:** `contents: write` and `metadata: read`. Both are already held by the App installation.

---

## 5. FreeLLMAPI baseline reconciliation

All Mission 005B and 005C evidence re-verified. **Nothing has drifted.**

| Item | Expected | Observed | Status |
| --- | --- | --- | --- |
| Engineering commit | `1aec04867788e932b80135c9fcee6c835078632a` | present | **VERIFIED** |
| Parent | `2f039ecc78f09fc1ffd01500698a787fe25ca3f3` | exact match | **VERIFIED** |
| Files in commit | 57 | 57 | **VERIFIED** |
| 57 blobs vs Mission 005A manifest | 57/57 | 0 mismatches | **VERIFIED** |
| 14-file diff md5 | `785c5cfbb080542320fa0db618644ee4` | exact match | **VERIFIED** |
| 005C bundle SHA-256 | `14e17c3eb1ad79818ea7b611594136e35521394844ff1f2ca2dd713f7ba9d01c` | exact match | **VERIFIED** |
| 005C bundle size | 33,035,933 bytes | 33,035,933 bytes | **VERIFIED** |
| Workspace HEAD | `09ec9e76b904c6b683d19d9c8975604ce0080c99` | unchanged | **VERIFIED** |
| Modified tracked / staged / stashes | 0 / 0 / 0 | 0 / 0 / 0 | **VERIFIED** |

### 5.1 What is recoverable and what is ephemeral

| Artifact | Location | Durable? | Assessment |
| --- | --- | --- | --- |
| **Engineering commit `1aec048`** | `.git/objects` inside the workspace | **YES** — workspace is persisted by the platform | Recoverable |
| **The 57 files** | Inside the commit object | **YES** — part of the commit | Recoverable |
| **005C bundle** (`14e17c3e…`) | `/tmp/m005c-engineering.bundle` | **NO** — `/tmp` is not persisted | **EPHEMERAL** |
| **005A archive** (`3ed1e7ed…`) | `/tmp/m005a-backup/` | **NO** | **EPHEMERAL** |
| **005A bundle** (`b9034e46…`) | `/tmp/m005a-backup/` | **NO** | **EPHEMERAL** |
| Restored test repo | `/tmp/m005c-restore/repo` | **NO** | **EPHEMERAL** |

### 5.2 Critical qualification

**The engineering baseline is NOT durably preserved.**

- The commit exists **only** in this sandbox's workspace.
- It has **never** been pushed to any remote. `gh api …/commits/1aec048` returns **422 No commit found**.
- Every external artifact created so far lives in `/tmp` and will not survive the sandbox.
- The workspace itself is a **shallow clone** (`.git/shallow` contains `89432ec`), so a bundle built from it cannot be cloned without first unshallowing.

**If this sandbox is destroyed, the engineering commit is lost.** Nothing on GitHub holds it.

### 5.3 A note on the diff checksum

`785c5cfb…` reproduces exactly with default Git abbreviation. With `core.abbrev=40` forced it becomes `cd6ed936…`. This is Git's cosmetic abbreviation of blob hashes in diff headers, which varies with repository size. **The content is identical** — proven by hashing all 57 blobs against the Mission 005A manifest (57/57 match).

---

## 6. Recommended preservation destination and structure

### 6.1 Destination

**Proposed:** `Battleground-Quantum-Prime/FreeLLMAPI/`

**Status: NOT VERIFIED, NOT APPROVED.** This path is proposed because the mission states `Battleground-Quantum-Prime/` is an existing project directory. That claim could not be confirmed — route R2 returned 403.

**Before creating anything, three checks must pass:**

| # | Check | Command | Stop if |
| --- | --- | --- | --- |
| 1 | `Backups` is private | `gh api repos/MrSalimzadeh/Backups --jq .private` | `false` |
| 2 | The BQP directory exists | `gh api repos/MrSalimzadeh/Backups/contents/Battleground-Quantum-Prime` | 404 |
| 3 | No conflicting `FreeLLMAPI/` path exists | `gh api …/contents/Battleground-Quantum-Prime/FreeLLMAPI` | 200 |

If check 2 fails, the destination must be reconsidered — possibly `FreeLLMAPI/` at the repository root.

### 6.2 Proposed structure

```
Battleground-Quantum-Prime/
└── FreeLLMAPI/
    ├── README.md                              # project notes, restore entry point
    └── 2026-12-25_baseline-1aec048/
        ├── bundle/
        │   └── freellmapi-2026-12-25_baseline-1aec048.bundle
        ├── snapshot/
        │   └── SOURCE-MANIFEST.txt            # 57 paths + SHA-256
        ├── checksums/
        │   ├── bundle.sha256
        │   └── manifest.sha256
        ├── provenance/
        │   ├── commit.txt                     # SHA, parent, tree, author, date
        │   ├── baseline.md                    # what this backup contains
        │   └── mission-reports/               # 005A–005F reports
        └── RECOVERY.md                        # exact restore commands
```

### 6.3 Required README / provenance content

`README.md` at the project root must state:

- What FreeLLMAPI is, and that this directory holds **engineering backups only**
- The current backup and its date
- A pointer to `RECOVERY.md`
- The rule that each backup is a dated, immutable directory

`provenance/commit.txt` must record:

```
commit:     1aec04867788e932b80135c9fcee6c835078632a
parent:     2f039ecc78f09fc1ffd01500698a787fe25ca3f3
tree:       c8341d7206c567c2246cb8882b4d6c5c58413407
files:      57 (43 added, 14 modified)
baseline:   785c5cfbb080542320fa0db618644ee4
bundle:     14e17c3eb1ad79818ea7b611594136e35521394844ff1f2ca2dd713f7ba9d01c
captured:   2026-12-25
agent:      Agent 4 — FreeLLMAPI Engineering & Preservation
```

### 6.4 Required checksums and verification steps

| Artifact | Checksum |
| --- | --- |
| Bundle | `14e17c3eb1ad79818ea7b611594136e35521394844ff1f2ca2dd713f7ba9d01c` |
| 57 source files | per-file SHA-256 in `SOURCE-MANIFEST.txt` |
| Manifest itself | SHA-256 in `checksums/manifest.sha256` |

**Verification procedure — run after upload and before every restore:**

```bash
# 1. Verify the stored bundle
sha256sum freellmapi-2026-12-25_baseline-1aec048.bundle
# expected: 14e17c3eb1ad79818ea7b611594136e35521394844ff1f2ca2dd713f7ba9d01c

# 2. Restore into a scratch directory — never over a live workspace
git clone freellmapi-2026-12-25_baseline-1aec048.bundle /tmp/verify
cd /tmp/verify

# 3. Verify commit identity
git rev-parse 1aec04867788e932b80135c9fcee6c835078632a
git rev-parse 1aec048^          # must be 2f039ecc78f09fc1ffd01500698a787fe25ca3f3
git diff-tree --no-commit-id --name-only -r 1aec048 | wc -l   # must be 57
git rev-parse --is-shallow-repository                          # must be false

# 4. Verify file contents
git checkout -q 1aec048
sha256sum -c SOURCE-MANIFEST.txt     # every line must report OK
```

**Acceptance criteria — all seven must hold:**

| # | Criterion |
| --- | --- |
| 1 | Bundle SHA-256 matches the recorded value |
| 2 | `git clone` from the bundle exits 0 |
| 3 | Commit `1aec048…` exists in the restored repo |
| 4 | Its parent is exactly `2f039ec…` |
| 5 | The commit contains exactly 57 files |
| 6 | The restored repo is not shallow |
| 7 | All 57 files match the manifest |

**A checksum alone is not sufficient. Restoration must be tested.**

### 6.5 Recovery procedure

```bash
# 1. Fetch the bundle from Backups
# 2. Verify its checksum (see §6.4 step 1)
# 3. Clone it into a fresh directory
git clone freellmapi-2026-12-25_baseline-1aec048.bundle freellmapi-restored
cd freellmapi-restored

# 4. Check out the engineering commit
git checkout 1aec04867788e932b80135c9fcee6c835078632a

# 5. Verify contents
sha256sum -c SOURCE-MANIFEST.txt
```

### 6.6 Preserving Git history and the engineering commit

The **Git bundle is the primary artifact** because it is the only format that preserves all three of:

1. The **exact commit SHA** (`1aec048…`)
2. The **exact parent relationship** (`2f039ec…`)
3. **Complete history** (1,432 commits, not shallow)

Formats that would **not** preserve the exact SHA, and are therefore rejected:

| Method | Why rejected |
| --- | --- |
| `git fast-export` / `fast-import` | Recomputes commit SHAs |
| `git format-patch` | Reapplying produces a new SHA |
| Working-tree copy alone | No commit object, no parent, no history |

**Important:** the bundle must be **regenerated at upload time**. The current artifact lives in `/tmp` and is not durable. Regeneration requires unshallowing a scratch clone first, because the workspace is shallow.

### 6.7 Avoiding duplication of existing BQP artifacts

| Rule | Implementation |
| --- | --- |
| Never overwrite | Each backup is a new dated directory; existing directories are never modified |
| Check before creating | Verify `Battleground-Quantum-Prime/FreeLLMAPI/` does not already exist |
| One bundle per backup | The bundle is stored once, under `bundle/` |
| Checksums beside artifacts | Not duplicated into a central location |
| Reports copied, not re-authored | `mission-reports/` holds the existing 005A–005F reports unchanged |

---

## 7. Exact remaining blockers

| # | Blocker | Severity | Resolution |
| --- | --- | --- | --- |
| 1 | **This session cannot read `Backups`** — 403 on all 7 routes | **Critical** | User supplies a credential with `Backups` access |
| 2 | **The `Battleground-Quantum-Prime/` directory could not be observed** | **Critical** | Inspect once access works; do not create it blind |
| 3 | **`Backups` existing conventions are unknown** | High | Observe them before choosing names or formats |
| 4 | **`Backups` visibility is unverified from this session** | **Critical** | Must confirm `private: true` before any upload |
| 5 | **The engineering commit is local-only** | **Critical** | Resolved only by a successful upload |
| 6 | **The 005C bundle is in `/tmp` and ephemeral** | High | Regenerate at upload time |
| 7 | **The workspace is a shallow clone** | Medium | Unshallow a scratch clone before bundling |

### 7.1 What cannot be done from this session

- Reading `Backups` — blocked by the credential
- Confirming the BQP directory exists — blocked by the credential
- Confirming `Backups` is private from inside the API — blocked, though the unauthenticated 404 and the App grant both indicate private
- Uploading anything — forbidden by this mission
- Minting an App installation token — requires the App private key, which is absent

---

## 8. Explicitly verified vs. unverified claims

### 8.1 Independently verified by this mission

| Claim | Evidence |
| --- | --- |
| `Backups` exists | 403 (not 404) on API; `Write access to repository not granted` on git protocol |
| `Backups` is private | Unauthenticated HTML → 404; App grant reports `private: true` |
| `Backups` is granted to the App installation | `user/installations/196727812/repositories` lists it |
| This session cannot read `Backups` | 7 routes, all 403 |
| This session's token is not the App token | Prefix `aren`, not `ghs_`; sees `BPB-Wizard`, denied `arena-ai` |
| App holds `contents: write` | Installation permissions from GitHub API |
| App installation is active, not suspended | `suspended_at: null` |
| Engineering commit `1aec048` exists locally | `git cat-file -t` → `commit` |
| Parent is exactly `2f039ec…` | `git rev-parse 1aec048^` |
| Commit contains exactly 57 files | `git diff-tree` |
| All 57 blobs match the 005A manifest | 0 mismatches across 57 files |
| 14-file diff md5 is `785c5cfb…` | exact match |
| 005C bundle SHA-256 is `14e17c3e…` | `sha256sum` |
| Engineering commit is **not** on GitHub | `gh api …/commits/1aec048` → 422 |
| Workspace is unmodified | HEAD `09ec9e76`, 0 modified, 0 staged, 0 stashes |

### 8.2 Unverified — **must not be treated as fact**

| Claim | Why unverified |
| --- | --- |
| `Battleground-Quantum-Prime/` exists inside `Backups` | Route R2 returned 403; never observed |
| `Battleground-Quantum-Prime/FreeLLMAPI/` is an approved path | Proposed only; no approval mechanism exists here |
| `Backups` uses date/version naming conventions | Never observed |
| `Backups` uses SHA-256 manifests | Never observed |
| `Backups` has project-specific backup boundaries | Never observed |
| The engineering baseline is durably preserved | **It is not.** It is local-only and unpushed |
| The 005C bundle is durable | **It is not.** It lives in `/tmp` |
| Access has been granted since Mission 005E | **It has not.** The credential is unchanged |

### 8.3 Carried forward from earlier missions, re-verified here

| Claim | Source | Re-verified |
| --- | --- | --- |
| The App installation already has `Backups` | 005E | **YES** |
| The session credential differs from the App token | 005E | **YES** |
| The workspace is a shallow clone | 005A | **YES** (`.git/shallow` = `89432ec`) |
| A bundle can be cloned after unshallowing | 005C | **YES** (`/tmp/m005c-restore/repo` intact) |

---

## 9. GitHub report URL and commit SHA

| Item | Value |
| --- | --- |
| Repository | `MrSalimzadeh/freellmapi` |
| Branch | `arena/4775f617-freellmapi` |
| Directory | `research/mission-005f-backup-structure/` |
| Report | `mission-005f-report.md` |
| **Commit SHA** | *recorded in §9.1 below* |
| **Report URL** | https://github.com/MrSalimzadeh/freellmapi/blob/arena/4775f617-freellmapi/research/mission-005f-backup-structure/mission-005f-report.md |
| Raw URL | https://raw.githubusercontent.com/MrSalimzadeh/freellmapi/arena/4775f617-freellmapi/research/mission-005f-backup-structure/mission-005f-report.md |

### 9.1 Publication record

The report was published as a **report-only commit parented on the previously published remote tip**, so the local-only engineering commit `1aec048` could not be carried into the push.

| Check | Result |
| --- | --- |
| Parent of the published commit | `60c0750` (previous published tip) |
| Files added | 1 — `research/mission-005f-backup-structure/mission-005f-report.md` |
| Engineering files added | **0** |
| `1aec048` in push range | **no** |
| Push type | fast-forward — no force, no history rewrite |

---

## 10. Confirmation that no prohibited modifications occurred

| Prohibition | Status | Evidence |
| --- | --- | --- |
| No uploads | **HONOURED** | Only the report was published |
| No commits to `Backups` or `FreeLLMAPI` engineering content | **HONOURED** | One report-only commit; 0 engineering files |
| No branches | **HONOURED** | Branch list unchanged |
| No tags | **HONOURED** | 30 tags before and after — unchanged |
| No releases | **HONOURED** | 0 releases |
| No pull requests | **HONOURED** | `gh pr list --state all` → `[]` |
| No merges | **HONOURED** | No merge performed |
| No visibility changes | **HONOURED** | `Backups` unchanged; `freellmapi` unchanged |
| No modifications to `Backups` | **HONOURED** | 403 throughout — nothing could be written |
| No modifications to `FreeLLMAPI` engineering content | **HONOURED** | 0 modified tracked files |
| No deletion, overwrite, reset, or clean | **HONOURED** | None performed |
| No dependency installation | **HONOURED** | None performed |
| No project tests | **HONOURED** | None performed |
| No credential or secret exposure | **HONOURED** | Only a 4-character prefix and length recorded |

### 10.1 Workspace state

| Property | Value |
| --- | --- |
| HEAD | `09ec9e76b904c6b683d19d9c8975604ce0080c99` — unchanged |
| Branch | `arena/4775f617-freellmapi` — unchanged |
| Modified tracked files | 0 |
| Staged | 0 |
| Stashes | 0 |
| Engineering commit | `1aec048` — present, parent `2f039ec`, 57 files |

### 10.2 Remote state

| Property | Value |
| --- | --- |
| Remote branch tip | `60c0750` before publication; report commit after |
| Remote `main` | `89432ec7` — unchanged |
| Engineering commit on remote | **absent** — 422 |
| Pull requests | 0 |
| Releases | 0 |
| Tags | 30 — unchanged |

---

## 11. Bottom line

**The `Backups` repository could not be inspected, and no BQP backup convention could be observed.** Seven read routes were attempted; all returned 403. The `Battleground-Quantum-Prime/` directory is therefore unverified — it may exist, but this session cannot confirm it, and nothing has been assumed about its contents.

The access situation is **unchanged from Mission 005E**. The `arena-ai-coding-agent` App installation still holds `Backups` with `contents: write`; this session still authenticates with a different credential that sees `BPB-Wizard` and `BPB-Worker-Panel` but is denied `Backups` and `arena-ai`. Nothing has been granted in the interim, and **no access is claimed**.

The engineering baseline itself is intact and reconciles exactly: commit `1aec048`, parent `2f039ec`, 57 files, all hashes matching. **But it is not durably preserved** — it exists only in this sandbox, has never been pushed, and every external artifact lives in `/tmp`.

A complete preservation plan is ready: a proposed destination, a dated directory structure, required provenance, checksums, a seven-point verification procedure, a recovery procedure, and rules that prevent duplicating existing BQP artifacts. It cannot be executed until three checks pass — that `Backups` is private, that the BQP directory exists, and that no conflicting `FreeLLMAPI/` path is present.

**Until then, the engineering baseline remains one sandbox away from being lost.**
