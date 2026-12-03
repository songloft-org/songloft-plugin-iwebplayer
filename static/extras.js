// static/extras.js
// 酷狗对标功能补齐：封面双击、切歌淡入淡出、AB 复读、歌单工具、m3u、智能歌单
(function(window) {
    'use strict';

    const $ = (id) => document.getElementById(id);

    // =========================================================================
    // 纯函数工具区（无 DOM 依赖，便于 node:test 直接验证）
    // =========================================================================
    window.PlaylistTools = {
        totalDuration: function(songs) {
            return (songs || []).reduce((sum, song) => {
                const d = Number(song && song.duration);
                return sum + (isFinite(d) && d > 0 ? d : 0);
            }, 0);
        },

        formatDuration: function(seconds) {
            const value = Number(seconds);
            if (!isFinite(value) || value < 0) return '--:--';
            const total = Math.floor(value);
            const pad = (n) => String(n).padStart(2, '0');
            const h = Math.floor(total / 3600);
            const m = Math.floor((total % 3600) / 60);
            const s = total % 60;
            return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
        },

        identity: function(song) {
            if (!song) return null;
            if (song.id) return 'id:' + song.id;
            const key = song.dedup_key || song.file_path;
            if (key) return 'key:' + String(key).toLowerCase();
            const name = (typeof window.getSongNameObj === 'function' ? window.getSongNameObj(song) : song.title) || '';
            return 'name:' + String(name).trim().toLowerCase() + '|' + String(song.artist || '').trim().toLowerCase();
        },

        // 返回应该被删除的重复项下标（保留第一次出现）
        findDuplicateIndexes: function(songs) {
            const seen = new Set();
            const dupes = [];
            (songs || []).forEach((song, index) => {
                const key = window.PlaylistTools.identity(song);
                if (key && seen.has(key)) dupes.push(index);
                else if (key) seen.add(key);
            });
            return dupes;
        },

        sortByMode: function(list, mode) {
            const items = Array.from(list || []);
            if (mode === 'count') {
                return items.sort((a, b) => (Number(a.song_count) || 0) - (Number(b.song_count) || 0));
            }
            if (mode === 'count_desc') {
                return items.sort((a, b) => (Number(b.song_count) || 0) - (Number(a.song_count) || 0));
            }
            if (mode === 'time') {
                return items.sort((a, b) => {
                    const ta = Date.parse(a.updated_at || a.created_at || '') || 0;
                    const tb = Date.parse(b.updated_at || b.created_at || '') || 0;
                    return ta - tb;
                });
            }
            if (mode === 'time_desc') {
                return items.sort((a, b) => {
                    const ta = Date.parse(a.updated_at || a.created_at || '') || 0;
                    const tb = Date.parse(b.updated_at || b.created_at || '') || 0;
                    return tb - ta;
                });
            }
            return items;
        },

        copyName: function(name) {
            const base = String(name || '歌单').replace(/\s+副本(?:\s+\d+)?$/, '');
            return base + ' 副本';
        }
    };

    window.M3U = {
        serialize: function(songs, name) {
            const lines = ['#EXTM3U'];
            if (name) lines.push('#PLAYLIST:' + String(name).replace(/[\r\n]/g, ' '));
            (songs || []).forEach((song) => {
                const artist = song.artist || song.singer || '';
                let title = String(song.title || song.name || '');
                if (artist && title.endsWith(' - ' + artist)) title = title.slice(0, -(' - ' + artist).length);
                if (!title && song.file_path) title = window.M3U._basename(song.file_path);
                const duration = Math.max(0, Math.round(Number(song.duration) || 0));
                const path = song.file_path || song.dedup_key || '';
                lines.push('#EXTINF:' + duration + ',' + (artist ? artist + ' - ' : '') + title);
                if (path) lines.push(String(path));
            });
            return lines.join('\n') + '\n';
        },

        parse: function(text) {
            const songs = [];
            let name = '';
            let pending = null;
            String(text || '').split(/\r?\n/).forEach((raw) => {
                const line = raw.trim();
                if (!line) return;
                if (line.indexOf('#PLAYLIST:') === 0) {
                    name = line.slice(10).trim();
                } else if (line.indexOf('#EXTINF:') === 0) {
                    const rest = line.slice(8);
                    const comma = rest.indexOf(',');
                    const duration = comma === -1 ? 0 : (parseInt(rest.slice(0, comma), 10) || 0);
                    const label = comma === -1 ? rest : rest.slice(comma + 1);
                    const parts = label.split(' - ');
                    pending = {
                        title: parts.length > 1 ? parts.slice(1).join(' - ') : label,
                        artist: parts.length > 1 ? parts[0] : '',
                        duration: duration,
                        path: ''
                    };
                } else if (line.charAt(0) === '#') {
                    return;
                } else if (pending) {
                    pending.path = line;
                    songs.push(pending);
                    pending = null;
                } else {
                    songs.push({ title: '', artist: '', duration: 0, path: line });
                }
            });
            return { name: name, songs: songs.filter((s) => s.path) };
        },

        _basename: function(path) {
            const parts = String(path || '').split(/[\\/]/);
            const last = parts[parts.length - 1] || '';
            try { return decodeURIComponent(last).toLowerCase(); } catch (e) { return last.toLowerCase(); }
        },

        // 把 m3u 条目与本地曲库按 文件路径/文件名 对齐
        matchSongs: function(entries, library) {
            const byPath = new Map();
            const byName = new Map();
            (library || []).forEach((song) => {
                if (!song || !song.id) return;
                const full = String(song.file_path || '').toLowerCase();
                const dedup = String(song.dedup_key || '').toLowerCase();
                if (full) byPath.set(full, song);
                if (dedup) byPath.set(dedup, song);
                const base = window.M3U._basename(song.file_path || dedup);
                if (base && !byName.has(base)) byName.set(base, song);
            });
            const matched = [], unmatched = [];
            (entries || []).forEach((entry) => {
                const path = String(entry.path || '');
                const base = window.M3U._basename(path);
                const song = byPath.get(path.toLowerCase()) || byName.get(base);
                if (song) matched.push(song);
                else unmatched.push(entry);
            });
            return { matched: matched, unmatched: unmatched };
        },

        readFile: function(file) {
            if (file && typeof file.text === 'function') return file.text();
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result || ''));
                reader.onerror = () => reject(reader.error);
                reader.readAsText(file);
            });
        },

        download: function(text, filename) {
            if (typeof Blob === 'undefined' || !window.URL || typeof window.URL.createObjectURL !== 'function') return false;
            const blob = new Blob([text], { type: 'audio/x-mpegurl;charset=utf-8' });
            const url = window.URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = filename;
            if (document.body && document.body.appendChild) document.body.appendChild(link);
            if (typeof link.click === 'function') link.click();
            if (link.parentNode) link.parentNode.removeChild(link);
            setTimeout(() => { try { window.URL.revokeObjectURL(url); } catch (e) {} }, 1000);
            return true;
        }
    };

    // =========================================================================
    // AB 片段复读
    // =========================================================================
    window.ABRepeat = {
        a: null,
        b: null,
        enabled: false,

        setA: function(time) {
            const t = Number(time);
            if (!isFinite(t) || t < 0) return false;
            this.a = t;
            if (this.b !== null && this.b <= t) this.b = null;
            this.updateUI();
            return true;
        },

        setB: function(time) {
            const t = Number(time);
            if (!isFinite(t) || t < 0 || this.a === null || t <= this.a) {
                if (typeof window.showToast === 'function') window.showToast('B 点需要晚于 A 点');
                return false;
            }
            this.b = t;
            this.enabled = true;
            this.updateUI();
            return true;
        },

        clear: function() {
            this.a = null;
            this.b = null;
            this.enabled = false;
            this.updateUI();
        },

        // 一次点击完成 A → B → 开/关 的循环
        cycle: function(audio) {
            if (!audio) return;
            const t = audio.currentTime || 0;
            if (this.a === null) { this.setA(t); return; }
            if (this.b === null) { this.setB(t); return; }
            this.enabled = !this.enabled;
            this.updateUI();
        },

        // 在 timeupdate / ended 中调用；返回 true 表示已触发回跳
        check: function(audio) {
            if (!this.enabled || this.a === null || this.b === null || !audio) return false;
            if ((audio.currentTime || 0) >= this.b) {
                audio.currentTime = this.a;
                return true;
            }
            return false;
        },

        describe: function() {
            const fmt = (t) => window.PlaylistTools.formatDuration(t === null ? 0 : t);
            if (this.a === null) return 'A-B';
            if (this.b === null) return 'A ' + fmt(this.a);
            return fmt(this.a) + '-' + fmt(this.b) + (this.enabled ? ' ✓' : '');
        },

        updateUI: function() {
            const btn = $('ab-toggle');
            if (!btn) return;
            const text = this.describe();
            btn.textContent = text;
            btn.title = 'AB 复读：' + text + '（点一次设 A，再点设 B，再点开/关）';
            btn.classList.toggle('active', !!this.enabled);
        }
    };

    // =========================================================================
    // 切歌淡入淡出（iOS 上 volume 只读，直接跳过）
    // =========================================================================
    window.FadeController = {
        duration: 320,
        _timers: new WeakMap(),

        enabled: function() {
            return !window.isIOS;
        },

        baseVolume: function() {
            let vol = 1;
            try {
                if (window.ConfigManager && typeof window.ConfigManager.get === 'function') {
                    const saved = window.ConfigManager.get('config', 'player_state.volume');
                    if (saved !== undefined && saved !== null) vol = Number(saved) / 100;
                }
            } catch (e) {}
            if (!isFinite(vol) || vol < 0 || vol > 1) vol = 1;
            return vol;
        },

        cancel: function(audio) {
            if (!audio) return;
            const timer = this._timers.get(audio);
            if (timer) { clearInterval(timer); this._timers.delete(audio); }
        },

        fadeIn: function(audio, duration) {
            this.cancel(audio);
            if (!audio) return;
            const target = this.baseVolume(audio);
            if (!this.enabled()) { audio.volume = target; return; }
            const steps = 8;
            let i = 0;
            audio.volume = 0;
            const timer = setInterval(() => {
                i++;
                audio.volume = target * (i / steps);
                if (i >= steps) { this.cancel(audio); audio.volume = target; }
            }, (duration || this.duration) / steps);
            this._timers.set(audio, timer);
        },

        // 渐出后切歌；切歌方负责在 play() 前调用 fadeIn
        fadeOutThen: function(audio, duration, callback) {
            this.cancel(audio);
            if (!audio || !this.enabled() || audio.paused || !audio.src) {
                if (typeof callback === 'function') callback();
                return;
            }
            const start = typeof audio.volume === 'number' ? audio.volume : this.baseVolume(audio);
            const steps = 8;
            let i = 0;
            const timer = setInterval(() => {
                i++;
                audio.volume = start * (1 - i / steps);
                if (i >= steps) {
                    this.cancel(audio);
                    audio.volume = 0;
                    if (typeof callback === 'function') callback();
                }
            }, (duration || this.duration) / steps);
            this._timers.set(audio, timer);
        }
    };

    // =========================================================================
    // 智能规则歌单（localStorage + 现有曲库，纯前端虚拟歌单）
    // =========================================================================
    window.SmartPlaylists = {
        STORAGE_KEY: 'iwebplayer.smart_rules',
        _injected: [],

        load: function() {
            try {
                const raw = localStorage.getItem(this.STORAGE_KEY);
                const parsed = raw ? JSON.parse(raw) : [];
                return Array.isArray(parsed) ? parsed : [];
            } catch (e) { return []; }
        },

        save: function(rules) {
            try { localStorage.setItem(this.STORAGE_KEY, JSON.stringify(rules || [])); return true; }
            catch (e) { return false; }
        },

        evaluate: function(rules, songs) {
            const result = {};
            (rules || []).forEach((rule) => {
                if (!rule || !rule.name || !rule.value) return;
                const field = rule.field || 'title';
                const op = rule.op || 'contains';
                const needle = String(rule.value).toLowerCase();
                result[rule.name] = (songs || []).filter((song) => {
                    let raw = song[field];
                    if (raw === undefined && typeof window.getSongNameObj === 'function') raw = window.getSongNameObj(song);
                    const hay = String(raw || '').toLowerCase();
                    if (op === 'equals') return hay === needle;
                    if (op === 'not_contains') return hay.indexOf(needle) === -1;
                    return hay.indexOf(needle) !== -1;
                });
            });
            return result;
        },

        refresh: function() {
            this._injected.forEach((name) => {
                if (window.allPlaylists) delete window.allPlaylists[name];
                if (window.customPlaylistNames) {
                    window.customPlaylistNames = window.customPlaylistNames.filter((n) => n !== name);
                }
            });
            this._injected = [];
            const rules = this.load();
            const library = (window.allPlaylists && window.allPlaylists['所有歌曲']) || [];
            const evaluated = this.evaluate(rules, library);
            Object.keys(evaluated).forEach((name) => {
                if (!window.allPlaylists) window.allPlaylists = {};
                // 不覆盖真实歌单，避免误删用户数据
                if (window.allPlaylists[name]) return;
                window.allPlaylists[name] = evaluated[name];
                if (!window.customPlaylistNames) window.customPlaylistNames = [];
                window.customPlaylistNames.push(name);
                this._injected.push(name);
            });
            if (window.allPlaylists && typeof window.initPlaylistDropdown === 'function') window.initPlaylistDropdown();
        },

        upsert: function(rule) {
            if (!rule || !rule.name || !rule.value) return false;
            const rules = this.load().filter((r) => r.name !== rule.name);
            rules.push(rule);
            const ok = this.save(rules);
            if (ok) this.refresh();
            return ok;
        },

        remove: function(name) {
            const rules = this.load().filter((r) => r.name !== name);
            const ok = this.save(rules);
            if (ok) this.refresh();
            return ok;
        },

        createFromPrompt: function() {
            if (typeof window.prompt !== 'function') { window.showToast('当前环境不支持输入'); return; }
            const name = window.prompt('智能歌单名称');
            if (!name) return;
            const field = window.prompt('匹配字段：title / artist / album', 'title') || 'title';
            const value = window.prompt('包含关键词');
            if (!value) return;
            const ok = this.upsert({ name: name.trim(), field: field.trim(), op: 'contains', value: value.trim() });
            window.showToast(ok ? `🎉 智能歌单「${name.trim()}」已创建` : '❌ 保存失败');
        }
    };

    // =========================================================================
    // 业务动作
    // =========================================================================
    window.togglePlayByCover = function(index) {
        const audio = $('audio');
        if (window.MiotManager && window.MiotManager.currentDevice.type === 'miot') {
            if (window.MiotManager.togglePlay) window.MiotManager.togglePlay();
            return;
        }
        if (!audio) return;
        const isCurrent = index === undefined || index === window.currentIndex;
        const hasSource = audio.src && audio.src !== window.location.href &&
            (window.currentIndex < 0 || audio.dataset.playingSongName === window.currentSongName);

        if (!isCurrent || !hasSource) {
            const target = (typeof index === 'number' && index >= 0) ? index : window.currentIndex;
            if (target >= 0 && typeof window.playSong === 'function') window.playSong(target);
            return;
        }
        if (audio.paused) {
            if (window.updatePlayButtonUI) window.updatePlayButtonUI(true);
            if (window.FadeController) window.FadeController.fadeIn(audio);
            const p = audio.play();
            if (p && typeof p.catch === 'function') p.catch(() => {});
        } else {
            if (window.updatePlayButtonUI) window.updatePlayButtonUI(false);
            audio.pause();
        }
    };

    const isRealPlaylist = (name) => {
        const virtual = ['我的歌单', '所有歌曲', '收藏', '下载', '最近新增', '所有电台', '在线资源', '曲库搜索', 'cache_songs', '电台收藏'];
        return !!name && virtual.indexOf(name) === -1;
    };

    window.saveQueueAsPlaylist = function() {
        const songs = (window.songList || []).slice();
        if (!songs.length) { window.showToast('当前列表为空，无歌可存'); return; }
        if (typeof window.prompt !== 'function') { window.showToast('当前环境不支持输入'); return; }
        const stamp = new Date().toISOString().slice(0, 10);
        const name = window.prompt('将当前队列另存为新歌单', (window.currentPlaylist || '队列') + '-' + stamp);
        if (!name) return;
        if (typeof window.executeBulkAdd === 'function') window.executeBulkAdd(name.trim(), songs);
    };

    window.duplicateCurrentPlaylist = function() {
        const name = window.currentPlaylist;
        if (!isRealPlaylist(name)) { window.showToast('请先进入一个自建歌单'); return; }
        const songs = ((window.allPlaylists && window.allPlaylists[name]) || []).slice();
        if (!songs.length) { window.showToast('该歌单没有歌曲'); return; }
        if (typeof window.prompt !== 'function') { window.showToast('当前环境不支持输入'); return; }
        const newName = window.prompt('复制为新歌单名称', window.PlaylistTools.copyName(name));
        if (!newName) return;
        if (typeof window.executeBulkAdd === 'function') window.executeBulkAdd(newName.trim(), songs);
    };

    window.dedupeCurrentPlaylist = async function() {
        const name = window.currentPlaylist;
        if (!isRealPlaylist(name)) { window.showToast('请先进入一个自建歌单'); return; }
        const songs = ((window.allPlaylists && window.allPlaylists[name]) || []).slice();
        const dupes = window.PlaylistTools.findDuplicateIndexes(songs);
        if (!dupes.length) { window.showToast('✅ 没有发现重复歌曲'); return; }
        const pl = (window.playlistMeta || []).find((p) => p.name === name);
        if (!pl || !pl.id) { window.showToast('❌ 找不到该歌单'); return; }

        let removed = 0, skipped = 0;
        for (const idx of dupes) {
            const song = songs[idx];
            if (!song || !song.id) { skipped++; continue; }
            try {
                const res = await fetch(`/api/v1/playlists/${pl.id}/songs/${song.id}`, { method: 'DELETE' });
                if (res.ok) removed++; else skipped++;
            } catch (e) { skipped++; }
        }
        if (removed && typeof window.reloadGlobalData === 'function') await window.reloadGlobalData();
        else if (typeof window.renderPlaylist === 'function') window.renderPlaylist();
        window.showToast(`✅ 已去重 ${removed} 首${skipped ? '，跳过 ' + skipped + ' 首' : ''}`);
    };

    let sortDirection = {};
    window.sortPlaylistsByMode = function(mode) {
        if (window.currentPlaylist !== '我的歌单') { window.showToast('请先在「我的歌单」页打开'); return; }
        if (mode !== 'count' && mode !== 'time') return;
        const asc = sortDirection[mode] !== true;
        sortDirection[mode] = asc;
        const suffix = asc ? '' : '_desc';
        const label = mode === 'count' ? '歌曲数' : '更新时间';
        window.playlistMeta = window.PlaylistTools.sortByMode(window.playlistMeta, mode + suffix);
        if (typeof window.initPlaylistDropdown === 'function') window.initPlaylistDropdown();
        if (typeof window.renderPlaylist === 'function') window.renderPlaylist();
        window.showToast(`✅ 已按${label}${asc ? '升序' : '降序'}排列`);
    };

    window.exportCurrentM3U = function() {
        const songs = window.songList || [];
        if (!songs.length) { window.showToast('当前列表为空，无歌可导出'); return; }
        const text = window.M3U.serialize(songs, window.currentPlaylist);
        const safe = String(window.currentPlaylist || 'playlist').replace(/[\\/:*?"<>|]/g, '_');
        if (!window.M3U.download(text, safe + '.m3u8')) { window.showToast('❌ 当前浏览器不支持文件下载'); return; }
        window.showToast(`✅ 已导出 ${songs.length} 首`);
    };

    window.importM3UFile = async function(file) {
        if (!file) return;
        try {
            const parsed = window.M3U.parse(await window.M3U.readFile(file));
            const library = (window.allPlaylists && window.allPlaylists['所有歌曲']) || [];
            const result = window.M3U.matchSongs(parsed.songs, library);
            if (!result.matched.length) { window.showToast('❌ m3u 中没有匹配到本地曲库的歌曲'); return; }
            const name = parsed.name || file.name.replace(/\.[^.]+$/, '') || 'm3u 导入';
            if (typeof window.executeBulkAdd === 'function') window.executeBulkAdd(name, result.matched);
            window.showToast(`⏳ 匹配 ${result.matched.length} 首，跳过 ${result.unmatched.length} 首`);
        } catch (e) {
            window.showToast('❌ m3u 文件读取失败');
        }
    };

    // =========================================================================
    // UI 绑定（由 index.html 的 init 调用；无 DOM 时全部安全跳过）
    // =========================================================================
    function bindCovers() {
        const fp = $('fp-cover');
        const mini = $('mini-cover');
        const onDbl = (index) => (e) => {
            e.preventDefault();
            e.stopPropagation();
            window.togglePlayByCover(index);
        };
        if (fp) fp.addEventListener('dblclick', onDbl());
        if (mini) mini.addEventListener('dblclick', onDbl());

        const list = $('playlist');
        if (!list) return;
        let singleClickTimer = null;
        list.addEventListener('click', (e) => {
            const img = e.target.closest && e.target.closest('.song-cover-img');
            if (!img) return;
            e.preventDefault();
            e.stopPropagation();
            if (singleClickTimer) { clearTimeout(singleClickTimer); singleClickTimer = null; return; }
            const li = img.closest('.song-item');
            const idx = li ? parseInt(li.dataset.index, 10) : -1;
            singleClickTimer = setTimeout(() => {
                singleClickTimer = null;
                if (idx >= 0) window.playSong(idx);
            }, 260);
        }, true);
        list.addEventListener('dblclick', (e) => {
            const img = e.target.closest && e.target.closest('.song-cover-img');
            if (!img) return;
            e.preventDefault();
            e.stopPropagation();
            if (singleClickTimer) { clearTimeout(singleClickTimer); singleClickTimer = null; }
            const li = img.closest('.song-item');
            window.togglePlayByCover(li ? parseInt(li.dataset.index, 10) : undefined);
        }, true);
    }

    function bindMenu() {
        const actions = {
            'menu-save-queue': window.saveQueueAsPlaylist,
            'menu-dup-playlist': window.duplicateCurrentPlaylist,
            'menu-dedupe-playlist': window.dedupeCurrentPlaylist,
            'menu-sort-pl-count': () => window.sortPlaylistsByMode('count'),
            'menu-sort-pl-time': () => window.sortPlaylistsByMode('time'),
            'menu-export-m3u': window.exportCurrentM3U,
            'menu-import-m3u': () => { const input = $('m3u-file-input'); if (input) input.click(); },
            'menu-smart-playlist': () => window.SmartPlaylists.createFromPrompt(),
            'menu-smart-remove': () => {
                if (typeof window.prompt !== 'function') return;
                const name = window.prompt('要删除的智能歌单名称');
                if (name && window.SmartPlaylists.remove(name)) window.showToast('🗑️ 智能歌单已删除');
            },
            'menu-ab-clear': () => window.ABRepeat.clear()
        };
        Object.keys(actions).forEach((id) => {
            const el = $(id);
            if (!el) return;
            el.addEventListener('click', (e) => {
                e.stopPropagation();
                const menu = $('global-menu-1-opts');
                if (menu) menu.classList.remove('show');
                actions[id]();
            });
        });

        const abBtn = $('ab-toggle');
        if (abBtn) {
            abBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                window.ABRepeat.cycle($('audio'));
            });
        }

        const fileInput = $('m3u-file-input');
        if (fileInput) {
            fileInput.addEventListener('change', (e) => {
                const file = e.target.files && e.target.files[0];
                if (file) window.importM3UFile(file);
                fileInput.value = '';
            });
        }
    }

    window.ExtraFeatures = {
        init: function() {
            bindCovers();
            bindMenu();
            window.ABRepeat.updateUI();
            if (typeof window.SmartPlaylists.refresh === 'function') window.SmartPlaylists.refresh();
        }
    };

})(window);
