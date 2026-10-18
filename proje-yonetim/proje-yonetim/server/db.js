import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  handle TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS projects(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  task_seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members(
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('proje_yoneticisi','takim_uyesi','izleyici')),
  PRIMARY KEY(project_id, user_id)
);
CREATE TABLE IF NOT EXISTS board_columns(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'custom',
  position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  creator_id INTEGER NOT NULL REFERENCES users(id),
  priority TEXT CHECK(priority IN ('dusuk','orta','yuksek','acil')),
  due_date TEXT,
  estimate_min INTEGER,
  column_id INTEGER NOT NULL REFERENCES board_columns(id),
  position REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  in_progress_at INTEGER,
  done_at INTEGER,
  UNIQUE(project_id, number)
);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);
CREATE INDEX IF NOT EXISTS idx_tasks_column ON tasks(column_id);
CREATE TABLE IF NOT EXISTS tags(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  norm_name TEXT NOT NULL,
  color TEXT NOT NULL,
  UNIQUE(project_id, norm_name)
);
CREATE TABLE IF NOT EXISTS task_tags(
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY(task_id, tag_id)
);
CREATE TABLE IF NOT EXISTS comments(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  edited_at INTEGER
);
CREATE TABLE IF NOT EXISTS watchers(
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(task_id, user_id)
);
CREATE TABLE IF NOT EXISTS notifications(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
  message TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0,
  dedupe_key TEXT,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_notif_dedupe ON notifications(user_id, dedupe_key);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, is_read);
-- Aktivite kayıtları değiştirilemez (NFR-05): bu tabloya güncelleme/silme API'si yoktur.
-- task_id bilinçli olarak yabancı anahtar değildir: görev silinse de geçmiş korunur.
CREATE TABLE IF NOT EXISTS activity(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id INTEGER,
  task_key TEXT,
  user_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_project ON activity(project_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_activity_task ON activity(task_id);
CREATE TABLE IF NOT EXISTS saved_queries(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  query TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- ============ Faz 2 ============
-- FR-07 dosya ekleri (dosyanın kendisi diskte, stored_name ile saklanır)
CREATE TABLE IF NOT EXISTS attachments(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  stored_name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_att_task ON attachments(task_id);
-- FR-08 özel görev şablonları (hazır "Hata Raporu" şablonu kodda tanımlıdır)
CREATE TABLE IF NOT EXISTS templates(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  norm_name TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  priority TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  estimate_min INTEGER,
  creator_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(project_id, norm_name)
);
-- FR-18 zaman takibi: sayaç ve elle girilen kayıtlar
CREATE TABLE IF NOT EXISTS time_entries(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('timer','manual')),
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  seconds INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_time_task ON time_entries(task_id);
-- Bir kullanıcının aynı anda yalnızca bir sayacı çalışabilir (veritabanı düzeyinde de zorlanır)
CREATE UNIQUE INDEX IF NOT EXISTS idx_time_running ON time_entries(user_id) WHERE ended_at IS NULL AND kind = 'timer';
-- FR-17 kişisel pano düzeni
CREATE TABLE IF NOT EXISTS user_prefs(
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  home_layout TEXT NOT NULL DEFAULT '[]'
);
-- FR-19 raporlar için durum geçmişi: görev oluşturma / sütun değiştirme / silme olayları
CREATE TABLE IF NOT EXISTS task_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('created','moved','deleted')),
  to_kind TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_project ON task_events(project_id, at);
CREATE INDEX IF NOT EXISTS idx_events_task ON task_events(task_id, at);
`;

/** Faz 1 veritabanındaki görevler için, elde bulunan zaman damgalarından yaklaşık bir geçmiş üretir. */
function backfillEvents(db) {
  const rows = db
    .prepare(
      `SELECT t.id, t.project_id, t.created_at, t.updated_at, t.in_progress_at, t.done_at, c.kind
         FROM tasks t JOIN board_columns c ON c.id=t.column_id ORDER BY t.id`
    )
    .all();
  const ins = db.prepare('INSERT INTO task_events(project_id,task_id,type,to_kind,at) VALUES(?,?,?,?,?)');
  for (const t of rows) {
    ins.run(t.project_id, t.id, 'created', 'todo', t.created_at);
    let last = 'todo';
    if (t.in_progress_at) {
      ins.run(t.project_id, t.id, 'moved', 'progress', t.in_progress_at);
      last = 'progress';
    }
    if (t.done_at) {
      ins.run(t.project_id, t.id, 'moved', 'done', t.done_at);
      last = 'done';
    }
    if (t.kind !== last && !(t.kind === 'done' && t.done_at)) {
      ins.run(t.project_id, t.id, 'moved', t.kind, Math.max(t.updated_at, t.created_at));
    }
  }
}

export const SCHEMA_VERSION = 1;

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  const v = db.prepare('PRAGMA user_version').get().user_version;
  if (v < 1) {
    // Faz 1 → Faz 2 geçişi: yeni tablolar yukarıda oluşturuldu, geçmişi geriye dönük doldur
    db.exec('BEGIN');
    try {
      backfillEvents(db);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return db;
}
