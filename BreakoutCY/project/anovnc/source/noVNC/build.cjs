const fs = require('fs');
const path = require('path');

const NOVNC_DIR = 'D:/noVNC';
const BUNDLE_FILE = path.join(NOVNC_DIR, 'ui.bundle.js');
const OUT_FILE = path.join(NOVNC_DIR, 'A端单文件.html');
const LOCALE_FILE = path.join(NOVNC_DIR, 'app/locale/zh_CN.json');

const MIME = {
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.otf': 'font/otf', '.eot': 'application/vnd.ms-fontobject'
};

function toDataUri(file) {
  const ext = path.extname(file).toLowerCase();
  const mime = MIME[ext] || 'application/octet-stream';
  return 'data:' + mime + ';base64,' + fs.readFileSync(file).toString('base64');
}

function readCss(file, seen) {
  seen = seen || new Set();
  if (seen.has(file)) return '';
  seen.add(file);
  let css = fs.readFileSync(file, 'utf8');

  css = css.replace(/@import\s+(?:url\()?["']([^"']+)["']\)?\s*;/g, function (m, href) {
    if (/^https?:/i.test(href)) return m;
    const p = path.resolve(path.dirname(file), href);
    if (fs.existsSync(p)) return readCss(p, seen);
    return m;
  });

  css = css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, function (m, q, url) {
    if (/^(data:|https?:|#|\/\/)/i.test(url)) return m;
    const clean = url.split('#')[0].split('?')[0];
    const p = path.resolve(path.dirname(file), clean);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return 'url("' + toDataUri(p) + '")';
    return m;
  });

  return css;
}

const html = fs.readFileSync(path.join(NOVNC_DIR, 'vnc.html'), 'utf8');
const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
if (!bodyMatch) throw new Error('vnc.html 里找不到 <body>');
let body = bodyMatch[1];

const cssHrefs = [];
const linkRe = /<link[^>]+>/gi;
let m;
while ((m = linkRe.exec(html)) !== null) {
  const tag = m[0];
  if (!/rel=["']stylesheet["']/i.test(tag)) continue;
  const h = tag.match(/href=["']([^"']+)["']/i);
  if (h) cssHrefs.push(h[1]);
}

let cssAll = '';
const seenCss = new Set();
for (const href of cssHrefs) {
  if (/^https?:/i.test(href)) continue;
  const p = path.join(NOVNC_DIR, href);
  if (fs.existsSync(p)) cssAll += readCss(p, seenCss) + '\n';
}

body = body.replace(/<img\b[\s\S]*?>/gi, function (tag) {
  return tag.replace(/\bsrc\s*=\s*(["'])([^"']+)\1/i, function (mm, q, src) {
    if (/^(data:|https?:|\/\/)/i.test(src)) return mm;
    const clean = src.split('#')[0].split('?')[0];
    const p = path.resolve(NOVNC_DIR, clean);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return 'src=' + q + toDataUri(p) + q;
    return mm;
  });
});

body = body.replace(/(<(?:use|image)\b[\s\S]*?\b(?:xlink:)?href\s*=\s*)(["'])([^"']+)\2/gi, function (mm, pre, q, href) {
  if (/^(data:|https?:|\/\/|#)/i.test(href)) return mm;
  const [filePart, hash] = href.split('#');
  const p = path.resolve(NOVNC_DIR, filePart);
  if (fs.existsSync(p) && fs.statSync(p).isFile()) {
    return pre + q + toDataUri(p) + (hash ? '#' + hash : '') + q;
  }
  return mm;
});

if (!fs.existsSync(BUNDLE_FILE)) throw new Error('找不到 ' + BUNDLE_FILE);
const bundle = fs.readFileSync(BUNDLE_FILE, 'utf8');

let localeScript = '';
if (fs.existsSync(LOCALE_FILE)) {
  const zh = fs.readFileSync(LOCALE_FILE, 'utf8').replace(/<\/script/gi, '<\\/script');
  localeScript = '<script>window.__ZH_CN__ = ' + zh + ';<\/script>';
}

body = body.replace(/<script[^>]+src=["'][^"']+["'][^>]*>\s*<\/script>/gi, '');
body = body.replace(/<link[^>]+rel=["']stylesheet["'][^>]*>/gi, '');

const customUi = [
  '<div id="myCfgBar" style="position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:99999;background:rgba(30,30,30,.96);color:#fff;padding:8px 10px;display:flex;gap:6px;align-items:center;font:13px sans-serif;flex-wrap:wrap;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.45);max-width:96vw;">',
  '<input id="myHost" placeholder="Host/IP" style="flex:1;min-width:110px;padding:6px;border-radius:4px;border:1px solid #555;background:#111;color:#fff;">',
  '<input id="myPort" placeholder="Port" style="width:70px;padding:6px;border-radius:4px;border:1px solid #555;background:#111;color:#fff;" value="6080">',
  '<input id="myPass" type="password" placeholder="VNC 密码" style="width:130px;padding:6px;border-radius:4px;border:1px solid #555;background:#111;color:#fff;">',
  '<button id="myGo" style="padding:6px 14px;border-radius:4px;border:0;background:#2d8cf0;color:#fff;">连接</button>',
  '<button id="myHide" style="padding:6px 8px;border-radius:4px;border:0;background:#444;color:#fff;">收起</button>',
  '</div>',
  '<button id="myHandle" title="配置" style="display:none;position:fixed;top:6px;right:6px;z-index:99999;background:rgba(60,60,60,.35);color:#fff;font-size:15px;line-height:1;cursor:pointer;padding:0;">⚙</button>',
  '<script>',
  '(function(){',
  '  if(/Android/i.test(navigator.userAgent)) document.documentElement.classList.add("android");',
  '  var KEY_HOST="my_novnc_host", KEY_PORT="my_novnc_port", KEY_PASS="my_novnc_password";',
  '  function g(k){try{return localStorage.getItem(k)||""}catch(e){return ""}}',
  '  function s(k,v){try{localStorage.setItem(k,v)}catch(e){}}',
  '  function $id(id){return document.getElementById(id)}',
  '  var bar=$id("myCfgBar"), handle=$id("myHandle");',
  '  var h=$id("myHost"), p=$id("myPort"), pw=$id("myPass"), go=$id("myGo"), hideBtn=$id("myHide");',
  '  if(g(KEY_HOST)) h.value=g(KEY_HOST);',
  '  if(g(KEY_PORT)) p.value=g(KEY_PORT);',
  '  if(g(KEY_PASS)) pw.value=g(KEY_PASS);',
  '  function hideBar(){ bar.style.display="none"; handle.style.display="flex"; }',
  '  function showBar(){ bar.style.display="flex"; handle.style.display="none"; }',
  '  hideBtn.addEventListener("click", hideBar);',
  '  handle.addEventListener("click", showBar);',
  '  function setNative(id, val){',
  '    var el=$id(id);',
  '    if(!el && id==="noVNC_setting_password"){ el=document.querySelector("input[type=\\"password\\"]"); }',
  '    if(!el) return false;',
  '    el.value=val;',
  '    el.dispatchEvent(new Event("input",{bubbles:true}));',
  '    el.dispatchEvent(new Event("change",{bubbles:true}));',
  '    return true;',
  '  }',
  '  function connect(){',
  '    var host=(h.value||"").trim();',
  '    var port=(p.value||"").trim()||"6080";',
  '    var pass=pw.value||"";',
  '    if(!host){alert("请填写 Host/IP");return;}',
  '    s(KEY_HOST,host); s(KEY_PORT,port); s(KEY_PASS,pass);',
  '    if(!setNative("noVNC_setting_host",host)){alert("noVNC 未就绪");return;}',
  '    setNative("noVNC_setting_port",port);',
  '    if(pass) setNative("noVNC_setting_password",pass);',
  '    var btn=$id("noVNC_connect_button");',
  '    if(btn){btn.click();} else {alert("noVNC 未就绪");}',
  '  }',
  '  go.addEventListener("click", connect);',
  '  h.addEventListener("keydown", function(e){if(e.key==="Enter")p.focus();});',
  '  p.addEventListener("keydown", function(e){if(e.key==="Enter")pw.focus();});',
  '  pw.addEventListener("keydown", function(e){if(e.key==="Enter")connect();});',
  '})();',
  '<\/script>'
].join('\n');

const customCss = [
  'body{padding-top:0 !important;}',
  '#myHandle{',
  '  width:28px !important;height:28px !important;',
  '  min-width:28px !important;min-height:28px !important;',
  '  max-width:28px !important;max-height:28px !important;',
  '  flex:0 0 28px !important;',
  '  box-sizing:border-box !important;',
  '  aspect-ratio:1 / 1;',
  '  border-radius:50% !important;',
  '  border:0 !important;margin:0 !important;padding:0 !important;',
  '  align-items:center;justify-content:center;',
  '  opacity:.28;transition:opacity .15s, background .15s;',
  '}',
  '#myHandle:hover,#myHandle:active{opacity:1;background:rgba(80,80,80,.9) !important;}',
  // 安卓：隐藏控制栏按钮的破图，保留按钮可点，不加字符
  'html.android #noVNC_control_bar button{background-image:none !important;}',
  'html.android #noVNC_control_bar button > *{display:none !important;}',
  'html.android #noVNC_control_bar button img{display:none !important;}',
  'html.android #noVNC_control_bar button::before,html.android #noVNC_control_bar button::after{content:none !important;display:none !important;}',
  'html.android #noVNC_control_bar button{min-width:36px !important;min-height:36px !important;}',
  '@media (max-width:480px){',
  '  #myCfgBar{font-size:12px !important;padding:6px 8px !important;gap:4px !important;}',
  '  #myPass{width:110px !important;}',
  '}'
].join('\n');

const out = [
  '<!doctype html>', '<html lang="zh-CN">', '<head>',
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1, user-scalable=no">',
  '<title>远程浏览器</title>',
  '<style>', cssAll, customCss, '</style>',
  '</head>', '<body>',
  customUi, body, localeScript,
  '<script>', bundle, '<\/script>',
  '</body>', '</html>'
].join('\n');

fs.writeFileSync(OUT_FILE, out, 'utf8');
console.log('已生成:', OUT_FILE, '大小:', (out.length / 1024).toFixed(1), 'KB');