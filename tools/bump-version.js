// 更新版本號：node tools/bump-version.js
// 每次要推新版之前跑一次。會把同一個版本號寫進 version.txt、app.js、index.html，
// 手機上的舊版網頁會發現 version.txt 變了，自動重新載入（或顯示「更新」按鈕）。
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const d = new Date();
const pad = (n) => String(n).padStart(2, '0');
const version = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;

fs.writeFileSync(path.join(root, 'version.txt'), version + '\n');

const appPath = path.join(root, 'app.js');
const app = fs.readFileSync(appPath, 'utf8');
const RE_VER = /const APP_VERSION = '[^']*';/;
if (!RE_VER.test(app)) throw new Error('app.js 裡找不到 APP_VERSION');
const app2 = app.replace(RE_VER, `const APP_VERSION = '${version}';`);
fs.writeFileSync(appPath, app2);

const htmlPath = path.join(root, 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const html2 = html.replace(/\b(style\.css|recipes\.js|app\.js)(\?v=[^"']*)?(["'])/g, `$1?v=${version}$3`);
fs.writeFileSync(htmlPath, html2);

console.log('version', version);
