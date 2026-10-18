import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp, MAX_UPLOAD } from '../server/app.js';
import { openDb } from '../server/db.js';

let app;
let base;
let uploadDir;

function client() {
  let sid = '';
  const headers = (extra = {}) => ({ ...(sid ? { Cookie: `sid=${sid}` } : {}), ...extra });
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: headers({ 'Content-Type': 'application/json' }), body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) sid = set.match(/sid=([^;]*)/)[1];
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  return {
    get: (u) => call('GET', u),
    post: (u, b = {}) => call('POST', u, b),
    patch: (u, b = {}) => call('PATCH', u, b),
    put: (u, b = {}) => call('PUT', u, b),
    del: (u) => call('DELETE', u),
    upload: async (u, buf, type) => {
      const res = await fetch(base + u, { method: 'POST', headers: headers({ 'Content-Type': type }), body: buf });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    },
    download: async (u) => {
      const res = await fetch(base + u, { headers: headers() });
      return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) };
    },
  };
}

before(async () => {
  uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-test-up-'));
  app = createApp({ dbPath: ':memory:', uploadDir });
  await new Promise((r) => app.server.listen(0, r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(async () => {
  await app.close();
  fs.rmSync(uploadDir, { recursive: true, force: true });
});

const admin = client();
const ayse = client(); // takım üyesi
const mehmet = client(); // proje yöneticisi
const veli = client(); // izleyici
const zeynep = client(); // ikinci takım üyesi
let pid;
let pid2;
let cols;
const tasks = {};

const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

test('kurulum: kullanıcılar, proje, üyeler, görevler', async () => {
  for (const [c, name, email] of [[admin, 'Ferhat İnal', 'f@x.com'], [ayse, 'Ayşe Demir', 'ayse@x.com'], [mehmet, 'Mehmet Kaya', 'mehmet@x.com'], [veli, 'Veli Can', 'veli@x.com'], [zeynep, 'Zeynep Arı', 'zeynep@x.com']]) {
    assert.equal((await c.post('/api/register', { name, email, password: 'sifre1234' })).status, 200);
  }
  pid = (await admin.post('/api/projects', { name: 'Web', code: 'WEB' })).json.id;
  pid2 = (await admin.post('/api/projects', { name: 'Mobil', code: 'MOB' })).json.id;
  for (const p of [pid, pid2]) {
    await admin.post(`/api/projects/${p}/members`, { email: 'ayse@x.com', role: 'takim_uyesi' });
    await admin.post(`/api/projects/${p}/members`, { email: 'mehmet@x.com', role: 'proje_yoneticisi' });
    await admin.post(`/api/projects/${p}/members`, { email: 'veli@x.com', role: 'izleyici' });
  }
  await admin.post(`/api/projects/${pid}/members`, { email: 'zeynep@x.com', role: 'takim_uyesi' });
  cols = (await mehmet.get(`/api/projects/${pid}`)).json.columns;
  tasks.a = (await ayse.post(`/api/projects/${pid}/tasks`, { title: 'Görev A', assignee: 'ayse', estimateMin: 60 })).json;
  tasks.b = (await ayse.post(`/api/projects/${pid}/tasks`, { title: 'Görev B' })).json;
  tasks.c = (await mehmet.post(`/api/projects/${pid}/tasks`, { title: 'Görev C' })).json;
  assert.equal(tasks.a.spentSec, 0);
  assert.equal(tasks.a.attachmentCount, 0);
});

// ------------------------------------------------------------------ FR-07
test('FR-07: dosya yükleme, listeleme, indirme ve görsel önizleme', async () => {
  const up = await ayse.upload(`/api/tasks/${tasks.a.id}/attachments?name=${encodeURIComponent('ekran görüntüsü.png')}`, pngBytes, 'image/png');
  assert.equal(up.status, 200);
  assert.equal(up.json.name, 'ekran görüntüsü.png');
  assert.equal(up.json.image, true);
  assert.equal(up.json.size, pngBytes.length);
  const detail = (await ayse.get(`/api/tasks/${tasks.a.id}`)).json;
  assert.equal(detail.attachments.length, 1);
  assert.equal(detail.task.attachmentCount, 1);
  assert.ok(detail.activity.some((a) => a.text === 'Dosya ekledi: ekran görüntüsü.png')); // FR-14: dosya ekleme kaydedilir
  // görsel satır içi gösterilir; içerik aynıdır
  const dl = await veli.download(`/api/attachments/${up.json.id}`); // izleyici görüntüleyebilir
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-type'), 'image/png');
  assert.match(dl.headers.get('content-disposition'), /^inline/);
  assert.match(dl.headers.get('content-disposition'), /filename\*=UTF-8''ekran%20g%C3%B6r%C3%BCnt%C3%BCs%C3%BC\.png/);
  assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(dl.buf, pngBytes);
});

test('FR-07: görsel olmayan ve SVG dosyalar asla satır içi sunulmaz (güvenlik)', async () => {
  const log = await ayse.upload(`/api/tasks/${tasks.a.id}/attachments?name=hata.log`, Buffer.from('ERROR boom'), 'text/plain');
  const svg = await ayse.upload(`/api/tasks/${tasks.a.id}/attachments?name=x.svg`, Buffer.from('<svg onload="alert(1)"/>'), 'image/svg+xml');
  const html = await ayse.upload(`/api/tasks/${tasks.a.id}/attachments?name=x.html`, Buffer.from('<script>alert(1)</script>'), 'text/html');
  assert.equal(log.json.image, false);
  assert.equal(svg.json.image, false);
  for (const f of [log, svg, html]) {
    const d = await ayse.download(`/api/attachments/${f.json.id}`);
    assert.equal(d.headers.get('content-type'), 'application/octet-stream');
    assert.match(d.headers.get('content-disposition'), /^attachment/);
    assert.match(d.headers.get('content-security-policy'), /sandbox/);
  }
  const evil = await ayse.upload(`/api/tasks/${tasks.a.id}/attachments?name=${encodeURIComponent('../../etc/passwd')}`, Buffer.from('x'), 'text/plain');
  assert.ok(!/[\\/]/.test(evil.json.name));
  assert.ok(fs.readdirSync(uploadDir).every((n) => /^[0-9a-f]{32}$/.test(n))); // diskte rastgele adlar
});

test('FR-07: dosya başına en fazla 10 MB', async () => {
  const ok = await ayse.upload(`/api/tasks/${tasks.b.id}/attachments?name=tam10mb.bin`, Buffer.alloc(MAX_UPLOAD), 'application/octet-stream');
  assert.equal(ok.status, 200);
  assert.equal(ok.json.size, MAX_UPLOAD);
  const tooBig = await ayse.upload(`/api/tasks/${tasks.b.id}/attachments?name=buyuk.bin`, Buffer.alloc(MAX_UPLOAD + 1), 'application/octet-stream');
  assert.equal(tooBig.status, 413);
  assert.match(tooBig.json.error, /10 MB/);
  assert.equal((await ayse.get(`/api/tasks/${tasks.b.id}`)).json.attachments.length, 1);
  assert.equal((await ayse.upload(`/api/tasks/${tasks.b.id}/attachments?name=bos`, Buffer.alloc(0), 'text/plain')).status, 400);
  // reddedilen yüklemeler diskte artık bırakmaz: png, log, svg, html, "../../etc/passwd" (A görevi) + tam10mb (B görevi)
  assert.equal(fs.readdirSync(uploadDir).length, 6);
});

test('FR-07: yetkiler — izleyici yükleyemez/silemez, üye olmayan göremez, silme dosyayı diskten kaldırır', async () => {
  const f = (await ayse.get(`/api/tasks/${tasks.a.id}`)).json.attachments[0];
  assert.equal((await veli.upload(`/api/tasks/${tasks.a.id}/attachments?name=x.png`, pngBytes, 'image/png')).status, 403);
  assert.equal((await veli.del(`/api/attachments/${f.id}`)).status, 403);
  assert.equal((await zeynep.del(`/api/attachments/${f.id}`)).status, 403); // üye ama ekleyen değil, yönetici değil
  const outsider = client();
  await outsider.post('/api/register', { name: 'Dış Kişi', email: 'dis@x.com', password: 'sifre1234' });
  assert.equal((await outsider.download(`/api/attachments/${f.id}`)).status, 403);
  assert.equal((await client().download(`/api/attachments/${f.id}`)).status, 401);
  const before = fs.readdirSync(uploadDir).length;
  assert.equal((await ayse.del(`/api/attachments/${f.id}`)).status, 200); // ekleyen kişi
  assert.equal(fs.readdirSync(uploadDir).length, before - 1);
  assert.equal((await mehmet.del(`/api/attachments/${(await ayse.get(`/api/tasks/${tasks.a.id}`)).json.attachments[0].id}`)).status, 200); // proje yöneticisi
  // görev silinince dosyaları da gider (B görevinin 10 MB'lık eki)
  const beforeTaskDelete = fs.readdirSync(uploadDir).length;
  assert.equal((await ayse.del(`/api/tasks/${tasks.b.id}`)).status, 200);
  assert.equal(fs.readdirSync(uploadDir).length, beforeTaskDelete - 1, 'görev silinince eklerinin dosyaları kalmamalı');
  tasks.b = (await ayse.post(`/api/projects/${pid}/tasks`, { title: 'Görev B2' })).json;
});

// ------------------------------------------------------------------ FR-11
test('FR-11: sütun ekleme (Tamamlandı\'dan önce), yetki ve doğrulama', async () => {
  assert.equal((await ayse.post(`/api/projects/${pid}/columns`, { name: 'Kod İncelemesi' })).status, 403);
  assert.equal((await veli.post(`/api/projects/${pid}/columns`, { name: 'Kod İncelemesi' })).status, 403);
  const r = await mehmet.post(`/api/projects/${pid}/columns`, { name: 'Kod İncelemesi' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.map((c) => c.name), ['Yapılacak', 'Devam Ediyor', 'Test (QA)', 'Kod İncelemesi', 'Tamamlandı']);
  assert.deepEqual(r.json.map((c) => c.position), [0, 1, 2, 3, 4]);
  assert.equal((await mehmet.post(`/api/projects/${pid}/columns`, { name: 'kod incelemesi' })).status, 409); // büyük/küçük harf ve Türkçe karakter duyarsız
  assert.equal((await mehmet.post(`/api/projects/${pid}/columns`, { name: '   ' })).status, 400);
  assert.equal((await mehmet.post(`/api/projects/${pid}/columns`, { name: 'x'.repeat(31) })).status, 400);
  assert.equal((await mehmet.post(`/api/projects/${pid}/columns`, { name: 'Z', kind: 'olmayan' })).status, 400);
  assert.ok((await ayse.get(`/api/projects/${pid}`)).json.columns.length === 5); // diğer kullanıcılar da görür
});

test('FR-11: yeniden adlandırma, sıralama ve tür değiştirme', async () => {
  cols = (await mehmet.get(`/api/projects/${pid}`)).json.columns;
  const review = cols.find((c) => c.name === 'Kod İncelemesi');
  assert.equal((await ayse.patch(`/api/columns/${review.id}`, { name: 'X' })).status, 403);
  const rn = await mehmet.patch(`/api/columns/${review.id}`, { name: 'İnceleme' });
  assert.equal(rn.json.find((c) => c.id === review.id).name, 'İnceleme');
  assert.equal((await mehmet.patch(`/api/columns/${review.id}`, { name: 'Yapılacak' })).status, 409);
  // sıralama
  const order = cols.map((c) => c.id);
  const swapped = [order[0], order[3], order[1], order[2], order[4]];
  const ro = await mehmet.post(`/api/projects/${pid}/columns/reorder`, { order: swapped });
  assert.deepEqual(ro.json.map((c) => c.id), swapped);
  assert.equal((await mehmet.post(`/api/projects/${pid}/columns/reorder`, { order: [order[0]] })).status, 400);
  assert.equal((await mehmet.post(`/api/projects/${pid}/columns/reorder`, { order: [...order.slice(1), 999] })).status, 400);
  assert.equal((await ayse.post(`/api/projects/${pid}/columns/reorder`, { order })).status, 403);
  // aktivitede iz bırakır
  const act = (await mehmet.get(`/api/projects/${pid}/activity`)).json.map((a) => a.text);
  assert.ok(act.some((t) => t === 'Sütun adı: Kod İncelemesi → İnceleme'));
  assert.ok(act.some((t) => t.startsWith('Sütun sırasını değiştirdi:')));
  // tür: son "Tamamlanan" sütunun türü değiştirilemez
  const done = cols.find((c) => c.kind === 'done');
  assert.equal((await mehmet.patch(`/api/columns/${done.id}`, { kind: 'custom' })).status, 400);
  assert.equal((await mehmet.patch(`/api/columns/${review.id}`, { kind: 'bozuk' })).status, 400);
});

test('FR-11: içinde görev olan sütun silinirken hedef sütun sorulur; en az iki sütun kalır', async () => {
  cols = (await mehmet.get(`/api/projects/${pid}`)).json.columns;
  const review = cols.find((c) => c.name === 'İnceleme');
  const todo = cols.find((c) => c.kind === 'todo');
  await ayse.post(`/api/tasks/${tasks.b.id}/move`, { columnId: review.id });
  const ask = await mehmet.del(`/api/columns/${review.id}`);
  assert.equal(ask.status, 409);
  assert.equal(ask.json.code, 'needs_target');
  assert.equal(ask.json.count, 1);
  assert.equal((await mehmet.del(`/api/columns/${review.id}?moveTo=${review.id}`)).status, 400); // kendisine taşınamaz
  assert.equal((await mehmet.del(`/api/columns/${review.id}?moveTo=424242`)).status, 400);
  assert.equal((await ayse.del(`/api/columns/${review.id}?moveTo=${todo.id}`)).status, 403);
  const ok = await mehmet.del(`/api/columns/${review.id}?moveTo=${todo.id}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.length, 4);
  assert.deepEqual(ok.json.map((c) => c.position), [0, 1, 2, 3]);
  const moved = (await ayse.get(`/api/tasks/${tasks.b.id}`)).json;
  assert.equal(moved.task.column.id, todo.id);
  assert.ok(moved.activity.some((a) => a.text === 'Durum: İnceleme → Yapılacak')); // durum değişikliği kaydedilir
  // boş sütun hedefsiz silinir; ama en az iki sütun kalmalı
  const extra = (await mehmet.post(`/api/projects/${pid}/columns`, { name: 'Geçici' })).json.find((c) => c.name === 'Geçici');
  assert.equal((await mehmet.del(`/api/columns/${extra.id}`)).status, 200);
  const now = (await mehmet.get(`/api/projects/${pid}`)).json.columns;
  const qa = now.find((c) => c.kind === 'qa');
  const prog = now.find((c) => c.kind === 'progress');
  assert.equal((await mehmet.del(`/api/columns/${qa.id}?moveTo=${todo.id}`)).status, 200);
  assert.equal((await mehmet.del(`/api/columns/${prog.id}?moveTo=${todo.id}`)).status, 200);
  const two = (await mehmet.get(`/api/projects/${pid}`)).json.columns;
  assert.equal(two.length, 2);
  const last = (await mehmet.del(`/api/columns/${two[0].id}?moveTo=${two[1].id}`));
  assert.equal(last.status, 400);
  assert.match(last.json.error, /en az iki sütun/);
  // sütunları geri kur (sonraki testler için)
  await mehmet.post(`/api/projects/${pid}/columns`, { name: 'Devam Ediyor', kind: 'progress' });
  await mehmet.post(`/api/projects/${pid}/columns`, { name: 'Test (QA)', kind: 'custom' });
  cols = (await mehmet.get(`/api/projects/${pid}`)).json.columns;
  assert.deepEqual(cols.map((c) => c.name), ['Yapılacak', 'Devam Ediyor', 'Test (QA)', 'Tamamlandı']);
});

test('FR-11: sütun türü değişince görev zaman damgaları ve ilerleme ona uyar; son Tamamlanan sütun silinemez', async () => {
  const qa = cols.find((c) => c.name === 'Test (QA)');
  const t = (await ayse.post(`/api/projects/${pid}/tasks`, { title: 'Tür testi', columnId: qa.id })).json;
  assert.equal(t.doneAt, null);
  await mehmet.patch(`/api/columns/${qa.id}`, { kind: 'done' }); // Test (QA) artık "Tamamlanan"
  assert.ok((await mehmet.get(`/api/tasks/${t.id}`)).json.task.doneAt);
  const d1 = (await mehmet.get(`/api/projects/${pid}/dashboard`)).json;
  assert.ok(d1.progress.done >= 1);
  const doneCols = (await mehmet.get(`/api/projects/${pid}`)).json.columns.filter((c) => c.kind === 'done');
  assert.equal(doneCols.length, 2);
  await mehmet.patch(`/api/columns/${qa.id}`, { kind: 'custom' });
  assert.equal((await mehmet.get(`/api/tasks/${t.id}`)).json.task.doneAt, null);
  const only = (await mehmet.get(`/api/projects/${pid}`)).json.columns.find((c) => c.kind === 'done');
  assert.equal((await mehmet.del(`/api/columns/${only.id}?moveTo=${qa.id}`)).status, 400); // tek Tamamlanan sütunu
  await ayse.del(`/api/tasks/${t.id}`);
});

// ------------------------------------------------------------------ FR-08
test('FR-08: hazır Hata Raporu şablonu, zorunlu alanlar ve oluşturulan görev', async () => {
  const list = (await veli.get(`/api/projects/${pid}/templates`)).json;
  const bug = list.find((t) => t.name === 'bug');
  assert.ok(bug.builtin);
  assert.deepEqual(bug.fields.map((f) => f.key), ['browser', 'os', 'version', 'steps', 'expected', 'actual']);
  assert.deepEqual(bug.fields.filter((f) => f.required).map((f) => f.key), ['steps', 'actual']);
  const url = `/api/projects/${pid}/tasks/from-template`;
  const miss = await ayse.post(url, { template: 'bug', title: 'Giriş çöküyor', values: { actual: 'Beyaz ekran' } });
  assert.equal(miss.status, 400);
  assert.equal(miss.json.field, 'steps');
  assert.match(miss.json.error, /Yeniden üretme adımları/);
  assert.equal((await ayse.post(url, { template: 'bug', title: 'Giriş çöküyor', values: { steps: '1. Aç' } })).json.field, 'actual');
  assert.equal((await ayse.post(url, { template: 'bug', title: 'x', values: { steps: '   ', actual: 'y' } })).status, 400); // boşluk sayılmaz
  assert.equal((await veli.post(url, { template: 'bug', title: 'x', values: { steps: 'a', actual: 'b' } })).status, 403);
  const r = await ayse.post(url, {
    template: 'bug', title: 'Giriş çöküyor', assignee: 'mehmet', dueDate: '2026-12-01',
    values: { browser: 'Chrome 141', os: 'Windows 11', steps: '1. Giriş sayfasını aç\n2. Gönder', expected: 'Panele yönlenir', actual: 'Beyaz ekran' },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.tags.map((g) => g.name), ['bug']);
  assert.equal(r.json.priority, 'yuksek');
  assert.equal(r.json.assignee.handle, 'mehmet');
  assert.equal(r.json.dueDate, '2026-12-01');
  for (const s of ['## Ortam', '- Tarayıcı: Chrome 141', '- İşletim sistemi: Windows 11', '## Yeniden üretme adımları', '1. Giriş sayfasını aç', '## Beklenen sonuç', '## Gerçekleşen sonuç', 'Beyaz ekran']) {
    assert.ok(r.json.description.includes(s), `açıklamada "${s}" olmalı`);
  }
  assert.ok(!r.json.description.includes('- Sürüm:')); // boş ortam alanı yazılmaz
  // ekran görüntüsü ve log bu görevin ekleri olarak yüklenebilir
  assert.equal((await ayse.upload(`/api/tasks/${r.json.id}/attachments?name=hata.log`, Buffer.from('log'), 'text/plain')).status, 200);
  tasks.bug = r.json;
});

test('FR-08: var olan görevi şablon olarak kaydet, komut satırından çağır', async () => {
  const src = (await ayse.post(`/api/projects/${pid}/tasks`, { title: 'Haftalık sprint sunumu', priority: 'orta', estimateMin: 120, tags: ['toplanti'], description: 'Slaytları hazırla' })).json;
  assert.equal((await veli.post(`/api/projects/${pid}/templates`, { name: 'sunum', fromTaskId: src.id })).status, 403); // izleyici oluşturamaz
  assert.equal((await ayse.post(`/api/projects/${pid}/templates`, { name: 'bug', fromTaskId: src.id })).status, 409); // hazır ad ayrılmış
  assert.equal((await ayse.post(`/api/projects/${pid}/templates`, { name: 'iki kelime', fromTaskId: src.id })).status, 400);
  assert.equal((await ayse.post(`/api/projects/${pid}/templates`, { name: '123', fromTaskId: src.id })).status, 400);
  assert.equal((await ayse.post(`/api/projects/${pid}/templates`, { name: 'sunum', fromTaskId: 999999 })).status, 404);
  const t = await ayse.post(`/api/projects/${pid}/templates`, { name: 'Sunum', fromTaskId: src.id });
  assert.equal(t.status, 200);
  assert.equal(t.json.title, 'Haftalık sprint sunumu');
  assert.equal(t.json.estimateMin, 120);
  assert.deepEqual(t.json.tags, ['toplanti']);
  assert.equal((await ayse.post(`/api/projects/${pid}/templates`, { name: 'SUNUM', fromTaskId: src.id })).status, 409);
  tasks.tpl = t.json;
  // /sablon:sunum → görev oluşmadan şablon formu için ön doldurma döner
  const before = (await ayse.get(`/api/projects/${pid}/tasks`)).json.length;
  const q = await ayse.post(`/api/projects/${pid}/quick`, { text: 'Haftalık sprint sunumu @mehmet ^cuma /sablon:sunum' });
  assert.equal(q.status, 200);
  assert.equal(q.json.created, false);
  assert.equal(q.json.needsTemplate, true);
  assert.equal(q.json.template.name, 'Sunum');
  assert.equal(q.json.prefill.assignee, 'mehmet');
  assert.match(q.json.prefill.dueDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal((await ayse.get(`/api/projects/${pid}/tasks`)).json.length, before);
  // başlıksız /sablon:bug geçerlidir; bilinmeyen şablon konumla reddedilir
  assert.equal((await ayse.post(`/api/projects/${pid}/quick`, { text: '/sablon:bug' })).json.template.kind, 'bug');
  const unk = await ayse.post(`/api/projects/${pid}/quick`, { text: 'Bir iş /sablon:yok' });
  assert.equal(unk.status, 422);
  assert.equal(unk.json.errors[0].pos, 7);
  assert.match(unk.json.error, /mevcut şablonlar: bug, Sunum/);
  assert.equal((await veli.post(`/api/projects/${pid}/quick`, { text: 'x /sablon:bug' })).status, 403);
  // şablondan görev: şablon değerleri varsayılan, komuttaki alanlar baskın
  const c = await ayse.post(`/api/projects/${pid}/tasks/from-template`, { template: 'sunum', assignee: 'mehmet', priority: 'acil', tags: ['haftalik'] });
  assert.equal(c.json.title, 'Haftalık sprint sunumu');
  assert.equal(c.json.priority, 'acil');
  assert.equal(c.json.estimateMin, 120);
  assert.equal(c.json.description, 'Slaytları hazırla');
  assert.deepEqual(c.json.tags.map((g) => g.name).sort(), ['haftalik', 'toplanti']);
  assert.equal((await ayse.post(`/api/projects/${pid}/tasks/from-template`, { template: 'yok-boyle' })).status, 404);
});

test('FR-08: şablon silme yetkisi', async () => {
  assert.equal((await zeynep.del(`/api/templates/${tasks.tpl.id}`)).status, 403);
  assert.equal((await veli.del(`/api/templates/${tasks.tpl.id}`)).status, 403);
  assert.equal((await ayse.del('/api/templates/bug')).status, 400); // hazır şablon silinemez
  const left = await mehmet.del(`/api/templates/${tasks.tpl.id}`); // proje yöneticisi
  assert.equal(left.status, 200);
  assert.deepEqual(left.json.map((t) => t.name), ['bug']);
});

// ------------------------------------------------------------------ FR-18
const backdate = (entryId, ms) => app.db.prepare('UPDATE time_entries SET started_at=started_at-? WHERE id=?').run(ms, entryId);

test('FR-18: sayaç başlat/durdur, harcanan süre karta yansır', async () => {
  assert.equal((await veli.post(`/api/tasks/${tasks.a.id}/timer/start`)).status, 403);
  assert.equal((await ayse.get('/api/timer')).json.timer, null);
  const s = await ayse.post(`/api/tasks/${tasks.a.id}/timer/start`);
  assert.equal(s.status, 200);
  assert.equal(s.json.timer.key, 'WEB-1');
  assert.equal((await ayse.get('/api/timer')).json.timer.taskId, tasks.a.id);
  assert.equal((await ayse.post(`/api/tasks/${tasks.a.id}/timer/start`)).status, 200); // aynı görevde tekrar başlatmak zararsız
  assert.equal(app.db.prepare("SELECT COUNT(*) c FROM time_entries WHERE ended_at IS NULL AND user_id=2").get().c, 1);
  const running = (await ayse.get(`/api/tasks/${tasks.a.id}`)).json;
  assert.equal(running.task.timersRunning, 1);
  assert.equal(running.timeEntries[0].running, true);
  // 1 saat geriye çek ve durdur
  backdate(running.timeEntries[0].id, 3600 * 1000);
  assert.equal((await mehmet.post(`/api/tasks/${tasks.a.id}/timer/stop`)).status, 409); // başkasının sayacını durduramaz (kendi sayacı yok)
  assert.equal((await ayse.post(`/api/tasks/${tasks.a.id}/timer/stop`)).status, 200);
  const after = (await ayse.get(`/api/tasks/${tasks.a.id}`)).json;
  assert.ok(after.task.spentSec >= 3600 && after.task.spentSec < 3610, `spentSec=${after.task.spentSec}`);
  assert.equal(after.task.timersRunning, 0);
  assert.ok(after.activity.some((a) => /^Sayaçla 1 sa harcadı/.test(a.text)));
  assert.equal((await ayse.get('/api/timer')).json.timer, null);
});

test('FR-18: bir kullanıcının aynı anda yalnızca bir sayacı çalışır (geçiş onayıyla)', async () => {
  await ayse.post(`/api/tasks/${tasks.a.id}/timer/start`);
  const second = await ayse.post(`/api/tasks/${tasks.c.id}/timer/start`);
  assert.equal(second.status, 409);
  assert.equal(second.json.code, 'timer_running');
  assert.equal(second.json.running.key, 'WEB-1');
  // başka kullanıcı aynı görevde kendi sayacını çalıştırabilir
  assert.equal((await mehmet.post(`/api/tasks/${tasks.a.id}/timer/start`)).status, 200);
  assert.equal((await mehmet.get(`/api/tasks/${tasks.a.id}`)).json.task.timersRunning, 2);
  await mehmet.post(`/api/tasks/${tasks.a.id}/timer/stop`);
  // geçiş: eskisi durur, yenisi başlar
  const entry = (await ayse.get(`/api/tasks/${tasks.a.id}`)).json.timeEntries.find((e) => e.running);
  backdate(entry.id, 1800 * 1000);
  const sw = await ayse.post(`/api/tasks/${tasks.c.id}/timer/start`, { switch: true });
  assert.equal(sw.status, 200);
  assert.equal(sw.json.timer.key, 'WEB-3');
  assert.equal(app.db.prepare("SELECT COUNT(*) c FROM time_entries WHERE ended_at IS NULL AND kind='timer' AND user_id=2").get().c, 1);
  assert.ok((await ayse.get(`/api/tasks/${tasks.a.id}`)).json.task.spentSec >= 3600 + 1800);
  // veritabanı düzeyinde de ikinci çalışan sayaç eklenemez
  assert.throws(() => app.db.prepare("INSERT INTO time_entries(task_id,user_id,kind,started_at,seconds,created_at) VALUES(?,2,'timer',1,0,1)").run(tasks.b.id));
  await ayse.post(`/api/tasks/${tasks.c.id}/timer/stop`);
});

test('FR-18: elle kayıt, doğrulama, silme yetkisi ve aşım göstergesi için veriler', async () => {
  const url = `/api/tasks/${tasks.a.id}/time`;
  for (const bad of [0, -5, 1441, 1.5, '30', null]) assert.equal((await ayse.post(url, { minutes: bad })).status, 400, `minutes=${bad}`);
  assert.equal((await ayse.post(url, { minutes: 30, date: '2999-01-01' })).status, 400);
  assert.equal((await ayse.post(url, { minutes: 30, date: 'dün' })).status, 400);
  assert.equal((await veli.post(url, { minutes: 30 })).status, 403);
  const base0 = (await ayse.get(`/api/tasks/${tasks.a.id}`)).json.task.spentSec;
  const r = await ayse.post(url, { minutes: 45, note: 'Hata ayıklama', date: '2026-10-01' });
  assert.equal(r.status, 200);
  const e = r.json.timeEntries.find((x) => x.kind === 'manual');
  assert.equal(e.seconds, 2700);
  assert.equal(e.note, 'Hata ayıklama');
  const t = (await ayse.get(`/api/tasks/${tasks.a.id}`)).json;
  assert.equal(t.task.spentSec, base0 + 2700);
  assert.ok(t.task.spentSec > t.task.estimateMin * 60, 'harcanan süre tahmini aştı (kartta uyarı için)'); // 60 dk tahmin
  assert.ok(t.activity.some((a) => /45 dk harcanan süre ekledi \(Hata ayıklama\)/.test(a.text)));
  assert.equal((await zeynep.del(`/api/time/${e.id}`)).status, 403); // üye ama ekleyen/yönetici değil
  assert.equal((await ayse.del(`/api/time/${e.id}`)).status, 200);
  assert.equal((await ayse.get(`/api/tasks/${tasks.a.id}`)).json.task.spentSec, base0);
  // yönetici başkasının kaydını silebilir
  const e2 = (await ayse.post(url, { minutes: 10 })).json.timeEntries[0];
  assert.equal((await mehmet.del(`/api/time/${e2.id}`)).status, 200);
});

test('FR-18: panodaki iş yükü harcanan süreyi de gösterir', async () => {
  const d = (await mehmet.get(`/api/projects/${pid}/dashboard`)).json;
  const a = d.workload.find((w) => w.user?.handle === 'ayse');
  assert.equal(a.estimateMin, 60);
  assert.ok(a.spentMin >= 90, `spentMin=${a.spentMin}`);
});

// ------------------------------------------------------------------ FR-17
test('FR-17: varsayılan düzen, projeler arası "bana atanan" ve "yaklaşan" panelleri', async () => {
  const day = (n) => {
    const d = new Date();
    d.setDate(d.getDate() + n);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  await mehmet.post(`/api/projects/${pid2}/tasks`, { title: 'Mobil: yaklaşan', assignee: 'ayse', dueDate: day(2), priority: 'acil' });
  await mehmet.post(`/api/projects/${pid2}/tasks`, { title: 'Mobil: gecikmiş', assignee: 'ayse', dueDate: day(-3) });
  await mehmet.post(`/api/projects/${pid2}/tasks`, { title: 'Mobil: uzak', assignee: 'ayse', dueDate: day(30) });
  await mehmet.post(`/api/projects/${pid2}/tasks`, { title: 'Mobil: başkasının', assignee: 'mehmet', dueDate: day(1) });
  const home = (await ayse.get('/api/home')).json;
  assert.equal(home.customized, false);
  assert.deepEqual(home.panels.map((p) => p.type), ['my_tasks', 'due_soon', 'notifications']);
  const mine = home.panels[0].data;
  assert.ok(mine.items.some((t) => t.title === 'Mobil: uzak') && mine.items.some((t) => t.key === 'WEB-1')); // iki proje birden
  assert.ok(!mine.items.some((t) => t.title === 'Mobil: başkasının'));
  const soon = home.panels[1].data.items.map((t) => t.title);
  assert.ok(soon.includes('Mobil: yaklaşan') && soon.includes('Mobil: gecikmiş'));
  assert.ok(!soon.includes('Mobil: uzak'));
  assert.equal(home.panels[1].data.items[0].title, 'Mobil: gecikmiş'); // en erken tarih önce
  assert.equal(home.panels[1].data.items[0].overdue, true);
  assert.ok(Array.isArray(home.panels[2].data.items));
  // tamamlanan görev "bana atanan" listesinden düşer
  const doneCol = cols.find((c) => c.kind === 'done');
  await ayse.post(`/api/tasks/${tasks.a.id}/move`, { columnId: doneCol.id });
  assert.ok(!(await ayse.get('/api/home')).json.panels[0].data.items.some((t) => t.key === 'WEB-1'));
});

test('FR-17: panel ekle/kaldır/sırala, düzen kaydedilir; kayıtlı sorgu panel olur', async () => {
  const sq = await ayse.post(`/api/projects/${pid2}/queries`, { name: 'Acil işler', query: 'oncelik = acil' });
  const qid = sq.json[0].id;
  const avail = (await ayse.get('/api/home/queries')).json;
  assert.equal(avail.length, 1);
  assert.equal(avail[0].projectCode, 'MOB');
  const saved = await ayse.put('/api/home/layout', { panels: [{ type: 'saved_query', config: { queryId: qid } }, { id: 'notifications', type: 'notifications' }, { id: 'my_tasks', type: 'my_tasks' }] });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.panels.map((p) => p.type), ['saved_query', 'notifications', 'my_tasks']);
  assert.equal(saved.json.customized, true);
  const sqPanel = saved.json.panels[0].data;
  assert.equal(sqPanel.name, 'Acil işler');
  assert.equal(sqPanel.total, 1);
  assert.equal(sqPanel.items[0].title, 'Mobil: yaklaşan');
  // düzen kalıcıdır; başka kullanıcının düzenini etkilemez
  assert.deepEqual((await ayse.get('/api/home')).json.panels.map((p) => p.type), ['saved_query', 'notifications', 'my_tasks']);
  assert.equal((await mehmet.get('/api/home')).json.customized, false);
  // kaldırma
  const fewer = (await ayse.put('/api/home/layout', { panels: [{ id: 'my_tasks', type: 'my_tasks' }] })).json;
  assert.equal(fewer.panels.length, 1);
  assert.deepEqual((await ayse.put('/api/home/layout', { panels: [] })).json.panels, []); // hepsini kaldırmak serbest
  // doğrulama
  assert.equal((await ayse.put('/api/home/layout', { panels: [{ type: 'olmayan' }] })).status, 400);
  assert.equal((await ayse.put('/api/home/layout', { panels: Array(13).fill({ type: 'my_tasks' }) })).status, 400);
  assert.equal((await mehmet.put('/api/home/layout', { panels: [{ type: 'saved_query', config: { queryId: qid } }] })).status, 400); // başkasının sorgusu
  assert.equal((await ayse.put('/api/home/layout', { panels: [{ type: 'saved_query', config: {} }] })).status, 400);
  assert.equal((await client().get('/api/home')).status, 401);
  // aynı kimliklerle iki panel gelirse benzersizleştirilir
  const dup = (await ayse.put('/api/home/layout', { panels: [{ id: 'x1', type: 'my_tasks' }, { id: 'x1', type: 'due_soon' }] })).json;
  assert.notEqual(dup.panels[0].id, dup.panels[1].id);
  // silinen sorgu panelde hata olarak görünür, panel kaldırılabilir
  await ayse.put('/api/home/layout', { panels: [{ type: 'saved_query', config: { queryId: qid } }] });
  await ayse.del(`/api/queries/${qid}`);
  assert.equal((await ayse.get('/api/home')).json.panels[0].data.error, 'Kayıtlı sorgu silinmiş');
  assert.equal((await ayse.put('/api/home/layout', { panels: [] })).status, 200);
});

// ------------------------------------------------------------------ FR-19
test('FR-19: rapor uç noktası — yetki, doğrulama ve gerçek olaylardan burndown', async () => {
  assert.equal((await ayse.get(`/api/projects/${pid}/reports`)).status, 403); // takım üyesi göremez
  assert.equal((await veli.get(`/api/projects/${pid}/reports`)).status, 200); // izleyici görür
  const bad = async (qs) => (await mehmet.get(`/api/projects/${pid}/reports?${qs}`)).status;
  assert.equal(await bad('from=2026-13-40'), 400);
  assert.equal(await bad('from=2026-10-10&to=2026-10-01'), 400);
  assert.equal(await bad('from=2020-01-01&to=2026-10-01'), 400); // 366 günden uzun
  assert.equal(await bad('from=2999-01-01'), 400);
  const r = (await mehmet.get(`/api/projects/${pid}/reports`)).json;
  assert.equal(r.burndown.length, 30); // varsayılan: son 30 gün
  const todayRow = r.burndown.at(-1);
  const d = (await mehmet.get(`/api/projects/${pid}/dashboard`)).json;
  assert.equal(todayRow.remaining, d.progress.open); // bugünün kalan sayısı = panodaki açık görev sayısı
  assert.equal(todayRow.total, d.progress.total);
  assert.equal(r.burndown[0].remaining, 0); // proje 30 gün önce yoktu
  assert.equal(r.weekly.reduce((s, w) => s + w.count, 0) >= 1, true); // az önce tamamlanan görev(ler)
  // gelecekteki bitiş tarihi bugüne çekilir
  const clamp = (await mehmet.get(`/api/projects/${pid}/reports?to=2999-01-01&from=${r.from}`)).json;
  assert.equal(clamp.to, r.to);
});

test('FR-19: Devam Ediyor → Tamamlandı süresi hesaplanır', async () => {
  const t = (await ayse.post(`/api/projects/${pid}/tasks`, { title: 'Rapor görevi' })).json;
  const prog = cols.find((c) => c.kind === 'progress');
  const done = cols.find((c) => c.kind === 'done');
  await ayse.post(`/api/tasks/${t.id}/move`, { columnId: prog.id });
  app.db.prepare("UPDATE task_events SET at=at-7200000 WHERE task_id=? AND to_kind='progress'").run(t.id); // 2 saat önce devam etmeye başladı
  await ayse.post(`/api/tasks/${t.id}/move`, { columnId: done.id });
  const r = (await mehmet.get(`/api/projects/${pid}/reports`)).json;
  assert.ok(r.avgCompletion.samples >= 1);
  assert.ok(r.avgCompletion.avgMs > 0);
  // silinen görev burndown'dan düşer
  const before = (await mehmet.get(`/api/projects/${pid}/reports`)).json.burndown.at(-1).total;
  await ayse.del(`/api/tasks/${t.id}`);
  assert.equal((await mehmet.get(`/api/projects/${pid}/reports`)).json.burndown.at(-1).total, before - 1);
});

// ------------------------------------------------------------------ geçiş ve temizlik
test('Faz 1 → Faz 2 veritabanı geçişi: eski görevler için geçmiş geriye dönük üretilir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-mig-'));
  const file = path.join(dir, 'old.db');
  const db = openDb(file);
  const now = Date.now();
  const H = 3600 * 1000;
  db.prepare("INSERT INTO users(name,email,handle,pass_hash,is_admin,created_at) VALUES('A','a@x.com','a','x:y',1,?)").run(now);
  db.prepare("INSERT INTO projects(name,code,created_at,task_seq) VALUES('P','PRJ',?,3)").run(now);
  const kinds = ['todo', 'progress', 'qa', 'done'];
  kinds.forEach((k, i) => db.prepare('INSERT INTO board_columns(project_id,name,kind,position) VALUES(1,?,?,?)').run(k, k, i));
  const ins = db.prepare('INSERT INTO tasks(project_id,number,title,creator_id,column_id,created_at,updated_at,in_progress_at,done_at) VALUES(1,?,?,1,?,?,?,?,?)');
  ins.run(1, 'yeni', 1, now - 10 * H, now - 10 * H, null, null);
  ins.run(2, 'bitti', 4, now - 10 * H, now - H, now - 8 * H, now - H);
  ins.run(3, 'testte', 3, now - 10 * H, now - 2 * H, now - 9 * H, null);
  db.exec('DELETE FROM task_events; PRAGMA user_version = 0;'); // Faz 1 görünümü
  db.close();
  const migrated = openDb(file); // yeniden açılınca geçiş çalışır
  assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 1);
  const rows = migrated.prepare('SELECT task_id, type, to_kind FROM task_events ORDER BY id').all().map((r) => `${r.task_id}:${r.type}:${r.to_kind}`);
  assert.deepEqual(rows, ['1:created:todo', '2:created:todo', '2:moved:progress', '2:moved:done', '3:created:todo', '3:moved:progress', '3:moved:qa']);
  migrated.close();
  // ikinci açılışta tekrar doldurulmaz
  const again = openDb(file);
  assert.equal(again.prepare('SELECT COUNT(*) c FROM task_events').get().c, 7);
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('proje silinince ekleri de diskten silinir', async () => {
  const p = (await admin.post('/api/projects', { name: 'Geçici', code: 'TMP' })).json.id;
  const t = (await admin.post(`/api/projects/${p}/tasks`, { title: 'x' })).json;
  const n = fs.readdirSync(uploadDir).length;
  await admin.upload(`/api/tasks/${t.id}/attachments?name=a.bin`, Buffer.from('abc'), 'application/octet-stream');
  assert.equal(fs.readdirSync(uploadDir).length, n + 1);
  assert.equal((await admin.del(`/api/projects/${p}`)).status, 200);
  assert.equal(fs.readdirSync(uploadDir).length, n);
});
