/* WebHeadless download center.  Runs inside the B-side browser as a normal
 * tab.  All actions call the session's /api endpoints; A receives save-location
 * prompts through the existing WebSocket channel. */
(function () {
    'use strict';

    var tab = 'downloads';
    var tasks = [];
    var resources = [];
    var tasksBusy = false;
    var resourcesBusy = false;
    var noticeTimer = 0;
    var armed = {};
    var actionBusy = {};

    function $(id) { return document.getElementById(id); }

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function fmtSize(n) {
        n = Number(n) || 0;
        if (n < 1024) { return n + ' B'; }
        if (n < 1048576) { return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB'; }
        if (n < 1073741824) { return (n / 1048576).toFixed(1) + ' MB'; }
        return (n / 1073741824).toFixed(2) + ' GB';
    }

    function fmtTime(seconds) {
        if (!seconds) { return ''; }
        var d = new Date(seconds * 1000);
        if (isNaN(d.getTime())) { return ''; }
        function p(n) { return n < 10 ? '0' + n : String(n); }
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
            ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    function hostOf(url) {
        try {
            var u = new URL(url);
            return u.host || u.protocol;
        } catch (e) {
            return String(url || '').replace(/^[a-z]+:\/\//i, '').split('/')[0];
        }
    }

    function showNotice(text, bad, timeout) {
        var node = $('notice');
        if (!node) { return; }
        node.textContent = text || '';
        node.hidden = !text;
        node.classList.toggle('bad', !!bad);
        clearTimeout(noticeTimer);
        if (text && timeout !== 0) {
            noticeTimer = setTimeout(function () {
                node.hidden = true;
            }, timeout || 5000);
        }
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

    function sourceLabel(t) {
        switch (t.source) {
            case 'browser': return '网页下载';
            case 'resource': return '资源嗅探';
            case 'current': return '当前地址';
            case 'retry': return '重新下载';
            default: return '手动下载';
        }
    }

    function stateInfo(t) {
        if (t.state === 'saved') { return { text: '已保存', cls: 'ok' }; }
        if (t.state === 'completed') {
            if (t.transferActive) { return { text: '正在写入本机', cls: 'run' }; }
            return { text: t.localAssigned ? '等待自动保存' : '等待选择保存位置', cls: 'warn' };
        }
        if (t.state === 'downloading') { return { text: 'B 端下载中', cls: 'run' }; }
        if (t.state === 'queued') {
            return { text: t.localAssigned ? '准备开始下载' : '等待选择保存位置', cls: 'warn' };
        }
        if (t.state === 'failed') { return { text: '下载失败', cls: 'bad' }; }
        if (t.state === 'canceled') { return { text: '已取消', cls: 'muted' }; }
        return { text: t.state || '未知', cls: 'muted' };
    }

    function progressInfo(t) {
        var size = Number(t.size) || 0;
        var loaded = Number(t.loaded) || 0;
        var label = '';
        var percent = 0;
        var show = false;
        if (t.state === 'completed' && t.transferActive && size > 0) {
            loaded = Number(t.transferLoaded) || 0;
            percent = Math.max(0, Math.min(100, Math.round(loaded / size * 100)));
            label = '正在传送到 A 端 · ' + fmtSize(loaded) + ' / ' + fmtSize(size) + ' · ' + percent + '%';
            show = true;
        } else if ((t.state === 'downloading' || t.state === 'completed') && size > 0) {
            percent = Math.max(0, Math.min(100, Math.round(loaded / size * 100)));
            label = fmtSize(loaded) + ' / ' + fmtSize(size) + ' · ' + percent + '%';
            show = true;
        } else if (t.state === 'downloading') {
            label = 'B 端已接收 ' + fmtSize(loaded) + '（总大小未知）';
            show = true;
        }
        return { show: show, percent: percent, label: label };
    }

    function taskButtons(t) {
        var html = [];
        var active = t.state === 'queued' || t.state === 'downloading';
        if (active) {
            html.push('<button class="btn danger small" type="button" data-action="cancel" data-id="' + esc(t.id) + '">取消下载</button>');
        }
        if (t.state === 'completed') {
            if (t.available) {
                html.push('<button class="btn blue small" type="button" data-action="prompt" data-id="' +
                    esc(t.id) + '">' + (t.localAssigned ? '重新选择保存位置' : '保存到本机') + '</button>');
            }
        }
        if (t.canRetry && !active) {
            html.push('<button class="btn small" type="button" data-action="retry" data-id="' +
                esc(t.id) + '">重新下载</button>');
        }
        if (t.state !== 'downloading' && !t.transferActive) {
            var removeLabel = armed[t.id] ? '再点一次删除记录' : '删除记录';
            html.push('<button class="btn danger small" type="button" data-action="remove" data-id="' +
                esc(t.id) + '">' + removeLabel + '</button>');
        }
        return html.join('');
    }

    function renderTasks() {
        var root = $('taskList');
        if (!root) { return; }
        if (!tasks.length) {
            root.innerHTML = '<div class="empty">还没有下载记录。可以在任意页面通过菜单选择“下载当前页面”，视频/图片/PDF 等资源会出现在“资源嗅探”里。</div>';
            $('taskSummary').textContent = '暂无下载记录';
            return;
        }
        var activeCount = tasks.filter(function (t) {
            return t.state === 'downloading' || t.state === 'queued' || t.transferActive;
        }).length;
        $('taskSummary').textContent = '共 ' + tasks.length + ' 条记录' +
            (activeCount ? '，' + activeCount + ' 条正在进行' : '') +
            ' · 记录只保存在 B 端，删除记录不会删除 A 端文件';
        root.innerHTML = tasks.map(function (t) {
            var info = stateInfo(t);
            var p = progressInfo(t);
            var meta = [sourceLabel(t), hostOf(t.url), fmtSize(t.size), fmtTime(t.createdAt)];
            if (t.mime) { meta.push(t.mime); }
            var status = '';
            if (t.state === 'downloading') {
                status = p.label || 'B 端正在下载，A 端可以继续浏览或关闭本页面。';
            } else if (t.state === 'completed') {
                if (t.transferActive) { status = p.label; }
                else if (t.localAssigned) { status = 'B 端已完成，等待自动发送到 A 端。'; }
                else { status = 'B 端已完成，等待在 A 端选择保存位置。'; }
            } else if (t.state === 'queued') {
                status = t.localAssigned ? '已选择保存位置，等待 B 端开始下载。'
                    : '等待在 A 端选择保存位置后开始后台下载。';
            } else if (t.state === 'failed') {
                status = t.error || '下载失败';
            } else if (t.state === 'canceled') {
                status = t.error || '已取消';
            } else if (t.state === 'saved') {
                status = '已保存到 A 端文件桥' + (t.savedAt ? ' · ' + fmtTime(t.savedAt) : '');
            }
            var dest = '';
            if (t.localAssigned && t.destination) {
                dest = '<div class="task-dest">A 端保存位置：' + esc(t.destination) +
                    (t.destName ? ' · ' + esc(t.destName) : '') + '</div>';
            }
            return '<article class="task-card">' +
                '<div class="task-top">' +
                    '<div><h2 class="task-name">' + esc(t.name) + '</h2>' +
                    '<p class="task-meta">' + esc(meta.filter(Boolean).join(' · ')) + '</p></div>' +
                    '<div class="task-actions"><span class="badge ' + info.cls + '">' + esc(info.text) +
                    '</span>' + taskButtons(t) + '</div>' +
                '</div>' +
                (p.show ? '<div class="progress"><i style="width:' + p.percent + '%"></i></div>' : '') +
                '<div class="task-status">' + esc(status) + '</div>' + dest +
            '</article>';
        }).join('');
    }

    async function loadTasks() {
        if (tasksBusy) { return; }
        tasksBusy = true;
        try {
            var data = await api('/api/downloads', 'GET');
            if (data && data.ok) {
                tasks = Array.isArray(data.items) ? data.items : [];
                renderTasks();
            } else {
                showNotice((data && data.message) || '读取下载列表失败', true);
            }
        } catch (e) {
            showNotice('读取下载列表失败：' + e.message, true);
        } finally {
            tasksBusy = false;
        }
    }

    async function runTaskAction(action, id) {
        var key = action + ':' + id;
        if (actionBusy[key]) { return; }
        if (action === 'remove' && !armed[id]) {
            armed[id] = Date.now();
            renderTasks();
            showNotice('再点一次“删除记录”确认；不会删除 A 端文件。');
            setTimeout(function () {
                if (armed[id]) { delete armed[id]; renderTasks(); }
            }, 4500);
            return;
        }
        actionBusy[key] = true;
        var message = '';
        try {
            if (action === 'cancel') {
                var c = await api('/api/downloads/' + encodeURIComponent(id) + '/cancel', 'POST', {});
                message = c.ok ? '已取消下载' : (c.message || '取消失败');
            } else if (action === 'retry') {
                var r = await api('/api/downloads/' + encodeURIComponent(id) + '/retry', 'POST', {});
                message = r.ok ? '已创建新的下载任务，请在 A 端选择保存位置' : (r.message || '重新下载失败');
            } else if (action === 'remove') {
                delete armed[id];
                var d = await api('/api/downloads/' + encodeURIComponent(id) + '/remove', 'POST', {});
                message = d.ok ? '记录已删除（A 端文件不受影响）' : (d.message || '删除失败');
            } else if (action === 'prompt') {
                var p = await api('/api/downloads/' + encodeURIComponent(id) + '/prompt', 'POST', {});
                message = p.ok ? '请在 A 端选择保存位置' : (p.message || '请求保存位置失败');
            }
            showNotice(message, /失败|不存在|正在进行|已结束/.test(message));
            await loadTasks();
        } catch (e) {
            showNotice('操作失败：' + e.message, true);
        } finally {
            delete actionBusy[key];
        }
    }

    function resourceKind(kind) {
        var map = {
            video: '视频', audio: '音频', image: '图片', document: '文档',
            archive: '压缩包', installer: '安装包', other: '文件'
        };
        return map[kind] || '文件';
    }

    function renderResources() {
        var root = $('resourceList');
        if (!root) { return; }
        if (!resources.length) {
            root.innerHTML = '<div class="empty">当前会话还没有捕获到可下载资源。让页面里的视频、音频、图片、PDF、压缩包等加载一次，再回来刷新。</div>';
            $('resourceSummary').textContent = '当前会话暂无资源';
            return;
        }
        $('resourceSummary').textContent = '当前会话共捕获 ' + resources.length +
            ' 个资源；点击“下载到本机”后，A 端会弹出保存位置选择。';
        root.innerHTML = resources.map(function (r) {
            var meta = [hostOf(r.url), fmtSize(r.size), r.mime || ''].filter(Boolean).join(' · ');
            return '<article class="resource-card">' +
                '<div class="resource-top">' +
                    '<div><h2 class="resource-name"><span class="resource-kind ' + esc(r.kind || 'other') + '">' +
                        esc(resourceKind(r.kind)) + '</span>' + esc(r.name || r.url) + '</h2>' +
                        '<p class="resource-meta">' + esc(meta) + '</p>' +
                        (r.page ? '<p class="resource-meta">来源页面：' + esc(r.page) + '</p>' : '') +
                    '</div>' +
                    '<div class="resource-actions"><button class="btn blue small" type="button" data-resource="' +
                        esc(r.id) + '">下载到本机</button></div>' +
                '</div>' +
            '</article>';
        }).join('');
    }

    async function loadResources() {
        if (resourcesBusy) { return; }
        resourcesBusy = true;
        try {
            var data = await api('/api/resources', 'GET');
            if (data && data.ok) {
                resources = Array.isArray(data.items) ? data.items : [];
                renderResources();
            } else {
                showNotice((data && data.message) || '读取资源失败', true);
            }
        } catch (e) {
            showNotice('读取资源失败：' + e.message, true);
        } finally {
            resourcesBusy = false;
        }
    }

    function setTab(name) {
        tab = name === 'resources' ? 'resources' : 'downloads';
        document.querySelectorAll('[data-tab]').forEach(function (btn) {
            btn.classList.toggle('active', btn.getAttribute('data-tab') === tab);
        });
        $('downloadsPanel').hidden = tab !== 'downloads';
        $('resourcesPanel').hidden = tab !== 'resources';
        document.title = (tab === 'resources' ? '资源嗅探' : '下载列表') + ' · WebHeadless';
        if (tab === 'resources') { loadResources(); } else { loadTasks(); }
    }

    function bind() {
        document.querySelectorAll('[data-tab]').forEach(function (btn) {
            btn.addEventListener('click', function () { setTab(btn.getAttribute('data-tab')); });
        });
        $('refreshBtn').addEventListener('click', function () {
            if (tab === 'resources') { loadResources(); } else { loadTasks(); }
        });
        $('taskList').addEventListener('click', function (ev) {
            var btn = ev.target.closest ? ev.target.closest('[data-action]') : null;
            if (!btn) { return; }
            runTaskAction(btn.getAttribute('data-action'), btn.getAttribute('data-id'));
        });
        $('resourceList').addEventListener('click', async function (ev) {
            var btn = ev.target.closest ? ev.target.closest('[data-resource]') : null;
            if (!btn) { return; }
            var id = btn.getAttribute('data-resource');
            var key = 'resource:' + id;
            if (actionBusy[key]) { return; }
            actionBusy[key] = true;
            btn.disabled = true;
            try {
                var data = await api('/api/resources/' + encodeURIComponent(id) + '/download', 'POST', {});
                if (data && data.ok) {
                    showNotice('已请求下载，请在 A 端选择保存位置。任务会出现在“下载列表”中。');
                } else {
                    showNotice((data && data.message) || '请求下载失败', true);
                }
            } catch (e) {
                showNotice('请求下载失败：' + e.message, true);
            } finally {
                btn.disabled = false;
                delete actionBusy[key];
            }
        });
    }

    function init() {
        var params = new URLSearchParams(location.search);
        if (params.get('tab') === 'resources') {
            tab = 'resources';
        }
        bind();
        setTab(tab);
        setInterval(function () {
            if (tab === 'downloads') { loadTasks(); }
            else { loadResources(); }
        }, 1000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
