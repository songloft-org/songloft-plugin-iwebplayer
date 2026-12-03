const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 与 extras.test.cjs 同款 VM 沙盒：只加载 playlist.js，用假 fetch 记录请求
function createPlaylist(options = {}) {
    const requests = [], notices = [], storage = new Map();
    const ctx = {
        console, Date, Math, Promise, JSON, Set, Map,
        location: { origin: options.origin || 'http://192.168.1.5:10333/' },
        navigator: options.navigator || {},
        localStorage: {
            getItem: key => storage.get(key) ?? null,
            setItem: (key, value) => storage.set(key, String(value)),
            removeItem: key => storage.delete(key)
        },
        document: {
            getElementById: () => null,
            createElement: () => ({ style: {}, appendChild() {}, select() {} }),
            body: { appendChild() {}, removeChild() {}, style: {} },
            execCommand: options.execCommand || (() => true)
        },
        fetch(url, opts) {
            return new Promise((resolve, reject) => {
                requests.push({
                    url: String(url), opts: opts || {},
                    resolve: data => resolve(data),
                    reject
                });
            });
        },
        showToast: text => notices.push(text)
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    const source = fs.readFileSync(path.join(__dirname, '../static/playlist.js'), 'utf8');
    vm.runInContext(source, ctx, { filename: 'playlist.js' });
    return { ctx, requests, notices, storage };
}

const plain = value => JSON.parse(JSON.stringify(value));

// ---------- 分享 ----------
test('分享链接 = 服务端 base URL + 公开端点，token 做 URL 编码', () => {
    const { ctx } = createPlaylist({ origin: 'http://192.168.1.5:10333/' });
    assert.equal(ctx.getServerBaseUrl(), 'http://192.168.1.5:10333');
    assert.equal(
        ctx.ShareLinks.buildUrl('abc+/='),
        'http://192.168.1.5:10333/api/v1/public/playlists/abc%2B%2F%3D'
    );

    ctx.SERVER_BASE_URL = 'https://music.example.com/base/';
    assert.equal(ctx.getServerBaseUrl(), 'https://music.example.com/base');
    assert.equal(
        ctx.ShareLinks.buildUrl('tok'),
        'https://music.example.com/base/api/v1/public/playlists/tok'
    );
});

test('创建只读分享：POST body 含 scope=read_songs 与过期时间，返回完整 URL', async () => {
    const { ctx, requests } = createPlaylist();
    const promise = ctx.ShareLinks.create(7, {
        scope: 'read_songs', expiresAt: '2026-12-11T00:00:00.000Z'
    });
    assert.equal(requests[0].url, '/api/v1/playlists/7/shares');
    assert.equal(requests[0].opts.method, 'POST');
    assert.deepEqual(plain(JSON.parse(requests[0].opts.body)), {
        scope: 'read_songs', expires_at: '2026-12-11T00:00:00.000Z'
    });

    requests[0].resolve({
        ok: true,
        json: async () => ({ share: { id: 1, playlist_id: 7, prefix: 'abcd' }, token: 'tok-123' })
    });
    const result = await promise;
    assert.equal(result.token, 'tok-123');
    assert.equal(result.url, 'http://192.168.1.5:10333/api/v1/public/playlists/tok-123');
});

test('创建分享默认 read_songs，失效时不伪造 URL', async () => {
    const { ctx, requests } = createPlaylist();
    const promise = ctx.ShareLinks.create(9);
    assert.deepEqual(plain(JSON.parse(requests[0].opts.body)), { scope: 'read_songs' });
    requests[0].resolve({ ok: false, status: 403 });
    await assert.rejects(promise, /创建分享失败/);
});

test('列出与撤销分享走对应端点，失败时抛错', async () => {
    const { ctx, requests } = createPlaylist();
    const listPromise = ctx.ShareLinks.list(7);
    assert.equal(requests[0].url, '/api/v1/playlists/7/shares');
    requests[0].resolve({ ok: true, json: async () => ({ shares: [{ id: 1, prefix: 'tok' }], total: 1 }) });
    assert.deepEqual(plain(await listPromise), { shares: [{ id: 1, prefix: 'tok' }], total: 1 });

    const revokePromise = ctx.ShareLinks.revoke(1);
    assert.equal(requests[1].url, '/api/v1/shares/1');
    assert.equal(requests[1].opts.method, 'DELETE');
    requests[1].resolve({ ok: true });
    assert.equal(await revokePromise, true);

    const badList = ctx.ShareLinks.list(8);
    requests[2].resolve({ ok: false, status: 500 });
    await assert.rejects(badList, /获取分享列表失败/);
});

test('有效期转换为 ISO，空值表示永不过期；复制优先走 clipboard', async () => {
    const copied = [];
    const { ctx } = createPlaylist({ navigator: { clipboard: { writeText: async t => copied.push(t) } } });
    assert.equal(ctx.ShareLinks.expiryToISO(0), undefined);
    const iso = ctx.ShareLinks.expiryToISO(7);
    assert.ok(Math.abs(new Date(iso) - Date.now() - 7 * 86400000) < 5000);
    assert.equal(ctx.ShareLinks.formatDate(null), '永久有效');
    assert.equal(await ctx.ShareLinks.copy('http://share'), true);
    assert.deepEqual(copied, ['http://share']);
});

// ---------- 嵌套歌单 ----------
const tree = [
    { id: 1, parent_id: null, position: 2, children: [] },
    { id: 2, parent_id: 1, position: 1, children: [] },
    { id: 3, parent_id: 1, position: 0, children: [] }
];
const meta = [
    { id: 1, name: '根歌单' }, { id: 2, name: '子B' },
    { id: 3, name: '子A' }, { id: 4, name: '孤立歌单' }
];

test('树节点补全名称、按 position 排序，未出现在树里的歌单补为根节点', () => {
    const { ctx } = createPlaylist();
    const nodes = ctx.normalizePlaylistTree(tree, meta);
    assert.deepEqual(plain(nodes.map(n => n.name)), ['根歌单', '孤立歌单']);
    assert.deepEqual(plain(nodes[0].children.map(n => n.name)), ['子A', '子B']);
});

test('扁平化保留层级深度，折叠节点本身可见但后代隐藏', () => {
    const { ctx } = createPlaylist();
    const nodes = ctx.normalizePlaylistTree(tree, meta);
    assert.deepEqual(plain(ctx.flattenPlaylistTree(nodes, []).map(n => [n.name, n.depth])),
        [['根歌单', 0], ['子A', 1], ['子B', 1], ['孤立歌单', 0]]);
    assert.deepEqual(plain(ctx.flattenPlaylistTree(nodes, [1]).map(n => [n.name, n.hidden])),
        [['根歌单', false], ['子A', true], ['子B', true], ['孤立歌单', false]]);
});

test('下拉框按树前序排序，折叠后隐藏子歌单', () => {
    const { ctx } = createPlaylist();
    ctx.PlaylistTree.nodes = ctx.normalizePlaylistTree(tree, meta);
    assert.deepEqual(plain(ctx.PlaylistTree.orderKeys(['孤立歌单', '子B', '根歌单', '子A']).map(n => n.name)),
        ['根歌单', '子A', '子B', '孤立歌单']);

    ctx.PlaylistTree.collapsed.add(1);
    assert.deepEqual(plain(ctx.PlaylistTree.orderKeys(['孤立歌单', '子B', '根歌单', '子A']).map(n => n.name)),
        ['根歌单', '孤立歌单']);
});

test('父歌单选项含「移到根目录」，并排除自身及全部后代', () => {
    const { ctx } = createPlaylist();
    ctx.PlaylistTree.nodes = ctx.normalizePlaylistTree(tree, meta);
    assert.deepEqual(plain(ctx.PlaylistTree.parentOptions(1).map(o => o.name)),
        ['移到根目录', '孤立歌单']);
    assert.deepEqual(plain(ctx.PlaylistTree.parentOptions(2).map(o => o.name)),
        ['移到根目录', '根歌单', '子A', '孤立歌单']);
    assert.equal(ctx.PlaylistTree.parseParentId(''), null);
    assert.equal(ctx.PlaylistTree.parseParentId('12'), 12);
});

test('树从 /playlists/tree 加载且只加载一次，折叠状态写入 localStorage', async () => {
    const { ctx, requests, storage } = createPlaylist();
    ctx.playlistMeta = meta;
    const first = ctx.PlaylistTree.ensureLoaded();
    assert.equal(requests[0].url, '/api/v1/playlists/tree');
    requests[0].resolve({ ok: true, json: async () => ({ tree }) });
    assert.equal(await first, true);
    assert.equal(await ctx.PlaylistTree.ensureLoaded(), false);
    assert.equal(requests.length, 1);
    assert.deepEqual(plain(ctx.PlaylistTree.nodes.map(n => n.name)), ['根歌单', '孤立歌单']);

    ctx.PlaylistTree.toggle(1);
    assert.equal(ctx.PlaylistTree.isCollapsed(1), true);
    assert.deepEqual(plain(JSON.parse(storage.get('iwebplayer.playlist_tree_collapsed'))), [1]);
});
