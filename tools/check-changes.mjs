#!/usr/bin/env node
// 同步前檢查：比較這次爬到的買動漫資料和 GitHub 上一版（git HEAD），列出變動並標出需要確認的異常。
//   node tools/check-changes.mjs        結束碼 0 = 沒有異常；3 = 有需要確認的變動
//
// 需要確認的異常：
//   - 買動漫找不到 / 抓取失敗而沿用上次資料的商品
//   - 價格變成原本的一半以下，或兩倍以上
//   - 規格變少
//   - 原本有商品說明，這次變成空白
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const REL = 'docs/data/myacg-products.json';

const now = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
let before = { products: [] };
try {
  before = JSON.parse(execFileSync('git', ['show', 'HEAD:' + REL], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString());
} catch {}

const name = (p) => String(p.title || p.gid).replace(/^【[^】]*】/, '');
const vname = (v) => v.name || '（單一規格）';
// 用商品群組比對（規格售完時，買動漫可能改用另一個規格編號代表整個商品）
const key = (p) => (p.groupId && p.groupId !== '0' ? 'g' + p.groupId : String(p.gid));
const prev = new Map(before.products.map((p) => [key(p), p]));
const info = [];
const alerts = [];

for (const p of now.products) {
  const old = prev.get(key(p));
  if (p.missing) alerts.push(`買動漫賣場找不到「${name(p)}」，目前沿用上次的資料。若是你下架的，請在 site/store.json 設為 hidden 或刪除`);
  if (p.stale) alerts.push(`「${name(p)}」這次抓取失敗，目前沿用上次的資料`);
  if (!old) { info.push(`新增商品：${name(p)}（${p.variants.length} 個規格）`); continue; }
  if (p.missing || p.stale) continue;

  if (old.description && !p.description) alerts.push(`「${name(p)}」的商品說明變成空白（買動漫可能改版）`);
  if (p.variants.length < old.variants.length) {
    const gone = old.variants.filter((v) => !p.variants.some((x) => x.gid === v.gid)).map(vname);
    alerts.push(`「${name(p)}」的規格變少：${old.variants.length} → ${p.variants.length}（少了 ${gone.join('、')}）`);
  }
  for (const v of p.variants) {
    const ov = old.variants.find((x) => x.gid === v.gid);
    if (!ov) { info.push(`新增規格：${name(p)}「${vname(v)}」NT$${v.price}`); continue; }
    if (ov.price !== v.price) {
      const line = `價格變動：${name(p)}「${vname(v)}」NT$${ov.price} → NT$${v.price}`;
      const ratio = ov.price ? v.price / ov.price : Infinity;
      if (v.price == null || ratio <= 0.5 || ratio >= 2) alerts.push(line + '（變動很大，請確認）');
      else info.push(line);
    }
    if (ov.stock !== v.stock) info.push(`庫存：${name(p)}「${vname(v)}」${ov.stock} → ${v.stock}${v.stock === 0 ? '（售完）' : ''}`);
  }
}
for (const old of before.products) {
  if (!now.products.some((p) => key(p) === key(old))) info.push(`不再同步：${name(old)}（買動漫已無此商品，且商店沒有上架）`);
}

if (!info.length && !alerts.length) {
  console.log('買動漫資料沒有變動');
} else {
  if (info.length) console.log('變動：\n' + info.map((l) => '  ・' + l).join('\n'));
  if (alerts.length) console.log('\n⚠ 需要確認：\n' + alerts.map((l) => '  ・' + l).join('\n'));
}
process.exit(alerts.length ? 3 : 0);
