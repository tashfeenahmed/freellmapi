//! Persistence infrastructure
//!
//! SQLite is owned exclusively by Rust. Nothing in the frontend or in any
//! adapter issues SQL directly; every write goes through [`Database`].

use rusqlite::{Connection, OpenFlags};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Mutex;

/// SQLite handle.
///
/// `Connection` is `Send` but not `Sync`, and `transaction` needs `&mut self`,
/// so the handle is guarded by a `tokio::sync::Mutex` rather than an `RwLock`.
pub struct Database {
    conn: Arc<Mutex<Connection>>,
    path: PathBuf,
}

impl Database {
    /// Open (creating if necessary) a database at `path`.
    ///
    /// Foreign key enforcement is switched on for every connection.
    pub fn new(path: impl AsRef<Path>) -> Result<Self, Box<dyn std::error::Error>> {
        let path = path.as_ref().to_path_buf();

        let conn = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )?;

        // WAL lets readers proceed while a writer holds the lock, and
        // `synchronous = NORMAL` is the recommended pairing with it: a committed
        // transaction survives an application crash, only an OS crash can lose
        // the last few. `busy_timeout` matters because a second process opening
        // the same file would otherwise get SQLITE_BUSY immediately instead of
        // waiting.
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;",
        )?;

        Ok(Self { conn: Arc::new(Mutex::new(conn)), path })
    }

    /// Open a private in-memory database (used by tests).
    pub fn open_in_memory() -> Result<Self, Box<dyn std::error::Error>> {
        let conn = Connection::open_in_memory()?;
        // WAL does not apply to an in-memory database; the rest still do.
        conn.execute_batch(
            "PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;",
        )?;

        Ok(Self { conn: Arc::new(Mutex::new(conn)), path: PathBuf::from(":memory:") })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Run a statement that returns no rows.
    pub async fn execute<P: rusqlite::Params>(
        &self,
        sql: &str,
        params: P,
    ) -> Result<usize, rusqlite::Error> {
        let conn = self.conn.lock().await;
        conn.execute(sql, params)
    }

    /// Run a query and map every row.
    pub async fn query<T, P, F>(
        &self,
        sql: &str,
        params: P,
        f: F,
    ) -> Result<Vec<T>, rusqlite::Error>
    where
        P: rusqlite::Params,
        F: Fn(&rusqlite::Row<'_>) -> Result<T, rusqlite::Error>,
    {
        let conn = self.conn.lock().await;
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map(params, f)?;

        let mut results = Vec::new();
        for row in rows {
            results.push(row?);
        }
        Ok(results)
    }

    /// Run `f` inside an explicit transaction. The transaction commits when `f`
    /// returns `Ok` and rolls back when it returns `Err`.
    pub async fn transaction<F, T>(&self, f: F) -> Result<T, rusqlite::Error>
    where
        F: FnOnce(&rusqlite::Transaction<'_>) -> Result<T, rusqlite::Error>,
    {
        let mut conn = self.conn.lock().await;
        // rusqlite has no closure form: it hands back a Transaction that must be
        // committed explicitly. Returning early from `f` leaves `tx` to be
        // dropped, which rolls the transaction back.
        let tx = conn.transaction()?;
        let result = f(&tx)?;
        tx.commit()?;
        Ok(result)
    }
}

/// Versioned, forward-only migration runner.
///
/// Migrations are plain `.sql` files applied in filename order. Each file is
/// recorded in `schema_migrations` after a successful commit, so re-running is
/// a no-op. Historical migrations are never rewritten.
pub struct MigrationRunner {
    database: Arc<Database>,
}

impl MigrationRunner {
    pub fn new(database: Arc<Database>) -> Self {
        Self { database }
    }

    /// Apply every pending `*.sql` file in `dir`.
    ///
    /// Returns the names of the migrations that were applied by this call.
    pub async fn run_migrations(
        &self,
        dir: impl AsRef<Path>,
    ) -> Result<Vec<String>, Box<dyn std::error::Error>> {
        let dir = dir.as_ref();
        self.ensure_migrations_table().await?;

        let mut files: Vec<PathBuf> = Vec::new();
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("sql") {
                files.push(path);
            }
        }
        // Lexicographic order == numeric order for zero-padded prefixes.
        files.sort();

        let mut applied = Vec::new();
        for path in files {
            // A non-UTF-8 file name is an error, not an empty string. Recording
            // "" would make the migration permanently invisible: `is_applied`
            // would report it as done on every later run.
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| {
                    format!("migration file name is not valid UTF-8: {}", path.display())
                })?
                .to_string();

            if self.is_applied(&name).await? {
                continue;
            }

            let sql = std::fs::read_to_string(&path)?;
            self.apply(&name, &sql).await?;
            applied.push(name);
        }

        Ok(applied)
    }

    /// Names of all migrations already recorded as applied.
    pub async fn applied_migrations(&self) -> Result<Vec<String>, rusqlite::Error> {
        self.database
            .query("SELECT name FROM schema_migrations ORDER BY name", rusqlite::params![], |row| {
                row.get::<_, String>(0)
            })
            .await
    }

    async fn ensure_migrations_table(&self) -> Result<(), rusqlite::Error> {
        self.database
            .execute(
                "CREATE TABLE IF NOT EXISTS schema_migrations (
                    name       TEXT PRIMARY KEY,
                    applied_at TEXT NOT NULL
                )",
                rusqlite::params![],
            )
            .await
            .map(|_| ())
    }

    async fn is_applied(&self, name: &str) -> Result<bool, rusqlite::Error> {
        let counts = self
            .database
            .query(
                "SELECT COUNT(*) FROM schema_migrations WHERE name = ?1",
                rusqlite::params![name],
                |row| row.get::<_, i64>(0),
            )
            .await?;

        Ok(counts.first().copied().unwrap_or(0) > 0)
    }

    async fn apply(&self, name: &str, sql: &str) -> Result<(), rusqlite::Error> {
        let now = chrono::Utc::now().to_rfc3339();

        self.database
            .transaction(|tx| {
                tx.execute_batch(sql)?;
                tx.execute(
                    "INSERT INTO schema_migrations (name, applied_at) VALUES (?1, ?2)",
                    rusqlite::params![name, now],
                )?;
                Ok(())
            })
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn opens_in_memory_and_enforces_foreign_keys() {
        let db = Database::open_in_memory().expect("opens");
        db.execute("CREATE TABLE parent (id INTEGER PRIMARY KEY)", rusqlite::params![])
            .await
            .expect("creates parent");
        db.execute(
            "CREATE TABLE child (
                id INTEGER PRIMARY KEY,
                parent_id INTEGER NOT NULL REFERENCES parent(id)
            )",
            rusqlite::params![],
        )
        .await
        .expect("creates child");

        // An orphan row must be rejected because PRAGMA foreign_keys is ON.
        let err = db
            .execute("INSERT INTO child (id, parent_id) VALUES (1, 999)", rusqlite::params![])
            .await
            .expect_err("foreign key violation");
        assert_eq!(err.sqlite_error_code(), Some(rusqlite::ErrorCode::ConstraintViolation));
    }

    #[tokio::test]
    async fn transaction_commits_on_success() {
        let db = Database::open_in_memory().expect("opens");
        db.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)", rusqlite::params![])
            .await
            .expect("creates t");

        db.transaction(|tx| {
            tx.execute("INSERT INTO t (id, v) VALUES (1, 'a')", rusqlite::params![])?;
            Ok(())
        })
        .await
        .expect("commits");

        let rows = db
            .query("SELECT v FROM t", rusqlite::params![], |r| r.get::<_, String>(0))
            .await
            .expect("reads");
        assert_eq!(rows, ["a".to_string()]);
    }

    #[tokio::test]
    async fn transaction_rolls_back_on_error() {
        let db = Database::open_in_memory().expect("opens");
        db.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)", rusqlite::params![])
            .await
            .expect("creates t");

        let result = db
            .transaction(|tx| -> Result<(), rusqlite::Error> {
                tx.execute("INSERT INTO t (id) VALUES (1)", rusqlite::params![])?;
                Err(rusqlite::Error::InvalidParameterName("boom".to_string()))
            })
            .await;
        assert!(result.is_err());

        let rows = db
            .query("SELECT id FROM t", rusqlite::params![], |r| r.get::<_, i64>(0))
            .await
            .expect("reads");
        assert!(rows.is_empty(), "rolled back, table must be empty");
    }

    #[tokio::test]
    async fn applies_migrations_in_order_and_only_once() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(
            dir.path().join("001_first.sql"),
            "CREATE TABLE first (id INTEGER PRIMARY KEY);",
        )
        .expect("writes 001");
        std::fs::write(
            dir.path().join("002_second.sql"),
            "CREATE TABLE second (id INTEGER PRIMARY KEY, first_id INTEGER REFERENCES first(id));",
        )
        .expect("writes 002");

        let db = Arc::new(Database::open_in_memory().expect("opens"));
        let runner = MigrationRunner::new(db);

        let applied = runner.run_migrations(dir.path()).await.expect("migrates");
        assert_eq!(applied, ["001_first.sql", "002_second.sql"]);

        // Second run must be a no-op.
        let again = runner.run_migrations(dir.path()).await.expect("migrates");
        assert!(again.is_empty());

        let recorded = runner.applied_migrations().await.expect("lists");
        assert_eq!(recorded, ["001_first.sql", "002_second.sql"]);
    }

    #[tokio::test]
    async fn a_failing_migration_leaves_nothing_applied() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("001_ok.sql"), "CREATE TABLE ok (id INTEGER PRIMARY KEY);")
            .expect("writes 001");
        std::fs::write(dir.path().join("002_broken.sql"), "THIS IS NOT SQL;").expect("writes 002");

        let db = Arc::new(Database::open_in_memory().expect("opens"));
        let runner = MigrationRunner::new(db);

        assert!(runner.run_migrations(dir.path()).await.is_err());

        // 001 committed before 002 failed; 002 must not be recorded.
        let recorded = runner.applied_migrations().await.expect("lists");
        assert_eq!(recorded, ["001_ok.sql"]);
    }
}
