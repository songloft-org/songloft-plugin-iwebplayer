const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createExtras(options = {}) {
    const notices = [], storage = new Map(), calls = [];
    const link = { href: '', download: '', click() { calls.push('click'); } };
    const ctx = {
        console, Date, Math, Promise,
        location: { href: 'https://test.invalid/plugin/' },
        navigator: {},
        Blob: class Blob { constructor(parts) { this.parts = parts; } },
        URL: {
            createObjectURL() { calls.push('createObjectURL'); return 'blob:test'; },
            revokeObjectURL() { calls.push('revokeObjectURL'); }
        },
        document: {
            getElementById: () => null,
            createElement: () => link,
            body: { appendChild() {}, removeChild() {} }
        },
        localStorage: {
            getItem: key => storage.get(key) ?? null,
            setItem: (key, value) => storage.set(key, String(value)),
            removeItem: key => storage.delete(key)
        },
        setTimeout: (fn, ms) => { calls.push('setTimeout'); return setTimeout(fn, ms); },
        clearTimeout: (id) => clearTimeout(id),
        setInterval: (fn, ms) => { calls.push('setInterval'); return setInterval(fn, ms); },
        clearInterval: (id) => clearInterval(id),
        fetch: async () => ({ ok: true }),
        showToast: text => notices.push(text),
        prompt: options.prompt || (() => null),
        getSongNameObj: song => song ? String(song.title || '') + (song.artist ? ' - ' + song.artist : '') : '',
        ConfigManager: { get: () => 50 }
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    const source = fs.readFileSync(path.join(__dirname, '../static/extras.js'), 'utf8');
    vm.runInContext(source, ctx, { filename: 'extras.js' });
    return { ctx, notices, storage, calls, link };
}

// Windows 定时器最小精度约 15ms，给渐变留足时间
const tick = (ms = 300) => new Promise(resolve => setTimeout(resolve, ms));
// VM 里的数组/对象与宿主 realm 原型不同，deepEqual 前先跨回宿主
const plain = value => JSON.parse(JSON.stringify(value));

// ---------- 歌单纯工具 ----------
test('总时长求和并格式化，忽略非法时长', () => {
    const { ctx } = createExtras();
    const seconds = ctx.PlaylistTools.totalDuration([
        { duration: 61 }, { duration: '59' }, { duration: 'abc' }, { duration: -5 }, {}
    ]);
    assert.equal(seconds, 120);
    assert.equal(ctx.PlaylistTools.formatDuration(seconds), '02:00');
    assert.equal(ctx.PlaylistTools.formatDuration(3661), '1:01:01');
    assert.equal(ctx.PlaylistTools.formatDuration(NaN), '--:--');
});

test('歌单去重下标：保留第一次出现的 id / dedup_key / 名称', () => {
    const { ctx } = createExtras();
    const songs = [
        { id: 1, title: 'A' },
        { id: 2, dedup_key: 'lx:k1', title: 'B' },
        { id: 1, title: 'A again' },
        { dedup_key: 'lx:k1', title: 'B again' },
        { title: 'C', artist: 'X' },
        { title: 'C', artist: 'X' }
    ];
    assert.deepEqual(plain(ctx.PlaylistTools.findDuplicateIndexes(songs)), [2, 5]);
});

test('歌单按数量/更新时间升降序，且不改动原数组', () => {
    const { ctx } = createExtras();
    const metas = [
        { name: 'a', song_count: 3, updated_at: '2024-01-01' },
        { name: 'b', song_count: 1, updated_at: '2025-01-01' },
        { name: 'c', song_count: 9, updated_at: '2023-01-01' }
    ];
    assert.deepEqual(plain(ctx.PlaylistTools.sortByMode(metas, 'count').map(p => p.name)), ['b', 'a', 'c']);
    assert.deepEqual(plain(ctx.PlaylistTools.sortByMode(metas, 'count_desc').map(p => p.name)), ['c', 'a', 'b']);
    assert.deepEqual(plain(ctx.PlaylistTools.sortByMode(metas, 'time').map(p => p.name)), ['c', 'a', 'b']);
    assert.deepEqual(plain(metas.map(p => p.name)), ['a', 'b', 'c']);
    assert.equal(ctx.PlaylistTools.copyName('我的歌单 副本'), '我的歌单 副本');
});

// ---------- M3U ----------
test('M3U 序列化 / 解析往返（含 CRLF）', () => {
    const { ctx } = createExtras();
    const songs = [
        { title: '晴天', artist: '周杰伦', duration: 269, file_path: '/music/晴天.mp3' },
        { title: '稻香', artist: '周杰伦', duration: 223, dedup_key: 'lx:qq:123' }
    ];
    const text = ctx.M3U.serialize(songs, '通勤');
    assert.match(text, /^#EXTM3U/);
    assert.match(text, /#PLAYLIST:通勤/);
    assert.match(text, /#EXTINF:269,周杰伦 - 晴天/);

    const parsed = ctx.M3U.parse(text.replace(/\n/g, '\r\n'));
    assert.equal(parsed.name, '通勤');
    assert.equal(parsed.songs.length, 2);
    assert.deepEqual(plain(parsed.songs[0]), { title: '晴天', artist: '周杰伦', duration: 269, path: '/music/晴天.mp3' });
    assert.equal(parsed.songs[1].path, 'lx:qq:123');
});

test('M3U 导入按全路径和文件名匹配曲库，未匹配单独返回', () => {
    const { ctx } = createExtras();
    const library = [
        { id: 1, file_path: '/mnt/music/晴天.mp3' },
        { id: 2, file_path: '/mnt/music/稻香.flac' },
        { id: 3, dedup_key: 'lx:qq:999' }
    ];
    const entries = [
        { path: '/mnt/music/晴天.mp3' },
        { path: 'C:\\other\\稻香.flac' },
        { path: 'lx:qq:999' },
        { path: '/not/in/library.mp3' }
    ];
    const result = ctx.M3U.matchSongs(entries, library);
    assert.deepEqual(plain(result.matched.map(s => s.id)), [1, 2, 3]);
    assert.equal(result.unmatched.length, 1);
});

test('M3U 下载走 Blob + ObjectURL 并触发 a.click', () => {
    const { ctx, calls, link } = createExtras();
    assert.equal(ctx.M3U.download('#EXTM3U\n', 'list.m3u8'), true);
    assert.ok(calls.includes('createObjectURL'));
    assert.ok(calls.includes('click'));
    assert.equal(link.download, 'list.m3u8');
});

// ---------- AB 复读 ----------
test('AB 复读：设置 A/B、到 B 点回跳、清除', () => {
    const { ctx } = createExtras();
    const ab = ctx.ABRepeat;
    assert.equal(ab.setB(20), false, '未设 A 点不能设 B');
    assert.equal(ab.setA(10), true);
    assert.equal(ab.setB(5), false, 'B 必须晚于 A');
    assert.equal(ab.setB(20), true);
    assert.equal(ab.enabled, true);
    const audio = { currentTime: 20.5 };
    assert.equal(ab.check(audio), true);
    assert.equal(audio.currentTime, 10);
    assert.equal(ab.check({ currentTime: 15 }), false);
    ab.clear();
    assert.equal(ab.enabled, false);
    assert.equal(ab.check({ currentTime: 99 }), false);
});

test('AB 按钮单击循环：A → B → 关', () => {
    const { ctx } = createExtras();
    const ab = ctx.ABRepeat;
    const audio = { currentTime: 30 };
    ab.cycle(audio);
    assert.equal(ab.a, 30);
    audio.currentTime = 45;
    ab.cycle(audio);
    assert.equal(ab.b, 45);
    assert.equal(ab.enabled, true);
    ab.cycle(audio);
    assert.equal(ab.enabled, false);
});

// ---------- 淡入淡出 ----------
test('淡入把音量从 0 渐变到用户设定音量', async () => {
    const { ctx } = createExtras();
    ctx.isIOS = false;
    const audio = { volume: 1, paused: false, src: '/a.mp3', currentTime: 0 };
    ctx.FadeController.fadeIn(audio, 16);
    assert.equal(audio.volume, 0);
    await tick();
    assert.equal(audio.volume, 0.5);
});

test('淡出完成后回调切歌；iOS 上直接回调不渐变', async () => {
    const { ctx } = createExtras();
    ctx.isIOS = false;
    let called = 0;
    const audio = { volume: 0.5, paused: false, src: '/a.mp3', currentTime: 0 };
    ctx.FadeController.fadeOutThen(audio, 16, () => { called++; });
    await tick();
    assert.equal(called, 1);
    assert.equal(audio.volume, 0);

    ctx.isIOS = true;
    const iosAudio = { volume: 1, paused: false, src: '/a.mp3', currentTime: 0 };
    ctx.FadeController.fadeOutThen(iosAudio, 16, () => { called++; });
    assert.equal(called, 2);
    assert.equal(ctx.FadeController.enabled(), false);
});

// ---------- 智能规则歌单 ----------
test('智能歌单按字段过滤，持久化并注入虚拟歌单', () => {
    const { ctx } = createExtras();
    const songs = [{ title: '晴天', artist: '周杰伦' }, { title: '稻香', artist: '周杰伦' }, { title: '晴天', artist: '其他' }];
    const rules = [{ name: '周杰伦', field: 'artist', op: 'contains', value: '周杰伦' }];
    assert.equal(ctx.SmartPlaylists.evaluate(rules, songs)['周杰伦'].length, 2);
    assert.equal(ctx.SmartPlaylists.evaluate([{ name: '非晴天', op: 'not_contains', value: '晴天' }], songs)['非晴天'].length, 1);

    ctx.allPlaylists = { '所有歌曲': songs };
    ctx.customPlaylistNames = [];
    assert.equal(ctx.SmartPlaylists.upsert(rules[0]), true);
    assert.equal(ctx.allPlaylists['周杰伦'].length, 2);
    assert.ok(ctx.customPlaylistNames.includes('周杰伦'));
    assert.equal(ctx.SmartPlaylists.load().length, 1);

    assert.equal(ctx.SmartPlaylists.remove('周杰伦'), true);
    assert.equal(ctx.allPlaylists['周杰伦'], undefined);
    assert.deepEqual(plain(ctx.SmartPlaylists.load()), []);
});

test('智能歌单不覆盖同名真实歌单', () => {
    const { ctx } = createExtras();
    const real = [{ id: 1, title: '真实歌曲' }];
    ctx.allPlaylists = { '所有歌曲': [], '同名': real };
    ctx.SmartPlaylists.save([{ name: '同名', field: 'title', op: 'contains', value: 'x' }]);
    ctx.SmartPlaylists.refresh();
    assert.equal(ctx.allPlaylists['同名'], real);
    assert.ok(!(ctx.customPlaylistNames || []).includes('同名'));
});

// ---------- 业务动作 ----------
test('队列存为新歌单：把当前队列显式传给批量加入', () => {
    const { ctx } = createExtras({ prompt: () => '我的队列' });
    const songs = [{ id: 1 }, { id: 2 }];
    ctx.songList = songs;
    ctx.currentPlaylist = '所有歌曲';
    let args = null;
    ctx.executeBulkAdd = (...a) => { args = a; };
    ctx.saveQueueAsPlaylist();
    assert.equal(args[0], '我的队列');
    assert.deepEqual(plain(args[1]), plain(songs));
});

test('复制歌单：从 allPlaylists 取源而不影响当前队列', () => {
    const { ctx } = createExtras({ prompt: () => '副本' });
    ctx.currentPlaylist = '自建';
    ctx.songList = [{ id: 99 }];
    ctx.allPlaylists = { '自建': [{ id: 1 }, { id: 2 }] };
    let args = null;
    ctx.executeBulkAdd = (...a) => { args = a; };
    ctx.duplicateCurrentPlaylist();
    assert.equal(args[0], '副本');
    assert.deepEqual(plain(args[1].map(s => s.id)), [1, 2]);
    assert.deepEqual(ctx.songList.map(s => s.id), [99]);
});

test('歌单去重只删除重复项，并跳过无 id 的在线歌曲', async () => {
    const { ctx } = createExtras();
    const deleted = [];
    ctx.fetch = async (url, opts) => { deleted.push(url); return { ok: true }; };
    ctx.currentPlaylist = '自建';
    ctx.playlistMeta = [{ name: '自建', id: 7 }];
    ctx.allPlaylists = { '自建': [{ id: 1 }, { id: 1 }, { id: 2 }, { id: 2, dedup_key: 'x' }] };
    let reloaded = 0;
    ctx.reloadGlobalData = async () => { reloaded++; };
    await ctx.dedupeCurrentPlaylist();
    assert.deepEqual(deleted, ['/api/v1/playlists/7/songs/1', '/api/v1/playlists/7/songs/2']);
    assert.equal(reloaded, 1);
});

test('m3u 导入把命中曲库的歌曲交给批量加入', async () => {
    const { ctx } = createExtras();
    ctx.M3U.readFile = async () => '#EXTM3U\n#PLAYLIST:导入\n/mnt/晴天.mp3\n';
    ctx.allPlaylists = { '所有歌曲': [{ id: 5, file_path: '/mnt/晴天.mp3' }] };
    let args = null;
    ctx.executeBulkAdd = (...a) => { args = a; };
    await ctx.importM3UFile({ name: 'x.m3u' });
    assert.equal(args[0], '导入');
    assert.deepEqual(plain(args[1].map(s => s.id)), [5]);
});

test('歌单排序仅在「我的歌单」生效并切换升降序', () => {
    const { ctx, notices } = createExtras();
    ctx.currentPlaylist = '自建';
    ctx.sortPlaylistsByMode('count');
    assert.match(notices.at(-1), /我的歌单/);

    ctx.currentPlaylist = '我的歌单';
    ctx.playlistMeta = [{ name: 'a', song_count: 2 }, { name: 'b', song_count: 5 }];
    ctx.initPlaylistDropdown = () => {};
    ctx.renderPlaylist = () => {};
    ctx.sortPlaylistsByMode('count');
    assert.deepEqual(plain(ctx.playlistMeta.map(p => p.name)), ['a', 'b']);
    ctx.sortPlaylistsByMode('count');
    assert.deepEqual(plain(ctx.playlistMeta.map(p => p.name)), ['b', 'a']);
});
