import UI from './app/ui.js';

try {
  localStorage.setItem('noVNC_setting_locale', 'zh_CN');
} catch (e) {}

// file:// 下 fetch 语言包会失败，用内联 JSON 拦截
if (window.__ZH_CN__) {
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.indexOf('app/locale/zh_CN.json') !== -1) {
      return Promise.resolve(new Response(JSON.stringify(window.__ZH_CN__), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      }));
    }
    return origFetch.call(this, input, init);
  };
}

UI.start();