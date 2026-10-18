import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';

let app;
let base;

// Çerez tutan küçük istemci
function client() {
  let sid = '';
  const call = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', ...(sid ? { Cookie: `sid=${sid}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) sid = set.match(/sid=([^;]*)/)[1];
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };
  return { get: (u) => call('GET', u), post: (u, b = {}) => call('POST', u, b), patch: (u, b = {}) => call('PATCH', u, b), del: (u) => call('DELETE', u) };
}

before(async () => {
  app = createApp({ dbPath: ':memory:' });
  await new Promise((r) => app.server.listen(0, r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(async () => app.close());

const admin = client();
const ayse = client(); // takım üyesi
const mehmet = client(); // proje yöneticisi
const veli = client(); // izleyici
let pid;
let columns;

test('FR-01: kayıt, şifre kuralı, tekrar eden e-posta, genel hata mesajı', async () => {
  assert.equal((await admin.post('/api/register', { name: 'Ferhat İnal', email: 'f@x.com', password: 'kisa' })).status, 400);
  const r = await admin.post('/api/register', { name: 'Ferhat İnal', email: 'f@x.com', password: 'sifre1234' });
  assert.equal(r.status, 200);
  assert.equal(r.json.isAdmin, true); // ilk kullanıcı Yönetici
  assert.equal(r.json.handle, 'ferhat');
  assert.equal((await ayse.post('/api/register', { name: 'Ayşe Demir', email: 'ayse@x.com', password: 'sifre1234' })).json.handle, 'ayse');
  await mehmet.post('/api/register', { name: 'Mehmet Kaya', email: 'mehmet@x.com', password: 'sifre1234' });
  await veli.post('/api/register', { name: 'Veli Can', email: 'veli@x.com', password: 'sifre1234' });
  assert.equal((await client().post('/api/register', { name: 'X', email: 'AYSE@x.com', password: 'sifre1234' })).status, 409);
  const wrongPw = await client().post('/api/login', { email: 'ayse@x.com', password: 'yanlis-sifre' });
  const wrongUser = await client().post('/api/login', { email: 'yok@x.com', password: 'yanlis-sifre' });
  assert.equal(wrongPw.status, 401);
  assert.equal(wrongPw.json.error, wrongUser.json.error); // hangi alanın hatalı olduğu belirtilmez
  assert.equal((await client().get('/api/projects')).status, 401); // giriş yapmayan erişemez
});

test('NFR-01: şifre düz metin saklanmaz', () => {
  const rows = app.db.prepare('SELECT pass_hash FROM users').all();
  for (const r of rows) assert.ok(!r.pass_hash.includes('sifre1234') && r.pass_hash.includes(':'));
});

test('FR-02/03: proje oluşturma yalnızca Yönetici; üye davet ve rol', async () => {
  assert.equal((await ayse.post('/api/projects', { name: 'Web', code: 'WEB' })).status, 403);
  const r = await admin.post('/api/projects', { name: 'Web Sitesi', code: 'web', description: 'Kurumsal site' });
  assert.equal(r.status, 200);
  pid = r.json.id;
  assert.equal((await admin.post('/api/projects', { name: 'Başka', code: 'WEB' })).status, 409);
  // üye olmayan göremez
  assert.equal((await ayse.get(`/api/projects/${pid}`)).status, 403);
  assert.equal((await ayse.get('/api/projects')).json.length, 0);
  assert.equal((await admin.post(`/api/projects/${pid}/members`, { email: 'yok@x.com', role: 'takim_uyesi' })).status, 404);
  await admin.post(`/api/projects/${pid}/members`, { email: 'ayse@x.com', role: 'takim_uyesi' });
  await admin.post(`/api/projects/${pid}/members`, { email: 'mehmet@x.com', role: 'proje_yoneticisi' });
  await admin.post(`/api/projects/${pid}/members`, { email: 'veli@x.com', role: 'izleyici' });
  assert.equal((await ayse.get('/api/projects')).json.length, 1);
  // takım üyesi üye davet edemez / rol atayamaz (sunucuda reddedilir)
  assert.equal((await ayse.post(`/api/projects/${pid}/members`, { email: 'veli@x.com', role: 'takim_uyesi' })).status, 403);
  const meta = (await mehmet.get(`/api/projects/${pid}`)).json;
  columns = meta.columns;
  assert.deepEqual(columns.map((c) => c.name), ['Yapılacak', 'Devam Ediyor', 'Test (QA)', 'Tamamlandı']);
  assert.equal(meta.can.manageMembers, true);
  assert.equal((await ayse.get(`/api/projects/${pid}`)).json.can.manageMembers, false);
  // rol değişikliği aktiviteye yazılır
  const ayseId = meta.members.find((m) => m.handle === 'ayse').id;
  assert.equal((await mehmet.patch(`/api/projects/${pid}/members/${ayseId}`, { role: 'takim_uyesi' })).status, 200);
  await mehmet.patch(`/api/projects/${pid}/members/${ayseId}`, { role: 'izleyici' });
  await mehmet.patch(`/api/projects/${pid}/members/${ayseId}`, { role: 'takim_uyesi' });
  const act = (await mehmet.get(`/api/projects/${pid}/activity`)).json;
  assert.ok(act.some((a) => a.action === 'role_changed' && /Takım Üyesi → İzleyici/.test(a.text)));
});

let t1;
test('FR-06: hızlı komut — rapordaki örnek tüm alanları doldurur', async () => {
  const r = await ayse.post(`/api/projects/${pid}/quick`, { text: 'Login hatası @ayse #bug !yuksek ^12.10' });
  assert.equal(r.json.needsConfirm, true); // #bug henüz yok → uyarı, görev oluşmaz
  assert.equal((await ayse.get(`/api/projects/${pid}/tasks`)).json.length, 0);
  const r2 = await ayse.post(`/api/projects/${pid}/quick`, { text: 'Login hatası @ayse #bug !yuksek ^12.10', confirm: true });
  assert.equal(r2.json.created, true);
  t1 = r2.json.task;
  assert.equal(t1.key, 'WEB-1');
  assert.equal(t1.title, 'Login hatası');
  assert.equal(t1.assignee.handle, 'ayse');
  assert.equal(t1.priority, 'yuksek');
  assert.match(t1.dueDate, /^\d{4}-10-12$/);
  assert.deepEqual(t1.tags.map((g) => g.name), ['bug']);
  // artık #bug var → onaysız oluşur
  const r3 = await ayse.post(`/api/projects/${pid}/quick`, { text: 'Mobil giriş #bug #mobil @mehmet !acil ~4s', confirm: true });
  assert.equal(r3.json.task.key, 'WEB-2');
  assert.equal(r3.json.task.estimateMin, 240);
  // tanınmayan kullanıcı → görev oluşmaz
  const bad = await ayse.post(`/api/projects/${pid}/quick`, { text: 'X @olmayan' });
  assert.equal(bad.status, 422);
  assert.equal(bad.json.errors[0].pos, 2);
  assert.equal((await ayse.get(`/api/projects/${pid}/tasks`)).json.length, 2);
});

test('FR-04: yalnızca başlık zorunlu; izleyici görev oluşturamaz', async () => {
  assert.equal((await ayse.post(`/api/projects/${pid}/tasks`, { description: 'x' })).status, 400);
  const r = await mehmet.post(`/api/projects/${pid}/tasks`, { title: 'Sadece başlık' });
  assert.equal(r.status, 200);
  assert.equal(r.json.key, 'WEB-3');
  assert.equal(r.json.assignee, null);
  assert.equal((await veli.post(`/api/projects/${pid}/tasks`, { title: 'x' })).status, 403);
  assert.equal((await veli.post(`/api/projects/${pid}/quick`, { text: 'x' })).status, 403);
});

test('FR-10: sürükle-bırak durum değişimi, aktivite (eski → yeni) ve izleyici engeli', async () => {
  const inProgress = columns[1].id;
  const done = columns[3].id;
  assert.equal((await veli.post(`/api/tasks/${t1.id}/move`, { columnId: inProgress })).status, 403);
  const m = await ayse.post(`/api/tasks/${t1.id}/move`, { columnId: inProgress, index: 0 });
  assert.equal(m.json.column.name, 'Devam Ediyor');
  assert.ok(m.json.inProgressAt);
  const d = (await ayse.get(`/api/tasks/${t1.id}`)).json;
  assert.ok(d.activity.some((a) => a.text === 'Durum: Yapılacak → Devam Ediyor'));
  assert.equal((await ayse.post(`/api/tasks/${t1.id}/move`, { columnId: 99999 })).status, 400);
  const dn = await ayse.post(`/api/tasks/${t1.id}/move`, { columnId: done });
  assert.ok(dn.json.doneAt);
  await ayse.post(`/api/tasks/${t1.id}/move`, { columnId: inProgress }); // geri al
  assert.equal((await ayse.get(`/api/tasks/${t1.id}`)).json.task.doneAt, null);
});

test('FR-14: alan değişikliği eski ve yeni değeri kaydeder; kayıtlar değiştirilemez', async () => {
  await mehmet.patch(`/api/tasks/${t1.id}`, { priority: 'acil' });
  const act = (await mehmet.get(`/api/tasks/${t1.id}`)).json.activity;
  assert.ok(act.some((a) => a.text === 'Öncelik: Yüksek → Acil'));
  // NFR-05: güncelleme/silme API'si yok
  assert.equal((await mehmet.patch(`/api/activity/${act[0].id}`, {})).status, 404);
  assert.equal((await mehmet.del(`/api/activity/${act[0].id}`)).status, 404);
});

test('FR-03/matris: görev silme yetkisi', async () => {
  const mine = (await ayse.post(`/api/projects/${pid}/tasks`, { title: 'Ayşe açtı' })).json;
  const others = (await mehmet.post(`/api/projects/${pid}/tasks`, { title: 'Mehmet açtı' })).json;
  assert.equal((await ayse.del(`/api/tasks/${others.id}`)).status, 403); // yalnızca kendi açtığı
  assert.equal((await veli.del(`/api/tasks/${mine.id}`)).status, 403);
  assert.equal((await ayse.del(`/api/tasks/${mine.id}`)).status, 200);
  assert.equal((await mehmet.del(`/api/tasks/${others.id}`)).status, 200);
  // silinen görevin geçmişi korunur
  const act = (await mehmet.get(`/api/projects/${pid}/activity`)).json;
  assert.ok(act.some((a) => a.action === 'task_deleted'));
});

test('FR-12/13: yorum, @mention bildirimi, kendi yorumunu düzenleme, tümünü okundu', async () => {
  const before = (await mehmet.get('/api/notifications')).json.unread;
  const r = await ayse.post(`/api/tasks/${t1.id}/comments`, { body: 'Bakar mısın @mehmet?' });
  assert.equal(r.json.comments.length, 1);
  const n = (await mehmet.get('/api/notifications')).json;
  assert.equal(n.unread, before + 1);
  assert.ok(n.items[0].message.includes('senden bahsetti'));
  assert.equal(n.items[0].taskKey, 'WEB-1');
  // izleyici yorum yazamaz; başkasının yorumunu düzenleyemez
  assert.equal((await veli.post(`/api/tasks/${t1.id}/comments`, { body: 'x' })).status, 403);
  const cid = r.json.comments[0].id;
  assert.equal((await mehmet.patch(`/api/comments/${cid}`, { body: 'hack' })).status, 403);
  const ed = await ayse.patch(`/api/comments/${cid}`, { body: 'Düzenlendi @mehmet' });
  assert.ok(ed.json.comments[0].editedAt);
  await mehmet.post(`/api/notifications/${n.items[0].id}/read`);
  assert.equal((await mehmet.get('/api/notifications')).json.unread, before);
  await mehmet.post('/api/notifications/read-all');
  assert.equal((await mehmet.get('/api/notifications')).json.unread, 0);
});

test('FR-13: atama, durum değişimi ve 24 saat kala bildirimi', async () => {
  // kendi kendine atama bildirim üretmez (eylemi yapan kişiye bildirim gitmez)
  assert.ok(!(await ayse.get('/api/notifications')).json.items.some((i) => i.type === 'assigned'));
  // bugün biten görev: son tarihine 24 saatten az kalmıştır
  const today = new Date();
  const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const r = await mehmet.post(`/api/projects/${pid}/tasks`, { title: 'Bugün bitecek', assignee: 'ayse', dueDate: iso });
  assert.ok((await ayse.get('/api/notifications')).json.items.some((i) => i.type === 'assigned' && i.taskId === r.json.id));
  app.checkDueSoon();
  app.checkDueSoon(); // tekrar çalışınca çift bildirim oluşmamalı
  const items = (await ayse.get('/api/notifications')).json.items.filter((i) => i.type === 'due_soon' && i.taskId === r.json.id);
  assert.equal(items.length, 1);
  // mehmet, ayşe'nin görevini taşıyınca ayşe (izleyen) bildirim alır
  await mehmet.post(`/api/tasks/${t1.id}/move`, { columnId: columns[2].id });
  assert.ok((await ayse.get('/api/notifications')).json.items.some((i) => i.type === 'status' && /Test \(QA\)/.test(i.message)));
});

test('FR-05: etiket filtreleri ve çoklu etiket', async () => {
  const r = await mehmet.patch(`/api/tasks/${t1.id}`, { tags: ['bug', 'Frontend'] });
  assert.deepEqual(r.json.tags.map((g) => g.name).sort(), ['bug', 'frontend']);
});

test('FR-15: arama, kayıtlı sorgu, hata konumu', async () => {
  const q = encodeURIComponent('atanan = @ayse AND etiket = #bug AND durum != Tamamlandı');
  const r = await ayse.get(`/api/projects/${pid}/search?q=${q}`);
  assert.deepEqual(r.json.tasks.map((t) => t.key), ['WEB-1']);
  const e = await ayse.get(`/api/projects/${pid}/search?q=${encodeURIComponent('atanan = @ayse AND (etiket = #bug')}`);
  assert.equal(e.status, 400);
  assert.equal(e.json.pos, 19);
  assert.ok(e.json.error.includes('Parantez'));
  const s = await ayse.get(`/api/projects/${pid}/search?q=${encodeURIComponent('etiket = #bug')}&sort=oncelik&dir=desc`);
  assert.equal(s.json.tasks[0].key, 'WEB-2'); // acil önce
  const ben = await ayse.get(`/api/projects/${pid}/search?q=${encodeURIComponent('atanan = ben()')}`);
  assert.ok(ben.json.tasks.every((t) => t.assignee.handle === 'ayse'));
  // kaydet / listele / sil
  assert.equal((await ayse.post(`/api/projects/${pid}/queries`, { name: 'Benim hatalarım', query: 'atanan = ben() AND #bug' })).json.length, 1);
  assert.equal((await ayse.post(`/api/projects/${pid}/queries`, { name: 'Bozuk', query: 'atanan =' })).status, 400);
  assert.equal((await mehmet.get(`/api/projects/${pid}/queries`)).json.length, 0); // sorgular kişiye özel
  const list = (await ayse.get(`/api/projects/${pid}/queries`)).json;
  assert.equal((await ayse.del(`/api/queries/${list[0].id}`)).status, 200);
});

test('FR-16: Yönetici Proje Panosu — içerik, filtre ve rol kısıtı', async () => {
  assert.equal((await ayse.get(`/api/projects/${pid}/dashboard`)).status, 403); // takım üyesi göremez
  const d = (await veli.get(`/api/projects/${pid}/dashboard`)).json; // izleyici görür
  assert.equal(d.progress.total, d.progress.done + d.progress.open);
  assert.equal(d.statusDist.length, 4);
  assert.ok(d.workload.length >= 1);
  assert.ok(d.risky.every((t) => t.dueDate));
  assert.ok(d.recent.length <= 10);
  const f = (await mehmet.get(`/api/projects/${pid}/dashboard?tag=mobil`)).json;
  assert.equal(f.progress.total, 1);
  const byUser = (await mehmet.get(`/api/projects/${pid}/dashboard?assignee=ayse`)).json;
  assert.ok(byUser.workload.every((w) => w.user.handle === 'ayse'));
  // izleyici düzenleyemez
  assert.equal((await veli.patch(`/api/tasks/${t1.id}`, { dueDate: '2026-12-01' })).status, 403);
  // proje yöneticisi riskli listeden atanan ve tarihi değiştirebilir
  const p = await mehmet.patch(`/api/tasks/${t1.id}`, { assignee: 'mehmet', dueDate: '2026-12-01' });
  assert.equal(p.json.assignee.handle, 'mehmet');
  assert.equal(p.json.dueDate, '2026-12-01');
  assert.equal((await mehmet.patch(`/api/tasks/${t1.id}`, { assignee: 'veli_yok' })).status, 400);
});

test('Proje silme: yalnızca Yönetici ve her şey temizlenir', async () => {
  assert.equal((await mehmet.del(`/api/projects/${pid}`)).status, 403);
  assert.equal((await admin.del(`/api/projects/${pid}`)).status, 200);
  assert.equal(app.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 0);
  assert.equal((await mehmet.get(`/api/projects/${pid}`)).status, 404);
});
