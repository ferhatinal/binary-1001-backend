import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand, compileQuery, QueryError, parseDateValue, norm } from '../shared/parser.js';

const TODAY = '2026-10-17'; // Cumartesi

test('FR-06: rapordaki örnek komut tüm alanları doldurur', () => {
  const c = parseCommand('Login hatası @ayse #bug !yuksek ^12.10', { today: '2026-10-05' });
  assert.deepEqual(c.errors, []);
  assert.equal(c.title, 'Login hatası');
  assert.equal(c.assignee, 'ayse');
  assert.deepEqual(c.tags, ['bug']);
  assert.equal(c.priority, 'yuksek');
  assert.equal(c.dueDate, '2026-10-12');
});

test('FR-06: semboller herhangi bir sırada; çoklu etiket ve süre', () => {
  const c = parseCommand('#bug #frontend !yuksek Login sayfası @ayse mobilde çöküyor ^12.10 ~4s', { today: '2026-10-05' });
  assert.equal(c.title, 'Login sayfası mobilde çöküyor');
  assert.deepEqual(c.tags, ['bug', 'frontend']);
  assert.equal(c.estimateMin, 240);
  assert.equal(parseCommand('x ~30d').estimateMin, 30);
});

test('Komut: şablon, göreli tarih ve hatalar', () => {
  const c = parseCommand('Haftalık sprint sunumu @mehmet ^cuma /sablon:sunum', { today: TODAY });
  assert.equal(c.template, 'sunum');
  assert.equal(c.dueDate, '2026-10-23'); // bir sonraki cuma
  assert.equal(parseCommand('API dokümantasyonunu güncelle #backend !dusuk').priority, 'dusuk');
  assert.ok(parseCommand('@ayse #bug').errors.some((e) => /başlığ/i.test(e.msg)));
  assert.ok(parseCommand('x !cok').errors.length === 1);
  assert.ok(parseCommand('x ^31.02').errors.length === 1);
  assert.ok(parseCommand('x @a @b').errors.length === 1);
});

test('Tarih: yılsız geçmiş tarih komutta gelecek yıla kayar, sorguda kaymaz', () => {
  assert.equal(parseDateValue('12.10', TODAY, { roll: true }), '2027-10-12');
  assert.equal(parseDateValue('12.10', TODAY), '2026-10-12');
  assert.equal(parseDateValue('yarin', TODAY), '2026-10-18');
  assert.equal(parseDateValue('01.10.2026', TODAY), '2026-10-01');
  assert.equal(parseDateValue('30.02.2026', TODAY), null);
});

test('norm: Türkçe karakterler', () => {
  assert.equal(norm('Tamamlandı'), 'tamamlandi');
  assert.equal(norm('İŞ ÇÖZÜMÜ'), 'is cozumu');
});

// ---- Sorgu dili ----
const mk = (o) => ({
  key: 'WEB-1', title: 'Başlık', description: '', priority: null, dueDate: null, tags: [], assignee: null,
  creator: { handle: 'mehmet' }, createdDate: '2026-10-05', column: { name: 'Yapılacak', position: 0 }, ...o,
});
const tasks = [
  mk({ key: 'WEB-1', title: 'Giriş sayfası çöküyor', assignee: { handle: 'ayse' }, tags: [{ name: 'bug' }, { name: 'frontend' }], priority: 'yuksek', dueDate: '2026-10-10', column: { name: 'Devam Ediyor', position: 1 } }),
  mk({ key: 'WEB-2', title: 'API dokümanı', assignee: { handle: 'ayse' }, tags: [{ name: 'backend' }], priority: 'dusuk', dueDate: '2026-10-25', column: { name: 'Tamamlandı', position: 3 } }),
  mk({ key: 'WEB-3', title: 'Mobil giriş', tags: [{ name: 'bug' }, { name: 'mobil' }], priority: 'acil', createdDate: '2026-10-12', column: { name: 'Test (QA)', position: 2 } }),
  mk({ key: 'WEB-4', title: 'Rapor', assignee: { handle: 'mehmet' } }),
];
const ctx = { me: 'ayse', today: TODAY };
const keys = (q) => compileQuery(q, ctx).run(tasks).map((t) => t.key);

test('FR-15: kabul kriteri sorgusu', () => {
  assert.deepEqual(keys('atanan = @ayse AND etiket = #bug AND durum != Tamamlandı'), ['WEB-1']);
});
test('Kısa yol semboller sorguda AND ile birleşir', () => {
  assert.deepEqual(keys('@ayse #bug'), ['WEB-1']);
  assert.deepEqual(keys('#bug !acil'), ['WEB-3']);
});
test('Rapordaki sorgu örnekleri', () => {
  assert.deepEqual(keys('atanan = ben() AND durum != Tamamlandı ORDER BY sonTarih ASC'), ['WEB-1']);
  assert.deepEqual(keys('etiket = #bug AND oncelik IN (yuksek, acil)').sort(), ['WEB-1', 'WEB-3']);
  assert.deepEqual(keys('sonTarih < bugun() AND durum != Tamamlandı'), ['WEB-1']);
  assert.deepEqual(keys('metin ~ "giriş" AND (etiket = #frontend OR etiket = #mobil)').sort(), ['WEB-1', 'WEB-3']);
  assert.deepEqual(keys('atanan BOS AND olusturma >= 01.10.2026'), ['WEB-3']);
});
test('NOT, NOT IN, öncelik karşılaştırma, sıralama, serbest metin', () => {
  assert.deepEqual(keys('NOT etiket = #bug').sort(), ['WEB-2', 'WEB-4']);
  assert.deepEqual(keys('oncelik >= yuksek ORDER BY oncelik DESC'), ['WEB-3', 'WEB-1']);
  assert.deepEqual(keys('etiket NOT IN (bug)').sort(), ['WEB-2', 'WEB-4']);
  assert.deepEqual(keys('giriş'), ['WEB-1', 'WEB-3']);
  assert.deepEqual(keys('durum raporu'), []); // alan adı serbest metinde hata vermez
  assert.equal(keys('').length, 4);
  assert.deepEqual(keys('ORDER BY sonTarih DESC').slice(0, 2), ['WEB-2', 'WEB-1']);
});
test('Sözdizimi hatası konumu gösterir', () => {
  const err = (q) => {
    try { compileQuery(q, ctx); } catch (e) { return e; }
    return null;
  };
  let e = err('atanan = @ayse AND (etiket = #bug');
  assert.ok(e instanceof QueryError); assert.equal(e.pos, 19); assert.match(e.message, /Parantez/);
  e = err('atanan = ');
  assert.ok(e && e.pos >= 8);
  e = err('statu = x'); assert.match(e.message, /Bilinmeyen alan/); assert.equal(e.pos, 0);
  e = err('oncelik = !cok'); assert.match(e.message, /Geçersiz öncelik/); assert.equal(e.pos, 10);
  e = err('atanan > @ayse'); assert.match(e.message, /kullanılamaz/);
  e = err('durum Tamamlandı AND #bug'); assert.match(e.message, /operatör/);
  e = err('metin ~ "açık'); assert.match(e.message, /tırnak/);
  e = err('sonTarih < yarinn'); assert.match(e.message, /Geçersiz tarih/);
});
