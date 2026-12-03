const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load(file, ctx) {
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../static', file), 'utf8'), ctx, { filename: file });
    return ctx;
}

// ---------- 大队列拖动排序：缓存矩形 + 二分定位 ----------
function createSortHarness(count = 5) {
    let readCount = 0;
    let inserted = null;
    const items = [];
    for (let i = 0; i < count; i++) {
        items.push({
            dataset: { index: String(i) },
            style: {},
            getBoundingClientRect() {
                readCount++;
                return { top: i * 50, height: 50 };
            }
        });
    }
    const list = {
        querySelectorAll: () => items,
        insertBefore(node, sibling) { inserted = sibling; node.nextElementSibling = sibling; },
        appendChild(node) { inserted = null; node.nextElementSibling = null; },
        offsetHeight: 0
    };
    const ctx = load('sort.js', {
        console,
        document: { getElementById: id => id === 'playlist' ? list : null }
    });
    return { ctx, items, list, readCount: () => readCount, inserted: () => inserted };
}

test('拖动排序：未换位置时不再逐项读取布局', () => {
    const h = createSortHarness();
    const engine = h.ctx.SortEngine;
    engine.placeholder = { nextElementSibling: h.items[1] };
    engine._cacheItemRects(); // 首次缓存 5 次读取
    const afterCache = h.readCount();
    engine.detectAndSwap(60); // 目标就是 items[1]，位置不变
    assert.equal(h.inserted(), null);
    assert.equal(h.readCount(), afterCache, '纯 hover 不应触发 getBoundingClientRect');
    assert.ok(afterCache >= 5);
});

test('拖动排序：二分定位到正确插入点并重算缓存', () => {
    const h = createSortHarness();
    const engine = h.ctx.SortEngine;
    engine.placeholder = { nextElementSibling: h.items[3] };
    engine.detectAndSwap(60); // 应插到 items[1] 前（mid=75 是首个 > 60）
    assert.equal(h.inserted(), h.items[1]);
    assert.equal(engine._itemRects.length, 5);
});

// ---------- 逐字歌词遮罩：已有实现的回归验证 ----------
test('KTV 逐字歌词按时间写入 --progress（涂色遮罩）', () => {
    const words = new Map();
    const wordEl = (id) => {
        if (!words.has(id)) {
            words.set(id, {
                id,
                props: {},
                className: '',
                style: {
                    setProperty(name, value) { words.get(id).props[name] = value; }
                }
            });
        }
        return words.get(id);
    };
    const lyricEl = {
        offsetTop: 100, offsetHeight: 30,
        classList: { add() {}, remove() {} }
    };
    const container = { innerHTML: '', style: {}, scrollHeight: 1000 };
    const wrapper = { offsetHeight: 300, classList: { add() {}, remove() {} }, addEventListener() {} };
    const ctx = load('lyrics.js', {
        console,
        document: {
            getElementById: id => {
                if (id === 'fp-lyrics-container') return container;
                if (id === 'fp-lyrics-wrapper') return wrapper;
                if (id === 'lyric-2') return lyricEl;
                if (id && id.indexOf('ktv-word-') === 0) return wordEl(id);
                return null;
            },
            querySelector: () => null,
            addEventListener() {},
            body: { style: {} }
        },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {}
    });

    ctx.LyricsEngine.init('fp-lyrics-wrapper', 'fp-lyrics-container');
    ctx.LyricsEngine.parse('[00:01.00]朋友[[00:01.50]]一[[00:02.00]]起');
    assert.match(container.innerHTML, /ktv-word/);

    ctx.LyricsEngine.sync(1.75);
    assert.equal(wordEl('ktv-word-2-0').props['--progress'], '100%'); // 已唱完
    assert.equal(wordEl('ktv-word-2-1').props['--progress'], '50%');   // 正在唱
});
