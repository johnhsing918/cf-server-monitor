#!/usr/bin/env node
import { execSync } from 'child_process';
import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';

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

// 重命名为 dashboard.html，避免 ASSETS 直接拦截首页
const indexHtmlPath = path.join(distDir, 'index.html');
const dashboardHtmlPath = path.join(distDir, 'dashboard.html');
if (fs.existsSync(indexHtmlPath)) {
  fs.renameSync(indexHtmlPath, dashboardHtmlPath);
  console.log('Renamed index.html → dashboard.html');
}

console.log('Build complete!');
