// ==UserScript==
// @name         Steam Purchases RUB Export (auto rate) + Cart
// @namespace    http://tampermonkey.net/
// @version      6.1
// @match        https://store.steampowered.com/account/history*
// @match        https://store.steampowered.com/cart/*
// @match        https://store.steampowered.com/app/*
// @grant        GM_xmlhttpRequest
// @connect      open.er-api.com
// @author       Chuvakstepan, Claude
// ==/UserScript==

(function () {
    'use strict';

    const CURRENCIES = { '₸': 'KZT', '₴': 'UAH' };
    const API = 'https://open.er-api.com/v6/latest/RUB';
    const MAX_AGE = 6 * 60 * 60 * 1000; // API обновляется раз в сутки
    const PRICE = /^(\d[\d\s.,]*)\s*([₸₴])$/;
    const HISTORY_PRICE = /(\d[\d\s.,]*)\s*([₸₴])/;
    const OLD_PRICE = '.discount_original_price, .StoreOriginalPrice';
    const SKIP = 'header, #global_header, .responsive_page_menu_ctn, .steam-rub';
    const isHistory = location.pathname.startsWith('/account/history');

    const load = (key, fallback) => {
        try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
    };
    const save = (key, value) => localStorage.setItem(key, JSON.stringify(value));

    let { rates = {}, time = 0 } = load('steam_rub_rates', {});
    let currency = load('steam_rub_currency', 'KZT');
    let rateInput, currencyLabel, timer;

    const toNumber = str => parseFloat(str.replace(/\s/g, '').replace(',', '.'));
    const toRub = (value, symbol) => Math.round(value * rates[CURRENCIES[symbol]]);

    // Только собственный текст элемента, без добавленных скриптом подписей
    const ownText = el => Array.from(el?.childNodes ?? [])
        .filter(n => n.nodeType === 3)
        .map(n => n.textContent)
        .join('')
        .trim();

    function el(tag, props = {}, css = '') {
        const node = Object.assign(document.createElement(tag), props);
        node.style.cssText = css;
        return node;
    }

    // Добавляет или обновляет подпись "≈ N ₽"
    function label(target, rub, css) {
        let span = target.querySelector(':scope > .steam-rub');
        if (!span) {
            span = el('span', { className: 'steam-rub' },
                'display:inline-block;margin-left:6px;text-decoration:none;' + css);
            target.append(span);
        }
        span.textContent = `≈ ${rub} ₽`;
    }

    // ===== Корзина и страница игры =====
    function isOldPrice(node, value) {
        if (node.closest(OLD_PRICE)) return true;
        if (getComputedStyle(node).textDecoration.includes('line-through')) return true;
        const next = ownText(node.nextElementSibling).match(PRICE);
        return next !== null && toNumber(next[1]) < value;
    }

    function convertStore() {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        const targets = new Set();
        while (walker.nextNode()) {
            if (/[₸₴]/.test(walker.currentNode.data)) targets.add(walker.currentNode.parentElement);
        }

        for (const node of targets) {
            const match = ownText(node).match(PRICE);
            if (!match || node.closest(SKIP)) continue;

            const value = toNumber(match[1]);
            if (isOldPrice(node, value)) continue;

            setCurrency(CURRENCIES[match[2]]);
            if (!rates[currency]) continue;

            const isTotal = node.parentElement.textContent.trim().startsWith('Общая стоимость');
            label(node, toRub(value, match[2]), isTotal
                ? 'color:#ffd700;font-size:16px;font-weight:bold'
                : 'color:#66c0f4;font-size:12px');
        }
    }

    // ===== История покупок =====
    function historyPrice(row) {
        const cell = row.querySelector('.wht_total');
        const match = cell?.textContent.match(HISTORY_PRICE);
        if (!match) return null;
        setCurrency(CURRENCIES[match[2]]);
        if (!rates[currency]) return null;
        return { cell, rub: toRub(toNumber(match[1]), match[2]) };
    }

    function convertHistory() {
        for (const row of document.querySelectorAll('.wallet_table_row')) {
            const price = historyPrice(row);
            if (price) label(price.cell, price.rub, 'display:block;margin:0;color:#66c0f4;font-size:12px');
        }
    }

    async function copyPurchases() {
        const lines = [];
        for (const row of document.querySelectorAll('.wallet_table_row')) {
            const type = row.querySelector('.wht_type')?.textContent ?? '';
            if (!type.includes('Покупка') || type.toLowerCase().includes('подар')) continue;

            const price = historyPrice(row);
            if (!price) continue;

            const date = row.querySelector('.wht_date')?.textContent.trim();
            const names = Array.from(row.querySelectorAll('.wht_items div'), n => n.textContent.trim())
                .filter(Boolean)
                .join(', ');
            lines.push(`${date} — ${names} — ${price.rub} ₽`);
        }

        if (!lines.length) return toast('Ничего не найдено для копирования', true);
        try {
            await navigator.clipboard.writeText(lines.join('\n'));
            toast(`Скопировано покупок: ${lines.length}`);
        } catch {
            toast('Не удалось скопировать', true);
        }
    }

    // ===== Отрисовка и отслеживание изменений =====
    const observer = new MutationObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(render, 300);
    });

    function render() {
        observer.disconnect(); // свои изменения не отслеживаем
        (isHistory ? convertHistory : convertStore)();
        if (rateInput) rateInput.value = rates[currency]?.toFixed(6) ?? '';
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }

    function setCurrency(code) {
        if (code === currency) return;
        currency = code;
        save('steam_rub_currency', code);
        if (currencyLabel) currencyLabel.textContent = `${code} → RUB:`;
    }

    // ===== Курс: один запрос сразу для всех валют =====
    function fetchRates() {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url: API,
                timeout: 10000,
                onload: ({ responseText }) => {
                    try {
                        const data = JSON.parse(responseText).rates;
                        for (const code of Object.values(CURRENCIES)) {
                            if (!data[code]) throw new Error('Нет курса ' + code);
                            rates[code] = 1 / data[code];
                        }
                        time = Date.now();
                        save('steam_rub_rates', { rates, time });
                        resolve();
                    } catch (e) {
                        reject(e);
                    }
                },
                onerror: reject,
                ontimeout: reject
            });
        });
    }

    async function refresh(notify) {
        try {
            await fetchRates();
            render();
            if (notify) toast('Курс обновлён');
        } catch (e) {
            console.error('[Steam RUB]', e);
            toast('Не удалось обновить курс', true);
        }
    }

    // ===== Интерфейс =====
    function toast(text, isError) {
        const color = isError ? '#cf3e3e' : '#66c0f4';
        const box = el('div', { className: 'steam-rub', textContent: text },
            `position:fixed;bottom:20px;right:20px;z-index:99999;padding:10px 20px;
             background:#171d25;color:${color};border:1px solid ${color};border-radius:4px`);
        document.body.append(box);
        setTimeout(() => box.remove(), 3000);
    }

    function createPanel() {
        const button = (textContent, title, onclick) => el('button', { textContent, title, onclick },
            'background:#2a475e;color:#c7d5e0;border:0;border-radius:3px;width:26px;height:26px;cursor:pointer');

        const panel = el('div', { className: 'steam-rub' },
            `position:fixed;top:160px;right:40px;z-index:9999;display:flex;align-items:center;gap:6px;
             padding:8px;background:#171d25;color:#c7d5e0;border:1px solid #2a475e;border-radius:4px;
             box-shadow:0 5px 20px rgba(0,0,0,.6);font:13px "Motiva Sans",Arial`);
        const body = el('div', {}, 'align-items:center;gap:6px');

        currencyLabel = el('b', { textContent: `${currency} → RUB:` });
        rateInput = el('input', { type: 'number', step: '0.000001' },
            'width:85px;background:#101822;color:#66c0f4;border:1px solid #2a475e;border-radius:3px;padding:4px');
        rateInput.onchange = () => {
            const value = parseFloat(rateInput.value);
            if (!(value > 0)) return;
            rates[currency] = value;
            save('steam_rub_rates', { rates, time: Date.now() });
            render();
        };

        body.append(currencyLabel, rateInput, button('↻', 'Обновить курс', () => refresh(true)));
        if (isHistory) body.append(button('⎘', 'Копировать покупки', copyPurchases));

        let collapsed = load('steam_rub_collapsed', false);
        const toggle = button('', 'Свернуть / развернуть', () => {
            collapsed = !collapsed;
            save('steam_rub_collapsed', collapsed);
            apply();
        });
        const apply = () => {
            body.style.display = collapsed ? 'none' : 'flex';
            toggle.textContent = collapsed ? '+' : '−';
        };
        apply();

        panel.append(body, toggle);
        document.body.append(panel);
    }

    // ===== Запуск =====
    createPanel();
    render();
    if (Date.now() - time > MAX_AGE) refresh();
})();
