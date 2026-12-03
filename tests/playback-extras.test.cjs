const test = require('node:test');
const assert = require('node:assert/strict');
const { createPlayer } = require('./helpers/player.cjs');

// 这些测试在原有 player 测试环境上额外加载 extras.js，验证两者真正接上了
function create() {
    return createPlayer({ extraScripts: ['extras.js'] });
}

test('封面双击：暂停态变播放，播放态变暂停', () => {
    const p = create();
    p.ctx.isIOS = true; // 避免测试里残留渐变定时器
    const cover = p.element('fp-cover');
    const originalGet = p.ctx.document.getElementById;
    p.ctx.document.getElementById = (id) => id === 'fp-cover' ? cover : originalGet(id);
    p.ctx.ExtraFeatures.init();
    p.audio.pause();
    assert.equal(p.audio.paused, true);
    cover.emit('dblclick');
    assert.equal(p.audio.paused, false);
    cover.emit('dblclick');
    assert.equal(p.audio.paused, true);
    assert.deepEqual(p.played, ['/audio-A.mp3']);
});

test('播放歌曲时调用淡入', async () => {
    const p = create();
    const calls = [];
    p.ctx.FadeController.fadeIn = audio => calls.push('fadeIn');
    const play = p.ctx.playSong(1);
    p.requests[0].resolve({ url: '/audio-B.mp3' });
    await play;
    assert.deepEqual(calls, ['fadeIn']);
});

test('ended 时 AB 复读优先回跳，不切歌', async () => {
    const p = create();
    p.ctx.ABRepeat.setA(10);
    p.ctx.ABRepeat.setB(20);
    p.audio.currentTime = 21;
    p.audio.emit('ended');
    assert.equal(p.audio.currentTime, 10);
    assert.equal(p.requests.length, 0);
});

test('ended 切歌前走淡出通道', async () => {
    const p = create();
    const calls = [];
    p.ctx.FadeController.fadeOutThen = (audio, duration, next) => { calls.push('fadeOut'); next(); };
    p.audio.emit('ended');
    assert.deepEqual(calls, ['fadeOut']);
    assert.equal(p.requests.length, 1);
    p.requests[0].resolve({ url: '/audio-C.mp3' });
});

test('timeupdate 命中 B 点时回跳到 A 点', () => {
    const p = create();
    p.ctx.ABRepeat.setA(12);
    p.ctx.ABRepeat.setB(30);
    p.audio.currentTime = 31;
    p.audio.emit('timeupdate');
    assert.equal(p.audio.currentTime, 12);
});

test('未加载 extras.js 时原有逻辑不受影响', async () => {
    const p = createPlayer();
    const play = p.ctx.playSong(2);
    p.requests[0].resolve({ url: '/audio-C.mp3' });
    await play;
    assert.deepEqual(p.played, ['/audio-C.mp3']);
});
