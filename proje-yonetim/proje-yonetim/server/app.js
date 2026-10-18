process.env.TZ ||= 'Europe/Istanbul';

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import * as P from '../shared/parser.js';
import * as R from './reports.js';

export const MAX_UPLOAD = 10 * 1024 * 1024; // FR-07: dosya başına en fazla 10 MB
const INLINE_IMAGE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']); // SVG bilerek yok (betik taşıyabilir)
const COLUMN_KINDS = ['todo', 'progress', 'custom', 'done', 'qa'];
const PANEL_TYPES = ['my_tasks', 'due_soon', 'notifications', 'saved_query'];
const BUG_FIELDS = [
  { key: 'browser', label: 'Tarayıcı', required: false, type: 'text', group: 'Ortam' },
  { key: 'os', label: 'İşletim sistemi', required: false, type: 'text', group: 'Ortam' },
  { key: 'version', label: 'Sürüm', required: false, type: 'text', group: 'Ortam' },
  { key: 'steps', label: 'Yeniden üretme adımları', required: true, type: 'textarea' },
  { key: 'expected', label: 'Beklenen sonuç', required: false, type: 'textarea' },
  { key: 'actual', label: 'Gerçekleşen sonuç', required: true, type: 'textarea' },
];

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const SHARED_DIR = path.join(ROOT, 'shared');

// ---------------------------------------------------------------- sabitler
export const ROLE_LABEL = { yonetici: 'Yönetici', proje_yoneticisi: 'Proje Yöneticisi', takim_uyesi: 'Takım Üyesi', izleyici: 'İzleyici' };
const PROJECT_ROLES = ['proje_yoneticisi', 'takim_uyesi', 'izleyici'];
const DEFAULT_COLUMNS = [
  ['Yapılacak', 'todo'],
  ['Devam Ediyor', 'progress'],
  ['Test (QA)', 'qa'],
  ['Tamamlandı', 'done'],
];
const TAG_COLORS = ['#e5484d', '#3e63dd', '#30a46c', '#d9822b', '#8e4ec6', '#12a594', '#d6409f', '#6e56cf'];

// Bölüm 2 – yetki matrisi
const CAN = {
  manageMembers: ['yonetici', 'proje_yoneticisi'],
  editColumns: ['yonetici', 'proje_yoneticisi'],
  writeTask: ['yonetici', 'proje_yoneticisi', 'takim_uyesi'], // oluştur / düzenle / sürükle / yorum
  deleteAnyTask: ['yonetici', 'proje_yoneticisi'],
  viewDashboard: ['yonetici', 'proje_yoneticisi', 'izleyici'],
};

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}
const bad = (m, extra) => new HttpError(400, m, extra);
const forbidden = (m = 'Bu işlem için yetkiniz yok') => new HttpError(403, m);
const notFound = (m = 'Bulunamadı') => new HttpError(404, m);

const todayISO = () => P.localISO(new Date());

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('hex')}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [s, h] = stored.split(':');
  const hh = crypto.scryptSync(pw, Buffer.from(s, 'hex'), 64);
  const ref = Buffer.from(h, 'hex');
  return hh.length === ref.length && crypto.timingSafeEqual(hh, ref);
}
const DUMMY_HASH = hashPassword('dummy-password');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

// ================================================================ uygulama
export function createApp({ dbPath = 'data/app.db', backups = true, uploadDir = null } = {}) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = openDb(dbPath);
  const tempUploads = !uploadDir && dbPath === ':memory:';
  const UPLOAD_DIR = uploadDir || (tempUploads ? fs.mkdtempSync(path.join(os.tmpdir(), 'pm-uploads-')) : path.join(path.dirname(path.resolve(dbPath)), 'uploads'));
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const purgeFiles = (names) => {
    for (const n of names) {
      try { fs.unlinkSync(path.join(UPLOAD_DIR, n)); } catch { /* dosya zaten yok */ }
    }
  };

  const stmts = new Map();
  const S = (sql) => {
    let s = stmts.get(sql);
    if (!s) stmts.set(sql, (s = db.prepare(sql)));
    return s;
  };
  function tx(fn) {
    db.exec('BEGIN');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  // ------------------------------------------------------------ canlı güncelleme (SSE)
  const clients = new Set();
  function emit(projectId, evt) {
    const data = `data: ${JSON.stringify(evt)}\n\n`;
    for (const c of clients) if (c.projectId === projectId) c.res.write(data);
  }
  function emitUser(userId, evt) {
    const data = `data: ${JSON.stringify(evt)}\n\n`;
    for (const c of clients) if (c.userId === userId) c.res.write(data);
  }

  // ------------------------------------------------------------ yetki
  function roleOf(user, pid) {
    if (user.is_admin) return S('SELECT 1 FROM projects WHERE id=?').get(pid) ? 'yonetici' : null;
    return S('SELECT role FROM members WHERE project_id=? AND user_id=?').get(pid, user.id)?.role || null;
  }
  function needRole(user, pid) {
    const r = roleOf(user, pid);
    if (r) return r;
    if (!S('SELECT 1 FROM projects WHERE id=?').get(pid)) throw notFound('Proje bulunamadı');
    throw forbidden('Bu projenin üyesi değilsiniz');
  }
  const need = (role, key) => {
    if (!CAN[key].includes(role)) throw forbidden();
  };
  const permsFor = (role) => ({
    manageMembers: CAN.manageMembers.includes(role),
    editColumns: CAN.editColumns.includes(role),
    writeTask: CAN.writeTask.includes(role),
    deleteAnyTask: CAN.deleteAnyTask.includes(role),
    deleteOwnTask: role === 'takim_uyesi',
    viewDashboard: CAN.viewDashboard.includes(role),
  });

  // ------------------------------------------------------------ veri erişimi
  const publicUser = (u) => (u ? { id: u.id, name: u.name, handle: u.handle } : null);
  const meOut = (u) => ({ id: u.id, name: u.name, email: u.email, handle: u.handle, isAdmin: !!u.is_admin });

  function getColumns(pid) {
    return S('SELECT id,name,kind,position FROM board_columns WHERE project_id=? ORDER BY position').all(pid);
  }
  function getTags(pid) {
    return S('SELECT id,name,color FROM tags WHERE project_id=? ORDER BY norm_name').all(pid);
  }
  function getMembers(pid) {
    return S(
      `SELECT u.id,u.name,u.handle,u.email,m.role FROM members m JOIN users u ON u.id=m.user_id
       WHERE m.project_id=? ORDER BY u.name`
    ).all(pid);
  }
  function memberByHandle(pid, handle) {
    return S(
      `SELECT u.* FROM members m JOIN users u ON u.id=m.user_id WHERE m.project_id=? AND u.handle=?`
    ).get(pid, P.norm(handle));
  }

  function getTasks(pid, taskId = null) {
    const today = todayISO();
    const rows = S(
      `SELECT t.*, p.code, c.name col_name, c.kind col_kind, c.position col_pos,
              a.name a_name, a.handle a_handle, u.name u_name, u.handle u_handle
         FROM tasks t
         JOIN projects p ON p.id=t.project_id
         JOIN board_columns c ON c.id=t.column_id
         LEFT JOIN users a ON a.id=t.assignee_id
         JOIN users u ON u.id=t.creator_id
        WHERE t.project_id=? ${taskId ? 'AND t.id=?' : ''}
        ORDER BY c.position, t.position, t.id`
    ).all(...(taskId ? [pid, taskId] : [pid]));
    const tagRows = S(
      `SELECT tt.task_id, g.id, g.name, g.color FROM task_tags tt JOIN tags g ON g.id=tt.tag_id
        WHERE g.project_id=? ORDER BY g.norm_name`
    ).all(pid);
    const tagMap = new Map();
    for (const r of tagRows) {
      if (!tagMap.has(r.task_id)) tagMap.set(r.task_id, []);
      tagMap.get(r.task_id).push({ id: r.id, name: r.name, color: r.color });
    }
    const attMap = new Map(
      S('SELECT a.task_id, COUNT(*) c FROM attachments a JOIN tasks t ON t.id=a.task_id WHERE t.project_id=? GROUP BY a.task_id').all(pid).map((x) => [x.task_id, x.c])
    );
    const nowMs = Date.now();
    const timeMap = new Map(
      S(
        `SELECT e.task_id,
                SUM(CASE WHEN e.ended_at IS NULL THEN 0 ELSE e.seconds END) fixed,
                SUM(CASE WHEN e.ended_at IS NULL THEN e.started_at ELSE 0 END) run_started,
                SUM(CASE WHEN e.ended_at IS NULL THEN 1 ELSE 0 END) running
           FROM time_entries e JOIN tasks t ON t.id=e.task_id WHERE t.project_id=? GROUP BY e.task_id`
      ).all(pid).map((x) => [x.task_id, x])
    );
    const spentOf = (id) => {
      const x = timeMap.get(id);
      if (!x) return { spentSec: 0, timersRunning: 0 };
      // çalışan sayaçların geçen süresi: (şimdi − başlangıç) toplamı
      const running = Number(x.running) || 0;
      const live = running ? Math.max(0, Math.floor((running * nowMs - Number(x.run_started)) / 1000)) : 0;
      return { spentSec: Math.round(Number(x.fixed) || 0) + live, timersRunning: running };
    };
    return rows.map((r) => ({
      ...spentOf(r.id),
      attachmentCount: attMap.get(r.id) || 0,
      id: r.id,
      key: `${r.code}-${r.number}`,
      number: r.number,
      projectId: r.project_id,
      title: r.title,
      description: r.description,
      priority: r.priority,
      dueDate: r.due_date,
      estimateMin: r.estimate_min,
      position: r.position,
      column: { id: r.column_id, name: r.col_name, kind: r.col_kind, position: r.col_pos },
      assignee: r.assignee_id ? { id: r.assignee_id, name: r.a_name, handle: r.a_handle } : null,
      creator: { id: r.creator_id, name: r.u_name, handle: r.u_handle },
      tags: tagMap.get(r.id) || [],
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      createdDate: P.localISO(new Date(r.created_at)),
      inProgressAt: r.in_progress_at,
      doneAt: r.done_at,
      overdue: !!(r.due_date && r.due_date < today && r.col_kind !== 'done'),
    }));
  }
  function getTask(pid, id) {
    return getTasks(pid, id)[0] || null;
  }

  const FIELD_LABEL_FMT = {
    priority: (v) => (v ? P.PRIORITY_LABEL[v] : '—'),
    dueDate: (v) => (v ? P.formatDateTR(v) : '—'),
    estimate: (v) => (v == null ? '—' : P.formatEstimate(v)),
  };

  function activityText(a, d) {
    switch (a.action) {
      case 'task_created':
        return 'Görevi oluşturdu';
      case 'field_changed':
        return d.note ? `${d.label}: ${d.note}` : `${d.label}: ${d.from} → ${d.to}`;
      case 'status_changed':
        return `Durum: ${d.from} → ${d.to}`;
      case 'comment_added':
        return 'Yorum ekledi';
      case 'task_deleted':
        return `${d.key} görevini sildi (“${d.title}”)`;
      case 'member_added':
        return `${d.user} kullanıcısını ${ROLE_LABEL[d.role]} olarak projeye ekledi`;
      case 'role_changed':
        return `${d.user} rolü: ${ROLE_LABEL[d.from]} → ${ROLE_LABEL[d.to]}`;
      case 'attachment_added':
        return `Dosya ekledi: ${d.name}`;
      case 'attachment_removed':
        return `Dosyayı sildi: ${d.name}`;
      case 'time_logged':
        return d.text;
      case 'column_added':
        return `“${d.name}” sütununu ekledi`;
      case 'column_renamed':
        return `Sütun adı: ${d.from} → ${d.to}`;
      case 'column_kind':
        return `“${d.name}” sütununun türü: ${d.from} → ${d.to}`;
      case 'column_deleted':
        return `“${d.name}” sütununu sildi` + (d.moved ? ` (${d.moved} görev “${d.to}” sütununa taşındı)` : '');
      case 'columns_reordered':
        return `Sütun sırasını değiştirdi: ${d.order}`;
      case 'template_created':
        return `“${d.name}” görev şablonunu oluşturdu`;
      case 'template_deleted':
        return `“${d.name}” görev şablonunu sildi`;
      default:
        return a.action;
    }
  }
  function logActivity(pid, task, userId, action, detail = {}) {
    S('INSERT INTO activity(project_id,task_id,task_key,user_id,action,detail,created_at) VALUES(?,?,?,?,?,?,?)').run(
      pid,
      task?.id ?? null,
      task?.key ?? detail.key ?? null,
      userId,
      action,
      JSON.stringify(detail),
      Date.now()
    );
  }
  // FR-19: raporların dayandığı durum geçmişi
  function recordEvent(taskId, pid, type, toKind) {
    S('INSERT INTO task_events(project_id,task_id,type,to_kind,at) VALUES(?,?,?,?,?)').run(pid, taskId, type, toKind ?? null, Date.now());
  }
  function readActivity(rows) {
    return rows.map((a) => {
      const d = JSON.parse(a.detail || '{}');
      return {
        id: a.id,
        at: a.created_at,
        action: a.action,
        taskId: a.task_id,
        taskKey: a.task_key,
        user: a.user_id ? { id: a.user_id, name: a.u_name, handle: a.u_handle } : null,
        text: activityText(a, d),
      };
    });
  }
  const ACT_SELECT = `SELECT a.*, u.name u_name, u.handle u_handle FROM activity a LEFT JOIN users u ON u.id=a.user_id`;

  // ------------------------------------------------------------ bildirimler
  function notify(userId, type, task, message, { actorId = null, key = null } = {}) {
    if (!userId || userId === actorId) return;
    const r = S('INSERT OR IGNORE INTO notifications(user_id,type,project_id,task_id,message,dedupe_key,created_at) VALUES(?,?,?,?,?,?,?)').run(
      userId,
      type,
      task.projectId,
      task.id,
      message,
      key,
      Date.now()
    );
    if (r.changes) emitUser(userId, { type: 'notify' });
  }
  const watch = (taskId, userId) => userId && S('INSERT OR IGNORE INTO watchers(task_id,user_id) VALUES(?,?)').run(taskId, userId);

  function checkDueSoon() {
    const rows = S(
      `SELECT t.id, t.project_id, t.number, t.title, t.assignee_id, t.due_date, p.code
         FROM tasks t JOIN projects p ON p.id=t.project_id JOIN board_columns c ON c.id=t.column_id
        WHERE t.assignee_id IS NOT NULL AND t.due_date IS NOT NULL AND c.kind!='done'`
    ).all();
    const now = Date.now();
    for (const r of rows) {
      const [y, m, d] = r.due_date.split('-').map(Number);
      const deadline = new Date(y, m - 1, d, 23, 59, 59).getTime(); // son tarih, o günün sonu kabul edilir
      const diff = deadline - now;
      if (diff > 0 && diff <= 24 * 3600 * 1000) {
        const task = { id: r.id, projectId: r.project_id };
        notify(r.assignee_id, 'due_soon', task, `${r.code}-${r.number} “${r.title}” için son tarihe 24 saatten az kaldı`, { key: `due:${r.id}:${r.due_date}` });
      }
    }
  }

  // ------------------------------------------------------------ görev işlemleri
  function ensureTags(pid, names) {
    const ids = [];
    for (const raw of names || []) {
      const name = String(raw).trim().replace(/^#/, '').toLocaleLowerCase('tr');
      if (!name) continue;
      if (name.length > 30) throw bad('Etiket adı en fazla 30 karakter olabilir');
      if (!/^[\p{L}\p{N}_-]+$/u.test(name)) throw bad(`Geçersiz etiket adı: ${name}`);
      let row = S('SELECT id FROM tags WHERE project_id=? AND norm_name=?').get(pid, P.norm(name));
      if (!row) {
        const count = S('SELECT COUNT(*) c FROM tags WHERE project_id=?').get(pid).c;
        const r = S('INSERT INTO tags(project_id,name,norm_name,color) VALUES(?,?,?,?)').run(pid, name, P.norm(name), TAG_COLORS[count % TAG_COLORS.length]);
        row = { id: Number(r.lastInsertRowid) };
      }
      if (!ids.includes(row.id)) ids.push(row.id);
    }
    return ids;
  }

  /** İstek gövdesini doğrular. partial=true ise yalnızca gelen alanlar işlenir. */
  function normalizeTaskInput(pid, b, { partial }) {
    const out = {};
    if (!partial || 'title' in b) {
      const t = String(b.title ?? '').trim();
      if (!t) throw bad('Görev başlığı gerekli');
      if (t.length > 200) throw bad('Başlık en fazla 200 karakter olabilir');
      out.title = t;
    }
    if ('description' in b) {
      const d = String(b.description ?? '');
      if (d.length > 10000) throw bad('Açıklama çok uzun');
      out.description = d;
    }
    if ('assignee' in b) {
      if (!b.assignee) out.assigneeId = null;
      else {
        const u = memberByHandle(pid, String(b.assignee).replace(/^@/, ''));
        if (!u) throw bad(`'@${String(b.assignee).replace(/^@/, '')}' projenin üyesi değil`, { code: 'unknown_user' });
        out.assigneeId = u.id;
      }
    }
    if ('priority' in b) {
      if (b.priority == null || b.priority === '') out.priority = null;
      else if (P.PRIORITIES.includes(b.priority)) out.priority = b.priority;
      else throw bad('Geçersiz öncelik');
    }
    if ('dueDate' in b) {
      if (!b.dueDate) out.dueDate = null;
      else if (/^\d{4}-\d{2}-\d{2}$/.test(b.dueDate) && P.parseDateValue(b.dueDate, todayISO())) out.dueDate = b.dueDate;
      else throw bad('Geçersiz tarih');
    }
    if ('estimateMin' in b) {
      if (b.estimateMin == null || b.estimateMin === '') out.estimateMin = null;
      else if (Number.isInteger(b.estimateMin) && b.estimateMin >= 0 && b.estimateMin < 100000) out.estimateMin = b.estimateMin;
      else throw bad('Geçersiz tahmini süre');
    }
    if ('tags' in b) {
      if (!Array.isArray(b.tags)) throw bad('Etiketler liste olmalı');
      out.tagNames = b.tags;
    }
    if ('columnId' in b && b.columnId != null) {
      const c = S('SELECT id FROM board_columns WHERE id=? AND project_id=?').get(b.columnId, pid);
      if (!c) throw bad('Geçersiz sütun');
      out.columnId = c.id;
    }
    return out;
  }

  function createTask(pid, user, data) {
    return tx(() => {
      const project = S('SELECT * FROM projects WHERE id=?').get(pid);
      const number = project.task_seq + 1;
      S('UPDATE projects SET task_seq=? WHERE id=?').run(number, pid);
      const cols = getColumns(pid);
      const colId = data.columnId || cols[0].id;
      const maxPos = S('SELECT COALESCE(MAX(position),0) m FROM tasks WHERE column_id=?').get(colId).m;
      const now = Date.now();
      const col = cols.find((c) => c.id === colId);
      const r = S(
        `INSERT INTO tasks(project_id,number,title,description,assignee_id,creator_id,priority,due_date,estimate_min,column_id,position,created_at,updated_at,in_progress_at,done_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(
        pid, number, data.title, data.description || '', data.assigneeId ?? null, user.id, data.priority ?? null,
        data.dueDate ?? null, data.estimateMin ?? null, colId, maxPos + 1, now, now,
        col.kind === 'progress' ? now : null, col.kind === 'done' ? now : null
      );
      const id = Number(r.lastInsertRowid);
      for (const tagId of ensureTags(pid, data.tagNames)) S('INSERT OR IGNORE INTO task_tags(task_id,tag_id) VALUES(?,?)').run(id, tagId);
      watch(id, user.id);
      if (data.assigneeId) watch(id, data.assigneeId);
      const task = getTask(pid, id);
      recordEvent(id, pid, 'created', col.kind);
      logActivity(pid, task, user.id, 'task_created', { title: task.title });
      if (data.assigneeId) notify(data.assigneeId, 'assigned', task, `${task.key} “${task.title}” görevi sana atandı (${user.name})`, { actorId: user.id });
      return task;
    });
  }

  // ------------------------------------------------------------ HTTP yönlendirici
  const routes = [];
  const route = (method, pattern, handler, opts = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    routes.push({ method, re, keys, handler, ...opts });
  };

  const loginAttempts = new Map();
  function limitLogin(key) {
    const now = Date.now();
    const arr = (loginAttempts.get(key) || []).filter((t) => now - t < 60_000);
    if (arr.length >= 10) throw new HttpError(429, 'Çok fazla deneme. Bir dakika sonra tekrar deneyin.');
    arr.push(now);
    loginAttempts.set(key, arr);
  }
  function startSession(res, userId) {
    const token = crypto.randomBytes(32).toString('hex');
    S('INSERT INTO sessions(token,user_id,created_at) VALUES(?,?,?)').run(token, userId, Date.now());
    res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}`);
  }
  function makeHandle(name, email) {
    let base = P.norm(name.trim().split(/\s+/)[0]).replace(/[^a-z0-9_]/g, '') || P.norm(email.split('@')[0]).replace(/[^a-z0-9_]/g, '') || 'kullanici';
    let h = base;
    let n = 2;
    while (S('SELECT 1 FROM users WHERE handle=?').get(h)) h = base + n++;
    return h;
  }

  // ---- kimlik doğrulama (FR-01)
  route('POST', '/api/register', (c) => {
    const name = String(c.body.name ?? '').trim();
    const email = String(c.body.email ?? '').trim().toLowerCase();
    const password = String(c.body.password ?? '');
    if (!name || name.length > 80) throw bad('Ad gerekli (en fazla 80 karakter)');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('Geçerli bir e-posta adresi girin');
    if (password.length < 8) throw bad('Şifre en az 8 karakter olmalıdır');
    if (S('SELECT 1 FROM users WHERE email=?').get(email)) throw new HttpError(409, 'Bu e-posta ile zaten bir kayıt var');
    const first = S('SELECT COUNT(*) c FROM users').get().c === 0;
    const r = S('INSERT INTO users(name,email,handle,pass_hash,is_admin,created_at) VALUES(?,?,?,?,?,?)').run(name, email, makeHandle(name, email), hashPassword(password), first ? 1 : 0, Date.now());
    startSession(c.res, Number(r.lastInsertRowid));
    return meOut(S('SELECT * FROM users WHERE id=?').get(r.lastInsertRowid));
  }, { public: true });

  route('POST', '/api/login', (c) => {
    const email = String(c.body.email ?? '').trim().toLowerCase();
    limitLogin(`${c.req.socket.remoteAddress}|${email}`);
    const u = S('SELECT * FROM users WHERE email=?').get(email);
    const ok = verifyPassword(String(c.body.password ?? ''), u ? u.pass_hash : DUMMY_HASH);
    if (!u || !ok) throw new HttpError(401, 'E-posta veya şifre hatalı'); // hangi alanın hatalı olduğu belirtilmez
    startSession(c.res, u.id);
    return meOut(u);
  }, { public: true });

  route('POST', '/api/logout', (c) => {
    if (c.token) S('DELETE FROM sessions WHERE token=?').run(c.token);
    c.res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  }, { public: true });

  route('GET', '/api/me', (c) => (c.user ? meOut(c.user) : (() => { throw new HttpError(401, 'Oturum açın'); })()), { public: true });

  // ---- projeler (FR-02)
  route('GET', '/api/projects', (c) => {
    const rows = c.user.is_admin
      ? S('SELECT p.*, NULL role FROM projects p ORDER BY p.name').all()
      : S('SELECT p.*, m.role FROM projects p JOIN members m ON m.project_id=p.id WHERE m.user_id=? ORDER BY p.name').all(c.user.id);
    return rows.map((p) => {
      const cnt = S(
        `SELECT COUNT(*) total, COALESCE(SUM(CASE WHEN col.kind='done' THEN 1 ELSE 0 END),0) done
           FROM tasks t JOIN board_columns col ON col.id=t.column_id WHERE t.project_id=?`
      ).get(p.id);
      return {
        id: p.id, name: p.name, code: p.code, description: p.description,
        role: c.user.is_admin ? 'yonetici' : p.role, total: cnt.total, done: cnt.done,
        members: S('SELECT COUNT(*) c FROM members WHERE project_id=?').get(p.id).c,
      };
    });
  });

  route('POST', '/api/projects', (c) => {
    if (!c.user.is_admin) throw forbidden('Proje oluşturma yetkisi yalnızca Yönetici rolündedir');
    const name = String(c.body.name ?? '').trim();
    const code = String(c.body.code ?? '').trim().toUpperCase();
    const description = String(c.body.description ?? '').trim();
    if (!name || name.length > 100) throw bad('Proje adı gerekli (en fazla 100 karakter)');
    if (!/^[A-Z][A-Z0-9]{1,9}$/.test(code)) throw bad('Proje kodu 2–10 karakter olmalı; büyük harfle başlamalı (örn. WEB)');
    if (S('SELECT 1 FROM projects WHERE code=?').get(code)) throw new HttpError(409, 'Bu proje kodu zaten kullanılıyor');
    return tx(() => {
      const r = S('INSERT INTO projects(name,code,description,created_at) VALUES(?,?,?,?)').run(name, code, description, Date.now());
      const pid = Number(r.lastInsertRowid);
      DEFAULT_COLUMNS.forEach(([n, kind], i) => S('INSERT INTO board_columns(project_id,name,kind,position) VALUES(?,?,?,?)').run(pid, n, kind, i));
      S('INSERT INTO members(project_id,user_id,role) VALUES(?,?,?)').run(pid, c.user.id, 'proje_yoneticisi');
      return { id: pid, name, code, description };
    });
  });

  route('DELETE', '/api/projects/:id', (c) => {
    if (!c.user.is_admin) throw forbidden('Proje silme yetkisi yalnızca Yönetici rolündedir');
    const pid = +c.params.id;
    if (!S('SELECT 1 FROM projects WHERE id=?').get(pid)) throw notFound('Proje bulunamadı');
    const files = S('SELECT a.stored_name n FROM attachments a JOIN tasks t ON t.id=a.task_id WHERE t.project_id=?').all(pid).map((x) => x.n);
    S('DELETE FROM projects WHERE id=?').run(pid);
    purgeFiles(files);
  });

  route('GET', '/api/projects/:id', (c) => {
    const pid = +c.params.id;
    const role = needRole(c.user, pid);
    const p = S('SELECT * FROM projects WHERE id=?').get(pid);
    return {
      project: { id: p.id, name: p.name, code: p.code, description: p.description },
      role, roleLabel: ROLE_LABEL[role], can: permsFor(role),
      members: getMembers(pid), columns: getColumns(pid), tags: getTags(pid),
    };
  });

  // ---- üyeler ve roller (FR-02, FR-03)
  route('POST', '/api/projects/:id/members', (c) => {
    const pid = +c.params.id;
    need(needRole(c.user, pid), 'manageMembers');
    const email = String(c.body.email ?? '').trim().toLowerCase();
    const role = c.body.role || 'takim_uyesi';
    if (!PROJECT_ROLES.includes(role)) throw bad('Geçersiz rol');
    const u = S('SELECT * FROM users WHERE email=?').get(email);
    if (!u) throw notFound('Bu e-posta ile kayıtlı bir kullanıcı yok');
    if (S('SELECT 1 FROM members WHERE project_id=? AND user_id=?').get(pid, u.id)) throw new HttpError(409, 'Kullanıcı zaten projenin üyesi');
    S('INSERT INTO members(project_id,user_id,role) VALUES(?,?,?)').run(pid, u.id, role);
    logActivity(pid, null, c.user.id, 'member_added', { user: u.name, role });
    emit(pid, { type: 'members' });
    return getMembers(pid);
  });

  route('PATCH', '/api/projects/:id/members/:uid', (c) => {
    const pid = +c.params.id;
    need(needRole(c.user, pid), 'manageMembers');
    const role = c.body.role;
    if (!PROJECT_ROLES.includes(role)) throw bad('Geçersiz rol');
    const m = S('SELECT m.role, u.name FROM members m JOIN users u ON u.id=m.user_id WHERE m.project_id=? AND m.user_id=?').get(pid, +c.params.uid);
    if (!m) throw notFound('Üye bulunamadı');
    if (m.role !== role) {
      S('UPDATE members SET role=? WHERE project_id=? AND user_id=?').run(role, pid, +c.params.uid);
      logActivity(pid, null, c.user.id, 'role_changed', { user: m.name, from: m.role, to: role }); // FR-03: rol değişikliği kaydedilir
      emit(pid, { type: 'members' });
    }
    return getMembers(pid);
  });

  // ---- etiketler (FR-05)
  route('POST', '/api/projects/:id/tags', (c) => {
    const pid = +c.params.id;
    need(needRole(c.user, pid), 'writeTask');
    ensureTags(pid, [c.body.name]);
    if (c.body.color && /^#[0-9a-f]{6}$/i.test(c.body.color)) {
      S('UPDATE tags SET color=? WHERE project_id=? AND norm_name=?').run(c.body.color, pid, P.norm(String(c.body.name).replace(/^#/, '')));
    }
    return getTags(pid);
  });

  // ---- görevler (FR-04, FR-10)
  route('GET', '/api/projects/:id/tasks', (c) => {
    const pid = +c.params.id;
    needRole(c.user, pid);
    return getTasks(pid);
  });

  route('POST', '/api/projects/:id/tasks', (c) => {
    const pid = +c.params.id;
    need(needRole(c.user, pid), 'writeTask');
    const data = normalizeTaskInput(pid, c.body, { partial: false });
    const task = createTask(pid, c.user, data);
    emit(pid, { type: 'changed', taskId: task.id });
    return task;
  });

  // Hızlı komut satırı (FR-06)
  route('POST', '/api/projects/:id/quick', (c) => {
    const pid = +c.params.id;
    need(needRole(c.user, pid), 'writeTask');
    const text = String(c.body.text ?? '');
    const cmd = P.parseCommand(text);
    // şablon çağrılıyorsa başlık şablondan gelebilir
    const errors = cmd.errors.filter((e) => !(cmd.template && e.code === 'no_title'));
    if (errors.length) throw new HttpError(422, errors[0].msg, { errors });
    const warnings = [];
    if (cmd.assignee && !memberByHandle(pid, cmd.assignee)) {
      const t = cmd.tokens.find((x) => x.kind === 'assignee');
      throw new HttpError(422, `Tanınmayan kullanıcı: @${cmd.assignee} (projenin üyesi olmalı)`, { errors: [{ msg: `Tanınmayan kullanıcı: @${cmd.assignee}`, pos: t.pos, len: t.len }] });
    }
    if (cmd.template) {
      // FR-08: /sablon:ad → şablonun formu, komuttaki diğer alanlar dolu olarak açılır
      const tpl = findTemplate(pid, cmd.template);
      if (!tpl) {
        const t = cmd.tokens.find((x) => x.kind === 'template');
        const msg = `Şablon bulunamadı: /sablon:${cmd.template} (mevcut şablonlar: ${listTemplates(pid).map((x) => x.name).join(', ')})`;
        throw new HttpError(422, msg, { errors: [{ msg, pos: t.pos, len: t.len }] });
      }
      return {
        created: false, needsTemplate: true, template: tpl,
        prefill: { title: cmd.title, assignee: cmd.assignee, tags: cmd.tags, priority: cmd.priority, dueDate: cmd.dueDate, estimateMin: cmd.estimateMin },
      };
    }
    const newTags = cmd.tags.filter((n) => !S('SELECT 1 FROM tags WHERE project_id=? AND norm_name=?').get(pid, P.norm(n)));
    if (newTags.length && !c.body.confirm) {
      return { created: false, needsConfirm: true, warnings: newTags.map((n) => `#${n} etiketi bu projede yok; görev oluşturulurken yeni etiket olarak eklenecek`), newTags };
    }
    const task = createTask(pid, c.user, {
      title: cmd.title,
      assigneeId: cmd.assignee ? memberByHandle(pid, cmd.assignee).id : null,
      priority: cmd.priority, dueDate: cmd.dueDate, estimateMin: cmd.estimateMin, tagNames: cmd.tags,
    });
    emit(pid, { type: 'changed', taskId: task.id });
    return { created: true, task, warnings };
  });

  function taskAccess(c, { write = false } = {}) {
    const row = S('SELECT id, project_id, creator_id FROM tasks WHERE id=?').get(+c.params.id);
    if (!row) throw notFound('Görev bulunamadı');
    const role = needRole(c.user, row.project_id);
    if (write) need(role, 'writeTask');
    return { pid: row.project_id, role, row };
  }
  function taskDetail(pid, id) {
    const task = getTask(pid, id);
    const comments = S(
      `SELECT c.*, u.name u_name, u.handle u_handle FROM comments c JOIN users u ON u.id=c.user_id WHERE c.task_id=? ORDER BY c.created_at, c.id`
    ).all(id).map((cm) => ({ id: cm.id, body: cm.body, createdAt: cm.created_at, editedAt: cm.edited_at, user: { id: cm.user_id, name: cm.u_name, handle: cm.u_handle } }));
    const activity = readActivity(S(`${ACT_SELECT} WHERE a.task_id=? ORDER BY a.id DESC`).all(id));
    return { task, comments, activity, attachments: listAttachments(id), timeEntries: listTime(id) };
  }

  route('GET', '/api/tasks/:id', (c) => {
    const { pid, role, row } = taskAccess(c);
    return { ...taskDetail(pid, row.id), canDelete: CAN.deleteAnyTask.includes(role) || (role === 'takim_uyesi' && row.creator_id === c.user.id) };
  });

  route('PATCH', '/api/tasks/:id', (c) => {
    const { pid, row } = taskAccess(c, { write: true });
    const data = normalizeTaskInput(pid, c.body, { partial: true });
    const before = getTask(pid, row.id);
    tx(() => {
      const changes = [];
      const sets = [];
      const vals = [];
      const set = (col, v) => (sets.push(`${col}=?`), vals.push(v));
      if ('title' in data && data.title !== before.title) {
        set('title', data.title);
        changes.push({ label: 'Başlık', from: before.title, to: data.title });
      }
      if ('description' in data && data.description !== before.description) {
        set('description', data.description);
        changes.push({ label: 'Açıklama', note: 'güncellendi' });
      }
      if ('assigneeId' in data && data.assigneeId !== (before.assignee?.id ?? null)) {
        set('assignee_id', data.assigneeId);
        const nu = data.assigneeId ? S('SELECT name FROM users WHERE id=?').get(data.assigneeId).name : '—';
        changes.push({ label: 'Atanan', from: before.assignee?.name ?? '—', to: nu });
      }
      if ('priority' in data && data.priority !== before.priority) {
        set('priority', data.priority);
        changes.push({ label: 'Öncelik', from: FIELD_LABEL_FMT.priority(before.priority), to: FIELD_LABEL_FMT.priority(data.priority) });
      }
      if ('dueDate' in data && data.dueDate !== before.dueDate) {
        set('due_date', data.dueDate);
        changes.push({ label: 'Son tarih', from: FIELD_LABEL_FMT.dueDate(before.dueDate), to: FIELD_LABEL_FMT.dueDate(data.dueDate) });
      }
      if ('estimateMin' in data && data.estimateMin !== before.estimateMin) {
        set('estimate_min', data.estimateMin);
        changes.push({ label: 'Tahmini süre', from: FIELD_LABEL_FMT.estimate(before.estimateMin), to: FIELD_LABEL_FMT.estimate(data.estimateMin) });
      }
      if ('tagNames' in data) {
        const ids = ensureTags(pid, data.tagNames);
        const oldIds = before.tags.map((t) => t.id);
        if (ids.slice().sort().join() !== oldIds.slice().sort().join()) {
          S('DELETE FROM task_tags WHERE task_id=?').run(row.id);
          for (const id of ids) S('INSERT INTO task_tags(task_id,tag_id) VALUES(?,?)').run(row.id, id);
          const names = ids.map((id) => S('SELECT name FROM tags WHERE id=?').get(id).name);
          changes.push({ label: 'Etiketler', from: before.tags.map((t) => t.name).join(', ') || '—', to: names.join(', ') || '—' });
        }
      }
      if (changes.length) {
        set('updated_at', Date.now());
        S(`UPDATE tasks SET ${sets.join(',')} WHERE id=?`).run(...vals, row.id);
        for (const ch of changes) logActivity(pid, before, c.user.id, 'field_changed', ch);
        if ('assigneeId' in data && data.assigneeId && data.assigneeId !== before.assignee?.id) {
          watch(row.id, data.assigneeId);
          notify(data.assigneeId, 'assigned', before, `${before.key} “${before.title}” görevi sana atandı (${c.user.name})`, { actorId: c.user.id });
        }
      }
    });
    emit(pid, { type: 'changed', taskId: row.id });
    return getTask(pid, row.id);
  });

  route('DELETE', '/api/tasks/:id', (c) => {
    const { pid, role, row } = taskAccess(c);
    const ok = CAN.deleteAnyTask.includes(role) || (role === 'takim_uyesi' && row.creator_id === c.user.id);
    if (!ok) throw forbidden('Yalnızca kendi açtığınız görevleri silebilirsiniz');
    const task = getTask(pid, row.id);
    const files = S('SELECT stored_name n FROM attachments WHERE task_id=?').all(row.id).map((x) => x.n);
    tx(() => {
      recordEvent(row.id, pid, 'deleted', null);
      logActivity(pid, task, c.user.id, 'task_deleted', { key: task.key, title: task.title });
      S('DELETE FROM tasks WHERE id=?').run(row.id);
    });
    purgeFiles(files);
    emit(pid, { type: 'changed', taskId: row.id });
  });

  // Sürükle-bırak: durum değişimi (FR-10)
  route('POST', '/api/tasks/:id/move', (c) => {
    const { pid, row } = taskAccess(c, { write: true });
    const col = S('SELECT * FROM board_columns WHERE id=? AND project_id=?').get(+c.body.columnId, pid);
    if (!col) throw bad('Geçersiz sütun');
    const before = getTask(pid, row.id);
    tx(() => {
      const siblings = S('SELECT id,position FROM tasks WHERE column_id=? AND id!=? ORDER BY position,id').all(col.id, row.id);
      let idx = siblings.length;
      if (c.body.beforeTaskId) {
        const i = siblings.findIndex((s) => s.id === +c.body.beforeTaskId);
        if (i >= 0) idx = i;
      } else if (Number.isInteger(c.body.index)) idx = Math.max(0, Math.min(c.body.index, siblings.length));
      const prev = siblings[idx - 1]?.position;
      const next = siblings[idx]?.position;
      const pos = prev == null && next == null ? 1 : prev == null ? next - 1 : next == null ? prev + 1 : (prev + next) / 2;
      const now = Date.now();
      if (col.id !== before.column.id) {
        const fields = ['column_id=?', 'position=?', 'updated_at=?'];
        const vals = [col.id, pos, now];
        if (col.kind === 'progress' && !before.inProgressAt) (fields.push('in_progress_at=?'), vals.push(now));
        fields.push('done_at=?');
        vals.push(col.kind === 'done' ? now : null);
        S(`UPDATE tasks SET ${fields.join(',')} WHERE id=?`).run(...vals, row.id);
        recordEvent(row.id, pid, 'moved', col.kind);
        logActivity(pid, before, c.user.id, 'status_changed', { from: before.column.name, to: col.name });
        for (const w of S('SELECT user_id FROM watchers WHERE task_id=?').all(row.id)) {
          notify(w.user_id, 'status', before, `${before.key} “${before.title}” → ${col.name} (${c.user.name})`, { actorId: c.user.id });
        }
      } else {
        S('UPDATE tasks SET position=? WHERE id=?').run(pos, row.id);
      }
    });
    emit(pid, { type: 'changed', taskId: row.id });
    return getTask(pid, row.id);
  });

  // ---- yorumlar ve @mention (FR-12)
  route('POST', '/api/tasks/:id/comments', (c) => {
    const { pid, row } = taskAccess(c, { write: true });
    const body = String(c.body.body ?? '').trim();
    if (!body) throw bad('Yorum boş olamaz');
    if (body.length > 5000) throw bad('Yorum çok uzun');
    const task = getTask(pid, row.id);
    tx(() => {
      S('INSERT INTO comments(task_id,user_id,body,created_at) VALUES(?,?,?,?)').run(row.id, c.user.id, body, Date.now());
      watch(row.id, c.user.id);
      logActivity(pid, task, c.user.id, 'comment_added', {});
      const seen = new Set();
      for (const m of body.matchAll(/@([\p{L}\p{N}_]+)/gu)) {
        const u = memberByHandle(pid, m[1]);
        if (u && !seen.has(u.id)) {
          seen.add(u.id);
          watch(row.id, u.id);
          notify(u.id, 'mention', task, `${c.user.name}, ${task.key} görevindeki yorumda senden bahsetti`, { actorId: c.user.id });
        }
      }
    });
    emit(pid, { type: 'changed', taskId: row.id });
    return taskDetail(pid, row.id);
  });

  function commentAccess(c) {
    const cm = S('SELECT c.*, t.project_id pid FROM comments c JOIN tasks t ON t.id=c.task_id WHERE c.id=?').get(+c.params.id);
    if (!cm) throw notFound('Yorum bulunamadı');
    needRole(c.user, cm.pid);
    if (cm.user_id !== c.user.id) throw forbidden('Yalnızca kendi yorumunuzu düzenleyebilir veya silebilirsiniz');
    return cm;
  }
  route('PATCH', '/api/comments/:id', (c) => {
    const cm = commentAccess(c);
    const body = String(c.body.body ?? '').trim();
    if (!body) throw bad('Yorum boş olamaz');
    S('UPDATE comments SET body=?, edited_at=? WHERE id=?').run(body, Date.now(), cm.id);
    emit(cm.pid, { type: 'changed', taskId: cm.task_id });
    return taskDetail(cm.pid, cm.task_id);
  });
  route('DELETE', '/api/comments/:id', (c) => {
    const cm = commentAccess(c);
    S('DELETE FROM comments WHERE id=?').run(cm.id);
    emit(cm.pid, { type: 'changed', taskId: cm.task_id });
    return taskDetail(cm.pid, cm.task_id);
  });

  // ---- bildirim merkezi (FR-13)
  route('GET', '/api/notifications', (c) => {
    checkDueSoon();
    const rows = S(
      `SELECT n.*, p.code, t.number FROM notifications n
         LEFT JOIN projects p ON p.id=n.project_id LEFT JOIN tasks t ON t.id=n.task_id
        WHERE n.user_id=? ORDER BY n.id DESC LIMIT 50`
    ).all(c.user.id);
    return {
      unread: S('SELECT COUNT(*) c FROM notifications WHERE user_id=? AND is_read=0').get(c.user.id).c,
      items: rows.map((n) => ({ id: n.id, type: n.type, message: n.message, read: !!n.is_read, at: n.created_at, projectId: n.project_id, taskId: n.task_id, taskKey: n.code ? `${n.code}-${n.number}` : null })),
    };
  });
  route('POST', '/api/notifications/read-all', (c) => {
    S('UPDATE notifications SET is_read=1 WHERE user_id=?').run(c.user.id);
  });
  route('POST', '/api/notifications/:id/read', (c) => {
    S('UPDATE notifications SET is_read=1 WHERE id=? AND user_id=?').run(+c.params.id, c.user.id);
  });

  // ---- aktivite akışı (FR-14)
  route('GET', '/api/projects/:id/activity', (c) => {
    const pid = +c.params.id;
    needRole(c.user, pid);
    const limit = Math.min(Math.max(+c.query.get('limit') || 100, 1), 500);
    return readActivity(S(`${ACT_SELECT} WHERE a.project_id=? ORDER BY a.id DESC LIMIT ?`).all(pid, limit));
  });

  // ---- sorgu dili ve arama (FR-15)
  function compileFor(user, text) {
    try {
      return P.compileQuery(text, { me: user.handle, today: todayISO() });
    } catch (e) {
      if (e instanceof P.QueryError) throw new HttpError(400, e.message, { pos: e.pos, len: e.len, syntax: true });
      throw e;
    }
  }
  route('GET', '/api/projects/:id/search', (c) => {
    const pid = +c.params.id;
    needRole(c.user, pid);
    const q = compileFor(c.user, c.query.get('q') || '');
    let tasks = q.run(getTasks(pid));
    const sort = c.query.get('sort');
    if (sort && P.FIELD_NAMES.includes(sort)) {
      tasks = P.sortTasks(getTasks(pid).filter(q.match), [{ field: sort, dir: c.query.get('dir') === 'desc' ? 'DESC' : 'ASC' }]);
    }
    return { count: tasks.length, tasks };
  });
  route('GET', '/api/projects/:id/queries', (c) => {
    const pid = +c.params.id;
    needRole(c.user, pid);
    return S('SELECT id,name,query FROM saved_queries WHERE project_id=? AND user_id=? ORDER BY name').all(pid, c.user.id);
  });
  route('POST', '/api/projects/:id/queries', (c) => {
    const pid = +c.params.id;
    needRole(c.user, pid);
    const name = String(c.body.name ?? '').trim();
    const query = String(c.body.query ?? '').trim();
    if (!name || name.length > 60) throw bad('Sorgu adı gerekli (en fazla 60 karakter)');
    if (!query) throw bad('Boş sorgu kaydedilemez');
    compileFor(c.user, query);
    S('INSERT INTO saved_queries(user_id,project_id,name,query,created_at) VALUES(?,?,?,?,?)').run(c.user.id, pid, name, query, Date.now());
    return S('SELECT id,name,query FROM saved_queries WHERE project_id=? AND user_id=? ORDER BY name').all(pid, c.user.id);
  });
  route('DELETE', '/api/queries/:id', (c) => {
    S('DELETE FROM saved_queries WHERE id=? AND user_id=?').run(+c.params.id, c.user.id);
  });

  // ---- Yönetici Proje Panosu (FR-16)
  route('GET', '/api/projects/:id/dashboard', (c) => {
    const pid = +c.params.id;
    need(needRole(c.user, pid), 'viewDashboard');
    const today = todayISO();
    const fTag = c.query.get('tag');
    const fUser = c.query.get('assignee');
    const from = c.query.get('from');
    const to = c.query.get('to');
    const filtered = !!(fTag || fUser || from || to);
    let tasks = getTasks(pid);
    if (fTag) tasks = tasks.filter((t) => t.tags.some((g) => P.norm(g.name) === P.norm(fTag)));
    if (fUser) tasks = tasks.filter((t) => (fUser === '-' ? !t.assignee : t.assignee?.handle === P.norm(fUser)));
    if (from) tasks = tasks.filter((t) => t.createdDate >= from);
    if (to) tasks = tasks.filter((t) => t.createdDate <= to);

    const isOpen = (t) => t.column.kind !== 'done';
    const open = tasks.filter(isOpen);
    const total = tasks.length;
    const done = total - open.length;

    const workload = new Map();
    for (const t of open) {
      const k = t.assignee?.id ?? 0;
      if (!workload.has(k)) workload.set(k, { user: t.assignee, openCount: 0, estimateMin: 0, spentSec: 0 });
      const w = workload.get(k);
      w.openCount++;
      w.estimateMin += t.estimateMin || 0;
      w.spentSec += t.spentSec || 0;
    }
    const limit3 = P.addDays(today, 3);
    const risky = open
      .filter((t) => t.dueDate && t.dueDate <= limit3)
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate))
      .map((t) => ({ ...t, overdue: t.dueDate < today }));
    const prio = { acil: 0, yuksek: 0, orta: 0, dusuk: 0, yok: 0 };
    for (const t of open) prio[t.priority || 'yok']++;

    const ids = new Set(tasks.map((t) => t.id));
    let recentRows = S(`${ACT_SELECT} WHERE a.project_id=? ORDER BY a.id DESC LIMIT 200`).all(pid);
    if (filtered) recentRows = recentRows.filter((a) => a.task_id && ids.has(a.task_id));
    const doneCol = getColumns(pid).find((x) => x.kind === 'done');

    return {
      today,
      doneColumnName: doneCol?.name || 'Tamamlandı',
      progress: { total, done, open: open.length, pct: total ? Math.round((done / total) * 100) : 0 },
      statusDist: getColumns(pid).map((col) => ({ columnId: col.id, name: col.name, kind: col.kind, count: tasks.filter((t) => t.column.id === col.id).length })),
      workload: [...workload.values()]
        .map(({ spentSec, ...w }) => ({ ...w, spentMin: Math.round(spentSec / 60) }))
        .sort((a, b) => b.openCount - a.openCount),
      risky,
      priorityDist: prio,
      recent: readActivity(recentRows.slice(0, 10)),
    };
  });

  // ================================================================ FAZ 2
  // ---- dosya ekleri (FR-07)
  const safeName = (n) => {
    let s = String(n ?? '').replace(/[\\/"\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '').trim();
    if (s.length > 120) {
      const ext = path.extname(s).slice(0, 12);
      s = s.slice(0, 120 - ext.length) + ext;
    }
    return s || 'dosya';
  };
  const safeMime = (m) => {
    const s = String(m || '').split(';')[0].trim().toLowerCase();
    return s.length <= 100 && /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(s) ? s : 'application/octet-stream';
  };
  const attOut = (a) => ({
    id: a.id, name: a.filename, mime: a.mime, size: a.size, image: INLINE_IMAGE.has(a.mime),
    user: { id: a.user_id, name: a.u_name, handle: a.u_handle }, at: a.created_at,
  });
  const listAttachments = (taskId) =>
    S('SELECT a.*, u.name u_name, u.handle u_handle FROM attachments a JOIN users u ON u.id=a.user_id WHERE a.task_id=? ORDER BY a.id').all(taskId).map(attOut);

  route('POST', '/api/tasks/:id/attachments', async (c) => {
    const { pid, row } = taskAccess(c, { write: true });
    if (Number(c.req.headers['content-length'] || 0) > MAX_UPLOAD) throw new HttpError(413, 'Dosya 10 MB sınırını aşıyor');
    const name = safeName(c.query.get('name'));
    const mime = safeMime(c.req.headers['content-type']);
    const stored = crypto.randomBytes(16).toString('hex');
    const file = path.join(UPLOAD_DIR, stored);
    let size = 0;
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(file, { flags: 'wx' });
      let failed = false;
      const fail = (err) => {
        if (failed) return;
        failed = true;
        out.destroy();
        fs.rm(file, { force: true }, () => reject(err));
      };
      c.req.on('data', (ch) => {
        size += ch.length;
        if (size > MAX_UPLOAD) fail(new HttpError(413, 'Dosya 10 MB sınırını aşıyor'));
      });
      c.req.on('error', fail);
      c.req.on('aborted', () => fail(new HttpError(400, 'Yükleme yarıda kesildi')));
      out.on('error', fail);
      out.on('finish', () => !failed && resolve());
      c.req.pipe(out);
    });
    if (size === 0) {
      purgeFiles([stored]);
      throw bad('Dosya boş');
    }
    const task = getTask(pid, row.id);
    const r = S('INSERT INTO attachments(task_id,user_id,filename,mime,size,stored_name,created_at) VALUES(?,?,?,?,?,?,?)').run(row.id, c.user.id, name, mime, size, stored, Date.now());
    logActivity(pid, task, c.user.id, 'attachment_added', { name });
    emit(pid, { type: 'changed', taskId: row.id });
    return listAttachments(row.id).find((a) => a.id === Number(r.lastInsertRowid));
  }, { raw: true });

  function attachmentAccess(c) {
    const a = S('SELECT a.*, t.project_id pid FROM attachments a JOIN tasks t ON t.id=a.task_id WHERE a.id=?').get(+c.params.id);
    if (!a) throw notFound('Dosya bulunamadı');
    const role = needRole(c.user, a.pid);
    return { a, role };
  }
  route('GET', '/api/attachments/:id', (c) => {
    const { a } = attachmentAccess(c);
    const file = path.join(UPLOAD_DIR, a.stored_name);
    if (!fs.existsSync(file)) throw notFound('Dosya diskte bulunamadı');
    const isImg = INLINE_IMAGE.has(a.mime);
    const inline = isImg && c.query.get('download') !== '1';
    const ascii = a.filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '_');
    c.res.writeHead(200, {
      'Content-Type': isImg ? a.mime : 'application/octet-stream',
      'Content-Length': a.size,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(a.filename)}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, max-age=3600',
    });
    fs.createReadStream(file).pipe(c.res);
    return STREAM;
  });
  route('DELETE', '/api/attachments/:id', (c) => {
    const { a, role } = attachmentAccess(c);
    if (!(a.user_id === c.user.id || CAN.deleteAnyTask.includes(role)) || !CAN.writeTask.includes(role)) throw forbidden('Dosyayı yalnızca ekleyen kişi veya yönetici silebilir');
    const task = getTask(a.pid, a.task_id);
    S('DELETE FROM attachments WHERE id=?').run(a.id);
    purgeFiles([a.stored_name]);
    logActivity(a.pid, task, c.user.id, 'attachment_removed', { name: a.filename });
    emit(a.pid, { type: 'changed', taskId: a.task_id });
  });

  // ---- sütun özelleştirme (FR-11)
  const KIND_LABEL = { todo: 'Bekleyen', progress: 'Devam eden', custom: 'Ara aşama', qa: 'Ara aşama', done: 'Tamamlanan' };
  const MAX_COLUMNS = 12;
  function cleanColName(pid, raw, exceptId = null) {
    const name = String(raw ?? '').trim();
    if (!name) throw bad('Sütun adı gerekli');
    if (name.length > 30) throw bad('Sütun adı en fazla 30 karakter olabilir');
    if (getColumns(pid).some((x) => x.id !== exceptId && P.norm(x.name) === P.norm(name))) throw new HttpError(409, 'Bu adda bir sütun zaten var');
    return name;
  }
  function colAccess(c) {
    const col = S('SELECT * FROM board_columns WHERE id=?').get(+c.params.id);
    if (!col) throw notFound('Sütun bulunamadı');
    need(needRole(c.user, col.project_id), 'editColumns');
    return col;
  }
  const resequence = (ids) => ids.forEach((id, i) => S('UPDATE board_columns SET position=? WHERE id=?').run(i, id));
  /** Görevler başka bir türdeki sütuna geçince zaman damgalarını ve rapor olaylarını günceller. */
  function applyKindToTask(taskId, pid, kind, now) {
    if (kind === 'done') S('UPDATE tasks SET done_at=COALESCE(done_at,?), updated_at=? WHERE id=?').run(now, now, taskId);
    else S('UPDATE tasks SET done_at=NULL, updated_at=? WHERE id=?').run(now, taskId);
    if (kind === 'progress') S('UPDATE tasks SET in_progress_at=COALESCE(in_progress_at,?) WHERE id=?').run(now, taskId);
    recordEvent(taskId, pid, 'moved', kind);
  }

  route('POST', '/api/projects/:id/columns', (c) => {
    const pid = +c.params.id;
    need(needRole(c.user, pid), 'editColumns');
    const kind = c.body.kind || 'custom';
    if (!['todo', 'progress', 'custom', 'done'].includes(kind)) throw bad('Geçersiz sütun türü');
    const cols = getColumns(pid);
    if (cols.length >= MAX_COLUMNS) throw bad(`En fazla ${MAX_COLUMNS} sütun olabilir`);
    const name = cleanColName(pid, c.body.name);
    tx(() => {
      const r = S('INSERT INTO board_columns(project_id,name,kind,position) VALUES(?,?,?,?)').run(pid, name, kind, cols.length);
      const ids = cols.map((x) => x.id);
      const firstDone = cols.findIndex((x) => x.kind === 'done');
      ids.splice(kind !== 'done' && firstDone >= 0 ? firstDone : ids.length, 0, Number(r.lastInsertRowid)); // yeni sütun "Tamamlandı"dan önce gelir
      resequence(ids);
      logActivity(pid, null, c.user.id, 'column_added', { name });
    });
    emit(pid, { type: 'columns' });
    return getColumns(pid);
  });

  route('PATCH', '/api/columns/:id', (c) => {
    const col = colAccess(c);
    const pid = col.project_id;
    const cols = getColumns(pid);
    tx(() => {
      if ('name' in c.body && String(c.body.name).trim() !== col.name) {
        const name = cleanColName(pid, c.body.name, col.id);
        S('UPDATE board_columns SET name=? WHERE id=?').run(name, col.id);
        logActivity(pid, null, c.user.id, 'column_renamed', { from: col.name, to: name });
      }
      if ('kind' in c.body && c.body.kind !== col.kind) {
        const kind = c.body.kind;
        if (!['todo', 'progress', 'custom', 'done'].includes(kind)) throw bad('Geçersiz sütun türü');
        if (col.kind === 'done' && !cols.some((x) => x.id !== col.id && x.kind === 'done')) throw bad('En az bir “Tamamlanan” türünde sütun bulunmalıdır');
        S('UPDATE board_columns SET kind=? WHERE id=?').run(kind, col.id);
        const now = Date.now();
        for (const t of S('SELECT id FROM tasks WHERE column_id=?').all(col.id)) applyKindToTask(t.id, pid, kind, now);
        logActivity(pid, null, c.user.id, 'column_kind', { name: col.name, from: KIND_LABEL[col.kind], to: KIND_LABEL[kind] });
      }
    });
    emit(pid, { type: 'columns' });
    return getColumns(pid);
  });

  route('POST', '/api/projects/:id/columns/reorder', (c) => {
    const pid = +c.params.id;
    need(needRole(c.user, pid), 'editColumns');
    const cols = getColumns(pid);
    const order = Array.isArray(c.body.order) ? c.body.order.map(Number) : [];
    if (order.length !== cols.length || new Set(order).size !== order.length || !order.every((id) => cols.some((x) => x.id === id))) throw bad('Sütun listesi geçersiz');
    if (order.every((id, i) => cols[i].id === id)) return cols;
    tx(() => {
      resequence(order);
      logActivity(pid, null, c.user.id, 'columns_reordered', { order: order.map((id) => cols.find((x) => x.id === id).name).join(' → ') });
    });
    emit(pid, { type: 'columns' });
    return getColumns(pid);
  });

  route('DELETE', '/api/columns/:id', (c) => {
    const col = colAccess(c);
    const pid = col.project_id;
    const cols = getColumns(pid);
    if (cols.length <= 2) throw bad('Her projede en az iki sütun bulunmalıdır');
    if (col.kind === 'done' && !cols.some((x) => x.id !== col.id && x.kind === 'done')) throw bad('En az bir “Tamamlanan” türünde sütun kalmalıdır');
    const count = S('SELECT COUNT(*) c FROM tasks WHERE column_id=?').get(col.id).c;
    let target = null;
    if (count > 0) {
      const to = +c.query.get('moveTo');
      if (!to) throw new HttpError(409, `Bu sütunda ${count} görev var; görevlerin taşınacağı sütunu seçin`, { code: 'needs_target', count });
      target = cols.find((x) => x.id === to && x.id !== col.id);
      if (!target) throw bad('Geçersiz hedef sütun');
    }
    tx(() => {
      if (target) {
        const now = Date.now();
        let pos = S('SELECT COALESCE(MAX(position),0) m FROM tasks WHERE column_id=?').get(target.id).m;
        for (const t of S('SELECT id FROM tasks WHERE column_id=? ORDER BY position,id').all(col.id)) {
          S('UPDATE tasks SET column_id=?, position=? WHERE id=?').run(target.id, ++pos, t.id);
          applyKindToTask(t.id, pid, target.kind, now);
          const task = getTask(pid, t.id);
          logActivity(pid, task, c.user.id, 'status_changed', { from: col.name, to: target.name });
        }
      }
      S('DELETE FROM board_columns WHERE id=?').run(col.id);
      resequence(cols.filter((x) => x.id !== col.id).map((x) => x.id));
      logActivity(pid, null, c.user.id, 'column_deleted', { name: col.name, moved: count, to: target?.name });
    });
    emit(pid, { type: 'columns' });
    return getColumns(pid);
  });

  // ---- görev şablonları (FR-08)
  const BUILTIN_BUG = { id: 'bug', name: 'bug', label: 'Hata (Bug) Raporu', builtin: true, kind: 'bug', title: '', description: '', priority: 'yuksek', tags: ['bug'], estimateMin: null, fields: BUG_FIELDS };
  const tplOut = (t) => ({
    id: t.id, name: t.name, label: t.name, builtin: false, kind: 'custom', title: t.title, description: t.description,
    priority: t.priority, tags: JSON.parse(t.tags), estimateMin: t.estimate_min, fields: [], creatorId: t.creator_id,
  });
  const listTemplates = (pid) => [BUILTIN_BUG, ...S('SELECT * FROM templates WHERE project_id=? ORDER BY norm_name').all(pid).map(tplOut)];
  function findTemplate(pid, ref) {
    const s = String(ref ?? '').trim();
    if (P.norm(s) === 'bug') return BUILTIN_BUG;
    let t = S('SELECT * FROM templates WHERE project_id=? AND norm_name=?').get(pid, P.norm(s));
    if (!t && /^\d+$/.test(s)) t = S('SELECT * FROM templates WHERE project_id=? AND id=?').get(pid, +s);
    return t ? tplOut(t) : null;
  }
  function composeBug(v) {
    const val = (k) => String(v?.[k] ?? '').trim();
    const env = [['Tarayıcı', 'browser'], ['İşletim sistemi', 'os'], ['Sürüm', 'version']].filter(([, k]) => val(k));
    const out = [];
    if (env.length) out.push('## Ortam', ...env.map(([l, k]) => `- ${l}: ${val(k)}`), '');
    out.push('## Yeniden üretme adımları', val('steps'), '');
    if (val('expected')) out.push('## Beklenen sonuç', val('expected'), '');
    out.push('## Gerçekleşen sonuç', val('actual'));
    return out.join('\n');
  }

  route('GET', '/api/projects/:id/templates', (c) => {
    const pid = +c.params.id;
    needRole(c.user, pid);
    return listTemplates(pid);
  });

  route('POST', '/api/projects/:id/templates', (c) => {
    const pid = +c.params.id;
    need(needRole(c.user, pid), 'writeTask');
    const name = String(c.body.name ?? '').trim();
    if (!name || name.length > 30 || !/^[\p{L}\p{N}_-]+$/u.test(name) || /^\d+$/.test(name)) throw bad('Şablon adı 1–30 karakter olmalı; boşluk içermemeli, yalnızca harf, rakam, - ve _ kullanılabilir (örn. sunum)');
    if (P.norm(name) === 'bug' || S('SELECT 1 FROM templates WHERE project_id=? AND norm_name=?').get(pid, P.norm(name))) throw new HttpError(409, 'Bu adda bir şablon zaten var');
    if (S('SELECT COUNT(*) c FROM templates WHERE project_id=?').get(pid).c >= 50) throw bad('Bir projede en fazla 50 özel şablon olabilir');
    let src = c.body;
    if (c.body.fromTaskId) {
      const t = getTask(pid, +c.body.fromTaskId);
      if (!t) throw notFound('Görev bulunamadı');
      src = { title: t.title, description: t.description, priority: t.priority, tags: t.tags.map((g) => g.name), estimateMin: t.estimateMin };
    }
    const title = String(src.title ?? '').trim();
    if (!title) throw bad('Şablonun bir başlığı olmalı');
    if (title.length > 200) throw bad('Başlık en fazla 200 karakter olabilir');
    if (src.priority && !P.PRIORITIES.includes(src.priority)) throw bad('Geçersiz öncelik');
    const tags = (Array.isArray(src.tags) ? src.tags : []).map((x) => String(x).trim().replace(/^#/, '').toLocaleLowerCase('tr')).filter(Boolean);
    if (tags.some((x) => x.length > 30 || !/^[\p{L}\p{N}_-]+$/u.test(x))) throw bad('Geçersiz etiket adı');
    const est = src.estimateMin == null || src.estimateMin === '' ? null : src.estimateMin;
    if (est != null && !(Number.isInteger(est) && est >= 0 && est < 100000)) throw bad('Geçersiz tahmini süre');
    const r = S('INSERT INTO templates(project_id,name,norm_name,title,description,priority,tags,estimate_min,creator_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(
      pid, name, P.norm(name), title, String(src.description ?? '').slice(0, 10000), src.priority || null, JSON.stringify([...new Set(tags)]), est, c.user.id, Date.now()
    );
    logActivity(pid, null, c.user.id, 'template_created', { name });
    return listTemplates(pid).find((t) => t.id === Number(r.lastInsertRowid));
  });

  route('DELETE', '/api/templates/:id', (c) => {
    if (!/^\d+$/.test(c.params.id)) throw bad('Hazır şablon silinemez');
    const t = S('SELECT * FROM templates WHERE id=?').get(+c.params.id);
    if (!t) throw notFound('Şablon bulunamadı');
    const role = needRole(c.user, t.project_id);
    if (!(t.creator_id === c.user.id || CAN.deleteAnyTask.includes(role)) || !CAN.writeTask.includes(role)) throw forbidden('Şablonu yalnızca oluşturan kişi veya yönetici silebilir');
    S('DELETE FROM templates WHERE id=?').run(t.id);
    logActivity(t.project_id, null, c.user.id, 'template_deleted', { name: t.name });
    return listTemplates(t.project_id);
  });

  route('POST', '/api/projects/:id/tasks/from-template', (c) => {
    const pid = +c.params.id;
    need(needRole(c.user, pid), 'writeTask');
    const tpl = findTemplate(pid, c.body.template);
    if (!tpl) throw notFound('Şablon bulunamadı');
    const b = c.body;
    const input = { title: b.title ?? tpl.title };
    let description = b.description ?? tpl.description;
    if (tpl.kind === 'bug') {
      for (const f of tpl.fields.filter((x) => x.required)) {
        if (!String(b.values?.[f.key] ?? '').trim()) throw bad(`Zorunlu alan eksik: ${f.label}`, { field: f.key });
      }
      description = composeBug(b.values);
    }
    input.description = description;
    input.priority = b.priority ?? tpl.priority;
    input.estimateMin = b.estimateMin ?? tpl.estimateMin;
    input.tags = [...new Set([...tpl.tags, ...(Array.isArray(b.tags) ? b.tags : [])].map((x) => String(x).replace(/^#/, '').toLocaleLowerCase('tr')))];
    if (b.assignee) input.assignee = b.assignee;
    if (b.dueDate) input.dueDate = b.dueDate;
    const task = createTask(pid, c.user, normalizeTaskInput(pid, input, { partial: false }));
    emit(pid, { type: 'changed', taskId: task.id });
    return task;
  });

  // ---- zaman takibi (FR-18)
  const fmtSec = (sec) => (sec < 60 ? `${sec} sn` : P.formatEstimate(Math.round(sec / 60)));
  function runningTimer(userId) {
    return S(
      `SELECT e.*, t.number, t.title, t.project_id, p.code FROM time_entries e
         JOIN tasks t ON t.id=e.task_id JOIN projects p ON p.id=t.project_id
        WHERE e.user_id=? AND e.ended_at IS NULL AND e.kind='timer'`
    ).get(userId);
  }
  const timerOut = (r) => (r ? { entryId: r.id, taskId: r.task_id, projectId: r.project_id, key: `${r.code}-${r.number}`, title: r.title, startedAt: r.started_at } : null);
  function stopTimerRow(row, pid, userId) {
    const now = Date.now();
    const sec = Math.max(0, Math.round((now - row.started_at) / 1000));
    if (sec < 1) {
      S('DELETE FROM time_entries WHERE id=?').run(row.id);
      return 0;
    }
    S('UPDATE time_entries SET ended_at=?, seconds=? WHERE id=?').run(now, sec, row.id);
    logActivity(pid, getTask(pid, row.task_id), userId, 'time_logged', { text: `Sayaçla ${fmtSec(sec)} harcadı` });
    return sec;
  }
  const listTime = (taskId) =>
    S('SELECT e.*, u.name u_name, u.handle u_handle FROM time_entries e JOIN users u ON u.id=e.user_id WHERE e.task_id=? ORDER BY e.id DESC').all(taskId).map((e) => ({
      id: e.id, kind: e.kind, running: e.ended_at == null, startedAt: e.started_at, note: e.note, at: e.created_at,
      seconds: e.ended_at == null ? Math.max(0, Math.floor((Date.now() - e.started_at) / 1000)) : e.seconds,
      user: { id: e.user_id, name: e.u_name, handle: e.u_handle },
    }));

  route('GET', '/api/timer', (c) => ({ timer: timerOut(runningTimer(c.user.id)) }));

  route('POST', '/api/tasks/:id/timer/start', (c) => {
    const { pid, row } = taskAccess(c, { write: true });
    const cur = runningTimer(c.user.id);
    if (cur && cur.task_id === row.id) return { timer: timerOut(cur) };
    if (cur && !c.body.switch) {
      throw new HttpError(409, `${cur.code}-${cur.number} görevinde çalışan bir sayacınız var. Aynı anda yalnızca bir sayaç çalışabilir.`, { code: 'timer_running', running: timerOut(cur) });
    }
    tx(() => {
      if (cur) stopTimerRow(cur, cur.project_id, c.user.id);
      const now = Date.now();
      S("INSERT INTO time_entries(task_id,user_id,kind,started_at,ended_at,seconds,created_at) VALUES(?,?, 'timer', ?, NULL, 0, ?)").run(row.id, c.user.id, now, now);
    });
    emit(pid, { type: 'changed', taskId: row.id });
    if (cur && cur.project_id !== pid) emit(cur.project_id, { type: 'changed', taskId: cur.task_id });
    return { timer: timerOut(runningTimer(c.user.id)) };
  });

  route('POST', '/api/tasks/:id/timer/stop', (c) => {
    const { pid, row } = taskAccess(c);
    const cur = runningTimer(c.user.id);
    if (!cur || cur.task_id !== row.id) throw new HttpError(409, 'Bu görevde çalışan bir sayacınız yok');
    tx(() => stopTimerRow(cur, pid, c.user.id));
    emit(pid, { type: 'changed', taskId: row.id });
    return { timer: null };
  });

  route('POST', '/api/tasks/:id/time', (c) => {
    const { pid, row } = taskAccess(c, { write: true });
    const minutes = c.body.minutes;
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw bad('Süre 1 dakika ile 24 saat arasında olmalıdır');
    let at = Date.now();
    if (c.body.date) {
      if (!P.parseDateValue(String(c.body.date), todayISO()) || !/^\d{4}-\d{2}-\d{2}$/.test(c.body.date)) throw bad('Geçersiz tarih');
      if (c.body.date > todayISO()) throw bad('Gelecek bir tarih için süre girilemez');
      at = R.startOfDay(c.body.date) + 12 * 3600 * 1000;
    }
    const note = String(c.body.note ?? '').trim().slice(0, 200);
    S("INSERT INTO time_entries(task_id,user_id,kind,started_at,ended_at,seconds,note,created_at) VALUES(?,?, 'manual', ?, ?, ?, ?, ?)").run(row.id, c.user.id, at, at, minutes * 60, note, Date.now());
    logActivity(pid, getTask(pid, row.id), c.user.id, 'time_logged', { text: `${P.formatEstimate(minutes)} harcanan süre ekledi${note ? ` (${note})` : ''}` });
    emit(pid, { type: 'changed', taskId: row.id });
    return { timeEntries: listTime(row.id) };
  });

  route('DELETE', '/api/time/:id', (c) => {
    const e = S('SELECT e.*, t.project_id pid FROM time_entries e JOIN tasks t ON t.id=e.task_id WHERE e.id=?').get(+c.params.id);
    if (!e) throw notFound('Kayıt bulunamadı');
    const role = needRole(c.user, e.pid);
    if (!(e.user_id === c.user.id || CAN.deleteAnyTask.includes(role))) throw forbidden('Süre kaydını yalnızca ekleyen kişi veya yönetici silebilir');
    S('DELETE FROM time_entries WHERE id=?').run(e.id);
    emit(e.pid, { type: 'changed', taskId: e.task_id });
    return { timeEntries: listTime(e.task_id) };
  });

  // ---- kişisel modüler pano (FR-17)
  const PRIO_ORDER = "CASE t.priority WHEN 'acil' THEN 0 WHEN 'yuksek' THEN 1 WHEN 'orta' THEN 2 WHEN 'dusuk' THEN 3 ELSE 4 END";
  function myTaskRows(user, { dueWithin = null, limit = 30 } = {}) {
    const today = todayISO();
    const where = ["t.assignee_id=?", "c.kind!='done'"];
    const args = [user.id];
    if (!user.is_admin) {
      where.push('t.project_id IN (SELECT project_id FROM members WHERE user_id=?)');
      args.push(user.id);
    }
    if (dueWithin != null) {
      where.push('t.due_date IS NOT NULL AND t.due_date<=?');
      args.push(P.addDays(today, dueWithin));
    }
    const rows = S(
      `SELECT t.id, t.number, t.title, t.priority, t.due_date, t.project_id, p.code, p.name pname, c.name cname
         FROM tasks t JOIN projects p ON p.id=t.project_id JOIN board_columns c ON c.id=t.column_id
        WHERE ${where.join(' AND ')}
        ORDER BY (t.due_date IS NULL), t.due_date, ${PRIO_ORDER}, t.id`
    ).all(...args);
    return {
      total: rows.length,
      items: rows.slice(0, limit).map((r) => ({
        id: r.id, key: `${r.code}-${r.number}`, title: r.title, priority: r.priority, dueDate: r.due_date, projectId: r.project_id,
        projectName: r.pname, column: r.cname, overdue: !!(r.due_date && r.due_date < today),
      })),
    };
  }
  const DEFAULT_PANELS = [{ id: 'my_tasks', type: 'my_tasks', config: {} }, { id: 'due_soon', type: 'due_soon', config: {} }, { id: 'notifications', type: 'notifications', config: {} }];
  function readLayout(user) {
    const r = S('SELECT home_layout FROM user_prefs WHERE user_id=?').get(user.id);
    if (!r) return { customized: false, panels: DEFAULT_PANELS };
    try { return { customized: true, panels: JSON.parse(r.home_layout) }; } catch { return { customized: true, panels: [] }; }
  }
  function panelData(user, p) {
    switch (p.type) {
      case 'my_tasks':
        return myTaskRows(user);
      case 'due_soon':
        return { ...myTaskRows(user, { dueWithin: 7 }), days: 7 };
      case 'notifications': {
        const rows = S(
          `SELECT n.*, p.code, t.number FROM notifications n LEFT JOIN projects p ON p.id=n.project_id LEFT JOIN tasks t ON t.id=n.task_id
            WHERE n.user_id=? ORDER BY n.id DESC LIMIT 8`
        ).all(user.id);
        return {
          unread: S('SELECT COUNT(*) c FROM notifications WHERE user_id=? AND is_read=0').get(user.id).c,
          items: rows.map((n) => ({ id: n.id, message: n.message, read: !!n.is_read, at: n.created_at, projectId: n.project_id, taskId: n.task_id, taskKey: n.code ? `${n.code}-${n.number}` : null })),
        };
      }
      case 'saved_query': {
        const q = S('SELECT q.*, p.code, p.name pname FROM saved_queries q JOIN projects p ON p.id=q.project_id WHERE q.id=? AND q.user_id=?').get(p.config?.queryId, user.id);
        if (!q) return { error: 'Kayıtlı sorgu silinmiş' };
        if (!roleOf(user, q.project_id)) return { error: 'Bu projeye erişiminiz yok', name: q.name };
        try {
          const found = compileFor(user, q.query).run(getTasks(q.project_id));
          return {
            name: q.name, query: q.query, projectId: q.project_id, projectName: q.pname, total: found.length,
            items: found.slice(0, 10).map((t) => ({ id: t.id, key: t.key, title: t.title, priority: t.priority, dueDate: t.dueDate, projectId: t.projectId, column: t.column.name, overdue: t.overdue })),
          };
        } catch (e) {
          return { error: e.message, name: q.name };
        }
      }
      default:
        return {};
    }
  }
  function homePayload(user) {
    const lay = readLayout(user);
    return { customized: lay.customized, panels: lay.panels.map((p) => ({ ...p, data: panelData(user, p) })) };
  }
  route('GET', '/api/home', (c) => homePayload(c.user));
  route('GET', '/api/home/queries', (c) =>
    S('SELECT q.id, q.name, q.query, q.project_id, p.code, p.name pname FROM saved_queries q JOIN projects p ON p.id=q.project_id WHERE q.user_id=? ORDER BY p.name, q.name').all(c.user.id)
      .filter((q) => roleOf(c.user, q.project_id))
      .map((q) => ({ id: q.id, name: q.name, query: q.query, projectId: q.project_id, projectCode: q.code, projectName: q.pname })));
  route('PUT', '/api/home/layout', (c) => {
    const list = c.body.panels;
    if (!Array.isArray(list) || list.length > 12) throw bad('En fazla 12 panel eklenebilir');
    const seen = new Set();
    const panels = list.map((p) => {
      if (!PANEL_TYPES.includes(p?.type)) throw bad('Geçersiz panel türü');
      const config = {};
      if (p.type === 'saved_query') {
        const qid = Number(p.config?.queryId);
        if (!S('SELECT 1 FROM saved_queries WHERE id=? AND user_id=?').get(qid, c.user.id)) throw bad('Kayıtlı sorgu bulunamadı');
        config.queryId = qid;
      }
      let id = typeof p.id === 'string' && /^[A-Za-z0-9_-]{1,24}$/.test(p.id) && !seen.has(p.id) ? p.id : crypto.randomBytes(5).toString('hex');
      seen.add(id);
      return { id, type: p.type, config };
    });
    S('INSERT INTO user_prefs(user_id,home_layout) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET home_layout=excluded.home_layout').run(c.user.id, JSON.stringify(panels));
    return homePayload(c.user);
  });

  // ---- ilerleme raporları (FR-19)
  route('GET', '/api/projects/:id/reports', (c) => {
    const pid = +c.params.id;
    need(needRole(c.user, pid), 'viewDashboard');
    const today = todayISO();
    const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && P.parseDateValue(s, today);
    let to = c.query.get('to') || today;
    let from = c.query.get('from') || P.addDays(to, -29);
    if (!isDate(from) || !isDate(to)) throw bad('Geçersiz tarih');
    if (from > today) throw bad('Başlangıç tarihi bugünden sonra olamaz');
    if (to > today) to = today; // gelecekteki günler için veri üretilmez
    if (from > to) throw bad('Başlangıç tarihi bitişten sonra olamaz');
    if (R.daysBetween(from, to).length > 366) throw bad('Tarih aralığı en fazla 366 gün olabilir');
    const events = S('SELECT id,task_id,type,to_kind,at FROM task_events WHERE project_id=? ORDER BY at,id').all(pid);
    return { from, to, burndown: R.computeBurndown(events, from, to), weekly: R.weeklyCompleted(events, from, to), avgCompletion: R.avgCompletion(events, from, to) };
  });

  // ---- canlı akış (SSE)
  route('GET', '/api/stream', (c) => {
    const pid = +c.query.get('project') || 0;
    if (pid) needRole(c.user, pid);
    c.res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    c.res.write('retry: 3000\n\n');
    const client = { res: c.res, userId: c.user.id, projectId: pid };
    clients.add(client);
    const hb = setInterval(() => c.res.write(': ping\n\n'), 25_000);
    c.req.on('close', () => {
      clearInterval(hb);
      clients.delete(client);
    });
    return STREAM;
  });
  const STREAM = Symbol('stream');

  // ------------------------------------------------------------ sunucu
  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj ?? { ok: true });
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(body);
  }
  function serveStatic(req, res, pathname) {
    let file;
    if (pathname === '/') file = path.join(PUBLIC_DIR, 'index.html');
    else if (pathname.startsWith('/shared/')) file = path.join(SHARED_DIR, pathname.slice(8));
    else file = path.join(PUBLIC_DIR, pathname);
    const base = pathname.startsWith('/shared/') ? SHARED_DIR : PUBLIC_DIR;
    file = path.resolve(file);
    if (!file.startsWith(base + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Bulunamadı');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (ch) => {
        size += ch.length;
        if (size > 1_000_000) {
          reject(new HttpError(413, 'İstek çok büyük'));
          req.destroy();
        } else chunks.push(ch);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(bad('Geçersiz JSON'));
        }
      });
      req.on('error', reject);
    });
  }
  function parseCookies(h) {
    const out = {};
    for (const part of (h || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    return out;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'İzin verilmeyen yöntem' });
        return serveStatic(req, res, decodeURIComponent(url.pathname));
      }
      const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
      if (!r) return sendJson(res, 404, { error: 'Bulunamadı' });
      const m = url.pathname.match(r.re);
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const token = parseCookies(req.headers.cookie).sid || null;
      const user = token
        ? S('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?').get(token) || null
        : null;
      if (!user && !r.public) throw new HttpError(401, 'Oturum açmanız gerekiyor');
      let body = {};
      if (r.raw) {
        // ham yükleme (dosya eki): gövde işleyicinin kendisi tarafından akıtılır
      } else if (req.method !== 'GET' && req.method !== 'HEAD') {
        if (req.method !== 'DELETE' || Number(req.headers['content-length'] || 0) > 0) {
          if (!(req.headers['content-type'] || '').includes('application/json') && Number(req.headers['content-length'] || 0) > 0) throw new HttpError(415, 'İçerik türü application/json olmalı');
        }
        body = await readBody(req);
      }
      const result = await r.handler({ req, res, params, query: url.searchParams, body, user, token });
      if (result === STREAM) return;
      sendJson(res, 200, result);
    } catch (e) {
      // gövdesi okunmamış büyük bir yükleme yarım kalmasın: yanıttan sonra bağlantıyı kapat
      if (req.method === 'POST' && /\/attachments(\?|$)/.test(req.url) && !req.readableEnded) {
        res.setHeader('Connection', 'close');
        res.on('finish', () => req.destroy());
      }
      if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message, ...e.extra });
      console.error(e);
      sendJson(res, 500, { error: 'Sunucu hatası' });
    }
  });

  // ------------------------------------------------------------ zamanlayıcılar ve günlük yedek (NFR-05)
  const timers = [];
  if (dbPath !== ':memory:') {
    timers.push(setInterval(checkDueSoon, 10 * 60 * 1000));
    if (backups) {
      const dir = path.join(path.dirname(path.resolve(dbPath)), 'backups');
      const backup = () => {
        try {
          fs.mkdirSync(dir, { recursive: true });
          const file = path.join(dir, `app-${todayISO()}.db`);
          if (!fs.existsSync(file)) db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
          const old = fs.readdirSync(dir).filter((f) => f.startsWith('app-')).sort().slice(0, -14);
          for (const f of old) fs.unlinkSync(path.join(dir, f));
        } catch (e) {
          console.error('Yedekleme hatası:', e.message);
        }
      };
      backup();
      timers.push(setInterval(backup, 6 * 3600 * 1000));
    }
    checkDueSoon();
  }
  for (const t of timers) t.unref();

  return {
    server,
    db,
    checkDueSoon,
    close: () =>
      new Promise((resolve) => {
        for (const c of clients) c.res.end();
        server.close(() => {
          db.close();
          if (tempUploads) fs.rmSync(UPLOAD_DIR, { recursive: true, force: true });
          resolve();
        });
        server.closeAllConnections?.();
      }),
  };
}
