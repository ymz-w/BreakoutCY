/* WebHeadless Cookie manager.  Cookies are grouped by site; each site can be
 * deleted in one action or opened to delete individual rows. */
(function () {
    'use strict';

    var cookies = [];
    var groups = [];
    var mode = '';
    var currentSite = '';
    var currentRows = [];
    var busy = false;
    var noticeTimer = 0;
    var clearArmed = false;
    var clearArmedTimer = 0;

    function $(id) { return document.getElementById(id); }

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function showNotice(text, bad, timeout) {
        var node = $('cookieNotice');
        if (!node) { return; }
        node.textContent = text || '';
        node.hidden = !text;
        node.classList.toggle('bad', !!bad);
        clearTimeout(noticeTimer);
        if (text && timeout !== 0) {
            noticeTimer = setTimeout(function () { node.hidden = true; }, timeout || 5000);
        }
    }

    function fmtTime(seconds) {
        if (!seconds) { return '会话 Cookie'; }
        var d = new Date(seconds * 1000);
        if (isNaN(d.getTime())) { return '会话 Cookie'; }
        function p(n) { return n < 10 ? '0' + n : String(n); }
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
            ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    function cookieKey(c) {
        return String(c.name) + '\u001f' + String(c.domain) + '\u001f' + String(c.path || '/');
    }

    async function api(path, method, body) {
        var options = { method: method || 'GET', cache: 'no-store', headers: {} };
        if (body !== undefined) {
            options.headers['Content-Type'] = 'application/json';
            options.body = JSON.stringify(body);
        }
        var response = await fetch(path, options);
        var text = await response.text();
        var data;
        try { data = JSON.parse(text); }
        catch (e) { throw new Error('接口返回异常：' + text.slice(0, 100)); }
        return data;
    }

    function groupCookies(list) {
        var map = {};
        list.forEach(function (c) {
            var site = c.site || c.domain || '(未知站点)';
            if (!map[site]) { map[site] = { site: site, cookies: [], domains: {} }; }
            map[site].cookies.push(c);
            map[site].domains[c.domain || ''] = true;
        });
        return Object.keys(map).map(function (site) {
            var g = map[site];
            g.domains = Object.keys(g.domains).filter(Boolean);
            g.count = g.cookies.length;
            return g;
        }).sort(function (a, b) {
            if (b.count !== a.count) { return b.count - a.count; }
            return a.site.localeCompare(b.site, 'zh-CN');
        });
    }

    function modeText() {
        if (mode === 'preserve') { return '当前模式：保留 Cookie（保存在 B 端，重连后恢复）'; }
        if (mode === 'nocookie') { return '当前模式：无 Cookie（当前会话可用，断开后不保留）'; }
        return '当前 Cookie 模式未知';
    }

    function updateSummary() {
        $('cookieSummary').textContent = modeText();
    }

    function flagText(c) {
        var parts = [];
        if (c.httpOnly) { parts.push('HttpOnly'); }
        if (c.secure) { parts.push('Secure'); }
        if (c.sameSite) { parts.push('SameSite=' + c.sameSite); }
        if (c.session) { parts.push('会话'); } else { parts.push('到期 ' + fmtTime(c.expires)); }
        if (c.valueLength) {
            parts.push('值 ' + c.valuePreview + ' (' + c.valueLength + ' 字符)');
        }
        return parts.join(' · ');
    }

    function renderSites() {
        var root = $('siteList');
        if (!root) { return; }
        if (!cookies.length) {
            root.innerHTML = '<div class="empty">当前会话没有可管理的 Cookie。</div>';
            return;
        }
        if (!groups.length) {
            root.innerHTML = '<div class="empty">没有匹配的 Cookie。</div>';
            return;
        }
        root.innerHTML = groups.map(function (g, index) {
            return '<article class="site-card">' +
                '<div class="site-head">' +
                    '<div><h2 class="site-name">' + esc(g.site) + '</h2>' +
                    '<p class="site-meta">' + g.count + ' 个 Cookie' +
                    (g.domains.length ? ' · ' + esc(g.domains.join(' / ')) : '') + '</p></div>' +
                    '<div class="site-actions">' +
                        '<button class="btn blue small" type="button" data-site-action="open" data-site-index="' +
                            index + '">进入站点</button>' +
                        '<button class="btn danger small" type="button" data-site-action="delete" data-site-index="' +
                            index + '">一键删除</button>' +
                    '</div>' +
                '</div>' +
            '</article>';
        }).join('');
    }

    function renderDetail() {
        if (!currentSite) {
            $('sitesView').hidden = false;
            $('detailView').hidden = true;
            return;
        }
        $('sitesView').hidden = true;
        $('detailView').hidden = false;
        $('detailTitle').textContent = currentSite;
        $('detailSummary').textContent = '共 ' + currentRows.length +
            ' 个 Cookie · 勾选后点“删除所选”，或返回站点列表一键删除整个站点。';
        var root = $('detailList');
        if (!currentRows.length) {
            root.innerHTML = '<div class="cookie-empty">该站点当前没有 Cookie。</div>';
            return;
        }
        root.innerHTML = currentRows.map(function (c, index) {
            return '<label class="cookie-row">' +
                '<input type="checkbox" data-cookie-index="' + index + '">' +
                '<span class="cookie-main">' +
                    '<span class="cookie-name">' + esc(c.name || '(未命名)') + '</span>' +
                    '<span class="cookie-domain">' + esc(c.domain || '') + '</span>' +
                    '<span class="cookie-meta">' + esc((c.path || '/') + ' · ' + flagText(c)) + '</span>' +
                '</span>' +
            '</label>';
        }).join('');
    }

    function applyCookiePayload(data) {
        cookies = Array.isArray(data.cookies) ? data.cookies : [];
        mode = data.mode || mode;
        groups = groupCookies(cookies);
        updateSummary();
        if (currentSite) {
            var found = groups.filter(function (g) { return g.site === currentSite; })[0];
            currentRows = found ? found.cookies.slice() : [];
            if (!currentRows.length) {
                currentSite = '';
                currentRows = [];
            }
        }
        if (currentSite) { renderDetail(); } else { renderSites(); }
    }

    async function loadCookies(silent) {
        if (busy) { return; }
        busy = true;
        try {
            var data = await api('/api/cookies', 'GET');
            if (data && data.ok) {
                applyCookiePayload(data);
                if (!silent) { showNotice('Cookie 列表已刷新'); }
            } else {
                showNotice((data && data.message) || '读取 Cookie 失败', true);
            }
        } catch (e) {
            showNotice('读取 Cookie 失败：' + e.message, true);
        } finally {
            busy = false;
        }
    }

    function openSite(index) {
        var group = groups[index];
        if (!group) { return; }
        currentSite = group.site;
        currentRows = group.cookies.slice();
        $('selectAllBtn').textContent = '全选';
        renderDetail();
    }

    async function deleteSite(site) {
        if (busy) { return; }
        busy = true;
        try {
            var data = await api('/api/cookies/site-delete', 'POST', { site: site });
            if (!data || !data.ok) {
                showNotice((data && data.message) || '删除失败', true);
                return;
            }
            applyCookiePayload(data);
            showNotice('已删除站点 Cookie：' + site);
        } catch (e) {
            showNotice('删除失败：' + e.message, true);
        } finally {
            busy = false;
        }
    }

    async function deleteSelected() {
        if (busy) { return; }
        var targets = [];
        var boxes = document.querySelectorAll('#detailList input[type="checkbox"]');
        for (var i = 0; i < boxes.length; i++) {
            if (!boxes[i].checked) { continue; }
            var row = currentRows[Number(boxes[i].getAttribute('data-cookie-index'))];
            if (row) {
                targets.push({ name: row.name, domain: row.domain, path: row.path || '/' });
            }
        }
        if (!targets.length) { showNotice('请先勾选要删除的 Cookie', true); return; }
        busy = true;
        try {
            var data = await api('/api/cookies/delete', 'POST', { cookies: targets });
            if (!data || !data.ok) {
                showNotice((data && data.message) || '删除失败', true);
                return;
            }
            applyCookiePayload(data);
            showNotice('已删除所选 ' + targets.length + ' 个 Cookie');
        } catch (e) {
            showNotice('删除失败：' + e.message, true);
        } finally {
            busy = false;
        }
    }

    function resetClearArm() {
        clearArmed = false;
        clearTimeout(clearArmedTimer);
        $('cookieClearAll').textContent = '清除全部';
    }

    async function clearAll() {
        if (!clearArmed) {
            clearArmed = true;
            $('cookieClearAll').textContent = '再点一次确认清除全部';
            clearArmedTimer = setTimeout(resetClearArm, 4500);
            showNotice('再点一次“清除全部”确认；这会清空当前会话全部 Cookie。');
            return;
        }
        resetClearArm();
        if (busy) { return; }
        busy = true;
        try {
            var data = await api('/api/cookies/clear', 'POST', {});
            if (!data || !data.ok) {
                showNotice((data && data.message) || '清除失败', true);
                return;
            }
            currentSite = '';
            currentRows = [];
            applyCookiePayload(data);
            showNotice('已清除全部 Cookie');
        } catch (e) {
            showNotice('清除失败：' + e.message, true);
        } finally {
            busy = false;
        }
    }

    function selectAll() {
        var boxes = document.querySelectorAll('#detailList input[type="checkbox"]');
        var all = boxes.length > 0;
        for (var i = 0; i < boxes.length; i++) {
            if (!boxes[i].checked) { all = false; break; }
        }
        for (var j = 0; j < boxes.length; j++) { boxes[j].checked = !all; }
        $('selectAllBtn').textContent = all ? '全选' : '取消全选';
    }

    function bind() {
        $('cookieRefresh').addEventListener('click', function () { loadCookies(false); });
        $('cookieClearAll').addEventListener('click', clearAll);
        $('backBtn').addEventListener('click', function () {
            currentSite = '';
            currentRows = [];
            renderDetail();
        });
        $('selectAllBtn').addEventListener('click', selectAll);
        $('deleteSelectedBtn').addEventListener('click', deleteSelected);
        $('siteList').addEventListener('click', function (ev) {
            var btn = ev.target.closest ? ev.target.closest('[data-site-action]') : null;
            if (!btn) { return; }
            var index = Number(btn.getAttribute('data-site-index'));
            var action = btn.getAttribute('data-site-action');
            var group = groups[index];
            if (!group) { return; }
            if (action === 'open') { openSite(index); }
            else if (action === 'delete') { deleteSite(group.site); }
        });
        $('detailList').addEventListener('change', function () {
            var boxes = document.querySelectorAll('#detailList input[type="checkbox"]');
            var all = boxes.length > 0;
            for (var i = 0; i < boxes.length; i++) {
                if (!boxes[i].checked) { all = false; break; }
            }
            $('selectAllBtn').textContent = all ? '取消全选' : '全选';
        });
    }

    function init() {
        bind();
        loadCookies(true);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
