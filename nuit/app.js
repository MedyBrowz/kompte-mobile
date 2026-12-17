'use strict';
/* Kompte mobile : mêmes données que l'application PC, via Supabase.
   Les calculs (échéances, solde) reprennent exactement ceux de kompte.py. */

const SUPABASE_URL = 'https://scwyqwgoihdftvipfhwy.supabase.co';
const SUPABASE_KEY = 'sb_publishable_vF_QP0y9Vyr4_1kvf88DPw_MMtEfaJk'; // clé publique (protégée par RLS)
const POLL_MS = 15000;
const PAGE = 1000;

const TABLES = {
  savings_accounts: ['id', 'id,name,opening_cents,month_start,kind,envelope'],
  items: ['id', 'id,title,kind,category,total_cents,first_date,installments,frequency,created_at,account_id'],
  fixed_groups: ['id', 'id,title,category,kind,day_of_month,account_id'],
  fixed_versions: ['id', 'id,group_id,amount_cents,start_month,end_month,day_of_month'],
  fixed_overrides: ['group_id', 'group_id,month,amount_cents'],
  savings_transfers: ['item_id', 'item_id,account_id'],
  fixed_savings_transfers: ['group_id', 'group_id,account_id'],
  notes: ['id', 'id,item_id,group_id,due_date,body,updated_at'],
  instruments: ['id', 'id,name,kind,isin,ticker,exchange,currency,provider_code'],
  trades: ['id', 'id,account_id,instrument_id,kind,trade_date,quantity_e6,price_e6,fee_cents,fx_e6,cash_cents,envelope'],
  quotes: ['instrument_id,day', 'instrument_id,day,price_e6,source,fetched_at'],
};
const MAIN_ACCOUNT = null; // le compte principal n'a pas de ligne : ses opérations ont account_id null
const ALL_ACCOUNTS = 'tous';

const DEFAULT_COLORS = {
  Revenus: '#4ADE80', Logement: '#6478D8', Factures: '#EAB308', Alimentation: '#F97316',
  Transport: '#A855F7', 'Véhicule': '#94A3B8', Loisirs: '#22D3EE', Shopping: '#EC4899',
  Abonnements: '#818CF8', 'Santé': '#FB7185', Animaux: '#D4A373', Vacances: '#2DD4BF',
  Cadeaux: '#F472B6', 'Épargne': '#10B981', Remboursement: '#A3E635', Divers: '#9CA3AF',
};
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août',
                'septembre', 'octobre', 'novembre', 'décembre'];

const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: true, autoRefreshToken: true },
});

const state = {
  data: null,       // tables + kv (réglages partagés)
  version: null,
  tab: 'dashboard',
  account: MAIN_ACCOUNT,
  selected: todayIso().slice(0, 7),
  query: '',
  period: 'Tout',   // graphique du portefeuille
  part: 'CTO',      // onglet d'un compte courtier (CTO, PEA, cash)
  category: '',     // filtre de l'onglet Transactions
  loading: false,
  syncError: false,
  email: '',
};

const $ = (sel) => document.querySelector(sel);
const view = $('#view');

// ------------------------------------------------------------------ outils
function esc(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function pad(n) { return String(n).padStart(2, '0'); }
function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function addDays(iso, days) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
function daysInMonth(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
function monthShift(iso, offset) {
  const y = +iso.slice(0, 4), mo = +iso.slice(5, 7), d = +iso.slice(8, 10);
  const total = y * 12 + mo - 1 + offset;
  const ny = Math.floor(total / 12), nm = total - ny * 12 + 1;
  return `${String(ny).padStart(4, '0')}-${pad(nm)}-${pad(Math.min(d, daysInMonth(ny, nm)))}`;
}
function nextMonth(ym) { return monthShift(ym + '-01', 1).slice(0, 7); }
function dueInMonth(ym, day) {
  const y = +ym.slice(0, 4), m = +ym.slice(5, 7);
  return `${ym}-${pad(Math.min(day, daysInMonth(y, m)))}`;
}
/** Mois d'un compte commençant le jour `day` : jusqu'au 15, il porte le nom du mois où il
    commence, après le 15, celui du mois où il finit (= period_bounds de kompte.py). */
function periodBounds(ym, day) {
  if (day <= 1) return [`${ym}-01`, nextMonth(ym) + '-01'];
  if (day <= 15) return [dueInMonth(ym, day), dueInMonth(nextMonth(ym), day)];
  return [dueInMonth(monthShift(ym + '-01', -1).slice(0, 7), day), dueInMonth(ym, day)];
}
function periodOf(iso, day) {
  const ym = iso.slice(0, 7);
  for (const candidate of [monthShift(ym + '-01', -1).slice(0, 7), ym, nextMonth(ym)]) {
    const [start, end] = periodBounds(candidate, day);
    if (start <= iso && iso < end) return candidate;
  }
  return ym;
}
function frDate(iso) { return `${iso.slice(8, 10)} ${MONTHS[+iso.slice(5, 7) - 1]} ${iso.slice(0, 4)}`; }
function monthLabel(ym) { const m = MONTHS[+ym.slice(5, 7) - 1]; return m[0].toUpperCase() + m.slice(1) + ' ' + ym.slice(0, 4); }
function euro(c) {
  const a = Math.abs(c);
  const whole = Math.floor(a / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${c < 0 ? '-' : ''}${whole},${pad(a % 100)} €`;
}
function amountText(c) { return `${c < 0 ? '-' : ''}${Math.floor(Math.abs(c) / 100)},${pad(Math.abs(c) % 100)}`; }
function utcStamp() { return new Date().toISOString().slice(0, 19).replace('T', ' '); }

/** Identifiant unique côté téléphone (le PC utilise les mêmes). */
let lastId = 0;
function newId() {
  lastId = Math.max(lastId + 1, Date.now() * 1000 + Math.floor(Math.random() * 1000));
  return lastId;
}

function nowStamp() {
  const d = new Date();
  return `${todayIso()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Même règle que parse_amount() du PC : 1234,56 · 1 234,56 · 1.234,56 · 12 €. Renvoie des centimes. */
function parseAmount(value) {
  let text = String(value).trim();
  for (const junk of ['€', ' ', ' ', ' ', "'", '’']) text = text.split(junk).join('');
  if (!/^[+-]?[0-9.,]*[0-9][0-9.,]*$/.test(text)) throw new Error('Montant invalide.');
  let sign = '';
  if ('+-'.includes(text[0])) { sign = text[0]; text = text.slice(1); }
  const count = (c) => text.split(c).length - 1;
  let sep;
  if (text.includes(',') && text.includes('.')) {
    sep = text.lastIndexOf(',') > text.lastIndexOf('.') ? ',' : '.';
    text = text.split(sep === ',' ? '.' : ',').join('');
  } else if (count(',') > 1) { text = text.split(',').join(''); sep = null; }
  else if (count('.') > 1) { text = text.split('.').join(''); sep = null; }
  else if (/^\d{1,3}\.\d{3}$/.test(text)) { text = text.replace('.', ''); sep = null; } // « 1.500 » = mille cinq cents
  else sep = text.includes(',') ? ',' : text.includes('.') ? '.' : null;
  let whole = text, decimals = '';
  if (sep) {
    const i = text.indexOf(sep);
    whole = text.slice(0, i); decimals = text.slice(i + 1);
    if (decimals.includes(sep) || !/^\d+$/.test(decimals) || (whole && !/^\d+$/.test(whole))) throw new Error('Montant invalide.');
    if (decimals.length > 2) throw new Error('Maximum 2 chiffres après la virgule.');
  }
  whole = whole || '0';
  if (!/^\d+$/.test(whole) || whole.replace(/^0+/, '').length > 8) throw new Error('Montant invalide.');
  const cents = parseInt(whole, 10) * 100 + (decimals ? parseInt(decimals.padEnd(2, '0'), 10) : 0);
  if (cents >= 100000000 * 100) throw new Error('Montant invalide.');
  return sign === '-' ? -cents : cents;
}
function positiveCents(value) {
  let c;
  try { c = parseAmount(value); } catch (e) {
    if (e.message.includes('virgule')) throw e;
    throw new Error('Saisis un montant positif valide.');
  }
  if (c <= 0) throw new Error('Saisis un montant positif valide.');
  return c;
}

// --------------------------------------------------------------- catégories
function categories() {
  const saved = state.data && state.data.kv.categories;
  const list = [];
  if (saved && Array.isArray(saved.categories)) {
    const hasFlag = saved.categories.some((c) => c && typeof c === 'object' && 'savings' in c);
    for (const c of saved.categories) {
      const name = String(c.name || '').trim();
      if (!name || list.some((x) => x.name === name) || !/^#[0-9a-fA-F]{6}$/.test(String(c.color))) continue;
      list.push({ name, color: c.color, icon: c.icon || 'Divers', savings: hasFlag ? !!c.savings : name === 'Épargne' });
    }
  }
  if (list.length) return list;
  return Object.entries(DEFAULT_COLORS).map(([name, color]) => ({ name, color, icon: name, savings: name === 'Épargne' }));
}
function category(name) {
  return categories().find((c) => c.name === name) || { name, color: '#9CA3AF', icon: 'Divers', savings: false };
}
function iconSlug(icon) { return icon.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase(); }
function catIcon(name) {
  const c = category(name);
  return `<span class="cat" style="--c:${c.color};--i:url('icons/cat/${iconSlug(c.icon)}.png')"></span>`;
}
function isSavings(cat, kind) { return kind === 'Dépense' && category(cat).savings; }

// ------------------------------------------------------------------ comptes
function mainAccount() {
  const saved = (state.data && state.data.kv.main_account) || {};
  return { name: String(saved.name || 'Compte principal'), month_start: Math.max(1, Math.min(31, parseInt(saved.month_start, 10) || 1)) };
}
function sortedAccounts() {
  return [...state.data.savings_accounts].sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }));
}
function accountName(account) {
  if (account === MAIN_ACCOUNT) return mainAccount().name;
  const found = state.data.savings_accounts.find((a) => a.id === account);
  return found ? found.name : '';
}
function monthStart(account) {
  if (account === MAIN_ACCOUNT) return mainAccount().month_start;
  const found = state.data.savings_accounts.find((a) => a.id === account);
  return found ? found.month_start : 1;
}
function currentMonth() { return periodOf(todayIso(), monthStart(state.account)); }
function periodHint() {
  const day = monthStart(state.account);
  if (day <= 1) return '';
  const [start, end] = periodBounds(state.selected, day);
  return `du ${frDate(start)} au ${frDate(addDays(end, -1))}`;
}

// ----------------------------------------------------- calculs (= kompte.py)
function fixedEvents(start, end) {
  const D = state.data;
  const overrides = new Map(D.fixed_overrides.map((o) => [`${o.group_id}|${o.month}`, o.amount_cents]));
  const groups = new Map(D.fixed_groups.map((g) => [g.id, g]));
  const out = [];
  for (const v of D.fixed_versions) {
    const g = groups.get(v.group_id);
    if (!g) continue;
    let ym = start.slice(0, 7) > v.start_month ? start.slice(0, 7) : v.start_month;
    let last = nextMonth(end.slice(0, 7));
    if (v.end_month && v.end_month < last) last = v.end_month;
    while (ym < last) {
      const due = dueInMonth(ym, v.day_of_month);
      if (start <= due && due < end) {
        const override = overrides.has(`${g.id}|${ym}`) ? overrides.get(`${g.id}|${ym}`) : null;
        const value = override === null ? v.amount_cents : override;
        if (value > 0) {
          out.push({ row: { id: -g.id, title: g.title, category: g.category, kind: g.kind, account_id: g.account_id,
                            frequency: 'Mensuelle',
                            installments: 1, base_amount: v.amount_cents, override }, due, amount: value });
        }
      }
      ym = nextMonth(ym);
    }
  }
  return out;
}

function occurrences(start, end, account = ALL_ACCOUNTS) {
  let results = [];
  for (const row of state.data.items) {
    const base = row.first_date;
    if (!(base < end)) continue;
    if (row.frequency !== 'Unique') {
      const interval = { Mensuelle: 1, Trimestrielle: 3, Annuelle: 12 }[row.frequency];
      const months = (+start.slice(0, 4) - +base.slice(0, 4)) * 12 + (+start.slice(5, 7) - +base.slice(5, 7));
      let n = Math.max(0, Math.floor(months / interval) - 1);
      for (;;) {
        const due = monthShift(base, n * interval);
        if (due >= end) break;
        if (due >= start && due >= base) results.push({ row, due, amount: row.total_cents });
        n += 1;
      }
    } else {
      const count = row.installments;
      const q = Math.floor(row.total_cents / count), rem = row.total_cents % count;
      for (let n = 0; n < count; n++) {
        const due = monthShift(base, n);
        if (due >= end) break;
        if (start <= due) results.push({ row, due, amount: q + (n < rem ? 1 : 0) });
      }
    }
  }
  results.push(...fixedEvents(start, end));
  if (account !== ALL_ACCOUNTS) results = forAccount(results, account);
  return results.sort((a, b) => (a.due < b.due ? 1 : a.due > b.due ? -1 : b.row.id - a.row.id));
}

/** Les opérations du compte, plus les virements reçus, vus dans l'autre sens. */
function forAccount(events, account) {
  const linked = new Map(state.data.savings_transfers.map((t) => [t.item_id, t.account_id]));
  for (const t of state.data.fixed_savings_transfers) linked.set(-t.group_id, t.account_id);
  const kept = [];
  for (const e of events) {
    if ((e.row.account_id ?? null) === account) kept.push(e);
    else if (account !== MAIN_ACCOUNT && linked.get(e.row.id) === account) {
      kept.push({ ...e, row: { ...e.row, kind: e.row.kind === 'Revenu' ? 'Dépense' : 'Revenu' } });
    }
  }
  return kept;
}

/** Date qui compte pour le budget du mois : un salaire reçu le 28 ou après finance le mois suivant
    (= budget_date de kompte.py). La liste et le solde gardent la vraie date. */
function budgetDate(row, due) {
  if (row.kind === 'Revenu' && String(row.title).toLowerCase().startsWith('salaire') && +due.slice(8, 10) >= 28) return nextMonth(due.slice(0, 7)) + '-01';
  return due;
}

function summary(ym, account = state.account) {
  const [start, end] = periodBounds(ym, monthStart(account));
  const events = occurrences(start, end, account);
  const today = todayIso();
  // Un virement entre mes comptes n'est ni un revenu ni une dépense.
  const ids = transferIds();
  let income = 0, out = 0, paid = 0, transfers = 0;
  for (const e of events) if (ids.has(e.row.id)) transfers += signed(e);
  for (const e of occurrences(addDays(start, -4), end, account)) {
    if (ids.has(e.row.id)) continue;
    const counted = budgetDate(e.row, e.due);
    if (counted < start || counted >= end) continue;
    if (e.row.kind === 'Revenu') income += e.amount;
    else { out += e.amount; if (e.due <= today) paid += e.amount; }
  }
  return { income, out, paid, events, transfers };
}

const signed = (e) => (e.row.kind === 'Revenu' ? e.amount : -e.amount);

function balanceReference() {
  const b = state.data && state.data.kv.balance;
  if (!b || typeof b !== 'object' || !/^\d{4}-\d{2}-\d{2}$/.test(b.as_of || '') || !Number.isInteger(+b.balance_cents)) return null;
  return b;
}

/** Solde d'un compte ; pour un compte investissement, c'est son cash (opérations boursières comprises). */
function accountBalance(accountId, day = todayIso()) {
  const account = state.data.savings_accounts.find((a) => a.id === accountId);
  if (!account) return 0;
  const end = addDays(day, 1);
  const traded = state.data.trades.reduce((s, t) => s + (t.account_id === accountId && t.trade_date < end ? t.cash_cents : 0), 0);
  return account.opening_cents + occurrences('0000-01-01', end, accountId).reduce((sum, e) => sum + signed(e), 0) + traded;
}

/** Solde prévu à la fin du mois ym (identique à projected_month_end du PC) ; null pour un mois terminé. */
function projectedMonthEnd(ym, balance, account = state.account) {
  if (balance === null) return null;
  const tomorrow = addDays(todayIso(), 1);
  const end = periodBounds(ym, monthStart(account))[1];
  if (end <= tomorrow) return null;
  return balance + occurrences(tomorrow, end, account).reduce((sum, e) => sum + signed(e), 0);
}

function getBalance(account = state.account) {
  if (account !== MAIN_ACCOUNT) return accountBalance(account);
  const data = balanceReference();
  if (!data) return null;
  const anchor = data.as_of, today = todayIso();
  if (anchor > today) return +data.balance_cents;
  const current = new Map();
  for (const e of occurrences(anchor, addDays(today, 1), MAIN_ACCOUNT)) current.set(`${e.row.id}|${e.due}`, signed(e));
  let delta = 0;
  const baseline = data.baseline_events;
  if (baseline && typeof baseline === 'object' && !Array.isArray(baseline)) {
    for (const v of current.values()) delta += v;
    for (const [key, value] of Object.entries(baseline)) {
      const d = key.split('|').pop();
      if (anchor <= d && d <= today) delta -= parseInt(value, 10);
    }
  } else {
    for (const [key, value] of current) if (key.split('|').pop() > anchor) delta += value;
  }
  return +data.balance_cents + delta;
}

// ----------------------------------------------------- bourse (= kompte.py)
// Quantités, cours et taux : millionièmes entiers (BigInt pour les produits). Taux : unités de devise pour 1 €.
const E6 = 1000000;
const BROKER = 'PEA + CTO'; // un courtier : un seul cash, opérations rangées dans le PEA ou le compte-titres
const COMPARTMENTS = { CTO: 'Compte-titres', PEA: 'PEA' };
const TRADE_KINDS = { achat: 'Achat', vente: 'Vente', dividende: 'Dividende', frais: 'Frais', impot: 'Impôt',
  division: 'Division de titres', depart: 'Position de départ' };
const TRADE_RANK = { depart: 0, division: 1, achat: 2, vente: 3 };
const ACCOUNT_KINDS = { classique: 'Compte classique', epargne: 'Compte épargne', investissement: 'Compte investissement' };

function divRound(numerator, denominator) {
  const n = BigInt(numerator), d = BigInt(denominator), a = n < 0n ? -n : n;
  const v = Number((2n * a + d) / (2n * d));
  return n < 0n ? -v : v;
}
function valueCents(quantity, price, fx = E6) { return divRound(BigInt(quantity) * BigInt(price), 10000n * BigInt(fx)); }
function parseE6(value, label) {
  const text = String(value).replace(/[\s €']/g, '').replace(',', '.');
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(text)) throw new Error(`${label} : nombre positif, 6 chiffres après la virgule au maximum.`);
  const [whole, rest = ''] = text.split('.');
  const n = Number(whole) * E6 + Number(rest.padEnd(6, '0'));
  if (n === 0) throw new Error(`${label} : doit être supérieur à zéro.`);
  return n;
}
function e6Text(value, decimals = 0) {
  const whole = Math.floor(value / E6).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const rest = String(value % E6).padStart(6, '0').replace(/0+$/, '').padEnd(decimals, '0');
  return whole + (rest ? ',' + rest : '');
}
function accountTrades(accountId) { return state.data.trades.filter((t) => t.account_id === accountId); }
function replayTrades(rows) {
  const positions = new Map();
  let problem = null;
  const rank = (t) => TRADE_RANK[t.kind] ?? 4;
  const ordered = [...rows].sort((a, b) => (a.trade_date < b.trade_date ? -1 : a.trade_date > b.trade_date ? 1 : rank(a) - rank(b) || a.id - b.id));
  for (const t of ordered) {
    if (t.instrument_id === null) continue;
    const key = `${t.instrument_id}|${t.envelope}`;
    if (!positions.has(key)) positions.set(key, { id: t.instrument_id, envelope: t.envelope, qty: 0, cost: 0, realized: 0, dividends: 0 });
    const p = positions.get(key), qty = t.quantity_e6;
    if (t.kind === 'achat' || t.kind === 'depart') {
      p.qty += qty;
      p.cost += valueCents(qty, t.price_e6, t.fx_e6) + t.fee_cents;
    } else if (t.kind === 'vente') {
      if (qty > p.qty && !problem) problem = t;
      const removed = qty >= p.qty ? p.cost : divRound(BigInt(p.cost) * BigInt(qty), p.qty);
      p.cost -= removed;
      p.qty -= qty;
      p.realized += t.cash_cents - removed;
    } else if (t.kind === 'division') p.qty = divRound(BigInt(p.qty) * BigInt(qty), E6);
    else if (t.kind === 'dividende') p.dividends += t.cash_cents;
  }
  return { positions, problem };
}
function instrumentOf(id) { return state.data.instruments.find((i) => i.id === id); }
function currencyInstrument(currency) {
  const found = state.data.instruments.filter((i) => i.kind === 'Devise' && i.ticker === currency).sort((a, b) => a.id - b.id)[0];
  return found ? found.id : null;
}
function quoteAt(id, day) {
  let best = null;
  for (const q of state.data.quotes) if (q.instrument_id === id && q.day <= day && (!best || q.day > best.day)) best = q;
  return best;
}
function fxAt(currency, day) {
  if (currency === 'EUR') return E6;
  const owner = currencyInstrument(currency), found = owner === null ? null : quoteAt(owner, day);
  return found ? found.price_e6 : null;
}
function transferIds() {
  return new Set([...state.data.savings_transfers.map((t) => t.item_id), ...state.data.fixed_savings_transfers.map((t) => -t.group_id)]);
}
function isInvestment(accountId) {
  const a = accountId === MAIN_ACCOUNT ? null : state.data.savings_accounts.find((x) => x.id === accountId);
  return !!a && a.kind === 'investissement';
}
function portfolio(accountId, day = todayIso()) {
  const end = addDays(day, 1), trades = accountTrades(accountId).filter((t) => t.trade_date < end);
  const { positions, problem } = replayTrades(trades);
  const rows = [];
  let securities = 0, cost = 0;
  for (const p of positions.values()) {
    const id = p.id, instrument = instrumentOf(id), quote = quoteAt(id, day), fx = fxAt(instrument.currency, day);
    const known = quote !== null && fx !== null, value = known ? valueCents(p.qty, quote.price_e6, fx) : p.cost;
    if (p.qty) { securities += value; cost += p.cost; }
    rows.push({ ...p, instrument, quote, known, value });
  }
  const transfers = transferIds();
  const moved = occurrences('0000-01-01', end, accountId).filter((e) => transfers.has(e.row.id)).reduce((s, e) => s + signed(e), 0);
  const started = trades.filter((t) => t.kind === 'depart').reduce((s, t) => s + valueCents(t.quantity_e6, t.price_e6, t.fx_e6) + t.fee_cents, 0);
  const cash = accountBalance(accountId, day), total = cash + securities;
  const paidIn = state.data.savings_accounts.find((a) => a.id === accountId).opening_cents + moved + started;
  rows.sort((a, b) => (a.qty === 0) - (b.qty === 0) || b.value - a.value || a.instrument.id - b.instrument.id);
  return { cash, securities, total, cost, paidIn, gain: total - paidIn, positions: rows, problem };
}
/** [jour, valeur, capital net versé] depuis la première activité (= portfolio_series). */
function portfolioSeries(accountId) {
  const today = todayIso(), transfers = transferIds(), events = new Map();
  const add = (day, value, base) => { if (!events.has(day)) events.set(day, []); events.get(day).push([value, base]); };
  for (const e of occurrences('0000-01-01', addDays(today, 1), accountId)) add(e.due, signed(e), transfers.has(e.row.id) ? signed(e) : 0);
  const trades = accountTrades(accountId);
  for (const t of trades) add(t.trade_date, t.cash_cents, t.kind === 'depart' ? valueCents(t.quantity_e6, t.price_e6, t.fx_e6) + t.fee_cents : 0);
  if (!events.size) return [];
  const owned = new Set(trades.filter((t) => t.instrument_id !== null).map((t) => t.instrument_id));
  const sources = new Set(owned);
  for (const i of owned) if (instrumentOf(i).currency !== 'EUR') sources.add(currencyInstrument(instrumentOf(i).currency));
  const prices = new Map();
  for (const q of state.data.quotes) {
    if (!sources.has(q.instrument_id)) continue;
    if (!prices.has(q.day)) prices.set(q.day, []);
    prices.get(q.day).push([q.instrument_id, q.price_e6]);
  }
  const first = [...events.keys()].sort()[0], last = new Map(), dates = new Set(trades.map((t) => t.trade_date));
  for (const day of [...prices.keys()].filter((d) => d < first).sort()) for (const [i, v] of prices.get(day)) last.set(i, v);
  let cash = state.data.savings_accounts.find((a) => a.id === accountId).opening_cents, paidIn = cash, positions = new Map();
  const out = [];
  for (let day = first; day <= today; day = addDays(day, 1)) {
    for (const [value, base] of events.get(day) || []) { cash += value; paidIn += base; }
    for (const [i, v] of prices.get(day) || []) last.set(i, v);
    if (dates.has(day)) positions = replayTrades(trades.filter((t) => t.trade_date <= day)).positions;
    let total = cash;
    for (const p of positions.values()) {
      const i = p.id;
      if (!p.qty) continue;
      const currency = instrumentOf(i).currency, fx = currency === 'EUR' ? E6 : last.get(currencyInstrument(currency));
      total += last.has(i) && fx ? valueCents(p.qty, last.get(i), fx) : p.cost;
    }
    out.push([day, total, paidIn]);
  }
  return out;
}
function accountTotal(id) { return isInvestment(id) ? portfolio(id).total : accountBalance(id); }
/** Patrimoine : chaque euro une seule fois. */
function wealth() { return (getBalance(MAIN_ACCOUNT) || 0) + state.data.savings_accounts.reduce((s, a) => s + accountTotal(a.id), 0); }
function gainText(v) { return (v > 0 ? '+' : v < 0 ? '−' : '') + euro(Math.abs(v)); }
function gainClass(v) { return v > 0 ? 'plus' : v < 0 ? 'minus' : ''; }
function percentText(value, base) {
  if (base <= 0) return '—';
  const t = divRound(BigInt(value) * 1000n, base);
  return `${t > 0 ? '+' : t < 0 ? '−' : ''}${Math.floor(Math.abs(t) / 10)},${Math.abs(t) % 10} %`;
}

const PERIODS = [['1 j', 1], ['1 sem', 7], ['1 mois', 30], ['3 mois', 91], ['1 an', 365], ['Tout', null]];
function portfolioChart(accountId) {
  const series = portfolioSeries(accountId);
  if (series.length < 2) return '';
  const offered = PERIODS.filter(([, d]) => d === null || d <= series.length - 1); // périodes réellement couvertes
  let chosen = offered.find(([n]) => n === state.period) || offered[offered.length - 1];
  const days = chosen[1], shown = days === null ? series : series.slice(-days - 1);
  const start = shown[0], end = shown[shown.length - 1], base = days === null ? [0, 0] : start.slice(1);
  const gain = (end[1] - base[0]) - (end[2] - base[1]);
  const values = shown.flatMap((r) => r.slice(1));
  let lo = Math.min(...values), hi = Math.max(...values);
  const margin = Math.max((hi - lo) / 12, 100); lo -= margin; hi += margin;
  const W = 340, H = 150, x = (i) => (W * i / (shown.length - 1)).toFixed(1), y = (v) => (H - H * (v - lo) / (hi - lo)).toFixed(1);
  const path = (k) => shown.map((r, i) => `${x(i)},${y(r[k])}`).join(' ');
  return `<div class="month-card chart">
      <div class="periods">${offered.map(([n]) => `<button type="button" data-period="${n}" class="${n === chosen[0] ? 'on' : ''}">${n}</button>`).join('')}</div>
      <div class="mline"><span>Performance</span><b class="${gainClass(gain)}">${gainText(gain)}</b></div>
      <div class="mline"><span>Versé</span><b class="old">${gainText(end[2] - base[1])}</b></div>
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Évolution de la valeur et du capital versé" preserveAspectRatio="none">
        <polyline points="${path(2)}" class="paid"/><polyline points="${path(1)}" class="value"/></svg>
      <div class="mline"><span>${frDate(start[0])}</span><span>${frDate(end[0])}</span></div>
      <p class="hint"><i class="dot value"></i>Valeur <i class="dot paid"></i>Capital net versé</p>
    </div>`;
}

function renderPortfolio() {
  const account = state.data.savings_accounts.find((a) => a.id === state.account), p = portfolio(account.id);
  const held = p.positions.filter((r) => r.qty), quotes = held.map((r) => r.quote).filter(Boolean);
  const days = quotes.filter((q) => q.source === 'cloture').map((q) => q.day).sort();
  const status = [];
  if (days.length) status.push(`Cours de clôture ${days[0] === days[days.length - 1] ? `du ${frDate(days[0])}` : `du ${frDate(days[0])} au ${frDate(days[days.length - 1])}`}, pas en temps réel`);
  if (days.length < quotes.length) status.push('cours saisis à la main');
  const stat = (label, v) => `<div class="mline"><span>${label}</span><b>${euro(v)}</b></div>`;
  const broker = account.envelope === BROKER, tab = broker ? (['CTO', 'PEA', 'cash'].includes(state.part) ? state.part : 'CTO') : null;
  const listed = tab ? held.filter((r) => r.envelope === tab) : held;
  const sum = (list, k) => list.reduce((s, r) => s + r[k], 0);
  const rows = listed.map((r) => {
    const gain = r.value - r.cost, cur = r.instrument.currency;
    const price = r.quote ? e6Text(r.quote.price_e6, 2) + (cur === 'EUR' ? ' €' : ` ${esc(cur)}`) : 'inconnu';
    const average = r.qty > 0 ? euro(divRound(BigInt(r.cost) * BigInt(E6), r.qty)) : '—';
    return `<button type="button" class="row" data-instrument="${r.instrument.id}">
        <span class="body"><span class="title">${esc(r.instrument.name)}</span>
          <span class="sub">${e6Text(r.qty)} × ${price} · moyen ${average}</span></span>
        <span class="amount right">${euro(r.value)}<small class="${r.known ? gainClass(gain) : ''}">${r.known ? `${gainText(gain)} · ${percentText(gain, r.cost)}` : 'cours inconnu'}</small></span>
      </button>`;
  }).join('');
  const moves = tab && tab !== 'cash' ? [] : occurrences('0000-01-01', addDays(todayIso(), 1), account.id).map((e) => ({ day: e.due, label: e.row.title, amount: signed(e), id: null }));
  for (const t of accountTrades(account.id)) {
    if (tab && (tab === 'cash' ? !t.cash_cents : t.envelope !== tab)) continue;
    const i = t.instrument_id === null ? null : instrumentOf(t.instrument_id);
    let label = TRADE_KINDS[t.kind] + (i ? ` · ${i.name}` : '');
    if (['achat', 'vente', 'depart'].includes(t.kind)) label += ` · ${e6Text(t.quantity_e6)} × ${e6Text(t.price_e6, 2)}`;
    else if (t.kind === 'division') label += ` · × ${e6Text(t.quantity_e6)}`;
    moves.push({ day: t.trade_date, label, amount: t.cash_cents, id: t.id });
  }
  moves.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
  view.innerHTML = `
    ${accountBar()}
    <button type="button" class="hero" id="balance">
      <small>VALEUR TOTALE${account.envelope ? ` · ${esc(account.envelope)}` : ''}</small>
      <strong>${euro(p.total)}</strong>
      <em class="projected"><b class="${gainClass(p.gain)}">${gainText(p.gain)} · ${percentText(p.gain, p.paidIn)}</b> sur ce que tu as versé</em>
    </button>
    ${p.problem ? '<p class="error-text">⚠ Une vente dépasse la quantité détenue : corrige-la dans l’historique.</p>' : ''}
    <div class="month-card" style="margin-top:10px">${stat('Cash disponible', p.cash)}${stat('Titres', p.securities)}${stat('Investi (prix de revient)', p.cost)}${stat('Capital net versé', p.paidIn)}</div>
    <div class="actions" style="margin-top:12px">
      <button type="button" class="primary" id="add-trade">+ Opération</button>
      <button type="button" class="secondary" id="transfer">Virement</button>
    </div>
    ${status.length ? `<p class="note">${status.join(' · ')}</p>` : ''}
    ${portfolioChart(account.id)}
    ${broker ? `<div class="parts">${[...Object.entries(COMPARTMENTS), ['cash', 'Espèces']].map(([k, n]) =>
    `<button type="button" data-part="${k}" class="${k === tab ? 'on' : ''}">${n}<b>${euro(k === 'cash' ? p.cash : sum(held.filter((r) => r.envelope === k), 'value'))}</b></button>`).join('')}</div>` : ''}
    ${tab === 'cash' ? '' : `${broker && listed.length ? `<div class="month-card" style="margin-top:10px">${stat('Investi', sum(listed, 'cost'))}
      <div class="mline"><span>Performance</span><b class="${gainClass(sum(listed, 'value') - sum(listed, 'cost'))}">${gainText(sum(listed, 'value') - sum(listed, 'cost'))} · ${percentText(sum(listed, 'value') - sum(listed, 'cost'), sum(listed, 'cost'))}</b></div></div>` : ''}
    <h2>Positions</h2>
    <div class="list">${rows || '<p class="empty">Aucun titre pour le moment.</p>'}</div>`}
    <h2>Historique</h2>
    <div class="list">${moves.slice(0, 60).map((m) => `<${m.id ? `button type="button" data-trade="${m.id}"` : 'div'} class="row">
        <span class="body"><span class="title">${esc(m.label)}</span><span class="sub">${frDate(m.day)}</span></span>
        <span class="amount ${m.id ? '' : gainClass(m.amount)}">${m.amount ? gainText(m.amount) : '—'}</span></${m.id ? 'button' : 'div'}>`).join('') || '<p class="empty">Aucune opération.</p>'}</div>
    <p class="note">Suivi uniquement, aucun ordre n’est passé. La recherche de titres et les cours automatiques se font sur le PC.</p>`;
}

/** Contrôle d'une suite d'opérations avant l'envoi : une vente ne dépasse jamais la quantité détenue. */
function checkTrades(rows) {
  const { problem } = replayTrades(rows);
  if (problem) throw new Error(`La vente du ${frDate(problem.trade_date)} dépasserait la quantité détenue à cette date.`);
}

function tradeSheet(trade = null) {
  const accountId = trade ? trade.account_id : state.account;
  const broker = state.data.savings_accounts.find((a) => a.id === accountId).envelope === BROKER;
  const instruments = state.data.instruments.filter((i) => i.kind !== 'Devise').sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  const input = (id, label, value, mode = 'decimal') => `<div data-box="${id}"><label class="field" for="t-${id}">${label}</label>
      <input class="input" id="t-${id}" ${id === 'day' ? 'type="date"' : `inputmode="${mode}"`} autocomplete="off" value="${esc(value)}"></div>`;
  openSheet(`
    <h3>${trade ? 'Modifier l’opération' : 'Nouvelle opération'}</h3>
    <label class="field" for="t-kind">Type</label>
    <select class="input" id="t-kind">${Object.entries(TRADE_KINDS).map(([k, n]) => `<option value="${k}" ${trade && trade.kind === k ? 'selected' : ''}>${n}</option>`).join('')}</select>
    ${broker ? `<label class="field" for="t-part">Compartiment</label>
    <select class="input" id="t-part">${Object.entries(COMPARTMENTS).map(([k, n]) => `<option value="${k}" ${(trade ? trade.envelope : state.part) === k ? 'selected' : ''}>${n}</option>`).join('')}</select>` : ''}
    <label class="field" for="t-title">Titre</label>
    <select class="input" id="t-title"><option value="">Aucun titre</option>${instruments.map((i) =>
    `<option value="${i.id}" ${trade && trade.instrument_id === i.id ? 'selected' : ''}>${esc(i.name)}${i.exchange ? ` · ${esc(i.exchange)}` : ''}</option>`).join('')}<option value="new">+ Nouveau titre…</option></select>
    <div id="t-new" hidden>
      <label class="field" for="t-name">Nom du titre</label><input class="input" id="t-name" autocomplete="off">
      <label class="field" for="t-type">Nature</label><select class="input" id="t-type"><option>ETF</option><option>Action</option><option>Fonds</option><option>Obligation</option><option>Autre</option></select>
      <label class="field" for="t-isin">ISIN (facultatif)</label><input class="input" id="t-isin" autocomplete="off" autocapitalize="characters">
      <label class="field" for="t-currency">Devise</label><input class="input" id="t-currency" autocomplete="off" autocapitalize="characters" value="EUR" maxlength="3">
    </div>
    ${input('day', 'Date', trade ? trade.trade_date : todayIso())}
    ${input('quantity', 'Quantité', trade && trade.quantity_e6 ? e6Text(trade.quantity_e6) : '')}
    ${input('price', 'Prix unitaire', trade && trade.price_e6 ? e6Text(trade.price_e6) : '')}
    ${input('fx', 'Taux de change', trade ? e6Text(trade.fx_e6) : '')}
    ${input('fee', 'Frais (€)', trade ? amountText(trade.fee_cents) : '0')}
    ${input('amount', 'Montant (€)', trade ? amountText(Math.abs(trade.cash_cents)) : '')}
    <p class="hint" id="t-info"></p>
    <p class="error-text"></p>
    <div class="actions">
      ${trade ? '<button type="button" class="secondary danger" id="t-delete">Supprimer</button>' : ''}
      <button type="button" class="secondary" data-close>Annuler</button>
      <button type="submit" class="primary">Enregistrer</button>
    </div>`, async (form) => {
    const d = read();
    const out = d.row.cash_cents < 0 ? -d.row.cash_cents : 0;
    const cash = accountBalance(accountId) - (trade ? trade.cash_cents : 0);
    if (out > cash && !confirm(`Il n’y a que ${euro(cash)} de cash sur ce compte. Enregistrer quand même ?`)) throw new Error('Opération non enregistrée.');
    const id = trade ? trade.id : newId();
    let created = null;
    if (d.fresh) {
      const same = d.fresh.isin && state.data.instruments.find((i) => i.isin === d.fresh.isin && i.exchange === '');
      created = same ? null : { id: newId(), ticker: '', exchange: '', provider_code: '', ...d.fresh };
      d.row.instrument_id = same ? same.id : created.id;
    }
    const row = { id, account_id: accountId, ...d.row };
    checkTrades([...accountTrades(accountId).filter((t) => t.id !== id), row]);
    if (created) await check(sb.from('instruments').insert(created));
    // Une opération = une ligne : le cash et la position changent ensemble.
    if (trade) await check(sb.from('trades').update(d.row).eq('id', id));
    else await check(sb.from('trades').insert(row));
  });
  const form = $('#sheet-form'), get = (id) => form.querySelector(`#t-${id}`);
  const currency = () => {
    if (get('title').value === 'new') return get('currency').value.trim().toUpperCase() || 'EUR';
    return get('title').value ? instrumentOf(Number(get('title').value)).currency : 'EUR';
  };
  const read = () => {
    const kind = get('kind').value, pick = get('title').value, priced = ['achat', 'vente', 'depart'].includes(kind);
    if (!pick && kind !== 'frais' && kind !== 'impot') throw new Error('Choisis un titre.');
    let fresh = null;
    if (pick === 'new') {
      fresh = { name: get('name').value.trim(), kind: get('type').value, isin: get('isin').value.trim().toUpperCase(), currency: currency() };
      if (!fresh.name) throw new Error('Le nom du titre est obligatoire.');
      if (fresh.isin && !/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(fresh.isin)) throw new Error('ISIN : 12 caractères, par exemple FR0000120271.');
      if (!/^[A-Z]{3}$/.test(fresh.currency)) throw new Error('Devise : trois lettres (EUR, USD…).');
    }
    const day = get('day').value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Date invalide.');
    if (day > todayIso()) throw new Error('La date ne peut pas être dans le futur.');
    const quantity = priced || kind === 'division' ? parseE6(get('quantity').value, priced ? 'Quantité' : 'Multiplicateur') : 0;
    const price = priced ? parseE6(get('price').value, 'Prix') : 0;
    const fx = priced && currency() !== 'EUR' ? parseE6(get('fx').value, 'Taux de change') : E6;
    const fee = priced ? parseAmount(get('fee').value || '0') : 0;
    if (fee < 0) throw new Error('Les frais ne peuvent pas être négatifs.');
    const amount = ['dividende', 'frais', 'impot'].includes(kind) ? positiveCents(get('amount').value) : 0;
    const gross = valueCents(quantity, price, fx);
    const cash = { achat: -gross - fee, vente: gross - fee, dividende: amount, frais: -amount, impot: -amount }[kind] || 0;
    return { fresh, gross, row: { instrument_id: pick && pick !== 'new' ? Number(pick) : null, kind, trade_date: day, quantity_e6: quantity,
      price_e6: price, fee_cents: fee, fx_e6: fx, cash_cents: cash, envelope: broker ? get('part').value : '' } };
  };
  let rateFor = trade ? currency() : null;
  const layout = () => {
    const kind = get('kind').value, cur = currency(), priced = ['achat', 'vente', 'depart'].includes(kind);
    const shown = { day: true, quantity: priced || kind === 'division', price: priced, fee: priced, fx: priced && cur !== 'EUR',
      amount: ['dividende', 'frais', 'impot'].includes(kind) };
    for (const [key, on] of Object.entries(shown)) form.querySelector(`[data-box="${key}"]`).hidden = !on;
    get('new').hidden = get('title').value !== 'new';
    form.querySelector('label[for="t-quantity"]').textContent = kind === 'division' ? 'Multiplicateur (ex. 2 : chaque titre en devient 2)' : 'Quantité';
    form.querySelector('label[for="t-price"]').textContent = `${kind === 'depart' ? 'Prix moyen d’achat' : 'Prix unitaire'} (${cur === 'EUR' ? '€' : cur})`;
    form.querySelector('label[for="t-fx"]').textContent = `Taux : combien de ${cur} pour 1 € (mets 1 si ton prix est en €)`;
    if (shown.fx && cur !== rateFor) { const known = fxAt(cur, todayIso()); get('fx').value = known ? e6Text(known) : ''; }
    if (cur.length === 3) rateFor = cur; // proposé seulement quand la devise change, jamais par-dessus une saisie
    let text = '';
    try {
      const { row, gross } = read();
      text = kind === 'depart' ? `Titre déjà détenu : le cash ne bouge pas, ${euro(gross + row.fee_cents)} comptent comme déjà versés.`
        : kind === 'division' ? 'La quantité change, le coût total reste le même.'
          : row.cash_cents < 0 ? `${euro(-row.cash_cents)} seront retirés du cash.` : `${euro(row.cash_cents)} rejoindront le cash.`;
    } catch (e) { /* saisie en cours */ }
    get('info').textContent = text;
  };
  form.oninput = layout;
  form.onchange = layout;
  layout();
  const del = get('delete');
  if (del) {
    del.addEventListener('click', async () => {
      if (!confirm('Supprimer cette opération ?')) return;
      try {
        checkTrades(accountTrades(accountId).filter((t) => t.id !== trade.id));
        await check(sb.from('trades').delete().eq('id', trade.id));
        closeSheet();
        await refresh(true);
      } catch (e) { form.querySelector('.error-text').textContent = e.message; }
    });
  }
}

/** Cours saisi à la main (secours). */
function quoteSheet(instrument) {
  const last = quoteAt(instrument.id, todayIso());
  openSheet(`
    <h3>${esc(instrument.name)}</h3>
    <p class="hint" style="text-align:center">${[instrument.isin, instrument.ticker, instrument.exchange, instrument.currency].filter(Boolean).map(esc).join(' · ')}</p>
    <p class="note">${last ? `Dernier cours : ${e6Text(last.price_e6, 2)} (${last.source === 'manuel' ? 'saisi à la main' : 'clôture'}, ${frDate(last.day)})` : 'Aucun cours connu.'}</p>
    <label class="field" for="q-price">Cours du jour, à la main (${esc(instrument.currency)})</label>
    <input class="input big" id="q-price" inputmode="decimal" autocomplete="off">
    <p class="error-text"></p>
    <div class="actions"><button type="button" class="secondary" data-close>Annuler</button><button type="submit" class="primary">Enregistrer</button></div>`,
  async (form) => {
    const price = parseE6(form.querySelector('#q-price').value, 'Cours');
    await check(sb.from('quotes').upsert({ instrument_id: instrument.id, day: todayIso(), price_e6: price, source: 'manuel',
      fetched_at: new Date().toISOString().slice(0, 16).replace('T', ' ') }, { onConflict: 'instrument_id,day' }));
  });
}

// ------------------------------------------------------------ données
async function check(promise) {
  const { data, error } = await promise;
  if (error) {
    const failure = new Error(error.message || 'Erreur réseau');
    failure.code = error.code;
    throw failure;
  }
  return data;
}

async function remoteVersion() {
  const rows = await check(sb.from('sync_state').select('version'));
  return rows.length ? rows[0].version : 0;
}

function noteKeys() {
  return new Set(state.data.notes.map((n) => `${n.item_id ?? -n.group_id}|${n.due_date}`));
}
function noteOf(rowId, due) {
  const column = rowId < 0 ? 'group_id' : 'item_id', owner = Math.abs(rowId);
  const rows = state.data.notes.filter((n) => n[column] === owner && n.due_date === due)
    .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
  return rows.length ? rows[0].body : '';
}
/** Le commentaire d'une échéance (vide = supprimé). */
async function saveNote(rowId, due, body) {
  const column = rowId < 0 ? 'group_id' : 'item_id', owner = Math.abs(rowId);
  await check(sb.from('notes').delete().eq(column, owner).eq('due_date', due));
  if (body.trim()) {
    await check(sb.from('notes').insert({ id: newId(), [column]: owner, due_date: due, body: body.trim(), updated_at: nowStamp() }));
  }
}
function noteField(rowId, due) {
  return `<label class="field" for="note-body">Commentaire (${frDate(due)})</label>
    <textarea class="input" id="note-body" rows="2">${esc(noteOf(rowId, due))}</textarea>`;
}

async function fetchTable(table) {
  const [order, cols] = TABLES[table];
  let rows = [];
  for (let from = 0; ; from += PAGE) {
    const batch = await check(sb.from(table).select(cols).order(order).range(from, from + PAGE - 1));
    rows = rows.concat(batch);
    if (batch.length < PAGE) return rows;
  }
}

async function loadAll() {
  const version = await remoteVersion();
  const names = Object.keys(TABLES);
  const [kvRows, ...tables] = await Promise.all([check(sb.from('kv_settings').select('key,value')),
                                                 ...names.map(fetchTable)]);
  const data = { kv: {} };
  names.forEach((name, i) => { data[name] = tables[i]; });
  for (const r of kvRows) data.kv[r.key] = r.value;
  state.data = data;
  state.version = version;
  try { localStorage.setItem('kompte-cache', JSON.stringify({ data, version, email: state.email })); } catch (e) { /* stockage indisponible */ }
}

let pendingMonthReset = false; // le jour de début de mois a pu changer

async function refresh(force = false) {
  if (state.loading) { state.again = state.again || force; return; }
  state.loading = true;
  setSync('Synchronisation…');
  try {
    if (force || state.data === null || (await remoteVersion()) !== state.version) {
      await loadAll();
      if (pendingMonthReset) { pendingMonthReset = false; state.selected = currentMonth(); }
      render();
    }
    state.syncError = false;
    const now = new Date();
    setSync(`À jour · ${pad(now.getHours())}:${pad(now.getMinutes())}`);
  } catch (e) {
    state.syncError = true;
    setSync('Hors ligne', true);
  } finally {
    state.loading = false;
    if (state.again) { state.again = false; refresh(true); }
  }
}

function setSync(text, error = false) {
  const el = $('#sync');
  el.textContent = text;
  el.classList.toggle('error', error);
}

// ------------------------------------------------------------- affichage
function render() {
  if (!state.data) { view.innerHTML = '<p class="empty">Chargement…</p>'; return; }
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.tab));
  if (state.account !== MAIN_ACCOUNT && !state.data.savings_accounts.some((a) => a.id === state.account)) {
    state.account = MAIN_ACCOUNT; // compte supprimé depuis le PC
    state.selected = currentMonth();
  }
  $('#fab').hidden = state.tab !== 'dashboard' || isInvestment(state.account) || !!pocketGroup(state.account); // Transactions : lecture seule
  if (state.tab === 'transactions') renderTransactions();
  else if (state.tab === 'fixed') renderFixed();
  else if (state.tab === 'notes') renderNotes();
  else if (state.tab === 'account') renderAccount();
  else if (isInvestment(state.account)) renderPortfolio();
  else if (pocketGroup(state.account)) renderPockets();
  else renderDashboard();
}

/** Poches du groupe de ce compte (« Trade Republic · … ») : { group, cash, others }, ou null.
 * Même règle que pocket_group (PC) : espèces = nom contenant « esp », puis ETF/MSCI d'abord. */
function pocketGroup(accountId) {
  if (accountId === MAIN_ACCOUNT) return null;
  const row = state.data.savings_accounts.find((a) => a.id === accountId);
  if (!row) return null;
  const [group, part] = accountGroup(row.name);
  if (!part) return null;
  const members = state.data.savings_accounts.filter((a) => { const [g, p] = accountGroup(a.name); return g === group && p; })
    .sort((a, b) => a.id - b.id);
  const cash = members.find((a) => accountGroup(a.name)[1].toLowerCase().includes('esp')) || members[0];
  const etf = (a) => (/ETF|MSCI/.test(a.name.toUpperCase()) ? 0 : 1);
  const others = members.filter((a) => a.id !== cash.id).sort((a, b) => etf(a) - etf(b) || a.id - b.id);
  return { group, cash, others };
}

function pocketIcon(name) {
  const low = name.toLowerCase();
  const icon = low.includes('esp') ? 'especes' : (low.includes('emerg') || low.includes('émerg')) ? 'emergents'
    : (low.includes('world') || low.includes('monde')) ? 'monde' : (low.includes('nvidia') || low.includes('semi')) ? 'puce' : 'courbe';
  return `<span class="cat pocket-icon" style="--c:currentColor;--i:url('icons/cat/poche-${icon}.png')"></span>`;
}

function accountBar() {
  const shownAs = pocketGroup(state.account);
  const current = shownAs ? shownAs.cash.id : state.account;
  const option = (value, name) => `<option value="${value}" ${String(current ?? '') === String(value) ? 'selected' : ''}>${esc(name)}</option>`;
  const seen = new Set();
  const rows = sortedAccounts().map((a) => {
    const pockets = pocketGroup(a.id);
    if (!pockets) return option(a.id, a.name);
    if (seen.has(pockets.group)) return '';
    seen.add(pockets.group);
    return option(pockets.cash.id, pockets.group);   // un groupe de poches = une seule entrée
  }).join('');
  return `<select class="input account-select" id="account" aria-label="Compte affiché">
      ${option('', mainAccount().name)}${rows}
    </select>${state.data.savings_accounts.length ? `<p class="wealth">Patrimoine total : <b>${euro(wealth())}</b></p>` : ''}`;
}

/** Compte en poches : espèces en haut, un cadre par poche ; toucher une poche = virement depuis les espèces. */
function renderPockets() {
  const { group, cash, others } = pocketGroup(state.account);
  const cashName = accountGroup(cash.name)[1];
  view.innerHTML = `
    ${accountBar()}
    <div class="hero pockets-hero">
      ${pocketIcon(cashName)}
      <span><small>${esc(cashName)}</small><strong>${euro(accountBalance(cash.id))}</strong></span>
    </div>
    <div class="pockets">
      ${others.map((a) => {
    const name = accountGroup(a.name)[1];
    return `<button type="button" class="pocket-card" data-pocket="${a.id}">
          ${pocketIcon(name)}<span class="pname">${esc(name)}</span><b>${euro(accountBalance(a.id))}</b></button>`;
  }).join('')}
    </div>
    <p class="note">Touche une poche pour y virer de l’argent depuis les ${esc(cashName.toLowerCase())}.</p>
    <div class="actions"><button type="button" class="secondary" id="transfer" style="flex:1">Virement</button></div>`;
  void group;
}

function eventRow(e, planned = false) {
  const r = e.row;
  let when = frDate(e.due);
  if (r.id < 0) {
    when += ' · fixe';
    if (r.override !== null && r.override !== undefined) when += ' (modifié ce mois)';
  }
  if (noteKeys().has(`${r.id}|${e.due}`)) when += ' · note';
  if (planned) when += ' · prévu';
  const plus = r.kind === 'Revenu';
  return `<button type="button" class="row" data-item="${r.id}" data-due="${e.due}">
      ${catIcon(r.category)}
      <span class="body"><span class="title">${esc(r.title)}</span>
        <span class="sub">${esc(when)} · ${esc(r.category)}</span></span>
      <span class="amount ${planned ? 'planned' : plus ? 'plus' : 'minus'}">${plus ? '+' : '−'}${euro(e.amount)}</span>
    </button>`;
}

function renderDashboard() {
  const balance = getBalance();
  const ref = balanceReference();
  const ym = state.selected;
  const { income, out, paid, events } = summary(ym);
  const isToday = ym === currentMonth();
  const projected = projectedMonthEnd(ym, balance);
  const hint = periodHint();
  const today = todayIso();
  // Seulement ce qui a déjà eu lieu, les 10 plus récentes (le détail est dans Transactions).
  // D'abord ce qui est prévu d'ici la fin du mois (virements compris), puis les 10 dernières passées.
  const planned = events.filter((e) => e.due > today).reverse();
  const done = events.filter((e) => e.due <= today).slice(0, 10);
  // Les chiffres du mois se lisent comme un calcul : revenus − dépenses (payées, à venir) = bilan
  // (même disposition que month_card sur PC).
  const upcoming = out - paid, result = income - out, scale = Math.max(income, out);
  const signedText = (value, sign) => (value ? sign : '') + euro(Math.abs(value));
  const pct = (v) => `${(100 * v / scale).toFixed(2)}%`;
  view.innerHTML = `
    ${accountBar()}
    <button type="button" class="hero" id="balance">
      <small>Solde actuel</small>
      <strong>${balance === null ? '— €' : euro(balance)}</strong>
      ${projected === null ? '' : `<em class="projected">Prévu fin ${MONTHS[+ym.slice(5, 7) - 1]} : <b${projected < 0 ? ' class="neg"' : ''}>${euro(projected)}</b></em>`}
      ${state.account === MAIN_ACCOUNT && !ref ? '<span>Touche ici pour saisir ton solde bancaire actuel</span>' : ''}
    </button>
    <div class="monthbar">
      <button type="button" class="icon-btn" data-month="-1" aria-label="Mois précédent">‹</button>
      <span class="label">${monthLabel(ym)}</span>
      <button type="button" class="icon-btn" data-month="1" aria-label="Mois suivant">›</button>
    </div>
    ${hint ? `<p class="period">${hint}</p>` : ''}
    ${isToday ? '' : '<p style="text-align:center;margin:-6px 0 10px"><button type="button" class="chip" id="today">Revenir à aujourd’hui</button></p>'}
    <div class="month-card">
      <div class="mline"><span>Revenus prévus</span><b${income ? ' class="plus"' : ''}>${signedText(income, '+')}</b></div>
      <div class="mline gap"><span>Déjà dépensé</span><b>${signedText(paid, '−')}</b></div>
      <button type="button" class="mline" id="upcoming"><span>Dépenses à venir ›</span><b>${signedText(upcoming, '−')}</b></button>
      ${scale > 0 ? `<div class="mbar"><i style="width:${pct(paid)}"></i><i class="soon" style="width:${pct(upcoming)}"></i></div>` : ''}
      <div class="mline total"><span>Bilan du mois</span><b class="${result > 0 ? 'plus' : result < 0 ? 'minus' : ''}">${signedText(result, result > 0 ? '+' : '−')}</b></div>
    </div>
    <h2>Opérations du mois</h2>
    ${planned.length ? (() => {
    // Bandeau déroulant, fermé par défaut (comme sur PC) ; l'état est gardé tant que l'appli est ouverte.
    const total = planned.reduce((sum, e) => sum + (e.row.kind === 'Revenu' ? e.amount : -e.amount), 0);
    return `<details class="planned"${state.plannedOpen ? ' open' : ''}><summary>
        <span>Prévu · ${planned.length} opération${planned.length > 1 ? 's' : ''}</span>
        <b>${total > 0 ? '+' : total < 0 ? '−' : ''}${euro(Math.abs(total))}</b></summary>
        <div class="list">${planned.map((e) => eventRow(e, true)).join('')}</div></details>`;
  })() : ''}
    ${planned.length && done.length ? '<p class="list-label">Déjà passé</p>' : ''}
    ${done.length ? `<div class="list">${done.map((e) => eventRow(e)).join('')}</div>` : planned.length ? '' : '<p class="empty">Aucune opération ce mois-ci.</p>'}
    ${done.length ? '<p class="note">Toutes les opérations du mois : onglet Transactions.</p>' : ''}`;
}

/** Dépenses qui restent à payer dans le mois (touche sur « Dépenses à venir »). */
function upcomingSheet() {
  const today = todayIso();
  const ids = transferIds();
  const events = summary(state.selected).events.filter((e) => e.row.kind === 'Dépense' && e.due > today && !ids.has(e.row.id)).reverse();
  const total = events.reduce((sum, e) => sum + e.amount, 0);
  openSheet(`
    <h3>Dépenses à venir</h3>
    <p class="hint" style="text-align:center;margin-top:0">${monthLabel(state.selected)} · encore ${euro(total)} à payer</p>
    <div class="list" style="margin-top:12px">${events.map((e) => eventRow(e)).join('') || '<p class="empty">Plus aucune dépense prévue ce mois-ci.</p>'}</div>
    <p class="error-text"></p>
    <div class="actions"><button type="button" class="primary" data-close>Fermer</button></div>`, async () => {});
}

/** Toutes les opérations du mois choisi (année puis mois, chacun avec ses flèches). Lecture seule. */
function renderTransactions() {
  const ym = state.selected;
  const { events } = summary(ym);
  // La liste suit les vraies dates : ses totaux aussi (virements entre comptes à part).
  const moved = transferIds();
  let income = events.filter((e) => e.row.kind === 'Revenu' && !moved.has(e.row.id)).reduce((s, e) => s + e.amount, 0);
  let out = events.filter((e) => e.row.kind === 'Dépense' && !moved.has(e.row.id)).reduce((s, e) => s + e.amount, 0);
  const names = categories().map((c) => c.name);
  const chosen = names.includes(state.category) ? state.category : '';
  const needle = state.query.toLowerCase();
  const shown = events.filter((e) => (!chosen || e.row.category === chosen) && (!needle || e.row.title.toLowerCase().includes(needle)
    || e.row.category.toLowerCase().includes(needle) || amountText(e.amount).includes(needle.replace('.', ','))));
  let totals = `<span class="plus">+${euro(income)}</span><span class="minus">−${euro(out)}</span><span>= ${euro(income - out)}</span>`;
  if (chosen || needle) {
    // Totaux de ce qui est affiché ; la différence n'a de sens qu'avec les deux.
    income = shown.filter((e) => e.row.kind === 'Revenu').reduce((sum, e) => sum + e.amount, 0);
    out = shown.filter((e) => e.row.kind === 'Dépense').reduce((sum, e) => sum + e.amount, 0);
    totals = `${income ? `<span class="plus">+${euro(income)}</span>` : ''}${out ? `<span class="minus">−${euro(out)}</span>` : ''}
      ${income && out ? `<span>= ${euro(income - out)}</span>` : ''}`;
  }
  const noted = noteKeys();
  const rows = shown.map((e) => {
    const r = e.row;
    const plus = r.kind === 'Revenu';
    let details = `${r.category} · ${frDate(e.due)}`;
    if (r.id < 0) details += ' · fixe';
    else if (r.installments > 1) {
      const index = (+e.due.slice(0, 4) - +r.first_date.slice(0, 4)) * 12 + (+e.due.slice(5, 7) - +r.first_date.slice(5, 7));
      details += ` · ${index + 1}/${r.installments}`;
    } else if (r.frequency !== 'Unique') details += ` · ${r.frequency.toLowerCase()}`;
    if (noted.has(`${r.id}|${e.due}`)) details += ' · note';
    return `<button type="button" class="row" data-item="${r.id}" data-due="${e.due}">
        ${catIcon(r.category)}
        <span class="body"><span class="title">${esc(r.title)}</span><span class="sub">${esc(details)}</span></span>
        <span class="amount ${plus ? 'plus' : 'minus'}">${plus ? '+' : '−'}${euro(e.amount)}</span>
      </button>`;
  }).join('');
  const month = MONTHS[+ym.slice(5, 7) - 1];
  const hint = periodHint();
  view.innerHTML = `
    ${accountBar()}
    <div class="monthbar year">
      <button type="button" class="icon-btn" data-month="-12" aria-label="Année précédente">‹</button>
      <span class="label">${ym.slice(0, 4)}</span>
      <button type="button" class="icon-btn" data-month="12" aria-label="Année suivante">›</button>
    </div>
    <div class="monthbar">
      <button type="button" class="icon-btn" data-month="-1" aria-label="Mois précédent">‹</button>
      <span class="label">${month[0].toUpperCase() + month.slice(1)}</span>
      <button type="button" class="icon-btn" data-month="1" aria-label="Mois suivant">›</button>
    </div>
    ${hint ? `<p class="period">${hint}</p>` : ''}
    <div class="totals">${totals}</div>
    <select class="input filter" id="category-filter" aria-label="Filtrer par catégorie">
      <option value="">Toutes les catégories</option>
      ${names.map((n) => `<option ${n === chosen ? 'selected' : ''}>${esc(n)}</option>`).join('')}
    </select>
    <input class="search" id="search" type="search" placeholder="Rechercher dans le mois…" value="${esc(state.query)}">
    <div class="list">${rows || `<p class="empty">${state.query || chosen ? 'Aucune opération trouvée.' : 'Aucune opération ce mois-ci.'}</p>`}</div>`;
}

/** Montants fixes : on peut en ajouter ici ; les modifier reste sur le PC. */
function fixedVersions(groupId) {
  return state.data.fixed_versions.filter((v) => v.group_id === groupId).sort((a, b) => (a.start_month < b.start_month ? -1 : 1));
}
function fixedVersionAt(groupId, ym) {
  return fixedVersions(groupId).filter((v) => v.start_month <= ym && (!v.end_month || v.end_month > ym)).pop() || null;
}
/** Mois de fin si le montant fixe est arrêté (= fixed_stopped_since). */
function fixedStopped(groupId) {
  const ends = fixedVersions(groupId).map((v) => v.end_month);
  return ends.length && ends.every(Boolean) ? ends.sort().pop() : null;
}
/** Mois de la prochaine échéance, null si arrêté (= fixed_next_month de kompte.py). */
function fixedNextMonth(groupId, day = null) {
  const versions = fixedVersions(groupId), today = todayIso();
  if (!versions.length) return null;
  let ym = today.slice(0, 7) > versions[0].start_month ? today.slice(0, 7) : versions[0].start_month;
  for (let i = 0; i < 36; i++) {
    const v = fixedVersionAt(groupId, ym);
    if (v && dueInMonth(ym, v.day_of_month) > today && (day === null || dueInMonth(ym, day) > today)) return ym;
    ym = nextMonth(ym);
  }
  return null;
}
/** Nouveau montant ou jour à partir du mois `ym`, les mois d'avant restent intacts (= save_fixed).
    La nouvelle période est écrite en premier : une coupure réseau ne fait jamais disparaître le montant
    (recommencer l'enregistrement remet tout en ordre). keepStop : garder la fin déjà programmée. */
async function saveFixedFrom(group, title, amount, day, ym, keepStop) {
  const versions = fixedVersions(group.id), current = fixedVersionAt(group.id, ym), stopped = fixedStopped(group.id);
  await check(sb.from('fixed_groups').update({ title, day_of_month: day }).eq('id', group.id));
  if (current && current.amount_cents === amount && current.day_of_month === day && (!stopped || stopped > ym)) return;
  await check(sb.from('fixed_versions').insert({ id: newId(), group_id: group.id, amount_cents: amount, start_month: ym,
    end_month: keepStop && stopped && stopped > ym ? stopped : null, day_of_month: day }));
  for (const v of versions) {
    if (v.start_month >= ym) await check(sb.from('fixed_versions').delete().eq('id', v.id));
    else if (!v.end_month || v.end_month > ym) await check(sb.from('fixed_versions').update({ end_month: ym }).eq('id', v.id));
  }
}

function fixedEditSheet(group) {
  const upcoming = fixedNextMonth(group.id), versions = fixedVersions(group.id);
  const today = todayIso(), thisMonth = today.slice(0, 7);
  const current = fixedVersionAt(group.id, upcoming || thisMonth) || versions[versions.length - 1];
  const my = (ym) => `${ym.slice(5)}/${ym.slice(0, 4)}`;
  const history = versions.slice().reverse().map((v) => {
    const active = v.start_month <= thisMonth && (!v.end_month || v.end_month > thisMonth);
    const period = v.end_month ? `${my(v.start_month)} → ${my(monthShift(v.end_month + '-01', -1).slice(0, 7))}` : `depuis ${my(v.start_month)}`;
    return `<div class="mline"><span>${period} · le ${v.day_of_month}${v.start_month > thisMonth ? ' · programmé' : ''}</span>
      <b${active ? '' : ' class="old"'}>${euro(v.amount_cents)}</b></div>`;
  }).join('') + state.data.fixed_overrides.filter((o) => o.group_id === group.id)
    .sort((a, b) => (a.month < b.month ? 1 : -1))
    .map((o) => `<div class="mline"><span>${monthLabel(o.month)} seulement</span><b class="only">${o.amount_cents ? euro(o.amount_cents) : 'aucun'}</b></div>`).join('');
  openSheet(`
    <h3>Modifier le montant fixe</h3>
    <label class="field" for="x-amount">Montant mensuel (€)</label>
    <input class="input big" id="x-amount" inputmode="decimal" autocomplete="off" value="${current ? amountText(current.amount_cents) : ''}">
    <label class="field" for="x-title">Description</label>
    <input class="input" id="x-title" autocomplete="off" value="${esc(group.title)}">
    <label class="field" for="x-day">Jour du mois (1 à 31)</label>
    <input class="input" id="x-day" inputmode="numeric" value="${current ? current.day_of_month : group.day_of_month}">
    ${upcoming ? '<label class="check"><input type="checkbox" id="x-next" checked><span>Changer seulement à partir de la prochaine échéance</span></label>' : ''}
    <div id="x-start-box"><label class="field" for="x-start">À partir de</label>
      <input class="input" id="x-start" type="date" value="${(current ? current.start_month : thisMonth)}-01"></div>
    <p class="hint" id="x-info"></p>
    <div class="month-card history"><b>Historique</b>${history}</div>
    <p class="note">Le type, la catégorie, le compte et l’arrêt se changent sur le PC.</p>
    <p class="error-text"></p>
    <div class="actions">
      <button type="button" class="secondary" data-close>Annuler</button>
      <button type="submit" class="primary">Enregistrer</button>
    </div>`, async (form) => {
    const title = form.querySelector('#x-title').value.trim();
    if (!title) throw new Error('Saisis une description.');
    const amount = positiveCents(form.querySelector('#x-amount').value);
    const day = Number(form.querySelector('#x-day').value.trim());
    if (!Number.isInteger(day) || day < 1 || day > 31) throw new Error('Jour du mois : entre 1 et 31.');
    const box = form.querySelector('#x-next'), fromNext = !!box && box.checked;
    const start = form.querySelector('#x-start').value;
    if (!fromNext && !/^\d{4}-\d{2}-\d{2}$/.test(start)) throw new Error('Date invalide.');
    const ym = fromNext ? fixedNextMonth(group.id, day) : start.slice(0, 7);
    if (!ym) throw new Error('Ce montant fixe est arrêté : il n’a plus de prochaine échéance.');
    await saveFixedFrom(group, title, amount, day, ym, fromNext);
  });
  const form = $('#sheet-form');
  const refreshInfo = () => {
    const box = form.querySelector('#x-next'), on = !!box && box.checked, day = Number(form.querySelector('#x-day').value);
    form.querySelector('#x-start-box').hidden = on;
    const ym = on && Number.isInteger(day) && day >= 1 && day <= 31 ? fixedNextMonth(group.id, day) : null;
    form.querySelector('#x-info').textContent = ym
      ? `Le changement s’applique à partir du ${frDate(dueInMonth(ym, day))}. Les échéances passées ne changent pas.`
      : on ? '' : 'Le montant et le jour s’appliquent à partir de la date choisie.';
  };
  form.querySelector('#x-day').addEventListener('input', refreshInfo);
  if (form.querySelector('#x-next')) form.querySelector('#x-next').addEventListener('change', refreshInfo);
  refreshInfo();
}

function renderFixed() {
  const ym = todayIso().slice(0, 7);
  const groups = state.data.fixed_groups.filter((g) => (g.account_id ?? null) === state.account).sort((a, b) => b.id - a.id);
  const rows = groups.map((g) => {
    const version = state.data.fixed_versions.filter((v) => v.group_id === g.id && v.start_month <= ym
      && (!v.end_month || v.end_month > ym)).sort((a, b) => (a.start_month < b.start_month ? 1 : -1))[0];
    const plus = g.kind === 'Revenu';
    return `<button type="button" class="row" data-fixed="${g.id}">
        ${catIcon(g.category)}
        <span class="body"><span class="title">${esc(g.title)}</span>
          <span class="sub">${esc(g.category)}${version ? ` · le ${version.day_of_month} du mois` : ''}</span></span>
        ${version ? `<span class="amount ${plus ? 'plus' : 'minus'}">${plus ? '+' : '−'}${euro(version.amount_cents)}</span>`
    : '<span class="sub">Pas actif ce mois-ci</span>'}
      </button>`;
  }).join('');
  view.innerHTML = `
    ${accountBar()}
    <h2>Montants fixes</h2>
    <button type="button" class="primary wide" id="add-fixed">+ Ajouter un montant fixe</button>
    <div class="list">${rows || '<p class="empty">Aucun montant fixe enregistré.</p>'}</div>
    <p class="note">Touche un montant fixe pour le modifier et voir son historique. Pour l’arrêter, passe par le PC.</p>`;
}

function renderNotes() {
  const groups = new Map(state.data.fixed_groups.map((g) => [g.id, g]));
  const items = new Map(state.data.items.map((i) => [i.id, i]));
  const rows = [...state.data.notes].sort((a, b) => (a.due_date === b.due_date
    ? (a.updated_at < b.updated_at ? 1 : -1) : a.due_date < b.due_date ? 1 : -1));
  view.innerHTML = `
    <h2>Notes</h2>
    <div class="list">${rows.map((n) => {
    const owner = n.item_id !== null ? items.get(n.item_id) : groups.get(n.group_id);
    if (!owner) return '';
    return `<button type="button" class="row top" data-item="${n.item_id ?? -n.group_id}" data-due="${n.due_date}">
        ${catIcon(owner.category)}
        <span class="body"><span class="title">${esc(owner.title)}</span>
          <span class="sub">${frDate(n.due_date)} · ${esc(accountName(owner.account_id ?? null))}</span>
          <span class="note-body">${esc(n.body)}</span></span>
      </button>`;
  }).join('') || '<p class="empty">Aucune note. Touche une transaction pour écrire un commentaire.</p>'}</div>`;
}

/** « Trade Republic · Espèces » -> ['Trade Republic', 'Espèces'] ; même règle que account_group (PC). */
function accountGroup(name) {
  const s = String(name), i = s.indexOf(' · ');
  return i >= 0 && s.slice(i + 3).trim() ? [s.slice(0, i).trim(), s.slice(i + 3).trim()] : [s, ''];
}

function renderAccount() {
  const line = (id, name, balance, day, detail = '', cls = '') => `<button type="button" class="row ${cls}" data-account="${id}">
      <span class="body"><span class="title">${esc(name)}</span><span class="sub">${detail || `Le mois commence le ${day}`}</span></span>
      <span class="amount ${balance !== null && balance < 0 ? 'minus' : 'plus'}">${balance === null ? '—' : euro(balance)}</span>
    </button>`;
  const main = mainAccount();
  view.innerHTML = `
    <h2>Comptes</h2>
    <div class="actions" style="margin-top:0">
      <button type="button" class="primary" id="add-account">+ Ajouter</button>
      <button type="button" class="secondary" id="transfer">Virement</button>
    </div>
    ${state.data.savings_accounts.length ? `<p class="note" style="font-size:15px">Patrimoine total : <b>${euro(wealth())}</b></p>` : ''}
    <div class="list" style="margin-top:12px">
      ${line('main', main.name, getBalance(MAIN_ACCOUNT), main.month_start)}
      ${(() => {
    // Poches « Groupe · Poche » regroupées sous leur total (comme accounts_page sur PC).
    const groups = new Map();
    for (const a of sortedAccounts()) {
      const g = accountGroup(a.name)[0];
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(a);
    }
    const one = (a, pockets) => {
      const name = pockets ? accountGroup(a.name)[1] : a.name, cls = pockets ? 'pocket' : '';
      if (!isInvestment(a.id)) return line(a.id, name, accountBalance(a.id), a.month_start, pockets ? 'Poche' : '', cls);
      const p = portfolio(a.id);
      return line(a.id, name, p.total, a.month_start, `${esc(a.envelope || 'Investissement')} · cash ${euro(p.cash)} · titres ${euro(p.securities)}`, cls);
    };
    return [...groups].map(([g, members]) => {
      const pockets = members.length > 1 || !!accountGroup(members[0].name)[1];
      if (!pockets) return one(members[0], false);
      const total = members.reduce((sum, a) => sum + accountTotal(a.id), 0);
      return `<div class="row group-head"><span class="body"><span class="title">${esc(g)}</span>
          <span class="sub">${members.length} poche${members.length > 1 ? 's' : ''} · virement pour passer de l'une à l'autre</span></span>
          <span class="amount ${total < 0 ? 'minus' : 'plus'}">${euro(total)}</span></div>${members.map((a) => one(a, true)).join('')}`;
    }).join('');
  })()}
    </div>
    <h2>Fond du logo</h2>
    <div class="logos">
      ${['blanc', 'noir'].map((f) => `<button type="button" data-logo="${f}" class="${f === logoFond() ? 'on' : ''}" aria-pressed="${f === logoFond()}"><img src="icons/logo-${f}.png" alt="">${f === 'noir' ? 'Noir' : 'Blanc'}</button>`).join('')}
    </div>
    <p class="note">L'icône de l'écran d'accueil prend ce fond au moment où tu l'ajoutes : pour la changer ensuite, supprime-la puis ajoute-la de nouveau.</p>
    <h2>Connexion</h2>
    <p class="note" style="margin-top:0">Connecté avec ${esc(state.email)}.<br>
      Les modifications faites ici apparaissent sur le PC en quelques secondes, et inversement.</p>
    <p class="note">Les catégories se modifient sur le PC ;
      ils sont pris en compte ici dans les calculs.</p>
    <div class="actions">
      <button type="button" class="secondary" id="password-change">Changer le mot de passe</button>
      <button type="button" class="secondary" id="logout">Se déconnecter</button>
    </div>`;
}

// Fond du logo : blanc par défaut, retenu sur ce téléphone seulement.
function logoFond() {
  try { return localStorage.getItem('kompte-logo') === 'noir' ? 'noir' : 'blanc'; } catch (e) { return 'blanc'; }
}

function applyLogo() {
  const f = logoFond();
  $('#logo').src = `icons/logo-${f}.png`;
  $('#icone').href = `icons/app-${f}-192.png`;
  $('#icone-apple').href = `icons/app-${f}-192.png`;
  $('#manifeste').href = f === 'noir' ? 'manifest-noir.webmanifest' : 'manifest.webmanifest';
}

function renderLogin(message = '') {
  $('#tabs').hidden = true;
  $('#fab').hidden = true;
  setSync('');
  view.innerHTML = `
    <form class="login" id="login" novalidate>
      <h1>Connexion</h1>
      <p>Utilise le même compte que dans Kompte sur le PC (Paramètres › Synchronisation).</p>
      <label class="field" for="email">E-mail</label>
      <input class="input" id="email" type="email" autocomplete="username" required>
      <label class="field" for="password">Mot de passe</label>
      <input class="input" id="password" type="password" autocomplete="current-password" required>
      <p class="error-text" id="login-error">${esc(message)}</p>
      <div class="actions"><button class="primary" type="submit">Se connecter</button></div>
    </form>`;
}

// --------------------------------------------------------- fenêtres de saisie
function openSheet(html, onSubmit) {
  const form = $('#sheet-form');
  form.innerHTML = html;
  form.oninput = null;
  form.onchange = null;
  $('#sheet').hidden = false;
  form.onsubmit = async (event) => {
    event.preventDefault();
    const error = form.querySelector('.error-text');
    const submit = form.querySelector('.primary');
    error.textContent = '';
    submit.disabled = true;
    try {
      await onSubmit(form);
      closeSheet();
      await refresh(true);
    } catch (e) {
      error.textContent = e.message;
    } finally {
      submit.disabled = false;
    }
  };
}
function closeSheet() { $('#sheet').hidden = true; $('#sheet-form').innerHTML = ''; }

function categoryPicker(selected) {
  return `<div class="cats" id="cats">${categories().map((c) =>
    `<button type="button" data-cat="${esc(c.name)}" class="${c.name === selected ? 'on' : ''}" style="--c:${c.color}">
       ${catIcon(c.name)}<span>${esc(c.name)}</span></button>`).join('')}</div>`;
}

function accountOptions(selectedId, exclude = MAIN_ACCOUNT) {
  return sortedAccounts().filter((a) => a.id !== exclude).map((a) => `<option value="${a.id}" ${a.id === selectedId ? 'selected' : ''}>${esc(a.name)}</option>`).join('')
    || '<option value="">Aucun compte</option>';
}

/** Boutons Type et Catégorie ; le compte épargne n'apparaît que pour un virement. */
function wirePickers(form, split = false) {
  const refreshAccount = () => {
    const k = form.querySelector('#f-kind .on').dataset.kind;
    const c = form.querySelector('#cats .on').dataset.cat;
    form.querySelector('#f-account-box').hidden = !(isSavings(c, k) && !split);
  };
  form.querySelector('#f-kind').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-kind]');
    if (!b || b.disabled) return;
    form.querySelectorAll('#f-kind button').forEach((x) => x.classList.toggle('on', x === b));
    refreshAccount();
  });
  form.querySelector('#cats').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-cat]');
    if (!b) return;
    form.querySelectorAll('#cats button').forEach((x) => x.classList.toggle('on', x === b));
    refreshAccount();
  });
  refreshAccount();
}

function fixedSheet() {
  const names = categories().map((c) => c.name);
  const ym = todayIso().slice(0, 7);
  openSheet(`
    <h3>Nouveau montant fixe</h3>
    <label class="field" for="x-amount">Montant mensuel (€)</label>
    <input class="input big" id="x-amount" inputmode="decimal" autocomplete="off">
    <label class="field" for="x-title">Description</label>
    <input class="input" id="x-title" autocomplete="off">
    <label class="field">Type</label>
    <div class="segmented" id="f-kind">
      <button type="button" data-kind="Dépense" class="on">Dépense</button>
      <button type="button" data-kind="Revenu">Revenu</button>
    </div>
    <label class="field">Catégorie</label>
    ${categoryPicker(names.includes('Factures') ? 'Factures' : names[0])}
    <div id="f-account-box" hidden>
      <label class="field" for="f-account">Compte destinataire</label>
      <select class="input" id="f-account">${accountOptions(null, state.account)}</select>
    </div>
    <label class="field" for="x-day">Jour du mois (1 à 31)</label>
    <input class="input" id="x-day" inputmode="numeric" value="1">
    <label class="field" for="x-start">À partir de</label>
    <input class="input" id="x-start" type="date" value="${ym}-01">
    <p class="error-text"></p>
    <div class="actions">
      <button type="button" class="secondary" data-close>Annuler</button>
      <button type="submit" class="primary">Enregistrer</button>
    </div>`, async (form) => {
    const title = form.querySelector('#x-title').value.trim();
    if (!title) throw new Error('Saisis une description.');
    const amount = positiveCents(form.querySelector('#x-amount').value);
    const start = form.querySelector('#x-start').value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) throw new Error('Date invalide.');
    const day = Number(form.querySelector('#x-day').value.trim());
    if (!Number.isInteger(day) || day < 1 || day > 31) throw new Error('Jour du mois : entre 1 et 31.');
    const kind = form.querySelector('#f-kind .on').dataset.kind;
    const cat = form.querySelector('#cats .on').dataset.cat;
    let accountId = null;
    if (isSavings(cat, kind)) {
      accountId = Number(form.querySelector('#f-account').value) || null;
      if (accountId === null) throw new Error('Crée d’abord un autre compte (onglet Comptes).');
    }
    const groupId = newId();
    await check(sb.from('fixed_groups').insert({ id: groupId, title, category: cat, kind, day_of_month: day, account_id: state.account }));
    await check(sb.from('fixed_versions').insert({ id: newId(), group_id: groupId, amount_cents: amount,
                                                   start_month: start.slice(0, 7), end_month: null, day_of_month: day }));
    if (accountId !== null) await check(sb.from('fixed_savings_transfers').insert({ group_id: groupId, account_id: accountId }));
  });
  wirePickers($('#sheet-form'));
  setTimeout(() => $('#sheet-form').querySelector('#x-amount').focus(), 120);
}

function transactionSheet(item, due = null) {
  const editing = !!item;
  const split = editing && item.installments > 1;
  const transfer = editing ? state.data.savings_transfers.find((t) => t.item_id === item.id) : null;
  const kind = editing ? item.kind : 'Dépense';
  const cat = editing ? item.category : (categories().find((c) => c.name === 'Alimentation') || categories()[0]).name;
  const html = `
    <h3>${editing ? 'Modifier la transaction' : 'Nouvelle transaction'}</h3>
    <label class="field" for="f-amount">Montant (€)</label>
    <input class="input big" id="f-amount" inputmode="decimal" autocomplete="off" value="${editing ? amountText(item.total_cents) : ''}">
    <label class="field" for="f-title">Description</label>
    <input class="input" id="f-title" autocomplete="off" value="${editing ? esc(item.title) : ''}">
    <label class="field">Type</label>
    <div class="segmented" id="f-kind">
      <button type="button" data-kind="Dépense" class="${kind === 'Dépense' ? 'on' : ''}" ${split ? 'disabled' : ''}>Dépense</button>
      <button type="button" data-kind="Revenu" class="${kind === 'Revenu' ? 'on' : ''}" ${split ? 'disabled' : ''}>Revenu</button>
    </div>
    <label class="field">Catégorie</label>
    ${categoryPicker(cat)}
    <div id="f-account-box" hidden>
      <label class="field" for="f-account">Compte destinataire</label>
      <select class="input" id="f-account">${accountOptions(transfer ? transfer.account_id : null, editing ? item.account_id ?? null : state.account)}</select>
    </div>
    <label class="field" for="f-date">${split ? 'Date du premier paiement' : 'Date'}</label>
    <input class="input" id="f-date" type="date" value="${editing ? item.first_date : todayIso()}">
    ${split ? `<label class="field" for="f-count">Nombre de mensualités</label>
      <input class="input" id="f-count" inputmode="numeric" value="${item.installments}">` : ''}
    ${editing && item.frequency !== 'Unique' ? `<p class="hint">Répétition : ${esc(item.frequency)}</p>` : ''}
    ${editing && due ? noteField(item.id, due) : ''}
    <p class="error-text"></p>
    <div class="actions">
      ${editing ? '<button type="button" class="secondary danger" id="f-delete">Supprimer</button>' : ''}
      <button type="button" class="secondary" data-close>Annuler</button>
      <button type="submit" class="primary">Enregistrer</button>
    </div>`;

  openSheet(html, async (form) => {
    const title = form.querySelector('#f-title').value.trim();
    const total = positiveCents(form.querySelector('#f-amount').value);
    if (!title) throw new Error(editing ? 'La description est obligatoire.' : 'Saisis une description.');
    const first = form.querySelector('#f-date').value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(first)) throw new Error('Date invalide.');
    const kindValue = form.querySelector('#f-kind .on').dataset.kind;
    const catValue = form.querySelector('#cats .on').dataset.cat;
    let n = 1;
    if (split) {
      n = Number(form.querySelector('#f-count').value.trim());
      if (!Number.isInteger(n)) throw new Error('Nombre de mensualités : saisis un nombre entier.');
      if (n < 2 || n > 120) throw new Error('Nombre de mensualités : entre 2 et 120.');
      if (n > total) throw new Error('Montant trop faible pour ce nombre de mensualités.');
    }
    let accountId = null;
    if (isSavings(catValue, kindValue)) {
      if (n > 1) throw new Error('Les virements épargne ne peuvent pas être fractionnés.');
      accountId = Number(form.querySelector('#f-account').value) || null;
      if (accountId === null) throw new Error('Crée d’abord un autre compte (onglet Comptes).');
    }
    const fields = { title, kind: kindValue, category: catValue, total_cents: total, first_date: first };
    if (editing) {
      await check(sb.from('items').update({ ...fields, installments: n, frequency: item.frequency }).eq('id', item.id));
      await check(sb.from('savings_transfers').delete().eq('item_id', item.id));
      if (accountId !== null) await check(sb.from('savings_transfers').insert({ item_id: item.id, account_id: accountId }));
      await check(sb.from('confirmations').delete().eq('item_id', item.id));
      if (due) {
        const single = item.frequency === 'Unique' && n === 1; // le commentaire suit la date
        if (single && first !== due) await saveNote(item.id, due, '');
        await saveNote(item.id, single ? first : due, form.querySelector('#note-body').value);
      }
    } else {
      const id = newId();
      await check(sb.from('items').insert({ id, ...fields, installments: 1, frequency: 'Unique', created_at: utcStamp(), account_id: state.account }));
      if (accountId !== null) await check(sb.from('savings_transfers').insert({ item_id: id, account_id: accountId }));
    }
  });

  const form = $('#sheet-form');
  wirePickers(form, split);
  const del = form.querySelector('#f-delete');
  if (del) {
    del.addEventListener('click', async () => {
      if (!confirm('Supprimer cette transaction et toutes ses échéances ?')) return;
      try {
        await check(sb.from('items').delete().eq('id', item.id));
        closeSheet();
        await refresh(true);
      } catch (e) {
        form.querySelector('.error-text').textContent = e.message;
      }
    });
  }
  if (!editing) setTimeout(() => form.querySelector('#f-amount').focus(), 120);
}

/** Commentaire d'une échéance de montant fixe (le montant se modifie sur le PC). */
function fixedNoteSheet(groupId, due) {
  const group = state.data.fixed_groups.find((g) => g.id === groupId);
  if (!group) return;
  openSheet(`
    <h3>${esc(group.title)}</h3>
    <p class="hint" style="text-align:center;margin-top:0">Montant fixe : il se modifie dans l’onglet Fixes.</p>
    ${noteField(-groupId, due)}
    <p class="error-text"></p>
    <div class="actions">
      <button type="button" class="secondary" data-close>Annuler</button>
      <button type="submit" class="primary">Enregistrer</button>
    </div>`, async (form) => { await saveNote(-groupId, due, form.querySelector('#note-body').value); });
}

/** Virement : une seule ligne, vue des deux côtés. Vers le compte principal, c'est un revenu
    du principal venant du compte source (= save_transfer de kompte.py). */
function transferSheet(item = null, due = null, toAccount = undefined) {
  const accounts = sortedAccounts();
  if (!accounts.length) { toast('Ajoute d’abord un deuxième compte.'); return; }
  const linked = item ? state.data.savings_transfers.find((t) => t.item_id === item.id).account_id : null;
  const source = item ? (item.kind === 'Revenu' ? linked : item.account_id ?? null) : state.account;
  const target = item ? (item.kind === 'Revenu' ? MAIN_ACCOUNT : linked)
    : toAccount !== undefined ? toAccount : (source === MAIN_ACCOUNT ? accounts[0].id : MAIN_ACCOUNT);
  const options = (selected) => [[MAIN_ACCOUNT, mainAccount().name], ...accounts.map((a) => [a.id, a.name])]
    .map(([id, name]) => `<option value="${id ?? ''}" ${id === selected ? 'selected' : ''}>${esc(name)}</option>`).join('');
  openSheet(`
    <h3>${item ? 'Modifier le virement' : 'Virement entre comptes'}</h3>
    <label class="field" for="t-amount">Montant (€)</label>
    <input class="input big" id="t-amount" inputmode="decimal" autocomplete="off" value="${item ? amountText(item.total_cents) : ''}">
    <label class="field" for="t-from">Depuis</label>
    <select class="input" id="t-from">${options(source)}</select>
    <label class="field" for="t-to">Vers</label>
    <select class="input" id="t-to">${options(target)}</select>
    <label class="field" for="t-title">Description</label>
    <input class="input" id="t-title" autocomplete="off" value="${item ? esc(item.title) : 'Virement'}">
    <label class="field" for="t-date">Date</label>
    <input class="input" id="t-date" type="date" value="${item ? item.first_date : todayIso()}">
    ${item ? noteField(item.id, due || item.first_date) : ''}
    <p class="error-text"></p>
    <div class="actions">
      ${item ? '<button type="button" class="secondary danger" id="t-delete">Supprimer</button>' : ''}
      <button type="button" class="secondary" data-close>Annuler</button>
      <button type="submit" class="primary">Enregistrer</button>
    </div>`, async (form) => {
    const value = (id) => { const v = form.querySelector(id).value; return v === '' ? MAIN_ACCOUNT : Number(v); };
    const from = value('#t-from'), to = value('#t-to');
    if (from === to) throw new Error('Choisis deux comptes différents.');
    const title = form.querySelector('#t-title').value.trim();
    if (!title) throw new Error('Saisis une description.');
    const total = positiveCents(form.querySelector('#t-amount').value);
    const first = form.querySelector('#t-date').value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(first)) throw new Error('Date invalide.');
    const toMain = to === MAIN_ACCOUNT;
    const savings = categories().find((c) => c.savings);
    const fields = { title, total_cents: total, first_date: first, kind: toMain ? 'Revenu' : 'Dépense', account_id: toMain ? MAIN_ACCOUNT : from };
    const other = toMain ? from : to;
    if (item) {
      await check(sb.from('items').update(fields).eq('id', item.id));
      await check(sb.from('savings_transfers').update({ account_id: other }).eq('item_id', item.id));
      const original = due || item.first_date;
      const single = item.frequency === 'Unique';
      if (single && first !== original) await saveNote(item.id, original, '');
      await saveNote(item.id, single ? first : original, form.querySelector('#note-body').value);
    } else {
      const id = newId();
      await check(sb.from('items').insert({ id, ...fields, category: savings ? savings.name : 'Épargne', installments: 1,
                                            frequency: 'Unique', created_at: utcStamp() }));
      await check(sb.from('savings_transfers').insert({ item_id: id, account_id: other }));
    }
  });
  const form = $('#sheet-form');
  if (item) {
    form.querySelector('#t-delete').addEventListener('click', async () => {
      if (!confirm('Supprimer ce virement ?')) return;
      try {
        await check(sb.from('items').delete().eq('id', item.id));
        closeSheet();
        await refresh(true);
      } catch (e) {
        form.querySelector('.error-text').textContent = e.message;
      }
    });
  } else setTimeout(() => form.querySelector('#t-amount').focus(), 120);
}

/** Compte : `account` null = nouveau, 'main' = compte principal. */
function accountSheet(account = null) {
  const isMain = account === 'main';
  const current = isMain ? mainAccount() : account;
  openSheet(`
    <h3>${isMain ? 'Compte principal' : account ? 'Modifier le compte' : 'Nouveau compte'}</h3>
    <label class="field" for="a-name">Nom du compte</label>
    <input class="input" id="a-name" autocomplete="off" value="${current ? esc(current.name) : ''}">
    ${isMain ? '' : `<label class="field" for="a-kind">Type de compte</label>
    <select class="input" id="a-kind">${Object.entries(ACCOUNT_KINDS).filter(([k]) => k !== 'investissement' || (account && account.kind === k)).map(([k, n]) => `<option value="${k}" ${k === (account ? account.kind : 'classique') ? 'selected' : ''}>${n}</option>`).join('')}</select>
    <div id="a-envelope-box"><label class="field" for="a-envelope">Enveloppe</label>
    <select class="input" id="a-envelope">${['PEA', 'CTO', BROKER, 'Autre'].map((n) => `<option ${account && account.envelope === n ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
    <label class="field" for="a-opening">Solde initial (€)</label>
    <input class="input" id="a-opening" inputmode="decimal" autocomplete="off" value="${account ? amountText(account.opening_cents) : '0'}">`}
    <label class="field" for="a-day">Le mois commence le (1 à 31)</label>
    <input class="input" id="a-day" inputmode="numeric" value="${current ? current.month_start : 1}">
    <p class="hint">Ex. le 18 : le mois va du 18 au 17. Il porte le nom du mois où il compte le plus de jours (jusqu’au 15, celui où il commence).</p>
    <p class="error-text"></p>
    <div class="actions">
      ${account && !isMain ? '<button type="button" class="secondary danger" id="a-delete">Supprimer</button>' : ''}
      <button type="button" class="secondary" data-close>Annuler</button>
      <button type="submit" class="primary">Enregistrer</button>
    </div>`, async (form) => {
    const name = form.querySelector('#a-name').value.trim();
    if (!name) throw new Error('Le nom est obligatoire.');
    const day = Number(form.querySelector('#a-day').value.trim());
    if (!Number.isInteger(day) || day < 1 || day > 31) throw new Error('Début du mois : entre 1 et 31.');
    const taken = isMain ? state.data.savings_accounts.some((a) => a.name === name) : name === mainAccount().name;
    if (taken) throw new Error('Ce nom de compte existe déjà.');
    if (isMain) {
      await check(sb.from('kv_settings').upsert({ key: 'main_account', value: { name, month_start: day } }, { onConflict: 'user_id,key' }));
    } else {
      const kind = form.querySelector('#a-kind').value;
      if (account && kind !== 'investissement' && accountTrades(account.id).length) {
        throw new Error('Ce compte contient des opérations boursières : il doit rester un compte investissement.');
      }
      const fields = { name, opening_cents: parseAmount(form.querySelector('#a-opening').value), month_start: day, kind,
        envelope: kind === 'investissement' ? form.querySelector('#a-envelope').value : '' };
      const moving = account && account.envelope !== fields.envelope && accountTrades(account.id).length;
      if (moving && account.envelope === BROKER) throw new Error('Ce compte contient des opérations PEA et compte-titres : garde « PEA + CTO ».');
      try {
        // Les compartiments d'abord : recommencer l'enregistrement remet tout en ordre après une coupure.
        if (moving && fields.envelope === BROKER) {
          await check(sb.from('trades').update({ envelope: account.envelope === 'PEA' ? 'PEA' : 'CTO' }).eq('account_id', account.id));
        }
        if (account) await check(sb.from('savings_accounts').update(fields).eq('id', account.id));
        else await check(sb.from('savings_accounts').insert({ id: newId(), ...fields }));
      } catch (e) {
        throw e.code === '23505' ? new Error('Ce nom de compte existe déjà.') : e;
      }
    }
    pendingMonthReset = true;
  });
  const kindSelect = $('#sheet-form').querySelector('#a-kind');
  if (kindSelect) {
    const showEnvelope = () => {
      const invest = kindSelect.value === 'investissement';
      $('#sheet-form').querySelector('#a-envelope-box').hidden = !invest;
      $('#sheet-form').querySelector('label[for="a-opening"]').textContent = invest ? 'Cash de départ (€), sans les titres' : 'Solde initial (€)';
    };
    kindSelect.addEventListener('change', showEnvelope);
    showEnvelope();
  }
  const del = $('#sheet-form').querySelector('#a-delete');
  if (del) {
    del.addEventListener('click', async () => {
      if (!confirm('Supprimer ce compte ?')) return;
      const form = $('#sheet-form');
      try {
        await check(sb.from('savings_accounts').delete().eq('id', account.id));
        closeSheet();
        await refresh(true);
      } catch (e) {
        form.querySelector('.error-text').textContent = e.code === '23503'
          ? 'Ce compte possède des opérations ou des virements. Supprime ou réaffecte-les avant de supprimer le compte.' : e.message;
      }
    });
  }
}

function balanceSheet() {
  const ref = balanceReference();
  openSheet(`
    <h3>Solde de référence</h3>
    <p class="hint" style="text-align:center">Indique ton solde à une date précise.<br>
      Les opérations suivantes actualiseront automatiquement le solde.</p>
    <label class="field" for="b-amount">Montant (€)</label>
    <input class="input big" id="b-amount" inputmode="decimal" autocomplete="off" value="${ref ? amountText(+ref.balance_cents) : ''}">
    <label class="field" for="b-date">Date du solde de référence</label>
    <input class="input" id="b-date" type="date" max="${todayIso()}" value="${ref ? ref.as_of : todayIso()}">
    <p class="error-text"></p>
    <div class="actions">
      <button type="button" class="secondary" data-close>Annuler</button>
      <button type="submit" class="primary">Enregistrer</button>
    </div>`, async (form) => {
    const amount = parseAmount(form.querySelector('#b-amount').value);
    const anchor = form.querySelector('#b-date').value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(anchor)) throw new Error('Date invalide.');
    if (anchor > todayIso()) throw new Error('La date de référence ne peut pas être dans le futur.');
    await loadAll(); // photographie à partir des données les plus récentes
    const baseline = {};
    for (const e of occurrences(anchor, addDays(todayIso(), 1), MAIN_ACCOUNT)) baseline[`${e.row.id}|${e.due}`] = signed(e);
    await check(sb.from('kv_settings').upsert(
      { key: 'balance', value: { balance_cents: amount, as_of: anchor, baseline_events: baseline, version: 3 } },
      { onConflict: 'user_id,key' }));
  });
}

function passwordSheet() {
  openSheet(`
    <h3>Changer le mot de passe</h3>
    <p class="hint" style="text-align:center">Valable aussi sur le PC.</p>
    <label class="field" for="p-current">Mot de passe actuel</label>
    <input class="input" id="p-current" type="password" autocomplete="current-password">
    <label class="field" for="p-new">Nouveau mot de passe</label>
    <input class="input" id="p-new" type="password" autocomplete="new-password">
    <label class="field" for="p-confirm">Confirmer le nouveau mot de passe</label>
    <input class="input" id="p-confirm" type="password" autocomplete="new-password">
    <p class="error-text"></p>
    <div class="actions">
      <button type="button" class="secondary" data-close>Annuler</button>
      <button type="submit" class="primary">Changer</button>
    </div>`, async (form) => {
    const current = form.querySelector('#p-current').value;
    const password = form.querySelector('#p-new').value;
    if (!current || !password) throw new Error('Remplis tous les champs.');
    if (password.length < 6) throw new Error('Le nouveau mot de passe doit faire au moins 6 caractères.');
    if (password !== form.querySelector('#p-confirm').value) throw new Error('Les deux nouveaux mots de passe ne correspondent pas.');
    const { error: authError } = await sb.auth.signInWithPassword({ email: state.email, password: current });
    if (authError) throw new Error('Le mot de passe actuel est incorrect.');
    const { error } = await sb.auth.updateUser({ password });
    if (error) {
      const text = (error.message || '').toLowerCase();
      if (text.includes('different')) throw new Error("Le nouveau mot de passe doit être différent de l'ancien.");
      if (text.includes('least') || text.includes('weak')) throw new Error('Mot de passe trop faible : au moins 6 caractères.');
      throw new Error(error.message);
    }
    toast('Mot de passe changé.');
  });
}

let toastTimer = null;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

// ------------------------------------------------------------- événements
document.addEventListener('click', async (event) => {
  const t = event.target;
  if (t.closest('[data-close]')) { closeSheet(); return; }
  const tab = t.closest('#tabs button');
  if (tab) { state.tab = tab.dataset.tab; window.scrollTo(0, 0); render(); return; }
  if (t.closest('#fab')) { transactionSheet(null); return; }
  if (t.closest('#sync')) { refresh(true); return; }
  if (t.closest('#balance')) {
    if (state.account === MAIN_ACCOUNT) balanceSheet();
    else accountSheet(state.data.savings_accounts.find((a) => a.id === state.account));
    return;
  }
  if (t.closest('#add-trade')) { tradeSheet(); return; }
  const period = t.closest('[data-period]');
  if (period) { state.period = period.dataset.period; render(); return; }
  const part = t.closest('[data-part]');
  if (part) { state.part = part.dataset.part; render(); return; }
  const tradeRow = t.closest('[data-trade]');
  if (tradeRow) { tradeSheet(state.data.trades.find((x) => x.id === Number(tradeRow.dataset.trade))); return; }
  const held = t.closest('[data-instrument]');
  if (held) { quoteSheet(instrumentOf(Number(held.dataset.instrument))); return; }
  if (t.closest('#add-account')) { accountSheet(); return; }
  if (t.closest('#transfer')) { transferSheet(); return; }
  const pocket = t.closest('[data-pocket]');
  if (pocket) { transferSheet(null, null, Number(pocket.dataset.pocket)); return; }
  if (t.closest('#upcoming')) { upcomingSheet(); return; }
  if (t.closest('#today')) { state.selected = currentMonth(); render(); return; }
  if (t.closest('#add-fixed')) { fixedSheet(); return; }
  const logo = t.closest('[data-logo]');
  if (logo) {
    try { localStorage.setItem('kompte-logo', logo.dataset.logo); } catch (e) { /* stockage indisponible */ }
    applyLogo(); render();
    return;
  }
  if (t.closest('#password-change')) { passwordSheet(); return; }
  if (t.closest('#logout')) {
    if (!confirm('Se déconnecter de Kompte sur ce téléphone ?')) return;
    await sb.auth.signOut();
    try { localStorage.removeItem('kompte-cache'); } catch (e) { /* rien */ }
    state.data = null;
    state.email = '';
    renderLogin();
    return;
  }
  const month = t.closest('[data-month]');
  if (month) { state.selected = monthShift(state.selected + '-01', +month.dataset.month).slice(0, 7); render(); return; }
  const fixed = t.closest('[data-fixed]');
  if (fixed) {
    const group = state.data.fixed_groups.find((g) => g.id === Number(fixed.dataset.fixed));
    if (group) fixedEditSheet(group);
    return;
  }
  const row = t.closest('[data-item]');
  if (row) {
    const id = Number(row.dataset.item);
    if (id < 0) { fixedNoteSheet(-id, row.dataset.due); return; }
    const item = state.data.items.find((i) => i.id === id);
    if (!item) return;
    if (state.data.savings_transfers.some((tr) => tr.item_id === id)) transferSheet(item, row.dataset.due);
    else transactionSheet(item, row.dataset.due);
    return;
  }
  const account = t.closest('[data-account]');
  if (account) {
    const id = account.dataset.account;
    accountSheet(id === 'main' ? 'main' : state.data.savings_accounts.find((a) => a.id === Number(id)));
  }
});

document.addEventListener('toggle', (event) => {
  if (event.target.classList && event.target.classList.contains('planned')) state.plannedOpen = event.target.open;
}, true);

document.addEventListener('change', (event) => {
  if (event.target.id === 'account') {
    const wasCurrent = state.selected === currentMonth();
    state.account = event.target.value === '' ? MAIN_ACCOUNT : Number(event.target.value);
    if (wasCurrent) state.selected = currentMonth();
    render();
  } else if (event.target.id === 'category-filter') {
    state.category = event.target.value;
    render();
  }
});

let searchTimer = null;
document.addEventListener('input', (event) => {
  if (event.target.id !== 'search') return;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.query = event.target.value.trim();
    const pos = event.target.selectionStart;
    render();
    const input = $('#search');
    input.focus();
    input.setSelectionRange(pos, pos);
  }, 300);
});

document.addEventListener('submit', async (event) => {
  if (event.target.id !== 'login') return;
  event.preventDefault();
  const email = $('#email').value.trim();
  const password = $('#password').value;
  const error = $('#login-error');
  if (!email || !password) { error.textContent = 'Saisis ton e-mail et ton mot de passe.'; return; }
  error.textContent = '';
  const { data, error: authError } = await sb.auth.signInWithPassword({ email, password });
  if (authError) {
    error.textContent = /invalid/i.test(authError.message) ? 'E-mail ou mot de passe incorrect.' : authError.message;
    return;
  }
  state.tab = 'dashboard';
  startApp(data.session);
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.email) refresh();
});

function startApp(session) {
  state.email = session.user.email;
  $('#tabs').hidden = false;
  if (state.data) state.selected = currentMonth();
  else pendingMonthReset = true;
  render();
  refresh(state.data === null);
}

async function boot() {
  applyLogo();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  const { data } = await sb.auth.getSession();
  if (!data.session) { renderLogin(); return; }
  try {
    const cache = JSON.parse(localStorage.getItem('kompte-cache') || 'null');
    // Un cache d'une ancienne version (table manquante) est ignoré.
    if (cache && cache.email === data.session.user.email && Object.keys(TABLES).every((t) => cache.data[t])) {
      state.data = cache.data;
      state.version = cache.version;
    }
  } catch (e) { /* cache illisible : on recharge */ }
  startApp(data.session);
}

setInterval(() => { if (document.visibilityState === 'visible' && state.email) refresh(); }, POLL_MS);
boot();
