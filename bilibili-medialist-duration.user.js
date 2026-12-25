// ==UserScript==
// @name         一键统计B站收藏夹时长
// @namespace    http://tampermonkey.net/
// @version      1.1
// @license MIT
// @description  B站收藏夹时长统计脚本，基于 @吊打洛杉矶柠檬 的脚本，移除了手动输入收藏夹 ID 和 Cookies 的交互，实现一键获取时长；支持多P视频分P选择后统计。
// @author       冷萃编译器
// @homepage     https://greasyfork.org/zh-CN/scripts/562344
// @match        https://www.bilibili.com/medialist/detail/*
// @match        https://space.bilibili.com/*/favlist*
// @icon         https://www.bilibili.com/favicon.ico
// @grant        GM_notification
// @grant        GM_xmlhttpRequest
// @connect      bilibili.com
// @connect      api.bilibili.com
// @supportURL https://github.com/krwu/scripts/issues
// @downloadURL https://github.com/krwu/scripts/raw/refs/heads/main/bilibili-medialist-duration.user.js
// @updateURL https://github.com/krwu/scripts/raw/refs/heads/main/bilibili-medialist-duration.user.js
// ==/UserScript==

(function () {
    'use strict';

    /* ================= 常量 ================= */

    const BTN_ID = 'bfav-duration-btn';
    const PANEL_ID = 'bfav-duration-panel';
    const STYLE_ID = 'bfav-duration-style';

    const API = {
        favList: 'https://api.bilibili.com/x/v3/fav/resource/list',
        pageList: 'https://api.bilibili.com/x/player/pagelist'
    };

    const LIMITS = {
        pageSize: 20,            // 收藏夹列表接口单页条数（接口上限 20）
        maxPages: 200,           // 分页安全上限，防止死循环
        maxMedias: 5000,         // 视频总数安全上限
        pageListConcurrency: 3,  // 分P接口并发数
        minRequestGapMs: 220,    // 相邻请求最小间隔，降低风控概率
        timeoutMs: 20000,
        retries: 1               // 仅对网络/超时类错误重试
    };

    /** B 站业务错误码 -> 用户可读信息 */
    const API_ERROR_MAP = {
        '-101': '未登录或登录状态已失效，请先登录 B 站',
        '-111': 'csrf 校验失败，请刷新页面后重试',
        '-400': '请求参数有误',
        '-404': '收藏夹不存在或没有访问权限',
        '-352': '触发 B 站风控，请稍后再试',
        '-412': '请求过于频繁（风控），请稍后再试',
        '62002': '收藏夹不存在或为私密收藏夹',
        '62003': '收藏夹内容不可见'
    };
    const RISK_CODES = new Set([-352, -412]);

    /* ================= 错误类型 ================= */

    class StatsError extends Error {
        constructor(message, kind) {
            super(String(message));
            this.name = 'StatsError';
            this.kind = kind || 'error';
        }
    }

    class CancelledError extends Error {
        constructor() {
            super('已取消');
            this.name = 'CancelledError';
        }
    }

    /* ================= 工具函数 ================= */

    function sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    /** 正整数秒，否则 null */
    function normalizeSeconds(value) {
        const n = Number(value);
        if (!Number.isFinite(n) || n <= 0) return null;
        return Math.floor(n);
    }

    /** 分P数量，兼容 item.page / item.pages（文档写 pages，真实字段是 page） */
    function partCountOf(media) {
        if (!media || typeof media !== 'object') return 1;
        const raw = media.page !== undefined && media.page !== null ? media.page : media.pages;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 1) return 1;
        return Math.floor(n);
    }

    function formatHMS(total) {
        const s = Math.max(0, Math.floor(Number(total) || 0));
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const sec = s % 60;
        return h + ':' + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
    }

    function formatHuman(total) {
        const s = Math.max(0, Math.floor(Number(total) || 0));
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const sec = s % 60;
        if (h > 0) return h + '小时 ' + m + '分 ' + sec + '秒';
        if (m > 0) return m + '分 ' + sec + '秒';
        return sec + '秒';
    }

    function el(tag, props, children) {
        const node = document.createElement(tag);
        if (props) {
            Object.keys(props).forEach((key) => {
                const value = props[key];
                if (value === undefined || value === null) return;
                if (key === 'className') node.className = value;
                else if (key === 'textContent') node.textContent = value;
                else if (key.startsWith('on') && typeof value === 'function') {
                    node.addEventListener(key.slice(2).toLowerCase(), value);
                } else if (key in node) {
                    try {
                        node[key] = value;
                    } catch (e) {
                        node.setAttribute(key, String(value));
                    }
                } else {
                    node.setAttribute(key, String(value));
                }
            });
        }
        appendChildren(node, children);
        return node;
    }

    function appendChildren(node, children) {
        if (children === undefined || children === null) return;
        const list = Array.isArray(children) ? children : [children];
        list.forEach((child) => {
            if (child === null || child === undefined || child === false) return;
            node.appendChild(
                typeof child === 'string' || typeof child === 'number'
                    ? document.createTextNode(String(child))
                    : child
            );
        });
    }

    function notify(title, text) {
        try {
            if (typeof GM_notification === 'function') {
                GM_notification({ title: title, text: text, timeout: 6000 });
            }
        } catch (e) {
            // 通知失败不影响主流程
        }
    }

    /* ================= 样式 ================= */

    const CSS = [
        '#' + BTN_ID + '{position:fixed;right:20px;bottom:20px;z-index:99999;padding:10px 16px;background:#fb7299;color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:14px;box-shadow:0 2px 10px rgba(0,0,0,.2);}',
        '#' + BTN_ID + '[disabled]{opacity:.6;cursor:not-allowed;}',
        '#' + PANEL_ID + '{position:fixed;top:0;left:0;right:0;bottom:0;z-index:100000;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;}',
        '.bfd-panel{width:100%;max-width:780px;max-height:88vh;display:flex;flex-direction:column;background:#fff;color:#222;border-radius:10px;box-shadow:0 10px 40px rgba(0,0,0,.3);overflow:hidden;font-size:14px;line-height:1.5;}',
        '.bfd-head{display:flex;align-items:center;justify-content:space-between;padding:12px 16px;background:#fb7299;color:#fff;}',
        '.bfd-title{font-size:16px;font-weight:600;}',
        '.bfd-x{background:transparent;border:none;color:#fff;font-size:20px;line-height:1;cursor:pointer;padding:0 6px;}',
        '.bfd-body{padding:14px 16px;overflow:auto;flex:1 1 auto;}',
        '.bfd-foot{padding:10px 16px;border-top:1px solid #eee;background:#fafafa;display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;}',
        '.bfd-status{padding:18px 4px;color:#666;}',
        '.bfd-note{color:#888;font-size:12px;margin:6px 0;}',
        '.bfd-warn{color:#d46b08;background:#fff7e6;border:1px solid #ffe7ba;border-radius:6px;padding:8px 10px;margin:8px 0;font-size:12px;}',
        '.bfd-error{color:#a8071a;background:#fff1f0;border:1px solid #ffa39e;border-radius:6px;padding:10px 12px;}',
        '.bfd-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;}',
        '.bfd-summary{color:#666;font-size:12px;margin-left:auto;}',
        '.bfd-list,.bfd-detail{max-height:48vh;overflow-y:auto;border:1px solid #eee;border-radius:6px;padding:8px;}',
        '.bfd-group{border-bottom:1px dashed #eee;padding:8px 4px;}',
        '.bfd-group:last-child{border-bottom:none;}',
        '.bfd-group-head{display:flex;align-items:center;gap:8px;}',
        '.bfd-group-title{flex:1 1 auto;font-weight:600;word-break:break-all;}',
        '.bfd-group-meta{color:#888;font-size:12px;white-space:nowrap;}',
        '.bfd-part{display:flex;align-items:center;gap:8px;padding:4px 0 4px 22px;}',
        '.bfd-part-invalid{color:#999;}',
        '.bfd-part-idx{color:#fb7299;min-width:34px;}',
        '.bfd-part-title{flex:1 1 auto;word-break:break-all;}',
        '.bfd-part-dur{color:#666;font-variant-numeric:tabular-nums;white-space:nowrap;}',
        '.bfd-total{text-align:center;padding:6px 0 10px;}',
        '.bfd-total-label{color:#888;font-size:12px;}',
        '.bfd-total-value{font-size:26px;font-weight:700;color:#fb7299;margin:2px 0;}',
        '.bfd-total-sub{color:#999;font-size:12px;}',
        '.bfd-meta{color:#666;font-size:12px;margin:8px 0;}',
        '.bfd-row{display:flex;align-items:center;gap:8px;padding:4px 0;}',
        '.bfd-row-title{flex:1 1 auto;word-break:break-all;}',
        '.bfd-row-dur{color:#666;font-variant-numeric:tabular-nums;white-space:nowrap;}',
        '.bfd-sub{padding-left:22px;}',
        '.bfd-skipped{color:#999;font-size:12px;margin-top:8px;}',
        '.bfd-btn-primary{background:#fb7299;color:#fff;border:none;border-radius:6px;padding:7px 16px;cursor:pointer;font-size:14px;}',
        '.bfd-btn-primary[disabled]{opacity:.6;cursor:not-allowed;}',
        '.bfd-btn-ghost{background:#fff;color:#444;border:1px solid #d9d9d9;border-radius:6px;padding:6px 14px;cursor:pointer;font-size:13px;}',
        '.bfd-btn-ghost[disabled]{opacity:.6;cursor:not-allowed;}',
        '@media (prefers-color-scheme: dark){',
        '.bfd-panel{background:#1f1f1f;color:#e8e8e8;}',
        '.bfd-foot{background:#262626;border-top-color:#333;}',
        '.bfd-list,.bfd-detail{border-color:#333;}',
        '.bfd-group{border-bottom-color:#333;}',
        '.bfd-status,.bfd-note,.bfd-meta,.bfd-part-dur,.bfd-row-dur,.bfd-group-meta,.bfd-total-sub{color:#aaa;}',
        '.bfd-btn-ghost{background:#262626;color:#ddd;border-color:#444;}',
        '}'
    ].join('\n');

    function ensureStyle() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = CSS;
        (document.head || document.documentElement).appendChild(style);
    }

    /* ================= 网络请求（GM_xmlhttpRequest） ================= */

    let lastRequestAt = 0;

    function rawRequest(url) {
        return new Promise((resolve, reject) => {
            if (typeof GM_xmlhttpRequest !== 'function') {
                reject(new StatsError('当前环境不支持 GM_xmlhttpRequest', 'fatal'));
                return;
            }
            let settled = false;
            const settle = (fn, arg) => {
                if (settled) return;
                settled = true;
                fn(arg);
            };
            try {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url: url,
                    timeout: LIMITS.timeoutMs,
                    headers: { Accept: 'application/json' },
                    onload: function (response) {
                        if (!response) {
                            settle(reject, new StatsError('请求没有返回内容', 'network'));
                            return;
                        }
                        const status = Number(response.status) || 0;
                        if (status && (status < 200 || status >= 300)) {
                            const kind = status === 412 || status === 429 ? 'risk' : 'network';
                            const message = kind === 'risk'
                                ? '请求过于频繁（风控），请稍后再试'
                                : 'HTTP ' + status;
                            settle(reject, new StatsError(message, kind));
                            return;
                        }
                        settle(resolve, response.responseText);
                    },
                    onerror: function () {
                        settle(reject, new StatsError('网络请求失败', 'network'));
                    },
                    ontimeout: function () {
                        settle(reject, new StatsError('请求超时', 'timeout'));
                    }
                });
            } catch (error) {
                settle(reject, new StatsError('请求发起失败：' + (error && error.message ? error.message : error), 'network'));
            }
        });
    }

    function describeApiError(code, message, context) {
        const raw = typeof message === 'string' && message.trim() ? message.trim() : '';
        if (Number(code) === -404 && context === 'pagelist') {
            return new StatsError('视频不存在或无法获取分P信息（可能已失效或无权限）', 'error');
        }
        const mapped = API_ERROR_MAP[String(code)];
        if (mapped) return new StatsError(mapped, RISK_CODES.has(Number(code)) ? 'risk' : 'error');
        return new StatsError('接口错误 ' + code + (raw ? '：' + raw : ''), 'error');
    }

    /** 带节流、有限重试与结构校验的 JSON 请求，成功返回 data 字段 */
    async function requestJson(url, context) {
        let lastError = null;
        for (let attempt = 0; attempt <= LIMITS.retries; attempt += 1) {
            const gap = lastRequestAt + LIMITS.minRequestGapMs - Date.now();
            if (gap > 0) await sleep(gap);
            lastRequestAt = Date.now();

            let text;
            try {
                text = await rawRequest(url);
            } catch (error) {
                lastError = error;
                const retryable = error && (error.kind === 'network' || error.kind === 'timeout');
                if (retryable && attempt < LIMITS.retries) continue;
                throw error;
            }

            let body;
            try {
                body = JSON.parse(text);
            } catch (error) {
                throw new StatsError('接口返回的不是合法 JSON（可能被风控拦截或需要登录）', 'parse');
            }
            if (!body || typeof body !== 'object') {
                throw new StatsError('接口返回结构异常', 'parse');
            }
            const code = Number(body.code);
            if (!Number.isFinite(code)) {
                throw new StatsError('接口返回缺少 code 字段', 'parse');
            }
            if (code !== 0) throw describeApiError(code, body.message, context);
            return body.data;
        }
        throw lastError || new StatsError('请求失败');
    }

    /* ================= 数据获取 ================= */

    function buildFavUrl(mediaId, pn) {
        const params = new URLSearchParams({
            media_id: String(mediaId),
            pn: String(pn),
            ps: String(LIMITS.pageSize),
            keyword: '',
            order: 'mtime',
            type: '0',
            tid: '0',
            platform: 'web'
        });
        return API.favList + '?' + params.toString();
    }

    function dedupeKey(media) {
        const key = media.id !== undefined && media.id !== null ? media.id : media.bvid;
        if (key === undefined || key === null || key === '') return null;
        return String(key);
    }

    /** 拉取收藏夹全部视频（分页 + 去重 + 死循环保护） */
    async function fetchAllMedias(mediaId, hooks) {
        const medias = [];
        const seen = new Set();
        let pn = 1;
        let truncated = false;
        let folderTitle = '';
        let mediaCount = null;

        while (pn <= LIMITS.maxPages) {
            hooks.throwIfCancelled();
            const data = await requestJson(buildFavUrl(mediaId, pn), 'fav');
            if (!data || typeof data !== 'object') {
                throw new StatsError('收藏夹接口缺少 data', 'parse');
            }
            if (data.info && typeof data.info === 'object') {
                if (!folderTitle && typeof data.info.title === 'string') folderTitle = data.info.title;
                const count = Number(data.info.media_count);
                if (Number.isFinite(count) && count >= 0) mediaCount = count;
            }
            const list = Array.isArray(data.medias) ? data.medias : null;
            if (!list) throw new StatsError('收藏夹接口缺少 medias 列表', 'parse');

            let added = 0;
            list.forEach((item) => {
                if (!item || typeof item !== 'object') return;
                const key = dedupeKey(item);
                if (key !== null) {
                    if (seen.has(key)) return;
                    seen.add(key);
                }
                medias.push(item);
                added += 1;
            });

            hooks.onProgress({ page: pn, loaded: medias.length, total: mediaCount });

            const hasMore = data.has_more === true || data.has_more === 1;
            if (!hasMore) break;
            if (list.length === 0) break;             // has_more 为真但本页为空：停止，避免死循环
            if (added === 0) break;                   // 整页都是重复数据：停止，避免死循环
            if (medias.length >= LIMITS.maxMedias || pn >= LIMITS.maxPages) {
                truncated = true;
                break;
            }
            pn += 1;
        }

        return { medias: medias, truncated: truncated, folderTitle: folderTitle, mediaCount: mediaCount };
    }

    /** 拉取单个视频的全部分P（标题 + 独立时长） */
    async function fetchPageList(bvid) {
        if (!bvid) throw new StatsError('缺少 bvid，无法获取分P信息', 'error');
        const data = await requestJson(API.pageList + '?bvid=' + encodeURIComponent(bvid), 'pagelist');
        if (!Array.isArray(data)) throw new StatsError('分P接口返回结构异常', 'parse');

        const parts = [];
        data.forEach((raw, index) => {
            if (!raw || typeof raw !== 'object') return;
            const rawIndex = Number(raw.page);
            const order = Number.isFinite(rawIndex) && rawIndex > 0 ? Math.floor(rawIndex) : index + 1;
            const title = typeof raw.part === 'string' && raw.part.trim() ? raw.part.trim() : 'P' + order;
            parts.push({
                index: order,
                title: title,
                duration: normalizeSeconds(raw.duration)
            });
        });
        if (parts.length === 0) throw new StatsError('分P接口未返回任何分P', 'parse');
        parts.sort((a, b) => a.index - b.index);
        return parts;
    }

    /** 有界并发；单个失败不中断整批，错误统一收集 */
    async function mapWithConcurrency(items, limit, fn) {
        const size = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
        const errors = [];
        let cursor = 0;
        async function worker() {
            for (;;) {
                const index = cursor;
                cursor += 1;
                if (index >= items.length) return;
                try {
                    await fn(items[index], index);
                } catch (error) {
                    errors.push(error);
                }
            }
        }
        await Promise.all(Array.from({ length: size }, () => worker()));
        return errors;
    }

    /* ================= 数据模型 ================= */

    function buildEntries(medias) {
        const singles = [];
        const multis = [];
        medias.forEach((media) => {
            const title = typeof media.title === 'string' && media.title.trim()
                ? media.title.trim()
                : (typeof (media.bvid || media.bv_id) === 'string' && (media.bvid || media.bv_id)
                    ? (media.bvid || media.bv_id) : '(无标题)');
            const entry = {
                media: media,
                bvid: typeof media.bvid === 'string' && media.bvid
                    ? media.bvid
                    : (typeof media.bv_id === 'string' ? media.bv_id : ''),
                title: title,
                partCount: partCountOf(media),
                listDuration: normalizeSeconds(media.duration),
                parts: null,
                error: null
            };
            if (entry.partCount > 1) multis.push(entry);
            else singles.push(entry);
        });
        return { singles: singles, multis: multis };
    }

    function attachParts(entry, parts) {
        entry.parts = parts.map((part) => ({
            index: part.index,
            title: part.title,
            duration: part.duration,
            checked: part.duration !== null // 默认全选（时长无效的不可选）
        }));
        entry.error = null;
    }

    /** 按用户勾选结果汇总 */
    function computeResult(model) {
        const groups = [];
        const skipped = [];
        let total = 0;
        let partTotal = 0;

        model.singles.forEach((entry) => {
            if (entry.listDuration === null) {
                skipped.push({ title: entry.title, reason: '列表时长无效' });
                return;
            }
            total += entry.listDuration;
            partTotal += 1;
            groups.push({
                title: entry.title,
                bvid: entry.bvid,
                single: true,
                seconds: entry.listDuration,
                rows: [{ label: '', seconds: entry.listDuration }]
            });
        });

        model.multis.forEach((entry) => {
            if (entry.error) {
                skipped.push({ title: entry.title, reason: entry.error });
                return;
            }
            const chosen = (entry.parts || []).filter((part) => part.checked && part.duration !== null);
            if (chosen.length === 0) {
                skipped.push({ title: entry.title, reason: '未选择任何分P' });
                return;
            }
            const seconds = chosen.reduce((sum, part) => sum + part.duration, 0);
            total += seconds;
            partTotal += chosen.length;
            groups.push({
                title: entry.title,
                bvid: entry.bvid,
                single: false,
                seconds: seconds,
                rows: chosen.map((part) => ({
                    label: 'P' + part.index + ' ' + part.title,
                    seconds: part.duration
                }))
            });
        });

        return {
            total: total,
            groups: groups,
            skipped: skipped,
            videoCount: groups.length,
            partCount: partTotal
        };
    }

    /* ================= 浮出层 ================= */

    let activePanel = null;

    function createPanel(title) {
        if (activePanel) activePanel.close(true);
        ensureStyle();

        const titleEl = el('div', { className: 'bfd-title', textContent: title || '' });
        const closeBtn = el('button', { className: 'bfd-x', textContent: '×', title: '关闭' });
        const body = el('div', { className: 'bfd-body' });
        const foot = el('div', { className: 'bfd-foot' });
        const panel = el('div', { className: 'bfd-panel' }, [
            el('div', { className: 'bfd-head' }, [titleEl, closeBtn]),
            body,
            foot
        ]);
        const root = el('div', { id: PANEL_ID }, panel);
        document.body.appendChild(root);

        let closed = false;
        let onClose = null;

        const api = {
            root: root,
            body: body,
            foot: foot,
            setTitle: function (text) { titleEl.textContent = text; },
            setBody: function (node) {
                body.textContent = '';
                appendChildren(body, node);
            },
            setFoot: function (node) {
                foot.textContent = '';
                appendChildren(foot, node);
                foot.style.display = node ? '' : 'none';
            },
            setOnClose: function (fn) { onClose = typeof fn === 'function' ? fn : null; },
            close: function (silent) {
                if (closed) return;
                closed = true;
                if (activePanel === api) activePanel = null;
                if (root.parentNode) root.parentNode.removeChild(root);
                const callback = onClose;
                onClose = null;
                if (!silent && callback) {
                    try {
                        callback();
                    } catch (error) {
                        console.error('[bfav-duration] onClose 回调异常:', error);
                    }
                }
            }
        };

        foot.style.display = 'none';
        closeBtn.addEventListener('click', () => api.close(false));
        root.addEventListener('click', (event) => {
            if (event.target === root) api.close(false);
        });

        activePanel = api;
        return api;
    }

    function showError(message) {
        const panel = createPanel('统计失败');
        panel.setBody([
            el('div', { className: 'bfd-error', textContent: message || '未知错误' }),
            el('div', { className: 'bfd-note', textContent: '请确认已登录 B 站且有该收藏夹的访问权限，然后重试。' })
        ]);
        panel.setFoot(el('button', {
            className: 'bfd-btn-primary',
            textContent: '关闭',
            onclick: () => panel.close(false)
        }));
        return panel;
    }

    /* ---------- 分P选择层 ---------- */

    function showSelection(panel, model, info) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (fn, arg) => {
                if (settled) return;
                settled = true;
                panel.setOnClose(null);
                fn(arg);
            };

            panel.setOnClose(() => finish(reject, new CancelledError()));

            const listEl = el('div', { className: 'bfd-list' });
            const summaryEl = el('div', { className: 'bfd-summary' });
            const btnAll = el('button', { className: 'bfd-btn-ghost', textContent: '全选' });
            const btnNone = el('button', { className: 'bfd-btn-ghost', textContent: '全不选' });
            const toolbar = el('div', { className: 'bfd-toolbar' }, [btnAll, btnNone, summaryEl]);

            let views = [];

            function selectableParts() {
                const out = [];
                model.multis.forEach((entry) => {
                    (entry.parts || []).forEach((part) => {
                        if (part.duration !== null) out.push(part);
                    });
                });
                return out;
            }

            function updateSummary() {
                const parts = selectableParts();
                const chosen = parts.filter((part) => part.checked);
                const seconds = chosen.reduce((sum, part) => sum + part.duration, 0);
                summaryEl.textContent = '已选 ' + chosen.length + ' / ' + parts.length + ' 个分P，合计 ' + formatHMS(seconds);
            }

            function syncParts(view) {
                view.partChecks.forEach((item) => {
                    if (item.part.duration !== null) item.checkbox.checked = !!item.part.checked;
                });
            }

            function syncGroup(view) {
                const valid = view.validParts;
                const checkedCount = valid.filter((part) => part.checked).length;
                const seconds = valid
                    .filter((part) => part.checked)
                    .reduce((sum, part) => sum + part.duration, 0);
                if (view.groupCheck) {
                    view.groupCheck.disabled = valid.length === 0;
                    view.groupCheck.checked = valid.length > 0 && checkedCount === valid.length;
                    view.groupCheck.indeterminate = checkedCount > 0 && checkedCount < valid.length;
                }
                view.meta.textContent = checkedCount + '/' + valid.length + ' P · ' + formatHMS(seconds);
            }

            function buildGroup(entry) {
                const meta = el('span', { className: 'bfd-group-meta' });
                const head = el('div', { className: 'bfd-group-head' });
                const box = el('div', { className: 'bfd-group' }, head);
                const view = { entry: entry, box: box, meta: meta, partChecks: [], groupCheck: null, validParts: [] };

                head.appendChild(el('span', { className: 'bfd-group-title', textContent: entry.title }));
                head.appendChild(meta);

                if (entry.error) {
                    meta.textContent = entry.partCount + ' P';
                    const retry = el('button', { className: 'bfd-btn-ghost', textContent: '重试' });
                    retry.addEventListener('click', async () => {
                        retry.disabled = true;
                        retry.textContent = '重试中…';
                        try {
                            attachParts(entry, await fetchPageList(entry.bvid));
                        } catch (error) {
                            entry.parts = null;
                            entry.error = error && error.message ? error.message : '获取分P失败';
                        }
                        render();
                    });
                    head.insertBefore(retry, meta);
                    box.appendChild(el('div', {
                        className: 'bfd-error',
                        textContent: '获取分P失败：' + entry.error + '（该视频不会计入统计）'
                    }));
                    return view;
                }

                const parts = entry.parts || [];
                view.validParts = parts.filter((part) => part.duration !== null);

                const groupCheck = el('input', { type: 'checkbox', title: '全选/取消该视频的时分P' });
                view.groupCheck = groupCheck;
                groupCheck.addEventListener('change', () => {
                    view.validParts.forEach((part) => { part.checked = groupCheck.checked; });
                    syncParts(view);
                    syncGroup(view);
                    updateSummary();
                });
                head.insertBefore(groupCheck, head.firstChild);

                parts.forEach((part) => {
                    const checkbox = el('input', { type: 'checkbox' });
                    const row = el('label', { className: 'bfd-part' }, [
                        checkbox,
                        el('span', { className: 'bfd-part-idx', textContent: 'P' + part.index }),
                        el('span', { className: 'bfd-part-title', textContent: part.title }),
                        el('span', {
                            className: 'bfd-part-dur',
                            textContent: part.duration === null ? '时长无效' : formatHMS(part.duration)
                        })
                    ]);
                    if (part.duration === null) {
                        checkbox.disabled = true;
                        row.classList.add('bfd-part-invalid');
                    } else {
                        checkbox.checked = !!part.checked;
                        checkbox.addEventListener('change', () => {
                            part.checked = checkbox.checked;
                            syncGroup(view);
                            updateSummary();
                        });
                    }
                    box.appendChild(row);
                    view.partChecks.push({ part: part, checkbox: checkbox });
                });

                if (parts.length !== entry.partCount) {
                    box.appendChild(el('div', {
                        className: 'bfd-note',
                        textContent: '提示：列表标记为 ' + entry.partCount + ' P，分P接口实际返回 ' + parts.length + ' 个'
                    }));
                }

                syncGroup(view);
                return view;
            }

            function render() {
                listEl.textContent = '';
                views = model.multis.map(buildGroup);
                views.forEach((view) => listEl.appendChild(view.box));
                updateSummary();
            }

            function setAll(checked) {
                views.forEach((view) => {
                    view.validParts.forEach((part) => { part.checked = checked; });
                    syncParts(view);
                    syncGroup(view);
                });
                updateSummary();
            }

            btnAll.addEventListener('click', () => setAll(true));
            btnNone.addEventListener('click', () => setAll(false));

            const btnCancel = el('button', { className: 'bfd-btn-ghost', textContent: '取消' });
            const btnOk = el('button', { className: 'bfd-btn-primary', textContent: '确认统计' });
            btnCancel.addEventListener('click', () => panel.close(false));
            btnOk.addEventListener('click', () => finish(resolve, true));

            panel.setTitle('选择需要统计的分P');
            panel.setBody([
                el('div', {
                    className: 'bfd-note',
                    textContent: '共 ' + model.multis.length + ' 个多P视频，默认全选；另有 ' + model.singles.length +
                        ' 个单P视频默认全部计入。勾选完成后点击“确认统计”。'
                }),
                info.truncated ? el('div', { className: 'bfd-warn', textContent: '已达到分页/数量上限，收藏夹可能未读取完整。' }) : null,
                toolbar,
                listEl
            ]);
            panel.setFoot([btnCancel, btnOk]);
            render();
        });
    }

    /* ---------- 结果层 ---------- */

    function buildPlainText(result, info) {
        const lines = [];
        lines.push('收藏夹：' + (info.folderTitle || info.mediaId));
        lines.push('总时长：' + formatHuman(result.total) + '（' + formatHMS(result.total) + '）');
        lines.push('纳入统计：' + result.videoCount + ' 个视频 / ' + result.partCount + ' 个分P');
        lines.push('');
        result.groups.forEach((group, index) => {
            lines.push((index + 1) + '. ' + group.title + '  ' + formatHMS(group.seconds));
            if (!group.single) {
                group.rows.forEach((row) => lines.push('    - ' + row.label + '  ' + formatHMS(row.seconds)));
            }
        });
        if (result.skipped.length > 0) {
            lines.push('');
            lines.push('未纳入统计：');
            result.skipped.forEach((item) => lines.push('- ' + item.title + '（' + item.reason + '）'));
        }
        return lines.join('\n');
    }

    function showResult(panel, result, info) {
        panel.setOnClose(null);
        panel.setTitle('统计结果');

        const detail = el('div', { className: 'bfd-detail' });
        result.groups.forEach((group) => {
            const box = el('div', { className: 'bfd-group' }, [
                el('div', { className: 'bfd-row' }, [
                    el('span', { className: 'bfd-row-title', textContent: group.title }),
                    el('span', { className: 'bfd-row-dur', textContent: formatHMS(group.seconds) })
                ])
            ]);
            if (!group.single) {
                group.rows.forEach((row) => {
                    box.appendChild(el('div', { className: 'bfd-row bfd-sub' }, [
                        el('span', { className: 'bfd-row-title', textContent: row.label }),
                        el('span', { className: 'bfd-row-dur', textContent: formatHMS(row.seconds) })
                    ]));
                });
            }
            detail.appendChild(box);
        });

        if (result.skipped.length > 0) {
            const skippedBox = el('div', { className: 'bfd-skipped' });
            skippedBox.appendChild(el('div', { textContent: '未纳入统计（' + result.skipped.length + ' 项）：' }));
            result.skipped.forEach((item) => {
                skippedBox.appendChild(el('div', { textContent: '· ' + item.title + ' —— ' + item.reason }));
            });
            detail.appendChild(skippedBox);
        }

        const copyBtn = el('button', { className: 'bfd-btn-ghost', textContent: '复制结果' });
        copyBtn.addEventListener('click', () => {
            const text = buildPlainText(result, info);
            const done = () => { copyBtn.textContent = '已复制'; };
            const fallback = () => {
                const textarea = el('textarea', { value: text });
                textarea.style.position = 'fixed';
                textarea.style.opacity = '0';
                document.body.appendChild(textarea);
                textarea.select();
                let ok = false;
                try {
                    ok = document.execCommand('copy');
                } catch (error) {
                    ok = false;
                }
                if (textarea.parentNode) textarea.parentNode.removeChild(textarea);
                if (ok) done();
                else copyBtn.textContent = '复制失败';
            };
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(text).then(done, fallback);
            } else {
                fallback();
            }
        });

        const closeBtn = el('button', { className: 'bfd-btn-primary', textContent: '关闭' });
        closeBtn.addEventListener('click', () => panel.close(false));

        panel.setBody([
            el('div', { className: 'bfd-total' }, [
                el('div', { className: 'bfd-total-label', textContent: '总时长' }),
                el('div', { className: 'bfd-total-value', textContent: formatHuman(result.total) }),
                el('div', { className: 'bfd-total-sub', textContent: formatHMS(result.total) + ' · 共 ' + result.total + ' 秒' })
            ]),
            el('div', {
                className: 'bfd-meta',
                textContent: '收藏夹：' + (info.folderTitle || info.mediaId) + ' · 纳入统计 ' + result.videoCount +
                    ' 个视频 / ' + result.partCount + ' 个分P' +
                    (result.skipped.length > 0 ? ' · 未纳入 ' + result.skipped.length + ' 项' : '')
            }),
            info.truncated ? el('div', { className: 'bfd-warn', textContent: '已达到分页/数量上限，结果可能不完整。' }) : null,
            detail
        ]);
        panel.setFoot([copyBtn, closeBtn]);
    }

    /* ================= 主流程 ================= */

    function createContext() {
        return {
            cancelled: false,
            cancel: function () { this.cancelled = true; },
            throwIfCancelled: function () {
                if (this.cancelled) throw new CancelledError();
            }
        };
    }

    async function runFlow(mediaId, ctx) {
        const panel = createPanel('统计收藏夹时长');
        panel.setOnClose(() => ctx.cancel());
        const statusEl = el('div', { className: 'bfd-status', textContent: '正在读取收藏夹列表…' });
        panel.setBody(statusEl);

        const fetched = await fetchAllMedias(mediaId, {
            throwIfCancelled: () => ctx.throwIfCancelled(),
            onProgress: (progress) => {
                statusEl.textContent = '正在读取收藏夹列表… 第 ' + progress.page + ' 页，已获取 ' + progress.loaded +
                    (progress.total !== null ? ' / ' + progress.total : '') + ' 个视频';
            }
        });
        ctx.throwIfCancelled();

        if (fetched.medias.length === 0) {
            throw new StatsError('收藏夹为空，或没有可见的视频', 'error');
        }

        const model = buildEntries(fetched.medias);
        const info = {
            mediaId: mediaId,
            folderTitle: fetched.folderTitle,
            truncated: fetched.truncated
        };

        if (model.multis.length > 0) {
            let done = 0;
            const errors = await mapWithConcurrency(model.multis, LIMITS.pageListConcurrency, async (entry) => {
                ctx.throwIfCancelled();
                try {
                    attachParts(entry, await fetchPageList(entry.bvid));
                } catch (error) {
                    if (error instanceof CancelledError) throw error;
                    entry.parts = null;
                    entry.error = error && error.message ? error.message : '获取分P失败';
                }
                done += 1;
                statusEl.textContent = '正在获取分P信息… ' + done + ' / ' + model.multis.length;
            });

            const fatal = errors.find((error) => error instanceof CancelledError ||
                (error && (error.kind === 'risk' || error.kind === 'fatal')));
            ctx.throwIfCancelled();
            if (fatal) throw fatal;

            // 用户确认后才统计
            await showSelection(panel, model, info);
            ctx.throwIfCancelled();
        }

        const result = computeResult(model);
        showResult(panel, result, info);
        notify('统计完成', '总时长 ' + formatHuman(result.total) + '（' + result.videoCount + ' 个视频）');
        console.log('[bfav-duration] 统计结果:', result);
    }

    async function onButtonClick() {
        if (isBusy) return;
        const mediaId = extractFavId();
        if (!mediaId) {
            showError('无法从当前页面提取收藏夹 ID');
            return;
        }

        const btn = document.getElementById(BTN_ID);
        isBusy = true;
        if (btn) {
            btn.disabled = true;
            btn.textContent = '统计中…';
        }

        const ctx = createContext();
        try {
            await runFlow(mediaId, ctx);
        } catch (error) {
            if (!(error instanceof CancelledError)) {
                console.error('[bfav-duration] 统计失败:', error);
                const message = error && error.message ? error.message : '未知错误';
                showError(message);
                notify('统计失败', message);
            }
        } finally {
            isBusy = false;
            const current = document.getElementById(BTN_ID);
            if (current) {
                current.disabled = false;
                current.textContent = '统计收藏时长';
            }
        }
    }

    /* ================= 页面按钮 ================= */

    function extractFavId() {
        let url;
        try {
            url = new URL(window.location.href);
        } catch (error) {
            return null;
        }
        let id = null;
        const match = url.pathname.match(/\/medialist\/detail\/ml(\d+)/);
        if (match) {
            id = match[1];
        } else if (url.pathname.indexOf('/favlist') !== -1) {
            id = url.searchParams.get('fid');
        }
        if (!id) id = url.searchParams.get('media_id');
        if (!id) return null;
        const clean = String(id).trim();
        return /^\d+$/.test(clean) ? clean : null;
    }

    let isBusy = false;

    function ensureButton() {
        if (!document.body) return;
        if (document.getElementById(BTN_ID)) return; // 防止重复添加
        ensureStyle();
        const btn = el('button', {
            id: BTN_ID,
            className: 'bfd-btn',
            textContent: isBusy ? '统计中…' : '统计收藏时长'
        });
        btn.disabled = isBusy;
        btn.addEventListener('click', onButtonClick);
        document.body.appendChild(btn);
    }

    function init() {
        ensureButton();
        // B 站是 SPA：路由切换 / 节点被重建后补回按钮，同时保证只有一个
        setInterval(ensureButton, 2000);
        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && activePanel) activePanel.close(false);
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
        window.addEventListener('load', ensureButton);
    } else {
        init();
    }
})();
