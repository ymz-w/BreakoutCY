/* theme.js —— 配色切换（深色默认 / 浅色可选）
 *
 * 放在 <head> 里、其他脚本之前执行：先给 <html> 打上 data-theme，
 * 避免深色偏好的人先看到一帧白屏。
 * 只用 localStorage 的 pyedit.theme（'light' | 'dark'），不动文件库。
 */
(function (global) {
  'use strict';

  var KEY = 'pyedit.theme';
  var root = document.documentElement;

  function norm(t) {
    return t === 'light' ? 'light' : 'dark';
  }

  function read() {
    try {
      return norm(localStorage.getItem(KEY));
    } catch (e) {
      return 'dark';
    }
  }

  function set(t, persist) {
    t = norm(t);
    root.setAttribute('data-theme', t);
    if (persist !== false) {
      try { localStorage.setItem(KEY, t); } catch (e) { /* 隐私模式忽略 */ }
    }
    return t;
  }

  global.PyTheme = {
    KEY: KEY,
    get: read,
    set: set,
    toggle: function () { return set(read() === 'dark' ? 'light' : 'dark'); },
    isDark: function () { return read() === 'dark'; },
  };

  set(read(), false);
})(typeof self !== 'undefined' ? self : this);
