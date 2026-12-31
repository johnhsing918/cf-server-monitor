#!/usr/bin/env node
import { execSync } from 'child_process';
import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';
import { addSriToHtml } from './sri.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');
const distDir = path.join(rootDir, 'dist');

console.log('Cleaning dist directory...');
if (fs.existsSync(distDir)) {
  fs.removeSync(distDir);
}

console.log('Building frontend...');
execSync('npx vite build', { cwd: rootDir, stdio: 'inherit' });

console.log('Copying static assets...');
if (fs.existsSync(publicDir)) {
  fs.copySync(publicDir, distDir, { overwrite: false });
  console.log('Copied all static assets');
}

// Decode text-stored intro media (snapshot pushes are UTF-8 only)
for (const [src, dst] of [['intro.mp4.b64','koala/intro.mp4'],['intro-poster.jpg.b64','koala/intro-poster.jpg']]) {
  const srcPath = path.join(rootDir, 'assets-src', src);
  if (fs.existsSync(srcPath)) {
    const out = path.join(distDir, dst);
    fs.ensureDirSync(path.dirname(out));
    fs.writeFileSync(out, Buffer.from(fs.readFileSync(srcPath, 'utf8').replace(/\s/g, ''), 'base64'));
  }
}

// Splash 1080p60 stored as split base64 parts (push size limits)
{
  let b64 = '';
  for (let i = 0; ; i++) {
    const part = path.join(rootDir, 'assets-src', 'splash-1080p60.mp4.b64.part' + i);
    if (!fs.existsSync(part)) break;
    b64 += fs.readFileSync(part, 'utf8').replace(/\s/g, '');
  }
  if (b64) {
    const out = path.join(distDir, 'koala/splash-1080p60.mp4');
    fs.ensureDirSync(path.dirname(out));
    fs.writeFileSync(out, Buffer.from(b64, 'base64'));
  }
}

// 重命名为 dashboard.html，避免 ASSETS 直接拦截首页
const indexHtmlPath = path.join(distDir, 'index.html');
const dashboardHtmlPath = path.join(distDir, 'dashboard.html');
if (fs.existsSync(indexHtmlPath)) {
  fs.renameSync(indexHtmlPath, dashboardHtmlPath);
  console.log('Renamed index.html → dashboard.html');
}

// SRI: pin every local script/stylesheet in dashboard.html to the bytes just
// written to dist/ (external dynamic fonts are exempt, see scripts/sri.js).
if (fs.existsSync(dashboardHtmlPath)) {
  const { html, applied, exemptExternal } = addSriToHtml(fs.readFileSync(dashboardHtmlPath, 'utf8'), distDir);
  fs.writeFileSync(dashboardHtmlPath, html);
  console.log(`SRI applied to ${applied.length} local assets: ${applied.join(', ')}`);
  console.log(`SRI exempt external dynamic: ${exemptExternal.join(', ')}`);
}

console.log('Build complete!');
