// ==UserScript==
// @name         ALDI TALK 自动领取 1 GB
// @namespace    local.alditalk.data-monitor
// @version      1.1.0
// @description  监控 Inland 国内剩余流量；≤1 GB 时点击免费 +1 GB，持久记录并核验到账。
// @match        https://www.alditalk-kundenportal.de/portal/auth/uebersicht*
// @run-at       document-idle
// @noframes
// @grant        GM_notification
// ==/UserScript==

/*
安装：在 Tampermonkey 中新建脚本，粘贴本文件全部内容并保存，然后打开
https://www.alditalk-kundenportal.de/portal/auth/uebersicht/
首次安装即开始监控。右下角提供暂停、继续核验、刷新和人工处理入口。
复用当前浏览器登录，不读取、不保存账号密码。电脑和浏览器需要保持运行。
检查间隔为 2 秒；正常刷新间隔为 30 秒。页面显示或精确剩余量 ≤ 1.01 GB 时，
改为每 5 秒刷新；余额回升后恢复普通间隔。运营商更新和浏览器后台调度会产生延迟。
适配依据：2026-11-27 实际网页的 one-stack.usage-meter / one-usage-meter / one-button。
页面内领取按钮的 inverse 属性表示仍高于可领取阈值；灰色按钮的 aria-disabled
并不反映此业务条件。网页逻辑使用剩余量 > 阈值进行拦截，因此等于阈值可以领取。
短信验证需要本人在网页完成。脚本不调用私有领取 API，不处理付费充值或套餐变更。
*/

(function () {
  'use strict';

  const CONFIG = Object.freeze({
    thresholdGB: 1,
    checkMs: 2000,
    refreshMs: 30000,
    fastRefreshThresholdGB: 1.01,
    fastRefreshMs: 5000,
    verifyRefreshMs: 10000,
    loadTimeoutMs: 90000,
    claimTimeoutMs: 180000,
    cooldownMs: 30000,
    minimumIncreaseGB: 0.25,
  });
  const PREFIX = 'aldi-talk-auto-refill:v1:';
  const PANEL_ID = 'aldi-talk-auto-refill-panel';
  const LOCK_NAME = PREFIX + 'claim';

  function normalize(value) {
    return String(value ?? '').replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function germanNumber(value) {
    let s = normalize(value).replace(/\s/g, '');
    if (/^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(s)) s = s.replace(/\./g, '');
    s = s.replace(',', '.');
    return /^\d+(?:\.\d+)?$/.test(s) ? Number(s) : NaN;
  }

  function quantity(value) {
    const match = normalize(value).match(/^(\d[\d.,\s]*)\s*(KB|MB|GB|TB)$/i);
    if (!match) return null;
    const number = germanNumber(match[1]);
    const factor = { KB: 1 / 1048576, MB: 1 / 1024, GB: 1, TB: 1024 }[match[2].toUpperCase()];
    return Number.isFinite(number) && number >= 0 ? { gb: number * factor, unit: match[2].toUpperCase(), text: normalize(value) } : null;
  }

  // Reject contradictory or missing data rather than turning it into zero.
  function evaluateReading({ remaining, total, percent, eligible }) {
    const shown = quantity(remaining);
    if (!shown) throw new Error('国内剩余流量格式无法识别');
    const allocation = quantity(normalize(total).replace(/^von\s+/i, ''));
    let gb = shown.gb;
    let source = '页面显示值';
    const ratio = percent === null || percent === '' || percent === undefined ? NaN : Number(percent);
    if (Number.isFinite(ratio) && allocation && allocation.gb > 0) {
      if (ratio < 0 || ratio > 100) throw new Error('进度比例超出范围');
      const calculated = allocation.gb * ratio / 100;
      const scale = { KB: 1 / 1048576, MB: 1 / 1024, GB: 1, TB: 1024 }[shown.unit];
      if (Math.abs(calculated - shown.gb) > scale * 0.501 + 0.002) {
        throw new Error('流量数值与进度比例不一致');
      }
      gb = calculated;
      source = '进度比例 × 总量';
    }
    return { gb, shown: shown.text, totalGB: allocation?.gb ?? null, source, eligible: eligible === true };
  }

  function decision(reading, ledger, now = Date.now()) {
    if (ledger.pending) {
      const p = ledger.pending;
      const increase = reading.gb - p.beforeGB;
      // A request-accepted toast alone is not proof that data was credited.
      if (increase >= CONFIG.minimumIncreaseGB || (p.beforeGB <= 1 && reading.gb > 1)) return 'credited';
      if (now - p.startedAt >= CONFIG.claimTimeoutMs) return 'uncertain';
      return 'verify';
    }
    if (now - (ledger.lastSuccessAt || 0) < CONFIG.cooldownMs) return 'cooldown';
    if (!Number.isFinite(reading.gb) || reading.gb < 0) return 'invalid';
    return reading.gb <= CONFIG.thresholdGB && reading.eligible ? 'claim' : 'monitor';
  }

  function refreshIntervalMs(reading, hasPending = false) {
    const shown = quantity(reading?.shown);
    const nearThreshold = (Number.isFinite(reading?.gb) && reading.gb >= 0 && reading.gb <= CONFIG.fastRefreshThresholdGB)
      || (shown !== null && shown.gb <= CONFIG.fastRefreshThresholdGB);
    if (nearThreshold) return CONFIG.fastRefreshMs;
    return hasPending ? CONFIG.verifyRefreshMs : CONFIG.refreshMs;
  }

  function refreshDeadline(now, previousDeadline, previousInterval, nextInterval) {
    if (nextInterval === previousInterval) return previousDeadline;
    return nextInterval < previousInterval ? Math.min(previousDeadline, now + nextInterval) : now + nextInterval;
  }

  // Node-only exports let the decision rules be tested without accessing an account.
  if (typeof module === 'object' && module.exports && typeof document === 'undefined') {
    module.exports = { CONFIG, normalize, germanNumber, quantity, evaluateReading, decision, refreshIntervalMs, refreshDeadline };
    return;
  }
  if (window.top !== window.self || document.getElementById(PANEL_ID)) return;

  const startedAt = Date.now();
  let nextRefreshAt = startedAt + CONFIG.refreshMs;
  let activeRefreshMs = CONFIG.refreshMs;
  let refreshTimer = null;
  let busy = false;
  let account = null;
  let panel;
  let store;
  let statusText = '等待账户和流量卡片加载…';

  function load(key, fallback) {
    const raw = localStorage.getItem(PREFIX + key);
    if (raw === null) return fallback;
    try { return JSON.parse(raw); } catch { throw new Error('本地领取记录损坏，请先人工核实'); }
  }

  function save(key, value) {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  }

  function ledger() {
    const result = load('ledger', { pending: null, lastSuccessAt: 0, history: [] });
    if (!result || !Array.isArray(result.history) || !Number.isFinite(result.lastSuccessAt)) throw new Error('领取记录格式异常');
    if (result.pending && (!Number.isFinite(result.pending.beforeGB) || !Number.isFinite(result.pending.startedAt) || !result.pending.account)) {
      throw new Error('待核验领取记录不完整');
    }
    return result;
  }

  function notify(message) {
    try {
      if (typeof GM_notification === 'function') GM_notification({ title: 'ALDI TALK 流量助手', text: message, timeout: 10000, tag: PREFIX + 'notice' });
    } catch { /* The panel remains available if system notifications are unavailable. */ }
  }

  function rootsUnder(root = document) {
    const roots = [root];
    for (let i = 0; i < roots.length; i++) {
      for (const el of roots[i].querySelectorAll('*')) {
        if (el.id !== PANEL_ID && el.shadowRoot) roots.push(el.shadowRoot);
      }
    }
    return roots;
  }

  function queryAll(roots, selector) {
    return roots.flatMap(root => Array.from(root.querySelectorAll(selector)));
  }

  function readCard(roots) {
    const cards = queryAll(roots, 'one-stack.usage-meter').filter(card =>
      normalize(card.querySelector('one-button[slot="footer"]')?.textContent) === 'Inland');
    if (cards.length === 0) return null;
    if (cards.length !== 1) throw new Error('存在多个国内流量卡片，已暂停以避免选错');
    const card = cards[0];
    const meter = card.querySelector('one-usage-meter');
    const action = meter?.querySelector('one-button[slot="action"]');
    if (!meter || !action || normalize(action.textContent) !== '1 GB') throw new Error('未找到预期的国内 +1 GB 领取入口');
    const innerButton = action.shadowRoot?.querySelector('button');
    if (!innerButton) return null;
    const disabled = action.hasAttribute('disabled') || innerButton.disabled || innerButton.getAttribute('aria-disabled') === 'true';
    // Verified current site rule: inverse=true exactly when remaining > refill threshold.
    const eligible = !action.hasAttribute('inverse') && action.inverse !== true && !disabled;
    const total = Array.from(meter.querySelectorAll('one-text')).map(el => normalize(el.textContent)).find(s => /^von\s+/i.test(s));
    const progress = meter.shadowRoot?.querySelector('[role="progressbar"]');
    const reading = evaluateReading({
      remaining: meter.querySelector('one-heading')?.textContent,
      total,
      percent: progress?.getAttribute('aria-valuenow'),
      eligible,
    });
    return { ...reading, action, innerButton };
  }

  async function readAccount(roots) {
    const phones = new Set(queryAll(roots, 'one-subscription-switcher-item[slot="active"] [slot="label"]').map(el => normalize(el.textContent))
      .filter(text => /^(?:\+49|0049|0)[\d\s/-]{8,20}$/.test(text)).map(text => text.replace(/\D/g, '')));
    if (!phones.size) return null;
    if (phones.size !== 1) throw new Error('页面出现多个账户号码，已暂停');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode([...phones][0]));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function openModals(roots) {
    return queryAll(roots, 'one-modal').filter(el => el.hasAttribute('open') || el.open === true);
  }

  function visible(el) {
    for (let p = el; p; p = p.parentElement || p.getRootNode()?.host) {
      if (p.hidden || p.getAttribute?.('aria-hidden') === 'true') return false;
      if (p.nodeType === 1 && getComputedStyle(p).display === 'none') return false;
    }
    return el.getClientRects().length > 0;
  }

  function responseMessages(roots) {
    return queryAll(roots, 'one-notification, one-alert, [role="alert"], [role="status"]')
      .filter(visible).map(el => normalize(el.textContent)).join(' ');
  }

  function show(text, reading = null) {
    statusText = text;
    if (!panel) return;
    panel.querySelector('[data-status]').textContent = text;
    panel.querySelector('[data-reading]').textContent = reading ? `Inland：${reading.gb.toFixed(3)} GB（页面 ${reading.shown}）` : '';
    panel.querySelector('[data-clock]').textContent = `检查：${new Date().toLocaleTimeString()} · 阈值 ≤ 1 GB · 刷新 ${activeRefreshMs / 1000} 秒`;
    let settings;
    try { settings = load('settings', { enabled: true, halt: null }); }
    catch { settings = { enabled: false, halt: '存储不可用' }; }
    panel.querySelector('[data-toggle]').textContent = settings.enabled && !settings.halt ? '暂停' : '继续监控 / 核验';
  }

  function halt(reason) {
    cancelRefreshTimer();
    const settings = load('settings', { enabled: true, halt: null });
    if (settings.halt !== reason) notify(reason);
    save('settings', { enabled: false, halt: reason });
    show('已暂停：' + reason);
  }

  function refresh() {
    cancelRefreshTimer();
    nextRefreshAt = Date.now() + CONFIG.refreshMs;
    location.reload();
  }

  function cancelRefreshTimer() {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }

  function armRefreshTimer() {
    cancelRefreshTimer();
    // A dedicated timer avoids rounding a 5-second deadline to the 2-second check loop.
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void check();
    }, Math.max(0, nextRefreshAt - Date.now()));
  }

  function scheduleRefresh(reading, hasPending = false, reset = false) {
    const interval = refreshIntervalMs(reading, hasPending);
    const now = Date.now();
    const deadline = reset ? now + interval : refreshDeadline(now, nextRefreshAt, activeRefreshMs, interval);
    const changed = deadline !== nextRefreshAt || interval !== activeRefreshMs;
    nextRefreshAt = deadline;
    activeRefreshMs = interval;
    if (changed || (refreshTimer === null && deadline > now)) armRefreshTimer();
  }

  async function check() {
    if (busy) return;
    busy = true;
    try {
      const settings = load('settings', { enabled: true, halt: null });
      if (!settings.enabled || settings.halt) { cancelRefreshTimer(); show('已暂停：' + (settings.halt || '手动暂停')); return; }
      if (!/^\/portal\/auth\/uebersicht\/?$/.test(location.pathname)) { cancelRefreshTimer(); show('请回到账户概览页继续监控'); return; }
      if (!navigator.locks?.request) { halt('浏览器缺少跨标签页锁，请使用新版 Chrome 或 Edge'); return; }
      await navigator.locks.request(LOCK_NAME, { ifAvailable: true }, async lock => {
        if (!lock) { show('其他标签页正在检查，等待…'); return; }
        const latestSettings = load('settings', { enabled: true, halt: null });
        if (!latestSettings.enabled || latestSettings.halt) return;
        const roots = rootsUnder();
        const currentAccount = await readAccount(roots);
        const data = readCard(roots);
        if (!currentAccount || !data) {
          show('等待登录后的国内流量卡片…');
          if (Date.now() - startedAt > CONFIG.loadTimeoutMs) halt('账户或流量读取超时，请检查登录和页面加载状态');
          return;
        }
        if (account && account !== currentAccount) { halt('当前账户已切换，请核对后继续'); return; }
        account = currentAccount;
        const record = ledger();
        if (record.pending && record.pending.account !== account) { halt('另一账户有未核验的领取，请先人工处理'); return; }
        const modals = openModals(roots);
        if (modals.length) {
          const text = modals.map(el => normalize(el.textContent)).join(' ');
          halt(/OTP|verification|Verifizierung|验证码|Bestätigungscode|Sicherheitscode/i.test(text)
            ? '请在网页完成短信验证，再点击“继续监控 / 核验”'
            : '网页弹出窗口需要处理，关闭或完成后点击继续');
          return;
        }
        const messages = responseMessages(roots);
        if (record.pending && /Buchung fehlgeschlagen/i.test(messages)) { halt('网页报告领取失败，请人工核对后处理记录'); return; }
        if (record.pending && /Bestellung erhalten|Anfrage zur Nachbuchung erhalten/i.test(messages) && !record.pending.acknowledged) {
          record.pending.acknowledged = true;
          save('ledger', record);
        }
        const mode = decision(data, record);
        if (mode === 'credited') {
          record.history.push({ requestedAt: record.pending.startedAt, verifiedAt: Date.now(), beforeGB: record.pending.beforeGB, afterGB: data.gb });
          record.history = record.history.slice(-30);
          record.pending = null;
          record.lastSuccessAt = Date.now();
          save('ledger', record);
          notify(`已核验国内流量增加，当前 ${data.gb.toFixed(3)} GB`);
          scheduleRefresh(data, false, true);
          show('已核验到账，继续监控', data);
          return;
        }
        if (mode === 'uncertain') { halt('领取结果在 3 分钟内未能核实；已阻止重复领取，请人工核对'); return; }
        if (mode === 'invalid') { halt('流量数值无效'); return; }
        if (mode === 'claim') {
          // Persist before clicking, including when the site reloads immediately.
          record.pending = { id: crypto.randomUUID(), account, beforeGB: data.gb, startedAt: Date.now(), acknowledged: false };
          save('ledger', record);
          scheduleRefresh(data, true, true);
          show('正在领取免费 1 GB，等待结果…', data);
          data.innerButton.click();
          return;
        }
        scheduleRefresh(data, mode === 'verify');
        show(mode === 'verify' ? '已点击领取，正在核验到账…' : mode === 'cooldown' ? '领取后短暂等待，继续监控' : '监控中；达到 ≤ 1 GB 且网页允许领取时自动执行', data);
        if (Date.now() >= nextRefreshAt) refresh();
      });
    } catch (error) {
      try { halt(error.message || String(error)); } catch { show('已停止：无法读写领取记录，请检查浏览器存储设置'); }
    } finally { busy = false; }
  }

  function buildPanel() {
    const host = document.createElement('div');
    host.id = PANEL_ID;
    host.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483647;max-width:calc(100vw - 28px)';
    panel = host.attachShadow({ mode: 'open' });
    panel.innerHTML = `<style>
      :host{all:initial} section{font:13px/1.6 system-ui,sans-serif;width:330px;max-width:calc(100vw - 60px);padding:14px;color:#202335;background:#fff;border:1px solid #cbd0e0;border-radius:12px;box-shadow:0 4px 24px #0002}
      strong{font-size:14px} p{margin:6px 0;overflow-wrap:anywhere} small{color:#626879} nav{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}button{font:inherit;padding:5px 9px;border:1px solid #bcc3d5;border-radius:6px;background:#f5f6fa;color:#24265b;cursor:pointer}
      details{margin-top:8px} summary{cursor:pointer} .danger{color:#9c3030}
    </style><section aria-label="ALDI TALK 流量助手">
      <strong>ALDI TALK · 自动领取 1 GB</strong>
      <p data-reading></p><p data-status></p><small data-clock></small>
      <nav><button data-toggle>暂停</button><button data-refresh>立即刷新</button></nav>
      <details><summary>领取记录与人工处理</summary>
        <p>结果不明时先在网页核实。继续按钮会保留记录并继续核验。</p>
        <button data-record>查看记录</button><button data-resolve class="danger">人工确认已处理</button>
      </details>
    </section>`;
    document.body.appendChild(host);
    panel.querySelector('[data-toggle]').addEventListener('click', () => {
      const settings = load('settings', { enabled: true, halt: null });
      save('settings', { enabled: !(settings.enabled && !settings.halt), halt: null });
      activeRefreshMs = CONFIG.refreshMs;
      nextRefreshAt = Date.now() + CONFIG.refreshMs;
      cancelRefreshTimer();
      void check();
    });
    panel.querySelector('[data-refresh]').addEventListener('click', refresh);
    panel.querySelector('[data-record]').addEventListener('click', () => {
      const r = ledger();
      const lines = r.history.map(h => `${new Date(h.verifiedAt).toLocaleString()}：${h.beforeGB.toFixed(3)} → ${h.afterGB.toFixed(3)} GB`);
      if (r.pending) lines.unshift(`待核验：${new Date(r.pending.startedAt).toLocaleString()}，点击前 ${r.pending.beforeGB.toFixed(3)} GB`);
      alert(lines.join('\n') || '暂无领取记录');
    });
    panel.querySelector('[data-resolve]').addEventListener('click', () => {
      if (!confirm('仅在你已手动核实上次领取结果后使用。清除待核验记录并暂停；之后可点击继续监控。确认已核实？')) return;
      const r = ledger();
      r.pending = null;
      r.lastSuccessAt = Date.now();
      save('ledger', r);
      save('settings', { enabled: false, halt: '人工处理完毕，点击继续监控' });
      show('人工处理完毕，点击继续监控');
    });
    show(statusText);
  }

  try {
    localStorage.setItem(PREFIX + 'storage-test', 'ok');
    localStorage.removeItem(PREFIX + 'storage-test');
    store = load('settings', { enabled: true, halt: null });
    if (typeof store?.enabled !== 'boolean') throw new Error('监控设置异常');
    buildPanel();
    armRefreshTimer();
    void check();
    setInterval(() => { void check(); }, CONFIG.checkMs);
  } catch (error) {
    if (!panel) buildPanel();
    show('无法启动：' + (error.message || error));
  }
})();
