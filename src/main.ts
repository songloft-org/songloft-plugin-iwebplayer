/// <reference types="@songloft/plugin-sdk" />
import { jsonResponse, createRouter } from '@songloft/plugin-sdk';
import { setupWebDAVRoutes } from './webdav';
import { scrapeCover, scrapeLyric, getLastScrapeLog } from './scraper';

// 👇 新增：定义兄弟插件的入口名
const TWIN_PLUGIN_ID = 'miot-helper';

// 👇 新增：广播偏好配置的函数
export async function broadcastWebDavConfig(key: string, value: any) {
    // 🌟 海关安检与别名映射
    let exportKey = key;

    if (key === 'iwebplayer.webdav') {
        exportKey = 'webdav_config'; // 转换对外别名
    } else if (!key.startsWith('webdav_lib_') && key !== 'lxmusic_source_urls') {
        return; // 拦截 iwebplayer.config, iwebplayer.lxmusic 等私密数据
    }

    try {
        await songloft.comm.send(TWIN_PLUGIN_ID, "sync_webdav_data", {
            type: 'config',
            key: exportKey,
            value: value
        });
        songloft.log.info(`📡 已向 [${TWIN_PLUGIN_ID}] 广播配置更新: ${exportKey}`);
    } catch (e) {
        // 静默失败，说明对方没装或没激活
    }
}

const router = createRouter();
setupWebDAVRoutes(router);

// 👇 新增 1：保活计时器句柄
let keepAliveTimer: any = null;

// 👇 新增 2：给前端专门提供的鲜活 Token 接口
router.get('/api/token', async () => {
    try {
        const token = await songloft.plugin.getToken();
        return jsonResponse({ token });
    } catch (e) {
        return jsonResponse({ token: "" }, 500);
    }
});

// 🌟 全局临时沙盒：只在前端拉歌的短短几秒内存在，超时必死，绝不长驻内存！
let flashSongsCache: any[] | null = null;
let flashTimeout: any = null;

// 🌟 新增：搞一个全局变量，用来专门记录最新一次探测失败的底层原始错误
let lastSystemError: any = null;

router.get('/musiclist', async (req) => {
  try {
    const urlParams = new URLSearchParams(String(req.query));
    const action = urlParams.get('action') || 'legacy';

    // ==========================================
    // 🐜 引擎 A：低配兼容模式 (Light - 蚂蚁搬家)
    // ==========================================
    if (action === 'meta_light') {
      const customNames: string[] = [];
      const playlists = (await songloft.playlists.list()) ?? [];

      playlists.forEach(pl => {
          const isAutoCreated = pl.labels && pl.labels.includes("auto_created");
          if (!isAutoCreated) customNames.push(pl.name);
      });

      return jsonResponse({
          _custom_playlists: customNames,
          _playlist_meta: playlists
      });
    }

    if (action === 'playlist_songs') {
      const idStr = urlParams.get('id');
      if (!idStr) return jsonResponse({ error: "Missing playlist id" }, 400);

      const id = parseInt(idStr, 10);
      if (isNaN(id)) return jsonResponse({ error: "Invalid playlist id format" }, 400);

      const plSongs = (await songloft.playlists.getSongs(id, { limit: 10000 })) ?? [];

      const cleanedSongs = plSongs.map((s: any) => ({
          id: s.id, title: s.title || "", artist: s.artist || "", album: s.album || "",
          file_path: s.file_path || "", cover_url: s.cover_url || "", duration: s.duration || 0, type: s.type || "local",
          plugin_entry_path: s.plugin_entry_path || "", dedup_key: s.dedup_key || "", updated_at: s.updated_at || ""
      }));

      return jsonResponse(cleanedSongs);
    }

    // ==========================================
    // 🚀 引擎 B：高性能模式 (Bulk - 并发抽水)
    // ==========================================
    if (action === 'meta_bulk') {
      if (flashTimeout) { clearTimeout(flashTimeout); flashTimeout = null; }
      flashSongsCache = null;

      const structure: any = {};
      const customNames: string[] = [];
      const songMap = new Map();

      const playlists = (await songloft.playlists.list()) ?? [];

      await Promise.all(playlists.map(async (pl) => {
        try {
          const plSongs = (await songloft.playlists.getSongs(pl.id, { limit: 10000 })) ?? [];
          const cleanedSongs = plSongs.map((s: any) => ({
              id: s.id, title: s.title || "", artist: s.artist || "", album: s.album || "",
              file_path: s.file_path || "", cover_url: s.cover_url || "", duration: s.duration || 0, type: s.type || "local",
              plugin_entry_path: s.plugin_entry_path || "", dedup_key: s.dedup_key || "", updated_at: s.updated_at || ""
          }));

          const isPhysicalFolder = pl.labels && pl.labels.includes("auto_created");
          if (pl.name !== 'music' || isPhysicalFolder) {
              structure[`${pl.name}`] = cleanedSongs.map((s: any) => s.id);
          }

          const isAutoCreated = pl.labels && pl.labels.includes("auto_created");
          if (!isAutoCreated) customNames.push(pl.name);

          const isBuiltIn = pl.labels && pl.labels.includes("built_in");
          if (!isBuiltIn) {
              for (const s of cleanedSongs) {
                  if (s && s.id) songMap.set(s.id, s);
              }
          }
        } catch (e) {}
      }));

      const allSongsArray = Array.from(songMap.values());
      structure["所有歌曲"] = allSongsArray.map((s: any) => s.id);
      structure["曲库搜索"] = [];

      flashSongsCache = allSongsArray;
      flashTimeout = setTimeout(() => {
          flashSongsCache = null;
          flashTimeout = null;
      }, 60000);

      return jsonResponse({
          structure: structure,
          _custom_playlists: customNames,
          _playlist_meta: playlists
      });
    }

    if (action === 'chunk') {
      if (!flashSongsCache) return jsonResponse([]);
      const page = parseInt(urlParams.get('page') || '1');
      const pageSize = 1000;
      const start = (page - 1) * pageSize;
      const end = start + pageSize;
      return jsonResponse(flashSongsCache.slice(start, end));
    }

    if (action === 'destroy') {
      if (flashTimeout) { clearTimeout(flashTimeout); flashTimeout = null; }
      flashSongsCache = null;
      return jsonResponse({ ret: "OK" });
    }

    return jsonResponse({ error: "非法访问，请使用标准 action 抽屉" });
  } catch (error) {
    return jsonResponse({ error: "后端核心引擎崩溃" });
  }
});

// 播放歌曲（极限瘦身 + 智能探测 + 统一极简报错）
router.get('/musicinfo', async (req) => {
  try {
    const id = new URLSearchParams(String(req.query)).get('id') || "";
    if (!id) throw new Error("缺少歌曲ID");

    const token = await songloft.plugin.getToken();
    const audioUrl = `/api/v1/songs/${id}/play?access_token=${token}`;
    const fullUrl = `${await songloft.plugin.getHostUrl()}${audioUrl}`;

    // 🌟 赛跑机制探测 (3秒超时)
    const probeRes: any = await Promise.race([
        fetch(fullUrl, { method: 'HEAD' }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("探测超时")), 6000))
    ]);

    // 如果文件丢失或拒绝访问，直接抛出错误
    if (!probeRes.ok) throw new Error(`资源拒绝访问 (HTTP ${probeRes.status})`);

    // 探测通过，清空上一次的错误记录，下发直链
    lastSystemError = null;
    return jsonResponse({ url: audioUrl });

  } catch (error) {
    // 🌟 统一兜底：所有报错都汇聚于此
    lastSystemError = String(error); // 塞给全局变量，留给 /debug 后门排查
    return jsonResponse({ error: "音频链接已失效" }); // 给前端极简回复（不带url字段触发前端切歌）
  }
});

// ==========================================
// ☁️ 云端接力：读取/保存云端账本 (防弹升级版)
// ==========================================
router.get('/sync', async (req) => {
    try {
        const urlParams = new URLSearchParams(String(req.query));
        const playlist = urlParams.get('playlist');
        if (!playlist) return jsonResponse({ error: "Missing playlist" }, 400);

        let dataStr = "";
        const key = `sync_${playlist}`;

        // 稳妥探测底层 API
        if (typeof songloft.storage.getItem === 'function') {
            dataStr = await songloft.storage.getItem(key);
        } else if (typeof songloft.storage.get === 'function') {
            dataStr = await songloft.storage.get(key);
        }

        if (!dataStr) return jsonResponse({ data: null });
        return jsonResponse({ data: JSON.parse(dataStr) });
    } catch (error) {
        return jsonResponse({ error: "云端读取崩溃: " + String(error) });
    }
});

router.post('/sync', async (req) => {
    try {
        // 🌟 修复 1：规避 req.json() 不是函数的问题，直接手撕 req.body 字符串
        let bodyStr = req.body;
        if (typeof bodyStr !== 'string') {
            bodyStr = String(bodyStr);
        }
        const body = JSON.parse(bodyStr);

        const playlist = body.playlist;
        if (!playlist) return jsonResponse({ error: "Missing playlist" }, 400);

        const dataToSave = {
            songName: body.songName,
            time: body.time,
            updateAt: Date.now()
        };

        const key = `sync_${playlist}`;
        const val = JSON.stringify(dataToSave);

        // 🌟 修复 2：稳妥调用，不玩 .call() 的花活
        if (typeof songloft.storage.setItem === 'function') {
            await songloft.storage.setItem(key, val);
        } else if (typeof songloft.storage.set === 'function') {
            await songloft.storage.set(key, val);
        } else {
            throw new Error("存储引擎不支持写入");
        }

        return jsonResponse({ ret: "OK" });
    } catch (error) {
        return jsonResponse({ error: "云端写入崩溃: " + String(error) });
    }
});

// ==========================================
// 🗄️ 通用配置存储接口 (用于保存平台排序等配置)
// ==========================================
router.get('/store', async (req) => {
    try {
        const urlParams = new URLSearchParams(String(req.query));
        const key = urlParams.get('key');
        if (!key) return jsonResponse({ error: "Missing key" }, 400);

        let dataStr = "";
        if (typeof songloft.storage.getItem === 'function') {
            dataStr = await songloft.storage.getItem(key);
        } else if (typeof songloft.storage.get === 'function') {
            dataStr = await songloft.storage.get(key);
        }

        return jsonResponse({ data: dataStr });
    } catch (error) {
        return jsonResponse({ error: "读取配置失败: " + String(error) });
    }
});

router.post('/store', async (req) => {
    try {
        let bodyStr = '';
        if (typeof req.body === 'string') {
            bodyStr = req.body;
        } else if (req.body) {
            const TD = (globalThis as any).TextDecoder;
            bodyStr = TD ? new TD('utf-8').decode(req.body as Uint8Array) : String.fromCharCode.apply(null, Array.from(req.body as Uint8Array));
        }
        const body = JSON.parse(bodyStr || '{}');

        const key = body.key;
        const value = body.value;
        if (!key) return jsonResponse({ error: "Missing key" }, 400);

        if (typeof songloft.storage.setItem === 'function') {
            await songloft.storage.setItem(key, value);
        } else if (typeof songloft.storage.set === 'function') {
            await songloft.storage.set(key, value);
        } else {
            throw new Error("存储引擎不支持写入");
        }

        // 🌟 核心升级：支持 WebDAV 与 LXMusic 源 URL 映射同步广播给小爱音箱插件
        if (key.startsWith('webdav_') || key === 'iwebplayer.webdav' || key.startsWith('iwebplayer.') || key === 'lxmusic_source_urls') {
            broadcastWebDavConfig(key, value);
        }

        return jsonResponse({ ret: "OK" });
    } catch (error) {
        return jsonResponse({ error: "保存配置失败: " + String(error) });
    }
});

// 👇 新增：真正的物理删除接口
router.delete('/store', async (req) => {
    try {
        const urlParams = new URLSearchParams(String(req.query));
        const key = urlParams.get('key');
        if (!key) return jsonResponse({ error: "Missing key" }, 400);

        // 兼容底层各种版本的删除指令
        if (typeof songloft.storage.removeItem === 'function') {
            await songloft.storage.removeItem(key);
        } else if (typeof (songloft.storage as any).remove === 'function') {
            await (songloft.storage as any).remove(key);
        } else if (typeof (songloft.storage as any).delete === 'function') {
            await (songloft.storage as any).delete(key);
        }

        // 🌟 核心修复：给语音助手发送真正的 delete 物理删除指令，而不是覆盖为空！
        if (key.startsWith('webdav_') || key === 'iwebplayer.webdav' || key.startsWith('iwebplayer.') || key === 'lxmusic_source_urls') {
            let exportKey = key;
            if (key === 'iwebplayer.webdav') exportKey = 'webdav_config'; // 处理别名转换

            songloft.comm.send(TWIN_PLUGIN_ID, "sync_webdav_data", {
                type: 'delete',
                key: exportKey
            }).catch(() => {});
        }

        return jsonResponse({ ret: "OK" });
    } catch (error) {
        return jsonResponse({ error: "删除配置失败: " + String(error) });
    }
});

// ==========================================
// 🕷️ 刮削网关：统一处理封面与歌词请求
// ==========================================
router.get('/scrape', async (req) => {
    try {
        const urlParams = new URLSearchParams(String(req.query));
        const type = urlParams.get('type'); // 允许: 'cover' | 'lyric' | 'all'
        const title = urlParams.get('title') || '';
        const artist = urlParams.get('artist') || '';
        const filename = urlParams.get('filename') || '';

        let result: any = {};

        // 1. 刮封面
        if (type === 'cover' || type === 'all') {
            let searchTerm = filename;
            if (filename.includes('-')) {
                searchTerm = `${filename.split('-')[1].trim()} ${filename.split('-')[0].trim()}`;
            }
            if (!searchTerm && title) searchTerm = `${title} ${artist}`.trim();

            result.cover = await scrapeCover(searchTerm);
        }

        // 2. 刮歌词
        if (type === 'lyric' || type === 'all') {
            result.lyric = await scrapeLyric(title, artist, filename);
        }

        return jsonResponse(result);
    } catch (error) {
        return jsonResponse({ error: "刮削引擎发生错误: " + String(error) });
    }
});

// 🌟 专供 debug 页面调用的后门接口
// http://10.0.91.11:10333/api/v1/jsplugin/iwebplayer/static/debug.html

router.get('/debug', async (req) => {
    try {
        // 准备一个空托盘，用来装你想要输出的数据
        const debugResult: any = {};

        // ==========================================
        // 🟢 模块 1：查看所有歌曲（不需要时直接注释掉整块）
        // ==========================================
        const rawSongs = (await songloft.songs.list({ limit: 10000 })) ?? {};
        debugResult.songs = rawSongs;


        // ==========================================
        // 🟢 模块 2：查看所有歌单（不需要时直接注释掉整块）
        // ==========================================
        // const playlists = (await songloft.playlists.list()) ?? [];
        // debugResult.playlists = playlists;


        // ==========================================
        // 🟢 模块 3：查看系统配置（不需要时直接注释掉整块）
        // ==========================================
        // const hostUrl = await songloft.plugin.getHostUrl();
        // const token = await songloft.plugin.getToken();
        // const targetUrl = `${hostUrl}/api/v1/configs?limit=100`; // 想查单个配置就把这里改成具体 Key
        // const res = await fetch(targetUrl, {
        //         method: 'GET',
        //         headers: {
        //             'Authorization': `Bearer ${token}`,
        //             'Content-Type': 'application/json'
        //         }
        //     });
        // debugResult.configs = await res.json();

        // =============================================

        // const res = await fetch(`${hostUrl}/api/v1/configs/scan_auto_create_include_subdirs`, {
        //   method: 'GET',
        //   headers: {
        //     'Authorization': `Bearer ${token}`,
        //     'Content-Type': 'application/json'
        //   }
        // });
        // const configDetail = res.ok ? await res.json() : { value: "false" };
        // debugResult.ttt = configDetail.value

        // ==========================================
        // 🌟 把最新捕获的探子死因放进托盘输出
        // ==========================================
        //debugResult.lastProbeError = lastSystemError;

        // ==========================================
        // 🌟 新增：把最新一次的【歌词刮削打分全过程】放进托盘！
        // ==========================================
        //debugResult.lastScrapeLog = getLastScrapeLog() || "暂无刮削记录，请先在前端播放一首没有本地歌词的歌";

        // ==========================================
        // 📤 最终输出：把托盘里收集到的所有数据一把推给浏览器
        // ==========================================
        return jsonResponse(debugResult);

    } catch (error) {
        // 兜底：如果上面某行代码写残了，也不会白屏，而是告诉你哪里崩了
        return jsonResponse({ error: "Debug接口发生崩溃: " + String(error) });
    }
});


// ==========================================
// ⏰ 后台定时保活机制（启动即打卡 + 每日续期）
// ==========================================
function startKeepAlive() {
    if (keepAliveTimer) clearInterval(keepAliveTimer);

    // 封装单次打卡逻辑
    const doKeepAlive = async () => {
        try {
            const token = await songloft.plugin.getToken();
            if (token) {
                await songloft.storage.set('last_keep_alive', new Date().toISOString());
                songloft.log.info('[保活机制] 每日定时保活成功，Token 状态正常');
            }
        } catch (e) {
            songloft.log.warn('[保活机制] 插件保活异常: ' + String(e));
        }
    };

    // 🌟 1. 插件启动/重载时【立刻先打卡一次】（解决 24 小时首帧延迟问题）
    doKeepAlive();

    // 🌟 2. 随后开启每 24 小时一次的循环定时器
    keepAliveTimer = setInterval(doKeepAlive, 24 * 60 * 60 * 1000);
}
// ==== 核心生命周期函数 ====
function onInit(): void {
    songloft.log.info('iWebPlayer 原生架构已就绪！');

    // 🌟 启动保活引擎！
    startKeepAlive();

    // 👇 注册 P2P 双子星监听器，接收 miot-helper 的数据
    songloft.comm.onMessage("sync_webdav_data", async (payload, from) => {
        // 只认自家兄弟，防伪造
        if (from !== TWIN_PLUGIN_ID) return;

        try {
            // 🌟 核心新增：接收小爱助手发来的物理删除指令！
            if (payload.type === 'delete' && payload.key) {
                if (typeof songloft.storage.removeItem === 'function') {
                    await songloft.storage.removeItem(payload.key);
                } else if (typeof (songloft.storage as any).remove === 'function') {
                    await (songloft.storage as any).remove(payload.key);
                } else if (typeof (songloft.storage as any).delete === 'function') {
                    await (songloft.storage as any).delete(payload.key);
                }
                songloft.log.info(`🗑️ 镜像同步删除成功: ${payload.key}`);
                return; // 删除完毕直接返回
            }

            if (payload.type === 'config') {
                // 同步配置 (如默认节点、根目录)
                if (typeof songloft.storage.set === 'function') {
                    await songloft.storage.set(payload.key, payload.value);
                } else if (typeof songloft.storage.setItem === 'function') {
                    await songloft.storage.setItem(payload.key, payload.value);
                }
                songloft.log.info(`📥 镜像同步配置成功: ${payload.key}`);
            }
            else if (payload.type === 'library' && payload.davId) {
                // 同步扫库结果 (将对象转成字符串存入)
                const cacheKey = `webdav_lib_${payload.davId}`;
                const cacheVal = JSON.stringify(payload.library);
                if (typeof songloft.storage.set === 'function') {
                    await songloft.storage.set(cacheKey, cacheVal);
                } else if (typeof songloft.storage.setItem === 'function') {
                    await songloft.storage.setItem(cacheKey, cacheVal);
                }
                songloft.log.info(`📥 镜像同步曲库成功: ${payload.davId}`);
            }
        } catch (e) {
            songloft.log.error(`❌ 同步数据操作失败: ${e}`);
        }
    });
}
function onDeinit(): void {
    if (keepAliveTimer) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
    }
}
function onHTTPRequest(req: HTTPRequest): HTTPResponse { return router.handle(req); }

// @ts-expect-error
globalThis.onInit = onInit;
// @ts-expect-error
globalThis.onDeinit = onDeinit;
// @ts-expect-error
globalThis.onHTTPRequest = onHTTPRequest;