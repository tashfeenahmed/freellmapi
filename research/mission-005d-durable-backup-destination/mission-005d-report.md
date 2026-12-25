# Mission 005D — Durable Backup Destination Discovery & Repository Organization Audit

**Date:** 2026-12-25 (UTC)
**Repository:** `MrSalimzadeh/freellmapi` (fork of `tashfeenahmed/freellmapi`)
**Branch:** `arena/4775f617-freellmapi`
**Mission type:** read-only investigation. No repository created, modified, renamed, or uploaded to. No visibility or settings changed. No dependencies installed, no tests run.

---

## 1. Mission outcome

**The investigation found no reachable private destination.** This is a hard blocker, and it is reported rather than worked around.

`MrSalimzadeh/Backups` **exists** but is **not accessible** to the GitHub token available in this session. No other private repository is visible either. Every repository this token can reach is **public**.

| Question | Answer |
| --- | --- |
| Does `MrSalimzadeh/Backups` exist? | **Yes** — proven by 403 vs 404 discrimination |
| Can this token read or write it? | **No** — 403 on every route |
| Can this token see *any* private repo? | **No** — zero visible |
| Can this token create a new private repo? | **Unknown** — untestable without mutating |
| Is a compliant durable destination reachable now? | **No** |

**Consequence:** the engineering baseline cannot be durably preserved on GitHub with the credentials available. The plan in §8 is implementation-ready but cannot be executed until access is granted.

---

## 2. Complete repository inventory

### 2.1 Accessible to this token (4 repositories)

| Repository | Visibility | Purpose (inferred) | Default branch | Token permission | Size | Last push |
| --- | --- | --- | --- | --- | --- | --- |
| `MrSalimzadeh/freellmapi` | **public** | AI gateway / free-LLM API proxy (fork) | `main` | admin, maintain, push, triage, pull | 33,966 KB | 2026-12-25 |
| `MrSalimzadeh/BPB-Wizard` | **public** | Wizard tooling (Go) | `main` | admin, maintain, push, triage, pull | 813 KB | 2025-12-11 |
| `MrSalimzadeh/BPB-Worker-Panel` | **public** | Worker panel (TypeScript) | `main` | admin, maintain, push, triage, pull | 64,857 KB | 2026-02-24 |
| `MrSalimzadeh/public-apis` | **public** | Public API catalogue | `master` | admin, maintain, push, triage, pull | 23,870 KB | 2026-12-25 |

### 2.2 Inaccessible to this token

| Repository | Status | Evidence |
| --- | --- | --- |
| `MrSalimzadeh/Backups` | **EXISTS, inaccessible** | HTTP 403 `Resource not accessible by integration`; git protocol: `Write access to repository not granted` |
| `MrSalimzadeh/Avasam_YouTube_DL` | Blocked by GitHub ToS | HTTP 403 `Repository access blocked`, reason `tos`, created 2026-05-11 |
| `MrSalimzadeh/Downloader` | Blocked by GitHub ToS | HTTP 403 `Repository access blocked`, reason `tos`, created 2026-05-11 |

### 2.3 Not present

| Category | Result |
| --- | --- |
| Gists | **0** |
| Organizations / memberships | **0** |
| Collaborator repositories | **0** |

### 2.4 Token characterisation

| Property | Value |
| --- | --- |
| Identity | `MrSalimzadeh` (Mohammadreza Salimzadeh), user since 2019-07-25 |
| Auth method | `GH_TOKEN` environment variable |
| `X-Oauth-Scopes` | **empty** — not a classic PAT with broad `repo` scope |
| `X-Accepted-Oauth-Scopes` | `repo` (what the endpoint accepts, not what is granted) |
| GraphQL `viewer.repositories` | `totalCount: 4`, all `isPrivate: false` |
| Rate limit | 5,000/hour, ~4,947 remaining |

The empty OAuth-scope header combined with per-repository admin grants indicates a **fine-grained personal access token or GitHub App installation token scoped to specific repositories**. That is why `Backups` returns 403 rather than being listed: it exists but was not granted to this token.

---

## 3. Assessment of `MrSalimzadeh/Backups`

### 3.1 Existence — proven, not assumed

Three independent tests discriminate "exists but inaccessible" from "does not exist":

| Test | Nonexistent control | `Backups` | Interpretation |
| --- | --- | --- | --- |
| REST API status | `404 Not Found` | **`403 Forbidden`** | Exists, access denied |
| Git protocol message | `Repository not found.` | **`Write access to repository not granted.`** | Exists, access denied |
| API error body | `Not Found` | **`Resource not accessible by integration`** | Integration-scoped denial |

Controls used: `MrSalimzadeh/zzz-nonexistent-9f3a2b` (404 / "Repository not found") and `octocat/Hello-World` (200 / readable). The contrast is unambiguous.

Casing variants (`Backups`, `backups`, `BACKUPS`) all return 403, consistent with a single existing private repository.

### 3.2 Contents — **cannot be inspected**

Every route to the repository's contents is denied:

| Route | Result |
| --- | --- |
| `GET /repos/MrSalimzadeh/Backups` | 403 |
| `GET /repos/MrSalimzadeh/Backups/contents/` | 403 (same token) |
| `git ls-remote` | 403 |
| Repository search | `total_count: 0` |
| GraphQL viewer | not listed |

### 3.3 Suitability — **cannot be assessed**

The mission asked whether the existing organization can accommodate multiple unrelated projects without becoming disorganized. **That question cannot be answered**, because the repository's structure is invisible to this token.

Any statement about its contents, naming conventions, or capacity would be speculation. It is therefore reported as **UNKNOWN**, not assumed empty and not assumed suitable.

---

## 4. Recommended destination

### 4.1 Recommendation

**`MrSalimzadeh/Backups` — conditional on access being granted.**

It is the only known private repository on the account, and private storage is mandatory because the payload is engineering source code. No public repository may be used.

### 4.2 Why no public repository qualifies

All four accessible repositories are **public**. Publishing the engineering baseline to any of them would expose source code, which the mission forbids. `freellmapi` itself is public, so even a new branch there would leak the content.

### 4.3 Why not create a new repository

Creating a repository is a mutation, which this read-only mission forbids. It is also not clearly better: a new private repo would need the same access grant as `Backups`, and a dedicated repository fragments the account's storage.

### 4.4 Blocking action required

The token must be granted access to `MrSalimzadeh/Backups`. Until then no upload is possible. See §8.

---

## 5. Proposed directory structure

Designed for multiple unrelated projects, versioning, and straightforward restoration. The root namespace is **per project**, so adding a project never disturbs an existing one.

```
Backups/
├── README.md                          # index of all projects and their latest backup
├── projects/
│   ├── freellmapi/
│   │   ├── README.md                  # project-level notes, restore entry point
│   │   ├── 2026-12-25_baseline-1aec048/
│   │   │   ├── bundle/
│   │   │   │   └── freellmapi-2026-12-25_baseline-1aec048.bundle
│   │   │   ├── snapshot/
│   │   │   │   ├── SOURCE-MANIFEST.txt        # 57 paths + SHA-256
│   │   │   │   └── files/                     # optional plain source snapshot
│   │   │   ├── checksums/
│   │   │   │   ├── bundle.sha256
│   │   │   │   └── manifest.sha256
│   │   │   ├── provenance/
│   │   │   │   ├── commit.txt                 # SHA, parent, tree, author, date
│   │   │   │   ├── baseline.md                # what this backup contains
│   │   │   │   └── mission-reports/           # copies of the research reports
│   │   │   └── RECOVERY.md                    # exact restore commands
│   │   └── latest -> 2026-12-25_baseline-1aec048   # symlink (or a text pointer)
│   └── <next-project>/
│       └── ...
└── _meta/
    ├── conventions.md                  # naming rules, one place to change them
    └── backup-log.md                   # append-only record of every backup
```

### 5.1 Design rules

| Rule | Rationale |
| --- | --- |
| One directory per project, never merged | Adding a project cannot disturb another |
| One directory per backup, named `YYYY-MM-DD_<label>` | Chronological, sortable, no collisions |
| Subdirectories by **content type**, not by date | Bundle, snapshot, checksums, provenance are always in the same place |
| `latest` pointer per project | Restoration never needs to guess the newest backup |
| Checksums stored beside the artifact they cover | Verification is self-contained |
| Provenance stored with the artifact | A backup is useless without knowing what it is |
| `_meta/` at root | Conventions and logs live outside any project |

### 5.2 Naming rules

- Dates are `YYYY-MM-DD` (ISO 8601, sorts lexically).
- Labels are lowercase, hyphen-separated: `baseline`, `pre-upgrade`, `incident-2027-01-15`.
- No spaces, no `final`, no `v2`, no `copy`.
- The engineering commit SHA appears in the directory name so a backup is identifiable without opening it.

---

## 6. Recommended backup format

### 6.1 Primary — Git bundle

| Property | Value |
| --- | --- |
| Artifact | `freellmapi-2026-12-25_baseline-1aec048.bundle` |
| Current SHA-256 | `14e17c3eb1ad79818ea7b611594136e35521394844ff1f2ca2dd713f7ba9d01c` |
| Size | 33,035,933 bytes (32 MB) |
| Commit preserved | `1aec04867788e932b80135c9fcee6c835078632a` |
| Parent preserved | `2f039ecc78f09fc1ffd01500698a787fe25ca3f3` |
| History | 1,432 commits, **not shallow** |

**Why the bundle is primary:** it preserves the exact commit SHA, the exact parent, and complete history. It is the only format that does all three. Restoration is one command.

### 6.2 Secondary — source snapshot with SHA-256 manifest

A plain file tree plus `SOURCE-MANIFEST.txt` listing all 57 paths with SHA-256.

**Why it is secondary but still included:** a bundle requires Git to read. A manifest lets anyone verify content without Git, and the plain tree is readable by any tool. It is a defence against a future where the bundle format is unavailable.

### 6.3 Not recommended as primary

| Method | Why not |
| --- | --- |
| `git fast-export` / `fast-import` | Recomputes SHAs — the exact commit identity is lost |
| `git format-patch` | Reapplying produces a new SHA |
| Full mirror clone | Larger than a bundle and offers no extra guarantee |
| Working-tree copy alone | No commit object, no parent, no history |

### 6.4 Combination

**Bundle + manifest + provenance**, stored together in one dated directory. The bundle is the recovery mechanism; the manifest is the independent verification; the provenance is the explanation.

---

## 7. Verification procedure

Run this after every upload, and before every restore.

### 7.1 After upload — verify the stored copy

```bash
# 1. Download the bundle from the backup repository
# 2. Verify its checksum matches the recorded value
sha256sum freellmapi-2026-12-25_baseline-1aec048.bundle
# expected: 14e17c3eb1ad79818ea7b611594136e35521394844ff1f2ca2dd713f7ba9d01c

# 3. Restore into a scratch directory — never over a live workspace
git clone freellmapi-2026-12-25_baseline-1aec048.bundle /tmp/verify
cd /tmp/verify

# 4. Confirm the commit identity
git rev-parse 1aec04867788e932b80135c9fcee6c835078632a
git rev-parse 1aec048^        # must be 2f039ecc78f09fc1ffd01500698a787fe25ca3f3

# 5. Confirm the file count
git diff-tree --no-commit-id --name-only -r 1aec048 | wc -l   # must be 57

# 6. Confirm the repository is not shallow
git rev-parse --is-shallow-repository   # must be false
```

### 7.2 Before restore — verify content

```bash
cd /tmp/verify
git checkout -q 1aec048
sha256sum -c SOURCE-MANIFEST.txt        # every line must report OK
```

### 7.3 Acceptance criteria

A backup is valid only if **all** of these hold:

| # | Criterion |
| --- | --- |
| 1 | Bundle SHA-256 matches the recorded value |
| 2 | `git clone` from the bundle exits 0 |
| 3 | Commit `1aec048…` exists in the restored repo |
| 4 | Its parent is exactly `2f039ec…` |
| 5 | The commit contains exactly 57 files |
| 6 | The restored repo is not shallow |
| 7 | All 57 files match the manifest |

A checksum alone is **not** sufficient. Restoration must be tested.

---

## 8. Security and privacy assessment

### 8.1 Why private storage is mandatory

The payload is engineering source code: 14 modified tracked files and 43 new files, including server-side TypeScript. Publishing it to a public repository would expose it to anyone.

### 8.2 Exposure analysis of the current state

| Item | Exposure | Assessment |
| --- | --- | --- |
| Engineering commit `1aec048` | **Not on GitHub** — `gh api …/commits/1aec048` returns 422 | **Safe** |
| Engineering files on remote | Published versions only (`web-search-tool.ts` blob `2750d635…`, not the local edit `629658a4…`) | **Safe** |
| Mission reports (005A–005C) | **Public** on `arena/4775f617-freellmapi` | Acceptable — reports contain no source code |
| 005C artifact SHA-256 | Public | Acceptable — a digest cannot reconstruct content |
| `/tmp/m005c-engineering.bundle` | Local only, not persisted | Not exposed, but not durable |

### 8.3 Risks of the proposed destination

| Risk | Assessment |
| --- | --- |
| `Backups` is private | **Required and assumed** — unverified, since contents are inaccessible |
| Bundle contains full upstream history | The upstream project is already public; no additional exposure |
| Bundle contains engineering source | **Private storage is the control that prevents exposure** |
| Symlink `latest` | Harmless; Git stores it as a link |

### 8.4 Recommendation

Before uploading, **confirm `Backups` is private**. If it is public, do not upload — the engineering source would be exposed.

---

## 9. Exact next-step implementation plan

Ordered, with the blocking step first.

### Step 1 — Grant access (BLOCKING, user action)

The token must be granted access to `MrSalimzadeh/Backups`. This is outside this mission's permissions and cannot be done read-only.

```
GitHub → Settings → Developer settings → Personal access tokens
  → select the token used by this session (GH_TOKEN)
  → Repository access → add MrSalimzadeh/Backups
  → Permissions → Contents: read and write
```

### Step 2 — Verify access

```bash
gh api repos/MrSalimzadeh/Backups --jq '{private, default_branch, permissions}'
```

Must return `private: true` and `push: true`. **Stop if `private` is false.**

### Step 3 — Inspect existing structure

```bash
gh api repos/MrSalimzadeh/Backups/contents/ --jq '.[] | "\(.type) \(.name)"'
```

Confirm no conflicting `projects/freellmapi/` path exists.

### Step 4 — Recreate the bundle (do not reuse `/tmp`)

The `/tmp` artifact is not durable. Regenerate it:

```bash
# In a scratch clone, never the original workspace
git clone --no-hardlinks /home/user/freellmapi /tmp/regen
cd /tmp/regen
git remote add gh https://github.com/MrSalimzadeh/freellmapi.git
git fetch --unshallow gh
git bundle create /tmp/freellmapi-2026-12-25_baseline-1aec048.bundle \
  refs/heads/arena/4775f617-freellmapi
sha256sum /tmp/freellmapi-2026-12-25_baseline-1aec048.bundle
```

### Step 5 — Verify the regenerated bundle

```bash
git clone /tmp/freellmapi-2026-12-25_baseline-1aec048.bundle /tmp/verify
cd /tmp/verify
git rev-parse 1aec048^        # 2f039ecc78f09fc1ffd01500698a787fe25ca3f3
git diff-tree --no-commit-id --name-only -r 1aec048 | wc -l   # 57
git rev-parse --is-shallow-repository   # false
```

**Do not proceed if any check fails.**

### Step 6 — Create the manifest

```bash
git diff-tree --no-commit-id --name-only -r 1aec048 | sort | \
  while read -r f; do printf "%s  %s\n" "$(git show 1aec048:$f | sha256sum | cut -d' ' -f1)" "$f"; done \
  > SOURCE-MANIFEST.txt
```

### Step 7 — Upload to the backup repository

Clone `Backups`, add the dated directory, commit, and push.

```
projects/freellmapi/2026-12-25_baseline-1aec048/
├── bundle/freellmapi-2026-12-25_baseline-1aec048.bundle
├── snapshot/SOURCE-MANIFEST.txt
├── checksums/bundle.sha256
├── provenance/commit.txt
├── provenance/baseline.md
└── RECOVERY.md
```

### Step 8 — Verify the upload

Re-download the bundle from GitHub and re-run §7.1. The stored copy must match the recorded SHA-256.

### Step 9 — Update the index

Add an entry to `Backups/README.md` and `Backups/_meta/backup-log.md`.

---

## 10. Explicit limitations and unresolved questions

### 10.1 Limitations

| # | Limitation |
| --- | --- |
| 1 | **`Backups` contents were never inspected.** Its organization, existing conventions, and capacity are unknown. |
| 2 | **No private repository is reachable** with the current token. The plan cannot be executed. |
| 3 | **`Backups` visibility is unverified.** If it is public, uploading would expose engineering source. |
| 4 | **The `/tmp` bundle is not durable.** It must be regenerated at upload time. |
| 5 | **Private-repository creation was not tested.** Whether this token can create one is unknown, and testing it would violate the read-only constraint. |
| 6 | **The engineering commit remains local-only** and exists in exactly one place: this sandbox. |

### 10.2 Unresolved questions

| # | Question | Why it matters |
| --- | --- | --- |
| 1 | Is `MrSalimzadeh/Backups` private? | Determines whether it is a legal destination at all |
| 2 | What is its existing structure? | Determines whether the proposed tree fits or conflicts |
| 3 | Can this token be granted access, or must a different credential be used? | Determines whether the plan is executable here |
| 4 | Should the bundle include full upstream history (32 MB) or be truncated? | A truncated bundle would be smaller but would not be independently clonable |
| 5 | Is a plain source snapshot wanted in addition to the bundle? | Adds redundancy at the cost of duplicating 57 files |

### 10.3 What would change the recommendation

- If `Backups` is **public**, no upload is permissible and a new private repository must be created instead.
- If the token **cannot** be granted access, the engineering baseline cannot be preserved on GitHub from this session, and an out-of-band transfer (user-initiated) is the only route.

---

## 11. Baseline reconciliation

Verified during this mission, unchanged from Mission 005B/005C:

| Property | Value | Status |
| --- | --- | --- |
| Engineering commit | `1aec04867788e932b80135c9fcee6c835078632a` | **present** |
| Parent | `2f039ecc78f09fc1ffd01500698a787fe25ca3f3` | **exact match** |
| Files in commit | 57 (43 added, 14 modified) | **verified** |
| 57 blobs vs 005A manifest | 57/57 match, 0 mismatches | **verified** |
| 14-file diff md5 | `785c5cfbb080542320fa0db618644ee4` | **exact match** (default abbreviation; `cd6ed936…` with `core.abbrev=40` — content identical) |
| 005C bundle SHA-256 | `14e17c3eb1ad79818ea7b611594136e35521394844ff1f2ca2dd713f7ba9d01c` | **present, matches** |
| Bundle size | 33,035,933 bytes | **matches** |
| Workspace HEAD | `09ec9e76b904c6b683d19d9c8975604ce0080c99` | **unchanged** |
| Modified tracked files | 0 | **clean** |

---

## 12. Bottom line

**`MrSalimzadeh/Backups` exists but is not reachable.** The token available in this session can administer four repositories, and all four are public. It cannot read, write, or even list any private repository, including the one the mission identified.

That makes the mission's primary objective — finding a private GitHub destination — **unsatisfiable with the current credentials**. The blocker is access, not design.

The plan itself is complete and implementation-ready: a per-project, per-date directory tree; a Git bundle as the primary artifact because it is the only format that preserves the exact commit SHA and parent; a SHA-256 manifest as independent verification; and a nine-step procedure with explicit stop conditions.

Two things must happen before any upload. **First**, the token needs access to `Backups`, and `Backups` must be confirmed private — uploading engineering source to a public repository would be a serious exposure. **Second**, the bundle must be regenerated at upload time, because the current one lives in `/tmp` and will not survive the sandbox.

Until then, the engineering baseline remains local-only, in exactly one place, and genuinely undurable.
