// Ortak ayrıştırıcı (parser)
// Hızlı komut satırı (FR-06) ve sorgu dili (FR-15) aynı sembolleri kullanır:
//   @ kişi   # etiket   ! öncelik   ^ tarih   (komut satırında ayrıca ~ tahmini süre, /sablon:ad)
// Bu dosya hem sunucuda hem tarayıcıda çalışır.

export const PRIORITIES = ['dusuk', 'orta', 'yuksek', 'acil'];
export const PRIORITY_LABEL = { dusuk: 'Düşük', orta: 'Orta', yuksek: 'Yüksek', acil: 'Acil' };
export const PRIORITY_RANK = { dusuk: 1, orta: 2, yuksek: 3, acil: 4 };

// ---------- Yardımcılar ----------

const TR = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', İ: 'i', Ç: 'c', Ğ: 'g', Ö: 'o', Ş: 's', Ü: 'u' };
/** Küçük harfe çevirir, Türkçe karakterleri ve aksanları sadeleştirir (karşılaştırma için). */
export function norm(s) {
  return String(s ?? '')
    .replace(/[çğıöşüİÇĞÖŞÜ]/g, (c) => TR[c])
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

export function localISO(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}
function isoToDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}
export function addDays(iso, n) {
  const d = isoToDate(iso);
  d.setDate(d.getDate() + n);
  return localISO(d);
}
function validDate(y, m, d) {
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}
export function formatDateTR(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  return `${d}.${m}.${y}`;
}

const WEEKDAYS = { pazar: 0, pazartesi: 1, sali: 2, carsamba: 3, persembe: 4, cuma: 5, cumartesi: 6 };

/**
 * Tarih ifadesini ISO (YYYY-AA-GG) biçimine çevirir; geçersizse null döner.
 * Desteklenenler: GG.AA, GG.AA.YYYY, bugun, yarin, hafta günü adı (bir sonraki gün), +N / +Ng.
 * roll=true ise yılsız tarih geçmişte kalıyorsa gelecek yıla alınır (komut satırı için).
 */
export function parseDateValue(raw, today, { roll = false } = {}) {
  const s = norm(raw).replace(/\.$/, '');
  if (s === 'bugun') return today;
  if (s === 'yarin') return addDays(today, 1);
  if (s in WEEKDAYS) {
    const cur = isoToDate(today).getDay();
    let diff = (WEEKDAYS[s] - cur + 7) % 7;
    if (diff === 0) diff = 7;
    return addDays(today, diff);
  }
  let m = s.match(/^\+(\d{1,4})g?$/);
  if (m) return addDays(today, +m[1]);
  m = s.match(/^(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?$/);
  if (m) {
    const d = +m[1];
    const mo = +m[2];
    let y = m[3] ? +m[3] : +today.slice(0, 4);
    if (!validDate(y, mo, d)) return null;
    let iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (!m[3] && roll && iso < today) {
      y += 1;
      if (!validDate(y, mo, d)) return null;
      iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
    return iso;
  }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m && validDate(+m[1], +m[2], +m[3])) return s;
  return null;
}

export function parseEstimate(raw) {
  const m = String(raw).trim().match(/^(\d+(?:[.,]\d+)?)\s*(s|sa|d|dk)$/i);
  if (!m) return null;
  const n = parseFloat(m[1].replace(',', '.'));
  const unit = m[2].toLowerCase();
  return Math.round(unit.startsWith('s') ? n * 60 : n);
}
export function formatEstimate(min) {
  if (min == null) return '';
  if (min % 60 === 0) return `${min / 60} sa`;
  if (min < 60) return `${min} dk`;
  return `${(min / 60).toFixed(1).replace('.', ',')} sa`;
}

// ---------- Hızlı komut satırı (Bölüm 5.1) ----------

const HANDLE_RE = /^[\p{L}\p{N}_]+$/u;
const TAG_RE = /^[\p{L}\p{N}_-]+$/u;

/**
 * "Login hatası @ayse #bug !yuksek ^12.10 ~4s" gibi bir komutu ayrıştırır.
 * Sembolle başlamayan tüm kelimeler başlığı oluşturur; semboller herhangi bir sırada yazılabilir.
 */
export function parseCommand(text, { today = localISO(new Date()) } = {}) {
  const out = {
    title: '',
    assignee: null,
    tags: [],
    priority: null,
    dueDate: null,
    estimateMin: null,
    template: null,
    errors: [],
    tokens: [],
  };
  const titleWords = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(text))) {
    const tok = m[0];
    const pos = m.index;
    const len = tok.length;
    const add = (kind, value) => out.tokens.push({ kind, pos, len, value });
    const err = (msg) => out.errors.push({ msg, pos, len });

    if (norm(tok).startsWith('/sablon:')) {
      const name = norm(tok.slice(8));
      if (!name) err('/sablon: işaretinden sonra şablon adı bekleniyordu');
      else if (out.template) err('Birden fazla şablon belirtildi');
      else {
        out.template = name;
        add('template', name);
      }
      continue;
    }
    const c = tok[0];
    if (len > 1 && '@#!^~'.includes(c)) {
      const body = tok.slice(1);
      const trimmed = body.replace(/[.,;:!?]+$/u, '');
      if (c === '@') {
        const h = norm(trimmed);
        if (!HANDLE_RE.test(h)) err(`Geçersiz kullanıcı adı: ${tok}`);
        else if (out.assignee) err('Bir göreve tek kişi atanabilir');
        else {
          out.assignee = h;
          add('assignee', h);
        }
      } else if (c === '#') {
        const name = trimmed.toLocaleLowerCase('tr');
        if (!TAG_RE.test(name)) err(`Geçersiz etiket: ${tok}`);
        else {
          if (!out.tags.some((t) => norm(t) === norm(name))) out.tags.push(name);
          add('tag', name);
        }
      } else if (c === '!') {
        const p = norm(trimmed);
        if (!PRIORITIES.includes(p)) err(`Geçersiz öncelik '${tok}' — dusuk, orta, yuksek veya acil yazın`);
        else if (out.priority) err('Birden fazla öncelik belirtildi');
        else {
          out.priority = p;
          add('priority', p);
        }
      } else if (c === '^') {
        const iso = parseDateValue(body.replace(/[,;]+$/u, ''), today, { roll: true });
        if (!iso) err(`Geçersiz tarih '${tok}' — örn. ^12.10, ^yarin, ^cuma`);
        else if (out.dueDate) err('Birden fazla tarih belirtildi');
        else {
          out.dueDate = iso;
          add('due', iso);
        }
      } else if (c === '~') {
        const min = parseEstimate(body);
        if (min == null) err(`Geçersiz süre '${tok}' — örn. ~4s (saat) veya ~30d (dakika)`);
        else if (out.estimateMin != null) err('Birden fazla tahmini süre belirtildi');
        else {
          out.estimateMin = min;
          add('estimate', min);
        }
      }
      continue;
    }
    titleWords.push(tok);
    add('title', tok);
  }
  out.title = titleWords.join(' ');
  if (!out.title) out.errors.push({ msg: 'Görev başlığı gerekli', pos: 0, len: 0, code: 'no_title' });
  if (out.title.length > 200) out.errors.push({ msg: 'Başlık en fazla 200 karakter olabilir', pos: 0, len: 0 });
  return out;
}

// ---------- Sorgu dili (Bölüm 5.2) ----------

export class QueryError extends Error {
  constructor(message, pos = 0, len = 1) {
    super(message);
    this.name = 'QueryError';
    this.pos = pos;
    this.len = len;
  }
}

const CMP = ['=', '!=', '>', '<', '>=', '<='];
const FIELDS = {
  durum: { type: 'str', ops: ['=', '!=', '~'] },
  atanan: { type: 'user', ops: ['=', '!=', '~'] },
  etiket: { type: 'tag', ops: ['=', '!=', '~'] },
  oncelik: { type: 'prio', ops: CMP },
  sonTarih: { type: 'date', ops: CMP },
  olusturan: { type: 'user', ops: ['=', '!=', '~'] },
  olusturma: { type: 'date', ops: CMP },
  surum: { type: 'str', ops: ['=', '!=', '~'] },
  metin: { type: 'text', ops: ['~', '=', '!='] },
};
export const FIELD_NAMES = Object.keys(FIELDS);
const FIELD_LOOKUP = Object.fromEntries(FIELD_NAMES.map((k) => [norm(k), k]));
const KEYWORDS = new Set(['AND', 'OR', 'NOT', 'IN', 'BOS', 'ORDER', 'BY', 'ASC', 'DESC']);
const WORD_CH = /[\p{L}\p{N}_.\-+:/]/u;

function tokenize(src) {
  const toks = [];
  const n = src.length;
  let i = 0;
  const push = (t, pos, len, extra = {}) => toks.push({ t, pos, len, raw: src.slice(pos, pos + len), ...extra });
  while (i < n) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === ',') {
      push(ch, i, 1);
      i++;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let s = '';
      while (j < n && src[j] !== '"') {
        if (src[j] === '\\' && j + 1 < n) {
          s += src[j + 1];
          j += 2;
        } else s += src[j++];
      }
      if (j >= n) throw new QueryError('Kapanmamış tırnak (")', i, n - i);
      push('str', i, j + 1 - i, { v: s });
      i = j + 1;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '!=' || two === '>=' || two === '<=') {
      push('op', i, 2, { v: two });
      i += 2;
      continue;
    }
    if (ch === '=' || ch === '>' || ch === '<' || ch === '~') {
      push('op', i, 1, { v: ch });
      i++;
      continue;
    }
    if ('@#!^'.includes(ch)) {
      let j = i + 1;
      while (j < n && WORD_CH.test(src[j])) j++;
      if (j === i + 1) throw new QueryError(`'${ch}' işaretinden sonra bir değer bekleniyordu`, i, 1);
      push('sym', i, j - i, { s: ch, v: src.slice(i + 1, j) });
      i = j;
      continue;
    }
    if (WORD_CH.test(ch)) {
      let j = i;
      while (j < n && WORD_CH.test(src[j])) j++;
      const w = src.slice(i, j);
      const up = w.toUpperCase();
      if (KEYWORDS.has(up)) push('kw', i, j - i, { v: up });
      else push('word', i, j - i, { v: w });
      i = j;
      continue;
    }
    throw new QueryError(`Beklenmeyen karakter '${ch}'`, i, 1);
  }
  push('eof', n, 0);
  return toks;
}

class QueryParser {
  constructor(src, ctx) {
    this.src = src;
    this.ctx = ctx;
    this.toks = tokenize(src);
    this.i = 0;
    // Yalnızca sözcük/tırnaklı metin içeriyorsa "serbest metin araması" sayılır.
    this.plain = this.toks.every((t) => t.t === 'word' || t.t === 'str' || t.t === 'eof');
  }
  peek(k = 0) {
    return this.toks[Math.min(this.i + k, this.toks.length - 1)];
  }
  next() {
    return this.toks[this.i++];
  }
  isKw(tok, ...v) {
    return tok.t === 'kw' && v.includes(tok.v);
  }

  parse() {
    let ast = null;
    if (!this.isKw(this.peek(), 'ORDER') && this.peek().t !== 'eof') ast = this.parseOr();
    const order = [];
    if (this.isKw(this.peek(), 'ORDER')) {
      this.next();
      if (!this.isKw(this.peek(), 'BY')) throw new QueryError("ORDER'dan sonra BY bekleniyordu", this.peek().pos, Math.max(1, this.peek().len));
      this.next();
      for (;;) {
        const t = this.next();
        const f = t.t === 'word' ? FIELD_LOOKUP[norm(t.v)] : null;
        if (!f) throw new QueryError(`Sıralama için geçerli bir alan bekleniyordu (${FIELD_NAMES.join(', ')})`, t.pos, Math.max(1, t.len));
        let dir = 'ASC';
        if (this.isKw(this.peek(), 'ASC', 'DESC')) dir = this.next().v;
        order.push({ field: f, dir });
        if (this.peek().t === ',') {
          this.next();
          continue;
        }
        break;
      }
    }
    const t = this.peek();
    if (t.t !== 'eof') throw new QueryError(`Beklenmeyen '${t.raw}'`, t.pos, Math.max(1, t.len));
    return { ast, order };
  }

  parseOr() {
    let left = this.parseAnd();
    while (this.isKw(this.peek(), 'OR')) {
      this.next();
      left = { t: 'or', l: left, r: this.parseAnd() };
    }
    return left;
  }
  parseAnd() {
    let left = this.parseUnary();
    for (;;) {
      const p = this.peek();
      if (this.isKw(p, 'AND')) {
        this.next();
        left = { t: 'and', l: left, r: this.parseUnary() };
      } else if (p.t === 'word' || p.t === 'str' || p.t === 'sym' || p.t === '(' || this.isKw(p, 'NOT')) {
        left = { t: 'and', l: left, r: this.parseUnary() }; // bitişik terimler örtük AND
      } else break;
    }
    return left;
  }
  parseUnary() {
    if (this.isKw(this.peek(), 'NOT')) {
      this.next();
      return { t: 'not', e: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  parsePrimary() {
    const tok = this.peek();
    if (tok.t === '(') {
      this.next();
      const e = this.parseOr();
      if (this.peek().t !== ')') throw new QueryError('Parantez kapatılmamış: ")" eksik', tok.pos, 1);
      this.next();
      return e;
    }
    if (tok.t === 'sym') {
      this.next();
      const map = { '@': 'atanan', '#': 'etiket', '!': 'oncelik', '^': 'sonTarih' };
      return this.cond(map[tok.s], '=', [{ k: 'sym', s: tok.s, v: tok.v, pos: tok.pos, len: tok.len }], false, tok);
    }
    if (tok.t === 'str') {
      this.next();
      return { t: 'text', v: norm(tok.v) };
    }
    if (tok.t === 'word') {
      const field = FIELD_LOOKUP[norm(tok.v)];
      const nx = this.peek(1);
      const isOpLike = nx.t === 'op' || this.isKw(nx, 'IN', 'BOS', 'NOT');
      if (field && (isOpLike || !this.plain)) {
        this.next();
        return this.parseCondition(field, tok);
      }
      if (!field && isOpLike && !this.isKw(nx, 'NOT')) {
        throw new QueryError(`Bilinmeyen alan '${tok.v}'. Kullanılabilir alanlar: ${FIELD_NAMES.join(', ')}`, tok.pos, tok.len);
      }
      this.next();
      return { t: 'text', v: norm(tok.v) };
    }
    if (tok.t === 'eof') throw new QueryError('Sorgu beklenmedik şekilde bitti', Math.max(0, tok.pos - 1), 1);
    if (tok.t === ')') throw new QueryError('Fazladan ")" — eşleşen "(" yok', tok.pos, 1);
    if (tok.t === 'op') throw new QueryError(`'${tok.raw}' işlecinden önce bir alan adı bekleniyordu`, tok.pos, tok.len);
    throw new QueryError(`Burada '${tok.raw}' beklenmiyordu — bir koşul yazın (örn. atanan = @ayse)`, tok.pos, Math.max(1, tok.len));
  }

  parseCondition(field, fieldTok) {
    let t = this.peek();
    let neg = false;
    if (this.isKw(t, 'NOT')) {
      this.next();
      neg = true;
      t = this.peek();
      if (!this.isKw(t, 'IN', 'BOS')) throw new QueryError("NOT'tan sonra IN veya BOS bekleniyordu", t.pos, Math.max(1, t.len));
    }
    if (this.isKw(t, 'BOS')) {
      this.next();
      return { t: 'bos', field, neg };
    }
    if (this.isKw(t, 'IN')) {
      this.next();
      const open = this.next();
      if (open.t !== '(') throw new QueryError("IN'den sonra '(' bekleniyordu", open.pos, Math.max(1, open.len));
      const vals = [this.parseValue()];
      while (this.peek().t === ',') {
        this.next();
        vals.push(this.parseValue());
      }
      const close = this.next();
      if (close.t !== ')') throw new QueryError("Liste ')' ile kapatılmalı", close.pos, Math.max(1, close.len));
      return this.cond(field, 'IN', vals, neg, fieldTok);
    }
    if (t.t === 'op') {
      this.next();
      const v = this.parseValue();
      return this.cond(field, t.v, [v], false, t);
    }
    throw new QueryError(`'${fieldTok.v}' alanından sonra bir operatör bekleniyordu (=, !=, >, <, >=, <=, ~, IN, BOS). Alan adını metin olarak aramak için tırnak içine alın.`, t.pos, Math.max(1, t.len));
  }

  parseValue() {
    const t = this.next();
    if (t.t === 'word') {
      if (this.peek().t === '(') {
        const name = norm(t.v);
        if (name !== 'ben' && name !== 'bugun') throw new QueryError(`Bilinmeyen işlev '${t.v}()'. Kullanılabilir: ben(), bugun()`, t.pos, t.len);
        this.next();
        const c = this.next();
        if (c.t !== ')') throw new QueryError(`'${t.v}(' işlevi ')' ile kapatılmalı`, c.pos, Math.max(1, c.len));
        return { k: 'fn', name, pos: t.pos, len: c.pos + 1 - t.pos };
      }
      return { k: 'word', v: t.v, pos: t.pos, len: t.len };
    }
    if (t.t === 'str') return { k: 'str', v: t.v, pos: t.pos, len: t.len };
    if (t.t === 'sym') return { k: 'sym', s: t.s, v: t.v, pos: t.pos, len: t.len };
    throw new QueryError('Bir değer bekleniyordu', t.pos, Math.max(1, t.len));
  }

  /** Koşulu doğrular ve değerleri karşılaştırılabilir biçime çevirir. */
  cond(field, op, rawVals, neg, anchor) {
    const def = FIELDS[field];
    if (op !== 'IN' && !def.ops.includes(op)) {
      throw new QueryError(`'${op}' operatörü '${field}' alanında kullanılamaz (geçerli: ${def.ops.join(' ')} IN BOS)`, anchor.pos, Math.max(1, anchor.len));
    }
    if (op === 'IN' && def.type === 'text') throw new QueryError("'metin' alanında IN kullanılamaz", anchor.pos, anchor.len);
    const values = rawVals.map((v) => this.resolve(field, def.type, v));
    return { t: 'cmp', field, op, values, neg };
  }

  resolve(field, type, val) {
    const bad = (msg) => new QueryError(msg, val.pos, Math.max(1, val.len));
    const strip = (s, ch) => (s.startsWith(ch) ? s.slice(1) : s);
    const text = val.k === 'sym' ? val.v : val.v;
    if (val.k === 'fn') {
      if (type === 'user' && val.name === 'ben') {
        if (!this.ctx.me) throw bad('ben() için oturum açmış bir kullanıcı gerekli');
        return norm(this.ctx.me);
      }
      if (type === 'date' && val.name === 'bugun') return this.ctx.today;
      throw bad(`${val.name}() işlevi '${field}' alanıyla kullanılamaz`);
    }
    switch (type) {
      case 'user':
        if (val.k === 'sym' && val.s !== '@') throw bad(`'${val.s}${val.v}' değeri '${field}' alanıyla uyumsuz (kişi için @ kullanın)`);
        return norm(strip(text, '@'));
      case 'tag':
        if (val.k === 'sym' && val.s !== '#') throw bad(`'${val.s}${val.v}' değeri 'etiket' alanıyla uyumsuz (etiket için # kullanın)`);
        return norm(strip(text, '#'));
      case 'prio': {
        if (val.k === 'sym' && val.s !== '!') throw bad(`'${val.s}${val.v}' değeri 'oncelik' alanıyla uyumsuz (öncelik için ! kullanın)`);
        const p = norm(strip(text, '!'));
        if (!PRIORITIES.includes(p)) throw bad(`Geçersiz öncelik '${text}' (dusuk, orta, yuksek, acil)`);
        return PRIORITY_RANK[p];
      }
      case 'date': {
        if (val.k === 'sym' && val.s !== '^') throw bad(`'${val.s}${val.v}' değeri '${field}' alanıyla uyumsuz (tarih için ^ kullanın)`);
        const iso = parseDateValue(strip(text, '^'), this.ctx.today);
        if (!iso) throw bad(`Geçersiz tarih '${text}' (GG.AA, GG.AA.YYYY, bugun(), yarin, cuma …)`);
        return iso;
      }
      default:
        if (val.k === 'sym') throw bad(`'${val.s}${val.v}' değeri '${field}' alanıyla uyumsuz`);
        return norm(text);
    }
  }
}

function fieldValues(field, t) {
  switch (field) {
    case 'durum':
      return [norm(t.column.name)];
    case 'atanan':
      return t.assignee ? [norm(t.assignee.handle)] : [];
    case 'etiket':
      return t.tags.map((g) => norm(g.name));
    case 'oncelik':
      return t.priority ? [PRIORITY_RANK[t.priority]] : [];
    case 'sonTarih':
      return t.dueDate ? [t.dueDate] : [];
    case 'olusturan':
      return t.creator ? [norm(t.creator.handle)] : [];
    case 'olusturma':
      return t.createdDate ? [t.createdDate] : [];
    case 'surum':
      return t.release ? [norm(t.release)] : [];
    case 'metin':
      return [norm(`${t.key} ${t.title} ${t.description || ''}`)];
    default:
      return [];
  }
}

function evalNode(n, t) {
  switch (n.t) {
    case 'and':
      return evalNode(n.l, t) && evalNode(n.r, t);
    case 'or':
      return evalNode(n.l, t) || evalNode(n.r, t);
    case 'not':
      return !evalNode(n.e, t);
    case 'text':
      return fieldValues('metin', t)[0].includes(n.v);
    case 'bos':
      return fieldValues(n.field, t).length === 0 !== n.neg;
    case 'cmp': {
      const vals = fieldValues(n.field, t);
      const x = n.values[0];
      let r;
      if (n.op === 'IN') r = n.values.some((y) => vals.some((v) => (typeof v === 'string' && FIELDS[n.field].type === 'text' ? v.includes(y) : v === y)));
      else if (FIELDS[n.field].type === 'text') {
        const has = vals.some((v) => v.includes(x));
        r = n.op === '!=' ? !has : has;
      } else
        switch (n.op) {
          case '=':
            r = vals.some((v) => v === x);
            break;
          case '!=':
            r = !vals.some((v) => v === x);
            break;
          case '~':
            r = vals.some((v) => String(v).includes(x));
            break;
          case '>':
            r = vals.some((v) => v > x);
            break;
          case '<':
            r = vals.some((v) => v < x);
            break;
          case '>=':
            r = vals.some((v) => v >= x);
            break;
          case '<=':
            r = vals.some((v) => v <= x);
            break;
        }
      return n.neg ? !r : r;
    }
  }
  return false;
}

function sortKey(field, t) {
  switch (field) {
    case 'durum':
      return t.column.position ?? null;
    case 'atanan':
      return t.assignee ? norm(t.assignee.handle) : null;
    case 'etiket':
      return t.tags.length ? norm(t.tags[0].name) : null;
    case 'oncelik':
      return t.priority ? PRIORITY_RANK[t.priority] : null;
    case 'sonTarih':
      return t.dueDate || null;
    case 'olusturan':
      return t.creator ? norm(t.creator.handle) : null;
    case 'olusturma':
      return t.createdAt ?? null;
    case 'surum':
      return t.release ? norm(t.release) : null;
    case 'metin':
      return norm(t.title);
  }
  return null;
}

export function sortTasks(tasks, order) {
  if (!order || !order.length) return tasks;
  return [...tasks].sort((a, b) => {
    for (const { field, dir } of order) {
      const ka = sortKey(field, a);
      const kb = sortKey(field, b);
      if (ka == null && kb == null) continue;
      if (ka == null) return 1; // boş değerler her zaman sonda
      if (kb == null) return -1;
      if (ka < kb) return dir === 'DESC' ? 1 : -1;
      if (ka > kb) return dir === 'DESC' ? -1 : 1;
    }
    return 0;
  });
}

/**
 * Sorguyu derler. Sözdizimi hatasında hatanın konumunu taşıyan QueryError fırlatır.
 * ctx: { me: 'ayse', today: 'YYYY-AA-GG' }
 */
export function compileQuery(text, ctx = {}) {
  const c = { me: ctx.me || null, today: ctx.today || localISO(new Date()) };
  const { ast, order } = new QueryParser(text, c).parse();
  return {
    order,
    match: (task) => (ast ? evalNode(ast, task) : true),
    run: (tasks) => sortTasks(tasks.filter((t) => (ast ? evalNode(ast, t) : true)), order),
  };
}
