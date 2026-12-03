#!/usr/bin/env node
// 產生壓縮版圖片，加快網頁載入（原圖保留不動）：
//   docs/assets/opt/<路徑>.w1200.jpg   商品視窗圖庫用：長邊最多 1200px、品質 78
//   docs/assets/opt/<路徑>.t160.jpg    周邊按鈕圓形縮圖用：短邊 160px、品質 75
// 來源：docs/assets/myacg/、docs/img/、docs/*/img/ 裡的 jpg / png / webp。
// 已存在且比原圖新的就略過。使用 macOS 內建的 sips；沒有 sips 的環境（例如 GitHub Actions）會直接略過。
//
//   node tools/optimize-images.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOCS = path.join(ROOT, 'docs');
const OUT = path.join(DOCS, 'assets/opt');

/** 壓縮版的路徑（相對網站根目錄）。build-site.mjs 也用同一個規則。 */
export function optimizedPath(rel, kind) {
  return 'assets/opt/' + rel.replace(/[\\/]/g, '__').replace(/\.[^.]+$/, '') + '.' + kind + '.jpg';
}

function hasSips() {
  try { execFileSync('sips', ['--help'], { stdio: 'ignore' }); return true; } catch { return false; }
}

function sources() {
  const dirs = ['assets/myacg', 'img', ...fs.readdirSync(DOCS, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(DOCS, d.name, 'img'))).map((d) => d.name + '/img')];
  return [...new Set(dirs)].flatMap((d) => {
    const abs = path.join(DOCS, d);
    if (!fs.existsSync(abs)) return [];
    return fs.readdirSync(abs).filter((f) => /\.(jpe?g|png|webp)$/i.test(f)).map((f) => d + '/' + f);
  });
}

function size(file) {
  const out = execFileSync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file]).toString();
  return { w: Number(/pixelWidth: (\d+)/.exec(out)[1]), h: Number(/pixelHeight: (\d+)/.exec(out)[1]) };
}

function fresh(src, dest) {
  return fs.existsSync(dest) && fs.statSync(dest).mtimeMs >= fs.statSync(src).mtimeMs;
}

function main() {
  if (!hasSips()) { console.error('[optimize] 沒有 sips（非 macOS），略過圖片壓縮'); return; }
  fs.mkdirSync(OUT, { recursive: true });
  let made = 0, before = 0, after = 0;
  for (const rel of sources()) {
    const src = path.join(DOCS, rel);
    const { w, h } = size(src);
    const jobs = [
      // 圖庫：長邊最多 1200
      ['w1200', Math.max(w, h) > 1200 ? ['-Z', '1200'] : [], '70'],
      // 縮圖：短邊 160（圓形 72px 顯示，2 倍解析度夠用）
      ['t160', w <= h ? ['--resampleWidth', String(Math.min(w, 160))] : ['--resampleHeight', String(Math.min(h, 160))], '75']
    ];
    for (const [kind, resize, quality] of jobs) {
      const dest = path.join(DOCS, optimizedPath(rel, kind));
      if (fresh(src, dest) || fresh(src, dest + '.skip')) continue;
      execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', quality, ...resize, src, '--out', dest], { stdio: 'ignore' });
      // 沒有比原圖小就不留（網頁會直接用原圖），但保留一個空的記號檔避免每次重做
      if (fs.statSync(dest).size >= fs.statSync(src).size) { fs.writeFileSync(dest + '.skip', ''); fs.unlinkSync(dest); continue; }
      made++;
      before += fs.statSync(src).size;
      after += fs.statSync(dest).size;
    }
  }
  console.error(made
    ? `[optimize] 產生 ${made} 張壓縮圖（${Math.round(before / 1024)}KB → ${Math.round(after / 1024)}KB）`
    : '[optimize] 壓縮圖都是最新的');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
