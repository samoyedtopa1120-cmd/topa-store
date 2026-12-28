#!/usr/bin/env node
// 依 site/store.json（手動設定）＋ docs/data/myacg-products.json（爬蟲結果）產生網站資料：
//   docs/data/store.js      商店頁（docs/index.html）與訂單頁使用的 window.STORE / window.CAMPAIGN
//   docs/data/catalog.json  Apps Script 下單時讀取的商品與價格（只含計價需要的欄位）
//
//   node tools/build-site.mjs           # 產生；內容沒變就不改寫
//   node tools/build-site.mjs --check   # 只檢查設定，不寫檔
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { optimizedPath } from './optimize-images.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = path.join(ROOT, 'site/store.json');
const MYACG = path.join(ROOT, 'docs/data/myacg-products.json');
const OUT_JS = path.join(ROOT, 'docs/data/store.js');
const OUT_CATALOG = path.join(ROOT, 'docs/data/catalog.json');
const SHIP_TYPES = ['超商', '宅配', '面交', '免運送'];

const config = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
const myacg = JSON.parse(fs.readFileSync(MYACG, 'utf8'));
const byGid = new Map(myacg.products.map((p) => [String(p.gid), p]));
// 用任一規格編號都能找到商品（規格售完時買動漫可能改用另一個規格編號代表整個商品）
const findProduct = (gid) => {
  const all = myacg.products.filter((p) => String(p.gid) === gid || p.variants.some((v) => String(v.gid) === gid));
  return all.find((p) => !p.missing) || all[0];
};
const problems = [];
const warn = (m) => console.error('[build] 注意：' + m);
const fail = (m) => problems.push(m);

const S = config.store;
const cleanTitle = (t) => String(t || '').replace(/^【多帕】/, '').trim();

// ---------------------------------------------------------------- 驗證商店設定

if (!/^[A-Za-z0-9_-]{1,40}$/.test(S.id || '')) fail('store.id 只能用英數字、- 或 _');
if (!/^[A-Z0-9]{4}$/.test(S.orderPrefix || '')) fail('store.orderPrefix 必須剛好 4 碼大寫英數字');
if (!Array.isArray(S.shipping) || !S.shipping.length) fail('store.shipping 至少要有一種取貨方式');
for (const m of S.shipping || []) {
  if (!m.name) fail('取貨方式缺少 name');
  if (!SHIP_TYPES.includes(m.type)) fail(`取貨方式「${m.name}」的 type 必須是 ${SHIP_TYPES.join(' / ')}`);
  if (m.mailOnly && m.type !== '宅配') fail(`取貨方式「${m.name}」設了 mailOnly，type 必須是 宅配（要填收件地址）`);
  if (!(Number(m.fee) >= 0)) fail(`取貨方式「${m.name}」的 fee 必須是 0 以上的數字`);
}

// ---------------------------------------------------------------- 周邊

// 歌單放在自己網站時（相對路徑），順便檢查格式和圖片有沒有缺
if (S.songsUrl && !/^https:\/\//.test(S.songsUrl)) {
  try {
    const pics = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', S.songsUrl), 'utf8'))
      .flatMap((v) => [v.thumbnail, ...(v.options || []).map((o) => o.thumbnail)]);
    pics.filter((x) => x && !/^https:/.test(x) && !fs.existsSync(path.join(ROOT, 'docs', x))).forEach((x) => fail(`歌單 ${S.songsUrl} 的圖片不存在：docs/${x}`));
  } catch (err) { fail(`歌單 ${S.songsUrl} 讀取失敗：${err.message}`); }
}

const skus = new Map();
const prefixes = new Set([S.orderPrefix]);
const collections = [];
const legacy = [];

for (const c of config.collections || []) {
  // 不在買動漫上的周邊：自己寫 id 和 products，轉成和買動漫資料一樣的格式往下處理
  const own = Array.isArray(c.products);
  if (own && !/^[A-Za-z0-9_-]{1,40}$/.test(c.id || '')) { fail(`自訂周邊「${c.title || ''}」的 id 只能用英數字、- 或 _`); continue; }
  const gid = own ? c.id : String(c.myacgGid || '');
  const src = own
    ? { title: c.title, description: '', variants: c.products.map((p) => ({ gid: p.sku, name: p.name, price: p.price, stock: null })) }
    : findProduct(gid);
  if (!src) { warn(`買動漫資料裡找不到商品 ${gid}（可能已下架），略過`); continue; }
  if (src.missing) warn(`商品 ${gid}（${src.title}）這次在買動漫找不到，沿用上次的資料`);
  if (src.stale) warn(`商品 ${gid}（${src.title}）這次抓取失敗，沿用上次的資料`);
  const title = c.title || cleanTitle(src.title);
  const vcfg = own ? Object.fromEntries(c.products.map((p) => [p.sku, p])) : c.variants || {};
  const products = [];
  for (const v of src.variants) {
    const o = vcfg[v.gid] || {};
    if (o.hidden) continue;
    const sku = o.sku || 'G' + v.gid;
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(sku)) fail(`商品代碼「${sku}」只能用英數字、- 或 _`);
    if (o.limit != null && !(Number.isInteger(o.limit) && o.limit > 0)) fail(`${title}「${o.name || v.name}」的 limit 必須是正整數`);
    if (o.delivery != null && !['mail', 'digital'].includes(o.delivery)) fail(`${title}「${o.name || v.name}」的 delivery 只能是 mail 或 digital`);
    if (o.song && !S.songsUrl) fail(`${title}「${o.name || v.name}」設了 song，要填 store.songsUrl`);
    if (skus.has(sku)) fail(`商品代碼 ${sku} 重複（${skus.get(sku)}、${title}）`);
    skus.set(sku, title);
    const price = o.price != null ? Number(o.price) : Number(v.price);
    if (!(price >= 0)) { fail(`${title}「${v.name}」沒有價格`); continue; }
    products.push({
      sku,
      gid: v.gid,
      name: o.name || v.name || title,
      desc: o.desc || '',
      price,
      badge: o.badge || '',
      image: o.image || v.imageLocal || '',
      soldOut: o.soldOut != null ? !!o.soldOut : !!(S.soldOutWhenMyacgEmpty && v.stock != null && Number(v.stock) === 0),
      maxQty: Number(o.maxQty) || 0,
      sign: typeof o.sign === 'string' ? o.sign : !!o.sign, // 詢問要不要 To 簽；填文字就用來取代題目裡的「明信片」
      song: typeof o.song === 'string' ? o.song : !!o.song, // 每張選一首 Cover 歌曲；填文字 = 只列歌單裡同一種 type 的差分
      delivery: o.delivery || '', // mail = 單買時可用平信 / 掛號；digital = 電子版，不用寄
      limit: Number(o.limit) || 0 // 限量總數，0 = 不限；剩餘數量由後端依「已付款」訂單計算
    });
  }
  if (!products.length) { warn(`${title} 沒有可販售的規格，略過`); continue; }
  const prices = products.map((p) => p.price);
  const col = {
    id: own ? gid : 'g' + gid,
    title,
    summary: c.summary || '',
    // 圖庫：store.json 的 images ＞ heroImage（單張）＞ 買動漫的所有商品圖
    images: (c.images && c.images.length ? c.images
      : c.heroImage ? [c.heroImage]
      : (src.imagesLocal && src.imagesLocal.length ? src.imagesLocal : [src.imageLocal || src.image].filter(Boolean))),
    image: '',
    imageAlt: c.heroAlt || title,
    description: c.description != null ? c.description : src.description || '',
    descriptionOpen: !!c.descriptionOpen,
    statusLabel: c.statusLabel || '',
    highlight: !!c.highlight,
    coverFromSongs: !!c.coverFromSongs, // Banner 放歌單裡所有 Cover，縮圖隨機一張（讀不到才用 images）
    opens: c.opens || '',
    deadline: c.deadline || '',
    hidden: !!c.hidden,
    priceMin: Math.min(...prices),
    priceMax: Math.max(...prices),
    products
  };
  // 周邊按鈕上圓形縮圖用的圖（不填就用圖庫第一張）
  col.thumbnail = optimized(c.thumbnail || col.images[0] || '', 't160');
  // 網頁上改用壓縮版（tools/optimize-images.mjs 產生；沒有壓縮版就用原圖）
  col.images = col.images.map((img) => optimized(img, 'w1200'));
  col.image = col.images[0] || '';
  collections.push(col);

  if (c.legacyCampaign) {
    const l = c.legacyCampaign;
    if (!/^[A-Z0-9]{4}$/.test(l.orderPrefix || '')) fail(`${title} 的 legacyCampaign.orderPrefix 必須剛好 4 碼`);
    if (prefixes.has(l.orderPrefix)) fail(`訂單前綴 ${l.orderPrefix} 重複`);
    prefixes.add(l.orderPrefix);
    legacy.push({ id: l.id, title, orderPrefix: l.orderPrefix, products });
  }
}

if (problems.length) {
  console.error('[build] 設定有誤，未產生檔案：\n  - ' + problems.join('\n  - '));
  process.exit(1);
}
if (args('--check')) { console.error(`[build] 設定正確：${collections.length} 個周邊、${skus.size} 個商品`); process.exit(0); }

// ---------------------------------------------------------------- 輸出

const payment = {
  paymentMode: S.paymentMode === 'donate' ? 'donate' : 'aio',
  donateUrl: S.donateUrl || '',
  atmExpireDays: Number(S.atmExpireDays) || 1,
  cvsExpireMinutes: Number(S.cvsExpireMinutes) || 1440,
  ignorePayment: S.ignorePayment == null ? 'BARCODE' : String(S.ignorePayment),
  freeShippingOver: Number(S.freeShippingOver) || 0,
  shipping: S.shipping.map((m) => ({ name: m.name, type: m.type, fee: Number(m.fee), ...(m.mailOnly ? { mailOnly: true } : {}) }))
};
const lean = (products, group) => products.map((p) => ({ sku: p.sku, name: p.name, price: p.price, group, ...(p.limit ? { limit: p.limit } : {}), ...(p.delivery ? { delivery: p.delivery } : {}) }));

const catalog = {
  version: 1,
  campaigns: {
    [S.id]: {
      id: S.id, title: S.title, orderPrefix: S.orderPrefix, ...payment,
      products: collections.flatMap((c) => lean(c.products, c.title))
    },
    ...Object.fromEntries(legacy.map((l) => [l.id, {
      id: l.id, title: l.title, orderPrefix: l.orderPrefix, ...payment, products: lean(l.products, '')
    }]))
  }
};

const store = {
  id: S.id,
  title: S.title,
  formVersion: S.id + '@' + collections.map((c) => c.id).join('.'),
  gasUrl: config.site.gasUrl,
  baseUrl: config.site.baseUrl,
  paymentMode: payment.paymentMode,
  donateUrl: payment.donateUrl,
  shipping: payment.shipping,
  freeShippingOver: payment.freeShippingOver,
  maxQty: Number(S.maxQty) || 99,
  maxTotal: Number(S.maxTotal) || 0,
  notes: S.notes || [],
  agreeText: S.agreeText || '我已閱讀並接受以上內容',
  footer: S.footer || '',
  donationPicks: (S.donationPicks || []).filter((p) => p && p.label && [p.amount, p.roundTo].some((n) => Number.isInteger(n) && n > 0)),
  questions: S.questions || [],
  songsUrl: S.songsUrl || '',
  note: S.note || null,
  collections
};

const js = '/* 由 tools/build-site.mjs 自動產生，請勿直接修改；設定請改 site/store.json */\n' +
  'window.STORE = ' + JSON.stringify(store, null, 2) + ';\n' +
  '// 訂單狀態頁（thanks.html）共用的設定\n' +
  'window.CAMPAIGN = { id: window.STORE.id, gasUrl: window.STORE.gasUrl, paymentMode: window.STORE.paymentMode, donateUrl: window.STORE.donateUrl };\n';

let changed = 0;
for (const [file, content] of [[OUT_JS, js], [OUT_CATALOG, JSON.stringify(catalog, null, 2) + '\n']]) {
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (old === content) continue;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  changed++;
  console.error('[build] 已更新', path.relative(ROOT, file));
}
console.error(`[build] ${collections.length} 個周邊、${skus.size} 個商品${changed ? '' : '，內容沒有變動'}`);

/** 有壓縮版就用壓縮版（只處理網站內的相對路徑）。 */
function optimized(rel, kind) {
  if (!rel || /^https?:/.test(rel)) return rel;
  const opt = optimizedPath(rel, kind);
  return fs.existsSync(path.join(ROOT, 'docs', opt)) ? opt : rel;
}

function args(flag) { return process.argv.includes(flag); }
