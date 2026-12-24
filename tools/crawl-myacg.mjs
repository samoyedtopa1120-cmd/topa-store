#!/usr/bin/env node
// 買動漫（myacg.com.tw）賣場商品爬蟲：抓「薩摩耶之家」所有商品與規格，輸出 JSON。
//
//   node tools/crawl-myacg.mjs                     # 預設賣家 552667，輸出 docs/data/myacg-products.json
//   node tools/crawl-myacg.mjs --seller 552667
//   node tools/crawl-myacg.mjs --gid 7819462       # 只給商品編號，自動找出賣家
//   node tools/crawl-myacg.mjs --out path.json --limit 2
//   node tools/crawl-myacg.mjs --no-images        # 不下載圖片
//
// 所有圖片（商品圖庫、賣場縮圖、規格圖）都會下載到 docs/assets/myacg/（檔名沿用買動漫的檔名，已存在就不重抓），
// 商品資料裡的 imageLocal 是相對於網站根目錄的路徑。
//
// 禮貌規則：
//   - 先讀 robots.txt，只抓允許的路徑，請求間隔 = max(Crawl-delay, 5) 秒
//   - 每一頁只抓一次，失敗最多重試 2 次
//   - 只有商品內容有變動時才改寫輸出檔（每日排程不會因為時間戳產生空 commit）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'https://www.myacg.com.tw';
const UA = 'Mozilla/5.0 (compatible; topa-store-sync/1.0; +https://github.com/samoyedtopa1120-cmd/topa-store)';

const args = parseArgs(process.argv.slice(2));
const OUT = path.resolve(ROOT, args.out || 'docs/data/myacg-products.json');
const LIMIT = Number(args.limit) || Infinity;
const MIN_DELAY_MS = 5000;
const IMAGE_DIR = path.join(ROOT, 'docs/assets/myacg');
const DOWNLOAD_IMAGES = !args['no-images'];

// ---------------------------------------------------------------- 工具

function parseArgs(list) {
  const out = {};
  for (let i = 0; i < list.length; i++) {
    if (list[i].startsWith('--')) out[list[i].slice(2)] = list[i + 1] && !list[i + 1].startsWith('--') ? list[++i] : true;
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error('[crawl]', ...a);

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');
}

/** HTML 片段轉純文字：<br>、</p>、</li> 變換行，其餘標籤拿掉。 */
function htmlToText(html) {
  return decodeEntities(String(html || '')
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, '')
    .replace(/\s*[\r\n]+\s*/g, ' ') // 原始碼裡的換行在 HTML 只是空白
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|dd|dt|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .split('\n').map((l) => l.replace(/[ \t ]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();
}

const first = (re, s, i = 1) => { const m = re.exec(s); return m ? m[i] : ''; };
const text = (re, s) => htmlToText(first(re, s));

// ---------------------------------------------------------------- robots.txt 與限速

let delayMs = MIN_DELAY_MS;
let rules = [];
let lastRequest = 0;

async function loadRobots() {
  const res = await fetch(BASE + '/robots.txt', { headers: { 'User-Agent': UA } });
  if (!res.ok) { log('robots.txt', res.status, '→ 視為全部允許'); return; }
  let inStar = false;
  for (const raw of (await res.text()).split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'user-agent') inStar = val === '*';
    else if (inStar && key === 'crawl-delay') delayMs = Math.max(MIN_DELAY_MS, Number(val) * 1000 || 0);
    else if (inStar && (key === 'allow' || key === 'disallow') && val) rules.push({ allow: key === 'allow', path: val });
  }
  log(`robots.txt：${rules.length} 條規則，請求間隔 ${delayMs / 1000} 秒`);
}

/** 最長比對優先（Allow 與 Disallow 同長時 Allow 優先），支援 * 與 $。 */
function allowed(urlPath) {
  let best = null;
  for (const r of rules) {
    const re = new RegExp('^' + r.path.replace(/[.+?^${}()|[\]\\]/g, (c) => (c === '$' ? '$' : '\\' + c)).replace(/\*/g, '.*'));
    if (re.test(urlPath) && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow))) best = r;
  }
  return !best || best.allow;
}

async function request(url, { method = 'GET', body, referer, json = false } = {}) {
  const u = new URL(url, BASE);
  if (u.origin === BASE && !allowed(u.pathname + u.search)) throw new Error('robots.txt 不允許：' + u.pathname);
  for (let attempt = 0; ; attempt++) {
    const wait = lastRequest + delayMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequest = Date.now();
    try {
      const res = await fetch(u, {
        method,
        body,
        headers: {
          'User-Agent': UA,
          'Accept-Language': 'zh-TW,zh;q=0.9',
          ...(referer ? { Referer: referer } : {}),
          ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' } : {})
        },
        signal: AbortSignal.timeout(30000)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const t = await res.text();
      return json ? JSON.parse(t) : t;
    } catch (err) {
      if (attempt >= 2) throw new Error(`${u.pathname}${u.search}：${err.message}`);
      log('重試', u.pathname, err.message);
    }
  }
}

/** 下載圖片到 docs/assets/myacg/；已存在就略過。回傳相對網站根目錄的路徑。 */
async function downloadImage(url) {
  if (!url || /gt_good_no_pic|g_diable/.test(url)) return null;
  const name = path.basename(new URL(url).pathname).replace(/[^A-Za-z0-9._-]/g, '_');
  const dest = path.join(IMAGE_DIR, name);
  const rel = 'assets/myacg/' + name;
  if (fs.existsSync(dest)) return rel;
  if (!DOWNLOAD_IMAGES) return null;
  const wait = lastRequest + delayMs - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequest = Date.now();
  const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: BASE + '/' }, signal: AbortSignal.timeout(60000) });
  if (!res.ok || !/^image\//.test(res.headers.get('content-type') || '')) throw new Error(`圖片下載失敗 ${res.status}：${url}`);
  fs.mkdirSync(IMAGE_DIR, { recursive: true });
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  log('下載圖片', rel);
  return rel;
}

// ---------------------------------------------------------------- 賣場清單

async function findSellerByGid(gid) {
  const html = await request(`/goods_detail.php?gid=${gid}`);
  const seller = first(/seller_market\.php\?seller=(\d+)/, html);
  if (!seller) throw new Error('商品頁找不到賣家');
  return seller;
}

async function listSellerGoods(seller) {
  const referer = `${BASE}/seller_market.php?seller=${seller}`;
  const seen = new Map();
  for (let page = 1; page <= 50; page++) {
    const html = await request(`/seller_market_show_act.php?show_v1=listv1&seller=${seller}&pageID=${page}`, { referer });
    if (html.includes('無法搜尋到您想要的商品')) break;
    const cards = html.split(/<li class="list_content"/).slice(1);
    let added = 0;
    for (const card of cards) {
      const gid = first(/goods_detail\.php\?gid=(\d+)/, card);
      if (!gid || seen.has(gid)) continue;
      seen.set(gid, {
        gid,
        listPrice: text(/class="price_onInformation"[^>]*>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/, card),
        thumbnail: first(/data-original="([^"]+)"/, card).replace(/\?.*$/, ''),
        sales: Number(first(/sales_symbol[^>]*>:<\/span>\s*([\d,]+)/, card).replace(/,/g, '')) || 0
      });
      added++;
    }
    log(`清單第 ${page} 頁：${added} 個新商品`);
    if (!added) break;
  }
  return [...seen.values()];
}

// ---------------------------------------------------------------- 商品頁與規格

function parseDetail(html, gid) {
  const title = decodeEntities(first(/<title>([\s\S]*?)<\/title>/, html)).split(' | ')[0].trim();
  const summary = (label) => text(new RegExp(`<p class="fw_900[^"]*">${label}</p>\\s*<p[^>]*>([\\s\\S]*?)</p>`), html);
  const pickupBlock = first(/data-online="pickup_method_web">([\s\S]*?)<\/ul>/, html);
  return {
    gid,
    url: `${BASE}/goods_detail.php?gid=${gid}`,
    title,
    groupId: first(/var g_gg_id = (\d+);/, html) || '0',
    seller: {
      id: first(/seller_market\.php\?seller=(\d+)/, html),
      name: decodeEntities(first(/<meta name="keywords" content="([^|"]+)\|/, html)).trim()
    },
    category: summary('分類'),
    listedAt: text(/data-online="added_time"[^>]*>([\s\S]*?)<\/p>/, html),
    lastEditedAt: text(/data-online="last_edit_page"[^>]*>([\s\S]*?)<\/p>/, html),
    publishAmount: Number(summary('刊登數量')) || null,
    buyRule: text(/data-online="rule">([\s\S]*?)<\/p>/, html),
    pickup: [...pickupBlock.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((m) => htmlToText(m[1])).filter(Boolean),
    // 商品圖庫：頁面上每張圖都是一個 <div class="_main_pic" data-pic="…">
    images: [...new Set([...html.matchAll(/class="_main_pic" data-pic="([^"]+)"/g)].map((m) => m[1]))],
    image: first(/class="_main_pic" data-pic="([^"]+)"/, html) || first(/<meta property="og:image" content="([^"]+)"/, html),
    // 頁面 CSS 也有 [data-ui="product_details"]，要比對 <div 開頭的那個
    description: text(/<div data-ui="product_details"[^>]*>([\s\S]*?)<!-- product_details end -->/, html)
  };
}

// loaded = false：第一次載入（回傳規格清單）；true：切換規格時呼叫（回傳該規格的價格）
async function specApi(gid, groupId, loaded = false) {
  const body = new URLSearchParams({ act: 'finish_load', gid, g_gg_id: groupId, goods_version: 'v1', load_finsh: loaded ? '1' : '0' });
  return request('/goods_detail_spec_api.php', { method: 'POST', body, referer: `${BASE}/goods_detail.php?gid=${gid}`, json: true });
}

const priceOf = (spec) => Number(first(/content="(\d+)"/, spec.my_price_x1 || '')) || null;
/** g_overage 有時是物件、有時是 JSON 字串：{ "g商品編號": 庫存 } */
const stockOf = (spec, gid) => {
  let o = spec.g_overage;
  if (typeof o === 'string') { try { o = JSON.parse(o); } catch { o = null; } }
  const n = o && typeof o === 'object' ? Number(o['g' + gid]) : NaN;
  return Number.isFinite(n) ? n : null;
};

async function crawlProduct(gid) {
  // 測試用：CRAWL_SIMULATE_FAIL=商品編號（逗號分隔）模擬抓取失敗
  if ((process.env.CRAWL_SIMULATE_FAIL || '').split(',').includes(String(gid))) throw new Error('模擬抓取失敗');
  const html = await request(`/goods_detail.php?gid=${gid}`);
  const p = parseDetail(html, gid);
  let main = await specApi(gid, p.groupId);
  if (priceOf(main) == null) main = { ...main, ...(await specApi(gid, p.groupId, true)) };

  // 規格：每個規格在買動漫是獨立的商品編號，價格 / 庫存要逐一查
  const specHtml = main.my_new_spec_item_show || '';
  const items = [...specHtml.matchAll(/<div class="spec_[^"]*"\s+data_item_gid="(\d+)"[\s\S]*?data_mid_img="([^"]*)"[\s\S]*?data_g_amount\s*=\s*"(\d+)"[\s\S]*?<div class="no_sel"[^>]*>([\s\S]*?)<\/div>/g)];
  const variants = [];
  for (const [, vgid, img, amount, name] of items) {
    const spec = vgid === String(gid) ? main : await specApi(vgid, p.groupId, true);
    variants.push({
      gid: vgid,
      name: htmlToText(name),
      price: priceOf(spec),
      stock: stockOf(spec, vgid) ?? Number(amount),
      image: /gt_good_no_pic/.test(img) ? null : img || null
    });
  }
  if (!variants.length) {
    variants.push({ gid: String(gid), name: '', price: priceOf(main), stock: stockOf(main, gid), image: null });
  }
  p.variants = variants;
  const prices = variants.map((v) => v.price).filter((n) => n != null);
  p.priceMin = prices.length ? Math.min(...prices) : null;
  p.priceMax = prices.length ? Math.max(...prices) : null;
  p.priceRange = p.priceMin == null ? null : p.priceMin === p.priceMax ? String(p.priceMin) : `${p.priceMin}~${p.priceMax}`;
  p.totalStock = variants.reduce((a, v) => a + (Number(v.stock) || 0), 0);
  p.soldOut = p.totalStock === 0;

  // 圖片：商品圖庫全部下載
  if (!p.images.length && p.image) p.images = [p.image];
  p.imagesLocal = [];
  for (const url of p.images) {
    const local = await downloadImage(url).catch((err) => { log(err.message); return null; });
    if (local) p.imagesLocal.push(local);
  }
  p.imageLocal = p.imagesLocal[0] || null;
  // 規格圖：全部備份一份（是否在網頁上顯示由 build-site 決定）
  for (const v of variants) {
    v.imageLocal = v.image ? await downloadImage(v.image).catch((err) => { log(err.message); return null; }) : null;
  }
  return p;
}

// ---------------------------------------------------------------- 主程式

async function main() {
  await loadRobots();
  const seller = String(args.seller || (args.gid ? await findSellerByGid(args.gid) : '552667'));
  log('賣家', seller);

  // 測試用：CRAWL_SIMULATE_MISSING=商品編號（逗號分隔）模擬買動漫賣場找不到這些商品
  const hide = (process.env.CRAWL_SIMULATE_MISSING || '').split(',').filter(Boolean);
  const list = (await listSellerGoods(seller)).filter((i) => !hide.includes(String(i.gid))).slice(0, LIMIT);
  log(`共 ${list.length} 個商品，開始抓商品頁（約 ${Math.ceil(list.length * 3 * delayMs / 60000)} 分鐘）`);

  // 上次的資料：單一商品抓失敗、或在買動漫上找不到時，沿用上次的內容，避免周邊從商店消失
  let previous = null;
  try { previous = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch {}
  const prevByGid = new Map(((previous && previous.products) || []).map((p) => [String(p.gid), p]));
  const configured = new Set();
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'site/store.json'), 'utf8'));
    for (const c of cfg.collections || []) if (!c.hidden && c.myacgGid) configured.add(String(c.myacgGid));
  } catch {}
  const clean = (p) => { const { stale, missing, ...rest } = p; return rest; };

  const products = [];
  const errors = [];
  let fresh = 0;
  for (const item of list) {
    try {
      const p = await crawlProduct(item.gid);
      const thumbnailLocal = await downloadImage(item.thumbnail).catch((err) => { log(err.message); return null; });
      products.push({ ...p, thumbnail: item.thumbnail || null, thumbnailLocal, sales: item.sales, listPrice: item.listPrice });
      fresh++;
      log(`✓ ${item.gid} ${p.title}（${p.variants.length} 個規格）`);
    } catch (err) {
      errors.push({ gid: item.gid, error: err.message });
      const prev = prevByGid.get(String(item.gid));
      if (prev) {
        products.push({ ...clean(prev), stale: true });
        log(`✗ ${item.gid} 抓取失敗，沿用上次的資料：${err.message}`);
      } else {
        log(`✗ ${item.gid} ${err.message}`);
      }
    }
  }
  if (!fresh) throw new Error('一個商品都沒抓到（買動漫可能改版或連不上），不更新輸出檔');

  // 商店有上架、但這次在買動漫賣場清單裡找不到的商品：保留上次的資料並提醒。
  // 注意：同一個商品的規格售完時，買動漫可能改用另一個規格的編號代表整個商品，
  // 所以任一規格編號或同一個商品群組（groupId）有出現，就不算找不到。
  const listed = new Set();
  const groups = new Set();
  for (const p of products) {
    listed.add(String(p.gid));
    p.variants.forEach((v) => listed.add(String(v.gid)));
    if (p.groupId && p.groupId !== '0') groups.add(String(p.groupId));
  }
  for (const gid of configured) {
    const prev = prevByGid.get(gid);
    if (listed.has(gid) || !prev) continue;
    if (prev.groupId && prev.groupId !== '0' && groups.has(String(prev.groupId))) continue;
    products.push({ ...clean(prevByGid.get(gid)), missing: true });
    log(`⚠ 買動漫賣場找不到商品 ${gid}（${prevByGid.get(gid).title}），先沿用上次的資料。` +
      '如果是你下架的，請在 site/store.json 把它設為 "hidden": true 或刪除');
  }

  const data = {
    source: `${BASE}/seller_market.php?seller=${seller}`,
    seller: { id: seller, name: (products.find((p) => !p.stale && !p.missing) || products[0]).seller.name },
    count: products.length,
    products,
    errors
  };

  // 內容沒變就不改寫（避免產生只有時間戳的 commit）
  const strip = (d) => d && JSON.stringify({ ...d, crawledAt: undefined });
  if (previous && strip(previous) === strip(data)) {
    log('內容沒有變動，不改寫', path.relative(ROOT, OUT));
    return;
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ crawledAt: new Date().toISOString(), ...data }, null, 2) + '\n');
  log(`已寫入 ${path.relative(ROOT, OUT)}：${products.length} 個商品${errors.length ? `，${errors.length} 個失敗` : ''}`);
  if (errors.length) process.exitCode = 2;
}

main().catch((err) => {
  log('失敗：', err.message, err.cause ? `（${err.cause.code || ''} ${err.cause.message || err.cause}）` : '');
  process.exit(1);
});
