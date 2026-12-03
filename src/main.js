/**
 * ============================================================
 *  main.js —— Electron 主进程（整个应用的"大脑"）
 * ============================================================
 *  负责三件事：
 *   1. 创建并管理软件窗口
 *   2. 注册 bili:// 协议，偷偷给音频请求加上 Referer（破解防盗链）
 *   3. 接收界面的请求，去调 bilibili.js，再把结果送回界面
 * ============================================================
 */

const {
  app, BrowserWindow, ipcMain, protocol, net, dialog, nativeTheme, shell, screen,
  Menu, Tray, nativeImage, safeStorage,
} = require('electron');
const path = require('path');
const fs = require('fs');

const bili = require('./bilibili');

// B 站扫码登录（v2.12.4）—— 纯主进程模块，不碰界面，可以单独 node 测
const qrLogin = require('./qr-login');

// 播放队列读写（v2.12.4）—— 同理，纯文件操作，能脱离 Electron 单测
const queueStore = require('./queue-store');
// v2.13.0：听歌统计（纯文件读写 + 累加，和 queue-store 一个路子，能单独测）
const statsStore = require('./stats-store');

// 合集缓存读写（v2.13.0）—— collectParts / collectCovers 从主存档拆出来的部分
const cacheCollect = require('./cache-collect');

// 读存档时的"补洞"（★ 只许补、不许删 —— 见这个文件顶部的说明，
// 它原来会悄悄吃掉新加的设置项，是个真 bug）
const { migrate, DEFAULT_DATA, DEFAULT_DOWNLOAD } = require('./store-migrate');

// 固定开发版与安装版共用的本机存储目录，避免 Electron 按不同应用显示名
// 分配出两个 userData 目录，导致用户感觉设置和歌单“消失”。
const LEGACY_USER_DATA_DIR = app.getPath('userData');
const STABLE_USER_DATA_DIR = path.join(app.getPath('appData'), 'neko-music');
app.setPath('userData', STABLE_USER_DATA_DIR);

// 背景保留旧版复制流程。存档和登录凭据由各自的存储模块迁移。
function migrateKnownUserFiles() {
  if (path.resolve(LEGACY_USER_DATA_DIR) === path.resolve(STABLE_USER_DATA_DIR)) return;
  try {
    fs.mkdirSync(STABLE_USER_DATA_DIR, { recursive: true });
    const oldBg = path.join(LEGACY_USER_DATA_DIR, 'backgrounds');
    const newBg = path.join(STABLE_USER_DATA_DIR, 'backgrounds');
    if (!fs.existsSync(newBg) && fs.existsSync(oldBg)) fs.cpSync(oldBg, newBg, { recursive: true, errorOnExist: true });
  } catch (err) {
    console.error('[store] legacy userData migration failed:', err.message);
  }
}
migrateKnownUserFiles();

// app.getPath('userData') 是系统给我们分配的专用文件夹，
// 现在固定为 %APPDATA%\\neko-music
const DATA_FILE = path.join(app.getPath('userData'), 'neko-data.json');
const legacyArchive = path.join(LEGACY_USER_DATA_DIR, 'neko-data.json');
const archive = require('./archive-store').createArchive(DATA_FILE, fs,
  path.resolve(legacyArchive) === path.resolve(DATA_FILE) ? null : legacyArchive);
// 登录凭据只在主进程解密；旧明文在密文回读核对成功后清理。
const cookieStore = require('./cookie-store').createCookieStore(
  path.join(STABLE_USER_DATA_DIR, 'cookie.bin'), safeStorage,
  [path.join(STABLE_USER_DATA_DIR, 'cookie.txt'), path.join(LEGACY_USER_DATA_DIR, 'cookie.txt')]);
let cookieRevision = 0;
function loadCookieInfo() {
  try {
    bili.setUserCookie(cookieStore.load());
    return { hasCookie: bili.hasLoginCookie(), encrypted: true };
  } catch (error) {
    return { hasCookie: bili.hasLoginCookie(), encrypted: false, reason: error.reason, error: error.message };
  }
}
function saveCookie(text) {
  bili.setUserCookie(cookieStore.save(text));
  cookieRevision++;
  return { hasCookie: bili.hasLoginCookie(), encrypted: true };
}

// ---- 播放队列（v2.12.4）----
// ★ 为什么不并进 neko-data.json：那份已经 7.49 MB（光 collectParts 就 4.18 MB），
//   而且 persist() 是**全量重写**。队列上千首、每切一首 index 就变一次，
//   混进去等于每切一首写 7.5MB。单独一个文件，写入量小一个数量级。
const QUEUE_FILE = path.join(app.getPath('userData'), 'queue.json');

// ---- 听歌统计（v2.13.0）----
// 同样是"高频小写入、丢了不致命"的数据，所以单开一个文件，理由和队列一模一样。
const STATS_FILE = path.join(app.getPath('userData'), 'stats.json');

// ---- 仓库地址（v2.12.4）----
//  「关于」页的链接和「检查更新」都从这一处取，别在两处各写一遍字符串。
const GH_REPO = 'xingkinglb/neko-music';

/** 版本号比较：a 比 b 新返回 1，旧返回 -1，一样返回 0。
 *  只认 x.y.z 的数字段；`2.12.10` 必须大于 `2.12.9`（按字符串比会错）。 */
function cmpVersion(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

// ---- AI 歌词（v2.12.0）----
//  Key 存 ai-key.bin（safeStorage 加密），缓存存 ai-lyrics-cache.json —— 都**不进存档**：
//  Key 是密文不该跟着歌单到处跑，缓存是"随时可以删掉重来"的中间产物。
//  ★ 这里传的是"读存档"的回调而不是一份 settings 快照：提示词是界面改的、主进程只读，
//    每次真正调 AI 时才读一次，所以改完提示词立刻生效，不用重启。
const aiLyrics = require('./ai-lyrics');
aiLyrics.configure({
  dir: app.getPath('userData'),
  getSettings: () => {
    const d = readDataFile();
    return (d && d.settings) || {};
  },
});

// ---- 自定义背景 ----
// 用户选的图片/视频会被"复制"到这个专属目录里，而不是直接引用原文件。
// 这样你把原文件删了、移动了，背景也不会变成裂图。
// bg:// 协议的实现（含流式 + Range）抽在 bg-protocol.js 里，方便离线实测直接加载。
const BG_DIR = path.join(app.getPath('userData'), 'backgrounds');
const { BG_MIME, BG_VIDEO_MAX_MB, registerBgProtocol, clearBgDir } = require('./bg-protocol');

// ---- 本地歌曲 / 下载（v2.8.0）----
// 下载下来的封面存这里，**不往用户的音乐文件夹里塞子目录** ——
// 用户打开自己的音乐目录时，应该只看到歌，不该多出一个不知道是什么的 covers/。
const COVERS_DIR = path.join(app.getPath('userData'), 'covers');
// 下载任务的状态单独存一个文件。为什么不塞进 neko-data.json：那个文件已经 6MB 了，
// 而下载进度每 300ms 就变一次 —— 放进去等于每次进度更新都重写 6MB 的 JSON。
const DOWNLOADS_FILE = path.join(app.getPath('userData'), 'downloads.json');
// local:// 协议的实现（含白名单精确匹配）抽在 local-protocol.js 里，方便离线实测。
const { registerLocalProtocol } = require('./local-protocol');
const { createDownloader } = require('./downloader');

let mainWindow = null;
let closeInProgress = false;
let closeHandlersReady = false;
let allowCloseOnce = false;
let closeTimeout = null;

// ============================================================
//  mini 模式（v2.1.0）—— 主进程这一半
// ============================================================
//  不是"新开一个小窗口"：就是**同一个窗口**，界面那边给 body 加一个 mini 类换布局，
//  这边负责把窗口本身缩成"一条小窗"。两边各管一半，谁也不越界：
//    · 界面（app.js + style.css）：布局、按钮、存档
//    · 主进程（这里）：窗口的位置和大小
//
//  ★ 真正的"尺寸怎么算"抽在 win-mini.js 里 —— 抽出去是为了让离线实测能拿真窗口
//    跑真逻辑（理由同 bg-protocol.js）。这里只留"什么时候调它"。
const {
  MINI_W, MINI_H_COLLAPSED, MINI_H_EXPANDED,
  FULL_MIN_W, FULL_MIN_H, FULL_DEF_W, FULL_DEF_H,
  applyMiniBounds, restoreFullBounds, handleMiniRequest, setMiniAlwaysOnTop,
} = require('./win-mini');

// 进 mini 之前的窗口位置和大小（退出时原样还回去）+ 当前 mini 的两态
let miniState = { on: false, expanded: false, fullBounds: null };

// ============================================================
//  第 0.5 部分：托盘 / 任务栏菜单 / 关窗行为（v2.2.0）
// ============================================================
//  "菜单长什么样""点 ✕ 该退出还是缩小"这些都是**纯计算**，抽在 app-menus.js 里，
//  好处是离线实测能直接 require 它、把菜单模板 dump 成普通对象逐项比对
//  （离屏 Electron 里根本没有系统托盘，测不了真的托盘）。
//  这里只留"什么时候调它"和"真的去动系统"。
const {
  DEFAULT_UI_STATE, normalizeUiState, normalizeCloseAction, decideCloseAction,
  buildTrayMenu, buildUserTasks, parseSecondInstanceCmd, parseStartupArgv,
} = require('./app-menus');

// 开机自启的读写（v2.14.0）—— 抽出单独文件，好让实测对着真注册表跑一遍
const { createAutoLaunch } = require('./auto-launch');

// 界面推过来的"现在在放什么、桌面歌词开没开、关窗想怎么关"。
// 主进程拿它画托盘菜单和任务栏按钮 —— 界面是这些状态的唯一来源。
// closeAction 先按存档文件兜个底：万一界面还没跑起来用户就点了 ✕，也不至于弹错窗。
let uiState = Object.assign({}, DEFAULT_UI_STATE, { closeAction: readCloseActionFromStore() });

let tray = null;

/* ---------- 开机自启（v2.14.0） ----------
   两件事要分清楚：
     · **注册状态**在系统里（HKCU\...\Run），用 app.get/setLoginItemSettings 读写 —— 它是真值
     · **"启动时只留托盘"这个偏好**在我们自己的存档里，由界面传过来（系统里存的是 args，
       读回来不稳，不如自己记）
   所以 set 一次要把两个都写进去：注册项里的 args 跟着 silent 变。

   ★ 真正的读写逻辑在 `src/auto-launch.js`（纯函数 + 传入 app），
     这样 .verify/test-round34.js 能对着**真注册表**跑一遍 ——
     这块的 bug 只有真机才会暴露，不能只靠静态自检。 */
const autoLaunch = createAutoLaunch(app);

/** 这次启动带没带 --silent（决定 ready-to-show 时弹不弹窗） */
let bootSilent = false;

/* ---------- 单实例锁 ----------
   为什么必须有（两条都是真问题）：
     ① 任务栏右键的「任务」（JumpList）每一项的实现方式是**用参数启动一个新进程** ——
        没有这把锁，点一下就会开出第二个软件，两个窗口抢同一个存档文件。
     ② 就算没有 JumpList，用户连点两次桌面图标，现在也能开出两个软件来。
   第二个进程：直接退出，并把命令转交给已经在跑的那个窗口。 */
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    // 先把窗口叫出来再执行命令 —— 用户点了图标却什么都没发生，是最气人的
    showMainWindow();
    handleExternalCmd(parseSecondInstanceCmd(argv) || 'show');
  });
}

/* ---------- "正在退出"标记 ----------
   ★ 托盘菜单的「退出」、Ctrl+Q、系统关机、任务管理器结束、任何 app.quit()，
     全都会先经过 before-quit。设了这个标记，close 处理就会**跳过询问、跳过隐藏**，
     直接走存盘流程真退出 —— 否则会出现"点了退出却被当成缩小到托盘"。
     （做法参考同类项目 biu，见 docs/参考实现研究-biu.md §2.1） */
app.on('before-quit', () => { app.quitting = true; });

/* ---------- 主进程崩溃时主动退出 ----------
   加了托盘之后这一条变得重要：主进程一旦崩了但没退出，托盘图标会一直留着、
   点它也没反应，用户会以为"软件卡死了"。主动退出比留个僵尸图标好。 */
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  app.quitting = true;
  app.quit();
});

// ============================================================
//  第 1 部分：bili:// 协议 —— 音频流的"偷渡通道"
// ============================================================
//  问题：B 站的音频地址必须带 Referer: https://www.bilibili.com 才能下载，
//        但网页里的 <audio> 标签没法自定义请求头。
//  解法：自己发明一个 bili:// 协议。网页写 <audio src="bili://get?url=...">，
//        Electron 收到后由我们代为请求，并把 Referer 加上去，
//        再把音频数据原样流回去。界面完全感觉不到中间这层。

// 必须在 app 就绪前声明：这个协议是我们自己的，让它有正常网页的权限
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'bili',
    privileges: {
      bypassCSP: true,      // 允许被内容安全策略之外的地方加载
      supportFetchAPI: true, // 允许用 fetch 访问它
      stream: true,          // 支持流式传输（音频边下边播的关键）
      secure: true,
      corsEnabled: true,
    },
  },
  {
    // bg:// —— 读取本地背景图片的专用通道
    // 为什么不用 file:// ？因为页面的安全策略（CSP）里没有放行 file:，
    // 与其把 CSP 开个大口子，不如造一个只能访问 backgrounds/ 这一个目录的协议。
    scheme: 'bg',
    privileges: {
      standard: true,        // 按标准 URL 规则解析（bg://local/xxx.png）
      supportFetchAPI: true,
      stream: true,          // 让 <video> 能边下边播（动态背景靠它 + Range 请求）
      secure: true,
      corsEnabled: true,
    },
  },
  {
    // local:// —— 本地歌曲与封面的专用通道（v2.8.0）
    // 同样是因为页面没放行 file:。它的安全边界比 bg:// 更要紧 ——
    // bg:// 只管一个固定目录，local:// 要按"白名单里的任意路径"发文件。
    // 全部校验都在 local-protocol.js 里（先 resolve 再精确匹配，绝不做前缀匹配）。
    scheme: 'local',
    privileges: {
      supportFetchAPI: true,
      stream: true,          // <audio> 要边读边播，拖动进度条还要发 Range
      secure: true,
      corsEnabled: true,
      bypassCSP: true,
    },
  },
]);

/* ★ v2.8.2：首字节超时。
   探针 probe-hang.js 复现出来的坑：B 站 CDN 偶尔会"连上了却一个字节都不回"，
   而 `net.fetch` **没有超时**，会一直挂着。于是媒体元素停在 readyState=0，
   既不 error 也不 ended，界面那边 `await audio.play()` 永远 pending ——
   表现就是"播完一首该切下一首时彻底停住，没提示、不跳歌"。
   这里给一道硬闸门：12 秒还没拿到响应头就主动断掉，让媒体元素报错，
   界面那套"自愈 / 换下一首"才有机会接上。
   ★ 只卡"拿到响应头"这一段：拿到之后是几分钟的长流，不能继续计时。 */
const BILI_FIRST_BYTE_TIMEOUT = 12000;

function registerBiliProtocol() {
  protocol.handle('bili', async (request) => {
    let ac = null;
    let timer = null;
    try {
      // 从 bili://get?url=xxx 里取出真正的音频地址
      const u = new URL(request.url);
      const realUrl = u.searchParams.get('url');
      if (!realUrl) return new Response('缺少 url 参数', { status: 400 });

      // 原样保留界面发来的请求头（尤其是 Range，拖动进度条时靠它）
      const headers = {};
      request.headers.forEach((value, key) => {
        // 这两个头跟目标服务器不匹配，必须去掉
        if (key.toLowerCase() === 'host' || key.toLowerCase() === 'origin') return;
        headers[key] = value;
      });
      // ★ 关键一步：加上 B 站要求的身份标识
      headers['Referer'] = bili.REFERER;
      headers['User-Agent'] = bili.USER_AGENT;

      ac = new AbortController();
      // ① 界面那边不要这个请求了（换歌 / 拖进度条 / 关窗）→ 底下的连接也要真的断掉，
      //    否则连接会一直挂着占着不释放。
      if (request.signal) {
        if (request.signal.aborted) ac.abort();
        else request.signal.addEventListener('abort', () => ac.abort(), { once: true });
      }
      // ② 首字节超时
      timer = setTimeout(() => {
        try { ac.abort(new Error('音频流首字节超时')); } catch (_) { /* 已经结束了就忽略 */ }
      }, BILI_FIRST_BYTE_TIMEOUT);

      // 由 Electron 的网络模块代发请求，返回的是一个流式响应
      const res = await net.fetch(realUrl, {
        method: request.method || 'GET',
        headers,
        redirect: 'follow',
        signal: ac.signal,
      });
      // 拿到响应头就算"连上了"，后面是长流，别再用首字节计时器去掐它
      if (timer) { clearTimeout(timer); timer = null; }
      return res;
    } catch (err) {
      if (timer) { clearTimeout(timer); timer = null; }
      const msg = (err && (err.message || String(err))) || '未知错误';
      const aborted = (err && err.name === 'AbortError') || /abort|超时/i.test(msg);
      console.error('[bili协议] 代理音频失败：', msg);
      // 504 = 超时/取消（界面据此走"自愈 / 换下一首"），500 = 其它真错误
      return new Response(msg, { status: aborted ? 504 : 500 });
    }
  });
}

// ============================================================
//  第 1.5 部分：bg:// 协议 —— 见 bg-protocol.js
// ============================================================
//  （实现已抽到 bg-protocol.js：只读 backgrounds/ 目录 + 流式 + 支持 Range。
//    抽出去是为了让离线实测能直接加载它、真发一个 Range 请求验证"视频边读边传"。）

// ============================================================
//  第 1.6 部分：本地歌曲库 + 下载引擎（v2.8.0）
// ============================================================
//  两件事在这里汇合：
//    ① 一份"本地歌曲库里都有哪些文件"的内存快照 —— local:// 协议拿它当**唯一**的
//       放行白名单，下载器拿它判断"这首歌是不是已经下过了"。
//       快照在界面 load / save 存档时刷新（界面才是 neko-data.json 的 owner）。
//    ② 一个下载器实例 —— 任务状态由它自己存进 downloads.json。
//
//  ★ 为什么任务状态不塞进 neko-data.json：
//    那个文件已经 6MB（历史 + 合集缓存），而下载进度每 300ms 变一次。
//    放进去等于每次进度更新都重写 6MB 的 JSON，硬盘和 CPU 都白烧。
//    所以：**用户数据归界面，任务状态归主进程**，各存各的文件。

const { inspectFile } = require('./file-state');
let downloadSettings = Object.assign({}, DEFAULT_DOWNLOAD);
let localWhitelist = new Set();  // 主存档中登记的绝对路径
let completedDownloadPaths = new Set();  // 已绑定且下完的文件，也允许播放器打开
let localByKey = new Map();
const playbackFiles = {
  get size() { return localWhitelist.size + completedDownloadPaths.size; },
  has(file) { return localWhitelist.has(file) || completedDownloadPaths.has(file); },
};
function boundDownloadPath(task) {
  return task?.targetDir && task.file ? path.join(task.targetDir, task.file) : '';
}
function libraryHasDownload(key) {
  return (localByKey.get(key) || []).some(entry => {
    const {state} = inspectFile(entry.path);
    return state === 'present' || (state === 'unknown' && !entry.missing);
  });
}

/**
 * 界面每次 load / save 存档后调一次，把这份快照对齐。
 * 本地曲库的授权路径和下载索引以存档为准。
 */
function refreshLibraryCache(data) {
  const d = data || {};
  downloadSettings = Object.assign({}, DEFAULT_DOWNLOAD,
    (d.settings && d.settings.download) ? d.settings.download : {});

  const paths = new Set();
  const byKey = new Map();
  for (const e of (Array.isArray(d.local) ? d.local : [])) {
    if (!e || typeof e.path !== 'string' || !path.isAbsolute(e.path)) continue;
    const file = path.resolve(e.path);
    paths.add(file);
    if (e.key) {
      const key = String(e.key);
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push({path:file, missing:!!e.missing});
    }
  }
  localWhitelist = paths;
  localByKey = byKey;

  // 设置里改了并发 / 跳过重复 / 存封面 → 立刻生效，不用重启
  downloaderCfg.concurrent = downloadSettings.concurrent;
  downloaderCfg.saveCover = downloadSettings.saveCover !== false;
  downloaderCfg.skipExisting = downloadSettings.skipExisting !== false;
  if (downloader) downloader.setConcurrent(downloadSettings.concurrent);
}

function readDownloadsFile() {
  try {
    if (!fs.existsSync(DOWNLOADS_FILE)) return [];
    const j = JSON.parse(fs.readFileSync(DOWNLOADS_FILE, 'utf8'));
    if (Array.isArray(j)) return j;
    return Array.isArray(j && j.tasks) ? j.tasks : [];
  } catch (err) {
    console.error('[下载] 读取 downloads.json 失败，按空处理：', err.message);
    return [];
  }
}

// 任务状态变化很频繁（排队 / 开始 / 暂停 / 完成…），但没必要每变一次就写盘。
// 攒 1.5 秒写一次；退出时会强制写一次，所以不会丢。
let downloadsSaveTimer = null;
function saveDownloadsSoon() {
  if (downloadsSaveTimer) return;
  downloadsSaveTimer = setTimeout(() => { downloadsSaveTimer = null; saveDownloadsNow(); }, 1500);
  if (downloadsSaveTimer.unref) downloadsSaveTimer.unref();
}
function saveDownloadsNow(tasks = downloader.list(), required = false) {
  try {
    fs.mkdirSync(path.dirname(DOWNLOADS_FILE), { recursive: true });
    const tmp = DOWNLOADS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(tasks, null, 2), 'utf8');
    fs.renameSync(tmp, DOWNLOADS_FILE);   // 原子替换，写一半崩了也不会毁掉旧文件
  } catch (err) {
    if (required) throw err;
    console.error('[下载] 保存 downloads.json 失败：', err.message);
  }
}

function sendToUi(channel, payload) {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
  } catch (_) {}
}

/* ---------- 听歌统计（v2.13.0） ----------
   ★ 为什么主进程持有一份内存副本
     界面每听一首就 record 一次，每次都"读盘 → 改 → 写盘"的话，
     stats.json 会长到几百 KB，这个往返就变得很贵。
     改成：启动时读一次进内存，之后只改内存 + 防抖写盘。

   ★ 为什么是 2 秒防抖
     连点「下一首」会连着触发好几条 record。攒一下只写一次。
     退出时 saveStatsNow() 兜底，所以不会丢。 */
let statsCache = null;
let statsSaveTimer = null;

function statsData() {
  if (!statsCache) statsCache = statsStore.load(STATS_FILE);
  return statsCache;
}

function saveStatsNow() {
  if (!statsCache) return;   // 一次都没记过，别凭空造一个空文件
  statsStore.save(STATS_FILE, statsCache);
}

function saveStatsSoon() {
  if (statsSaveTimer) return;
  statsSaveTimer = setTimeout(() => {
    statsSaveTimer = null;
    saveStatsNow();
  }, 2000);
  if (statsSaveTimer.unref) statsSaveTimer.unref();
}

// 配置对象要留着引用 —— 下载器是**惰性读** cfg 里的字段的，
// 所以后面在 refreshLibraryCache 里改它就能立刻生效。
const downloaderCfg = {
  getAudioUrl: (bvid, cid) => bili.getAudioUrl(bvid, cid),
  fetchStream: (url, opts) => net.fetch(url, opts),
  getDir: () => downloadSettings.dir || null,
  coversDir: COVERS_DIR,
  referer: bili.REFERER,
  userAgent: bili.USER_AGENT,
  concurrent: DEFAULT_DOWNLOAD.concurrent,
  saveCover: true,
  skipExisting: true,
  isDownloaded: libraryHasDownload,
  onBind: tasks => saveDownloadsNow(tasks, true),
  onProgress: (list) => sendToUi('download:progress', list),
  onChanged: (tasks) => {
    completedDownloadPaths = new Set(tasks.filter(task => task.status === 'done').map(boundDownloadPath).filter(Boolean));
    saveDownloadsSoon();
    sendToUi('download:changed', tasks);
  },
  onFinish: (task, info) => {
    saveDownloadsSoon();
    // 把"可以进本地歌曲库的一条"一起送过去 —— 库是界面在管，主进程不直接改存档。
    const dir = task.targetDir;
    const entry = (info && info.file && dir) ? {
      path: path.join(dir, info.file),
      title: task.title || '',
      author: task.author || '',
      cover: info.coverFile || '',
      duration: info.duration || task.duration || 0,
      size: info.size || 0,
      key: task.key || '',
      bvid: task.bvid || '',
      cid: task.cid || 0,
      src: 'download',
    } : null;
    sendToUi('download:finished', { task, info, entry });
  },
};

const downloader = createDownloader(downloaderCfg);

/* ---------- 本地歌曲：扫描一个文件夹 ---------- */

// 认得的音频扩展名。跟 local-protocol.js 的 MIME 表对应 ——
// 那边管"怎么发出去"，这边管"要不要收进来"，两边都得认同一批后缀。
const AUDIO_EXT = new Set([
  '.mp3', '.m4a', '.m4s', '.mp4', '.aac', '.flac',
  '.wav', '.wave', '.ogg', '.oga', '.opus', '.wma', '.ape', '.aiff',
]);

// 一次最多收这么多首。防手滑选了个几万文件的盘，界面直接卡死。
const SCAN_MAX = 5000;
// 递归深度上限。防目录软链接成环 —— 那种情况下不限深就是无限递归。
const SCAN_DEPTH = 6;

/**
 * 递归扫一个文件夹里所有音频文件。
 * 返回 { paths, truncated } —— truncated=true 表示"撞到 5000 上限被截断了"，
 * 界面要如实告诉用户"只导入了前 5000 首"，不能假装导完了。
 */
function scanAudioFolder(root) {
  const out = [];
  let truncated = false;
  const walk = (dir, depth) => {
    if (truncated || depth > SCAN_DEPTH) return;
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }  // 没权限的目录直接跳过
    for (const it of items) {
      if (truncated) return;
      const full = path.join(dir, it.name);
      if (it.isDirectory()) { walk(full, depth + 1); continue; }
      if (!it.isFile()) continue;
      if (!AUDIO_EXT.has(path.extname(it.name).toLowerCase())) continue;
      if (out.length >= SCAN_MAX) { truncated = true; return; }
      out.push(full);
    }
  };
  walk(root, 0);
  return { paths: out, truncated };
}

// ============================================================
//  第 2.5 部分：右上角窗口按钮（自绘）
// ============================================================
//  我们不再用系统画的 最小化/最大化/关闭 三个按钮（那是 titleBarOverlay，
//  它既不读 CSS、又是个实心色块，没法做成"跟着主题变色的磨砂按钮"）。
//  改由界面用 HTML 自己画三个按钮（见 index.html 的 .win-controls），
//  它们天然跟着主题色走、还和磨砂标题栏一体。
//  界面点按钮 → 经 IPC 调到这里的 mainWindow.minimize/maximize/close。
//  另外，窗口被最大化/还原时（包括双击标题栏触发的），主动通知界面，
//  让"最大化"按钮切换成"还原"图标。

// ============================================================
//  第 2 部分：创建窗口
// ============================================================
function requestMainWindowClose() {
  if (!mainWindow || mainWindow.isDestroyed() || closeInProgress) return;
  closeInProgress = true;
  if (!closeHandlersReady) { finishMainWindowClose(true); return; }
  if (closeTimeout) clearTimeout(closeTimeout);
  closeTimeout = setTimeout(() => finishMainWindowClose(false), 8000);
  try {
    mainWindow.webContents.send('win:prepare-close');
  } catch (err) {
    finishMainWindowClose(false);
  }
}

function finishMainWindowClose(saved) {
  if (!closeInProgress) return;
  closeInProgress = false;
  if (closeTimeout) { clearTimeout(closeTimeout); closeTimeout = null; }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // 无论最终存盘成功与否都放行关闭：宁可丢一次改动，也不能让用户关不掉窗口。
  // （日常改动的保存失败，界面侧会弹提示，见 app.js 的 persist()。）
  if (!saved) console.error('[store] renderer did not confirm final save before close');
  allowCloseOnce = true;
  mainWindow.close();
}

/* ---------- mini 模式的几个小工具 ---------- */

// 存档里记的"上次完整模式的窗口位置和大小"。读不出来就返回 {}（当成第一次打开）
function readSavedWindowSettings() {
  try {
    const d = readDataFile();
    const w = d && d.settings && d.settings.window;
    return w && typeof w === 'object' ? w : {};
  } catch (_) {
    return {};
  }
}

// 把存档里的 bounds 洗一遍：尺寸不合理（比最小尺寸还小、或不是数字）就当没有，
// 免得存档被写坏之后窗口打不开。
function normalizeBounds(b) {
  if (!b || typeof b !== 'object') return null;
  const width = Math.round(Number(b.width));
  const height = Math.round(Number(b.height));
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (width < FULL_MIN_W || height < FULL_MIN_H) return null;

  const out = { width, height };
  const x = Math.round(Number(b.x));
  const y = Math.round(Number(b.y));
  // 位置还要确认"这块屏幕还在" —— 拔掉外接显示器之后，存档里的坐标可能已经在屏幕外，
  // 照搬过去窗口就"打开在看不见的地方"了。落不到任何屏幕上就交给系统居中。
  if (Number.isFinite(x) && Number.isFinite(y) && pointOnSomeDisplay(x, y)) {
    out.x = x;
    out.y = y;
  }
  return out;
}

function pointOnSomeDisplay(x, y) {
  try {
    return screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      // 允许窗口左上角稍微出界一点，但至少要有一小块留在可见区域里
      return x >= a.x - 60 && x < a.x + a.width - 60 && y >= a.y - 20 && y < a.y + a.height - 60;
    });
  } catch (_) {
    return false;
  }
}

function createWindow() {
  closeInProgress = false;
  closeHandlersReady = false;
  allowCloseOnce = false;

  // ★ v2.1.0：上次退出时是不是 mini、完整模式下的窗口多大，都记在存档里。
  //   启动时照着它开窗 —— 否则"上次明明缩在 mini，这次一打开却是个大窗"。
  const saved = readSavedWindowSettings();
  const startMini = !!saved.mini;
  const startExpanded = !!(startMini && saved.miniExpanded);
  const fullBounds = normalizeBounds(saved.fullBounds) || { width: FULL_DEF_W, height: FULL_DEF_H };
  miniState = { on: startMini, expanded: startExpanded, fullBounds };

  const winOpts = {
    width: startMini ? MINI_W : fullBounds.width,
    height: startMini ? (startExpanded ? MINI_H_EXPANDED : MINI_H_COLLAPSED) : fullBounds.height,
    title: 'Neko Music',
    // ★ v2.1.0：窗口图标。之前一个图标文件都没有，任务栏 / Alt+Tab 里显示的是
    //   Electron 的默认图标（一个灰色的电子）。图是 .verify/make-icon.js 手搓出来的。
    icon: path.join(__dirname, 'assets', 'app.png'),
    backgroundColor: '#12121c', // 窗口还没画出来时的底色，避免白闪
    autoHideMenuBar: true,       // 隐藏顶部菜单栏，更清爽
    show: false,                 // 等页面准备好再显示，避免白屏闪烁

    // ★ v2.4.0：存档就是 mini 时，一开窗就置顶。
    //   mini 是一条"悬浮小窗"，和桌面歌词一样该浮在别的窗口上面（Neo 2026-10-14 报的）。
    //   这里先给个普通置顶；真正那一档（'screen-saver'）在 ready-to-show 里升上去。
    //   完整模式不置顶。
    alwaysOnTop: startMini,

    // ★ 干掉窗口最上面那圈"白边"。
    //   那圈白边是 Windows 自带的标题栏，它的颜色跟着系统是浅色还是深色走，
    //   CSS 完全够不着它 —— 所以只能整条藏掉，换成网页里自己画的深色标题栏
    //   （见 index.html 里的 .titlebar）。
    //   'hidden' 的意思是：窗口边框、拖动、缩放这些系统能力都还在，
    //   只是标题栏那一条不画了，交给我们自己画。
    //   关键点：不配 titleBarOverlay。官方文档写明 —— 在 Windows 上，
    //   'hidden' 不配 titleBarOverlay 时"不会显示任何系统窗口控制按钮"，
    //   于是右上角那三个系统按钮彻底消失，正好换成我们自己画的 .win-controls。
    //   同时原生边框还在（圆角、阴影、拖到屏幕边缘自动半屏/全屏都保留）。
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'), // 注入传话筒
      contextIsolation: true,  // 安全隔离，网页不能直接碰 Node.js
      nodeIntegration: false,
      spellcheck: false,
    },
  };

  // 位置：存档里有、而且那块屏幕还在，就照搬；否则交给系统居中
  if (fullBounds.x !== undefined) { winOpts.x = fullBounds.x; winOpts.y = fullBounds.y; }

  // 尺寸限制：mini 下卡死在 420 宽（高 132~520）；完整模式用常规下限
  if (startMini) {
    winOpts.minWidth = MINI_W;
    winOpts.minHeight = MINI_H_COLLAPSED;
    winOpts.maxWidth = MINI_W;
    winOpts.maxHeight = MINI_H_EXPANDED;
    winOpts.resizable = false;
  } else {
    winOpts.minWidth = FULL_MIN_W;
    winOpts.minHeight = FULL_MIN_H;
  }

  mainWindow = new BrowserWindow(winOpts);

  mainWindow.webContents.on('did-start-navigation', (_event, _url, sameDocument, mainFrame) => {
    if (mainFrame && !sameDocument) closeHandlersReady = false;
  });
  mainWindow.loadFile(path.join(__dirname, 'ui', 'index.html'));

  // ★ v2.2.0 安全加固：禁止开出"原生新窗口"。
  //   target="_blank" / window.open / 中键点击都可能弹出 Electron 原生新窗口 ——
  //   那个窗口没有 preload、没有我们的 CSP 管控，等于开了个后门。
  //   Neko 的外链本来就走 shell.openExternal（见下面的 shell:open），所以 deny 掉不影响任何功能。
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // 页面渲染完成后再亮相
  mainWindow.once('ready-to-show', () => {
    // ★ v2.14.0：开机自启 + 勾了「启动时只留托盘」→ 这一次**不弹窗**，安静待在托盘里。
    //   注意这里只是"不调 show()"，窗口本身已经建好了（托盘菜单、状态上报都要它活着）。
    //   如果托盘没建成功，whenReady 那边会把 bootSilent 撤销并主动显示窗口 —— 见那里的兜底。
    if (bootSilent) return;

    mainWindow.show();
    // ★ v2.4.0：mini 的置顶也要等窗口**真的显示出来之后**再升档。
    //   和下面 refreshThumbar 是同一个时机问题 —— 窗口还没显示时设了可能不算数。
    if (miniState.on) setMiniAlwaysOnTop(mainWindow, true);
    // ★ v2.2.1：任务栏缩略图按钮必须等窗口**真的显示出来之后**再设。
    //   whenReady 里那次调用发生在 show() 之前 —— 那时 Explorer 还没给窗口建出任务栏按钮，
    //   setThumbarButtons 会返回 false 并且什么都不做。
    //   表现就是"鼠标悬停任务栏图标，预览出来了、但一个按钮都没有"。
    refreshThumbar();
  });

  // 从托盘 / 最小化回到前台时再补一次（Explorer 偶尔会把按钮状态弄丢）
  // ★ v2.14.0：静默启动时窗口是**后来**才第一次显示的，所以 mini 的置顶也得在这一下补上
  //   （ready-to-show 那时我们直接 return 了，没给它升档）。
  mainWindow.on('show', () => {
    if (miniState.on) setMiniAlwaysOnTop(mainWindow, true);
    refreshThumbar();
  });

  // ============================================================
  //  点 ✕ 之后干什么（v2.2.0）
  // ============================================================
  //  加了托盘之后，"点 ✕"就有了两种合理含义，猜错的那个一定会被骂：
  //    · 猜成"退出" → 用户想让它后台放歌，结果被关掉了
  //    · 猜成"缩小" → 用户以为关掉了，其实还在跑（托盘里悄悄留着）
  //  所以缺省是**问一次**，并允许"别再问了"（存档里的 settings.close.action）。
  //
  //  ★ 真退出时**仍然要走存盘握手**（requestMainWindowClose），
  //    只是跳过弹窗、跳过隐藏 —— 这是 Neko 和参考项目 biu 的关键差别
  //    （它关窗前不用存盘，所以能直接放行；见 docs/参考实现研究-biu.md §2.1）。
  mainWindow.on('close', (event) => {
    // 存盘握手完成后的那一次真关，放行
    if (allowCloseOnce) { allowCloseOnce = false; return; }
    event.preventDefault();

    const action = decideCloseAction({ quitting: !!app.quitting, action: uiState.closeAction });
    // ① 真退出（"正在退出" / 用户设成"彻底关闭"）→ 走现有的存盘流程
    if (action === 'quit') { requestMainWindowClose(); return; }
    // ② 缩小到任务栏 → 只把窗口藏起来：播放继续、托盘图标还在
    //    ★ 这里是 hide() 而不是 close()，所以 window-all-closed 不会触发、app.quit() 也不会被调用
    if (action === 'tray') { hideMainWindow(); return; }
    // ③ 每次询问 → 交给界面弹窗，等它回 win:close-choice
    if (!closeHandlersReady) { requestMainWindowClose(); return; }
    try { mainWindow.webContents.send('win:ask-close'); }
    catch (_) { requestMainWindowClose(); }
  });

  // 主窗口关掉时，悬浮歌词也要一起关（不然会剩一个孤零零的窗口挂在桌面上）
  mainWindow.on('closed', () => { closeLyricWindow(); });

  // 窗口被最大化 / 还原时，通知界面，让"最大化"按钮切换成"还原"图标。
  // （双击标题栏最大化、拖到顶部最大化，都会触发这里。）
  mainWindow.on('maximize',   () => { try { mainWindow.webContents.send('win:state', true);  } catch (_) {} });
  mainWindow.on('unmaximize', () => { try { mainWindow.webContents.send('win:state', false); } catch (_) {} });

  // ============================================================
  //  无边框窗口的三处加固（v2.1.0，做法参考同类项目 biu）
  // ============================================================
  //  我们不用系统标题栏、整套界面都自己画。自绘带来两个副作用，顺手一起堵上。

  // ① 拦掉 Windows 的系统菜单（WM_INITMENU = 0x0116）。
  //    无边框窗口按 Alt+Space、或在标题栏右键，会冒出系统那个"还原/移动/大小/最小化/关闭"菜单，
  //    和我们自绘的界面格格不入。做法是"拦下这条消息，把窗口瞬间禁用再启用"。
  //    ⚠️ hookWindowMessage 是实验性 API，**只在 Windows 有效**，别的平台要跳过
  //    （macOS / Linux 上这个方法不存在，所以先用 typeof 探一下）。
  if (process.platform === 'win32' && typeof mainWindow.hookWindowMessage === 'function') {
    mainWindow.hookWindowMessage(0x0116, () => {
      try { mainWindow.setEnabled(false); } catch (_) {}
      setTimeout(() => {
        try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setEnabled(true); } catch (_) {}
      }, 100);
    });
  }

  // ② 禁掉 Ctrl+R（刷新页面）。
  //    误按一下，整个界面会被重载回首页 —— 歌还在响，看着却像崩了。
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if ((input.control || input.meta) && String(input.key || '').toLowerCase() === 'r') event.preventDefault();
  });

  // ③ 禁掉 Chromium 自带的右键菜单（"返回 / 重新加载 / 检查"那一坨，和自绘风格完全不搭）。
  //    ⚠️ 但输入框里要放行：搜索框、Cookie 输入框里右键要用系统的"粘贴 / 全选"，
  //       全禁掉会让人没法粘贴 Cookie。
  mainWindow.webContents.on('context-menu', (event, params) => {
    if (params && (params.isEditable || params.selectionText)) return;
    event.preventDefault();
  });

  // ---- 记住"完整模式下的窗口位置和大小" ----
  // 拖动 / 缩放停下来 0.5 秒后，把当前的位置尺寸推给界面存档。
  // 用 getNormalBounds() 而不是 getBounds()：最大化的时候前者给的才是"还原后"的尺寸。
  // mini 模式下不推 —— 那时的尺寸是固定两档，存了反而会把 fullBounds 覆盖掉。
  let boundsTimer = null;
  const pushBounds = () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed() || miniState.on) return;
      try { mainWindow.webContents.send('win:bounds', mainWindow.getNormalBounds()); } catch (_) {}
    }, 500);
  };
  mainWindow.on('resize', pushBounds);
  mainWindow.on('move', pushBounds);

  // 把网页里的日志转发到终端 —— 只在"调试模式"下开启。
  // 平时关着，原因有两个：
  //   ① 网页动不动就刷一堆警告（比如图片被安全策略拦了），全打到终端会很吵；
  //   ② 正常启动时根本没有终端可看，这些日志无处可去。
  // 需要排查问题时，双击"调试启动.bat"，它会把调试开关打开。
  if (process.env.NEKO_DEBUG === '1') {
    mainWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
      console.log(`[页面${level === 3 ? '错误' : '日志'}] ${message}  (${sourceId}:${line})`);
    });
  }

}

// ============================================================
//  第 2.8 部分：托盘 / 任务栏缩略图按钮 / 任务栏右键任务（v2.2.0）
// ============================================================
//  这三样都是**系统（Explorer）画的东西**，离屏 Electron 里根本不存在 ——
//  所以"长什么样"只能真机看，能测的是"调用路径对不对、菜单模板结构对不对"。

/* ---------- 图标读取（带缓存，别每次重建菜单都重新读盘） ---------- */
const iconCache = new Map();
function loadIcon(file) {
  if (!iconCache.has(file)) {
    const p = path.join(__dirname, 'assets', file);
    const img = nativeImage.createFromPath(p);
    // 图标读不出来要"吭声"：路径写错时托盘会**静默不出现**，非常难查
    // （这条是从参考项目 biu 学来的，见 docs/参考实现研究-biu.md §2.5）
    if (img.isEmpty()) {
      console.error('[icon] 图标没读出来：' + p);
      iconCache.set(file, undefined);
      return undefined;
    }
    // ★ v2.2.1：把同名的 @2x（32×32）也挂上去。
    //   菜单图标在 Windows 上占 16×16 的位置，125% / 150% 缩放时系统要把它放大 ——
    //   16×16 放大出来是糊的。挂一张 2 倍图，系统按当前 DPI 自己挑清楚的那张。
    //   没有 @2x 文件也不影响，那就还是用 1 倍图。
    try {
      const p2 = p.replace(/\.png$/i, '@2x.png');
      if (fs.existsSync(p2)) {
        const buf2 = fs.readFileSync(p2);
        if (!nativeImage.createFromBuffer(buf2).isEmpty()) {
          img.addRepresentation({ scaleFactor: 2, buffer: buf2 });
        }
      }
    } catch (err) {
      console.error('[icon] 挂 @2x 失败（不影响使用）：', err);
    }
    iconCache.set(file, img);
  }
  return iconCache.get(file);
}
const menuIcon = (name) => loadIcon(`menu-${name}.png`);
const thumbIcon = (name) => loadIcon(`thumb-${name}.png`);

/** 界面状态 + mini 状态 → 菜单要的那一份 */
function menuState() {
  return Object.assign({}, uiState, { mini: !!miniState.on });
}

/* ---------- 主窗口：叫到前台 / 藏起来 ---------- */

/**
 * 把主窗口叫到前台。
 * ★ 光 show() 不够：窗口处于"最小化"状态时 show() 不会把它还原出来，
 *   用户点了两次图标却什么都没发生。必须先 restore 再 show 再 focus，三步都做才算完整。
 *   （这一条是从参考项目 biu 学来的，见 docs/参考实现研究-biu.md §2.4）
 */
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

/** "缩小到任务栏"：只藏起来，不关 —— 播放继续、托盘图标还在、存档一个字节都不动 */
function hideMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.hide();
}

/* ---------- 把命令交给界面执行 ---------- */
function sendCmd(cmd) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.webContents.send('win:cmd', cmd); } catch (_) { /* 窗口正在关，忽略 */ }
}

/**
 * AI 歌词：把界面传来的参数补上"Key"。
 * ★ Key **只能**来自主进程自己的存储 —— 渲染层传什么都不算数，
 *   这样界面永远不需要持有明文，也不可能被注入一段别人的 Key。
 */
function aiOpts(o) {
  return Object.assign({}, (o && typeof o === 'object') ? o : {}, { key: aiLyrics.getKey() });
}

/** AI 歌词的进度推送（整理一首 500 行的歌要分 7 块、两三分钟，不能让用户干等） */
function pushAiProgress(opts, mode, done, total) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send('ai:progress', {
      key: aiLyrics.cacheKeyFor(opts || {}, mode), done, total,
    });
  } catch (_) { /* 窗口正在关，忽略 */ }
}

/**
 * 来自"外部"的命令：第二个实例带的参数、任务栏右键里的「任务」。
 * 有些能主进程自己办（显示窗口 / 切 mini），有些得界面来办（播放控制 / 打开设置）。
 */
function handleExternalCmd(cmd) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  switch (cmd) {
    case 'show':   showMainWindow(); break;
    case 'mini':   applyMini(!miniState.on, false); break;
    case 'settings': showMainWindow(); sendCmd('settings'); break;
    case 'toggle': case 'prev': case 'next': sendCmd(cmd); break;
    default: break;
  }
}

/* ---------- mini：主进程这一半的"进 / 出" ---------- */
function applyMini(on, expanded) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const st = handleMiniRequest(mainWindow, miniState, { on: !!on, expanded: !!expanded },
    screen.getPrimaryDisplay().workAreaSize);
  pushMiniState(st);
}

/** 把 mini 状态回推给界面，并顺手刷新"跟着 mini 变"的两样系统东西 */
function pushMiniState(st) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('win:mini-state', { on: st.on, expanded: st.expanded }); } catch (_) {}
  }
  // 注：mini 的置顶不在这里做 —— 它跟着窗口状态走，已经收在 win-mini.js 的
  //     applyMiniBounds / restoreFullBounds 里（进 / 出两个方向各一句），
  //     而那两句是**进 / 出 mini 两条入口**都会经过的 handleMiniRequest 调的。
  applyThumbnailClip();   // 缩略图裁哪一块，跟着 mini 变
  refreshTrayMenu();      // 托盘里「窗口模式」那个打勾，跟着 mini 变
}

/* ---------- 任务栏缩略图上的三个按钮（Neo 图4） ---------- */

/** 悬停任务栏图标时，缩略图裁到"封面那一块"（只在 mini 下说得通） */
function applyThumbnailClip() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (typeof mainWindow.setThumbnailClip !== 'function') return;
  try {
    const r = miniState.on ? uiState.coverRect : null;
    // 全 0 = "不裁，用整个窗口的预览"（这是官方文档给的复位写法）
    mainWindow.setThumbnailClip(r || { x: 0, y: 0, width: 0, height: 0 });
  } catch (_) {}
}

/**
 * 重设任务栏缩略图上的三个按钮。
 * ⚠️ 图标必须是 nativeImage（16×16 PNG），**不能用 SVG**。
 * 播放状态一变就要重设一次 —— 因为"播放 / 暂停"是同一个按钮换图标。
 */
function refreshThumbar() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (typeof mainWindow.setThumbarButtons !== 'function') return;   // 只有 Windows 有

  const playing = !!uiState.playing;
  const btns = [
    { tooltip: '上一首', icon: thumbIcon('prev'), click: () => sendCmd('prev') },
    { tooltip: playing ? '暂停' : '播放', icon: thumbIcon(playing ? 'pause' : 'play'), click: () => sendCmd('toggle') },
    { tooltip: '下一首', icon: thumbIcon('next'), click: () => sendCmd('next') },
  ];
  // 图标没读出来时先不设：setThumbarButtons 里只要有一个图标是空的，整组按钮都不显示，
  // 与其"三个按钮凭空消失"，不如保持上一次的样子。
  if (btns.some((b) => !b.icon)) return;

  try {
    const okSet = mainWindow.setThumbarButtons(btns);
    // ★ v2.2.1：这个 API 会**静默失败**。窗口还没显示出来时（Explorer 那边还没建出
    //   任务栏按钮）它会返回 false 并且什么都不做 —— 表现就是"悬停图标，一个按钮都没有"。
    //   所以把返回值记下来，出问题时有据可查。
    if (!okSet) console.error('[thumbar] setThumbarButtons 返回 false（窗口可能还没显示出来）');
    // 悬停时那行提示文字，成本几乎为零
    const tip = uiState.hasTrack && uiState.title ? `Neko Music —— ${uiState.title}` : 'Neko Music';
    mainWindow.setThumbnailToolTip(tip);
  } catch (err) {
    console.error('[thumbar] 设置任务栏按钮失败：', err);
  }
}

/* ---------- 任务栏右键的「任务」（JumpList 的阉割版：不能有子菜单） ---------- */
function refreshUserTasks() {
  if (process.platform !== 'win32') return;
  if (typeof app.setUserTasks !== 'function') return;
  try {
    app.setUserTasks(buildUserTasks(menuState(), {
      exePath: process.execPath,
      // 打包后是 null（exe 就是自己）；开发期要带上工程目录，否则会开出一个空白 Electron
      appPath: app.isPackaged ? null : app.getAppPath(),
      iconPath: (name) => path.join(__dirname, 'assets', `menu-${name}.png`),
    }));
  } catch (err) {
    console.error('[userTasks] 设置任务栏任务失败：', err);
  }
}

/* ---------- 托盘图标（Neo 图5 那个菜单就挂在这上面） ---------- */
function createTray() {
  // ★ 用 .ico 而不是 .png：ico 是"多分辨率容器"，系统按当前 DPI 自己挑一档，
  //   125% / 150% 缩放下比单张 PNG 清晰（见 docs/参考实现研究-biu.md §2.5）
  const trayIconPath = path.join(__dirname, 'assets', 'tray.ico');
  const img = nativeImage.createFromPath(trayIconPath);
  if (img.isEmpty()) console.error('[tray] 图标没加载出来：' + trayIconPath);

  // 创建前先把旧的销毁，避免"二次调用 / 调试时热重启"在托盘里留下两个图标
  if (tray) { tray.destroy(); tray = null; }

  tray = new Tray(img);
  refreshTrayMenu();
  // 单击 / 双击：把主窗口叫出来 —— 这是"缩小到任务栏"之后的总出口
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
}

function destroyTray() {
  if (tray) { tray.destroy(); tray = null; }
}

/**
 * 重建托盘菜单。
 * ★ 原生菜单**不能像网页那样局部刷新** —— 歌名 / 播放状态 / 播放模式 / 窗口模式
 *   这四项里任何一项变了，都得整个重建一遍。所以这个函数会被频繁调用，要便宜。
 */
function refreshTrayMenu() {
  if (!tray) return;
  const state = menuState();
  try {
    tray.setContextMenu(Menu.buildFromTemplate(buildTrayMenu(state, {
      icon: menuIcon,
      show: showMainWindow,
      toggle: () => sendCmd('toggle'),
      prev: () => sendCmd('prev'),
      next: () => sendCmd('next'),
      setMode: (id) => sendCmd('mode:' + id),
      setMini: (on) => { if (miniState.on !== !!on) applyMini(!!on, false); },
      lyricOpen: () => sendCmd('lyric-open'),
      lyricLock: () => sendCmd('lyric-lock'),
      settings: () => { showMainWindow(); sendCmd('settings'); },
      quit: () => app.quit(),
    })));
    tray.setToolTip(state.hasTrack && state.title ? `Neko Music —— ${state.title}` : 'Neko Music');
  } catch (err) {
    console.error('[tray] 重建菜单失败：', err);
  }
}

// ============================================================
//  第 3 部分：本地存档（歌单、收藏、历史）
// ============================================================
//  就是一个 JSON 文件，存在系统的应用数据目录里。
//  关掉软件再打开，数据还在。

function readDataFile() {
  try {
    return archive.read();
  } catch (err) {
    console.error('读取存档失败，将使用空白数据：', err);
    return null;
  }
}

/**
 * 直接从存档文件里读"关窗行为"。
 * 用途：界面还没跑起来的时候（比如启动几毫秒内就有人点了 ✕），
 * 主进程也得知道该弹窗、该退、还是该缩小。界面起来之后会通过 win:ui-state 覆盖它。
 */
function readCloseActionFromStore() {
  try {
    const d = readDataFile();
    return normalizeCloseAction(d && d.settings && d.settings.close && d.settings.close.action);
  } catch (_) {
    return 'ask';
  }
}


// ============================================================
//  第 4 部分：接收界面的请求（IPC 处理）
// ============================================================
//  统一包装：出错时返回 { ok:false, error }，界面就能弹出友好提示，
//  而不是让整个软件崩溃。
function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      const data = await fn(...args);
      return { ok: true, data: data === undefined ? null : data };
    } catch (err) {
      console.error(`[${channel}] 出错：`, err);
      // reason 是给界面看的"失败原因分类"（比如字幕的 no-cookie / none / limit），
      // 没有就省略。界面据此显示不同的提示文案。
      // debug 是 AI 歌词专用的"调试快照"（发出去的提示词 + 模型原话 + 思考过程）——
      // 失败时界面那颗「查看 AI 原始回复」全靠它，所以必须跟着错误一起送出去。
      return {
        ok: false,
        error: err.message || String(err),
        reason: err.reason,
        debug: err.debug || undefined,
      };
    }
  });
}

function registerHandlers() {
  handle('bili:parse', (text) => bili.parseUserInput(text));
  handle('bili:videoInfo', (bvid) => bili.getVideoInfo(bvid));
  handle('bili:search', (keyword, page, opts) => bili.searchVideos(keyword, page || 1, opts));

  // 拿到真实音频地址后，包一层 bili:// 给界面用
  handle('bili:audioUrl', async (bvid, cid) => {
    const info = await bili.getAudioUrl(bvid, cid);
    return {
      url: `bili://get?url=${encodeURIComponent(info.url)}`,
      backup: (info.backup || []).map((b) => `bili://get?url=${encodeURIComponent(b)}`),
      quality: info.quality,
      duration: info.duration,
    };
  });

  handle('bili:favFolders', (mid) => bili.getFavFolders(mid));
  handle('bili:favMedias', (mediaId, pn) => bili.getFavMedias(mediaId, pn || 1));
  // v2.6.0：认出"你是谁"（uid / 昵称）—— 「导入我的收藏夹」的入口靠它。
  // 失败时 reason 会原样传回界面（no-cookie / cookie-expired），界面据此给不同引导。
  handle('bili:myInfo', () => bili.getMyInfo());
  // 点作者名 → 看这个 UP 的全部视频
  handle('bili:upVideos', (mid, pn) => bili.getUpVideos(mid, pn || 1));

  // ---------- 字幕（做滚动歌词用） ----------
  // 界面靠返回的 reason 区分失败原因，从而给出不同提示（没登录 / 没字幕 / 被限流）
  handle('bili:subtitle', async (bvid, cid) => {
    try {
      return await bili.getSubtitle(bvid, cid);
    } catch (err) {
      // 把 reason 原样传回界面，别让它自己猜
      const e = new Error(err.message || '字幕获取失败');
      e.reason = err.reason || 'network';
      throw e;
    }
  });

  // 界面用它来决定"词"按钮提示什么（还是提前提示去填 Cookie）
  handle('bili:hasCookie', () => bili.hasLoginCookie());

  // 用系统默认浏览器打开网页（播放条上的「打开视频」按钮）。
  // ⚠️ 一定要自己校验：网页那边如果被注入恶意内容，
  //   就能借这个接口去打开 file:// 之类的本地路径。只放行 http/https。
  handle('shell:open', async (url) => {
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u)) {
      throw new Error('只能打开 http/https 网址');
    }
    await shell.openExternal(u);
    return true;
  });

  // ---- 开机自启（v2.14.0）----
  // ★ 读的是**系统里的真实状态**，不是我们的存档：用户可能在「任务管理器 → 启动」里
  //   把它禁用了，也可能重装过。存档只记"用户的意图"，系统才是真值。
  handle('app:autoLaunch:get', () => {
    try {
      return autoLaunch.read();
    } catch (err) {
      // 某些精简版 Windows / 被安全软件拦住时会抛 —— 让界面知道"读不到"，别假装成功
      return { openAtLogin: false, packaged: app.isPackaged, error: err.message || String(err) };
    }
  });

  handle('app:autoLaunch:set', (on, silent) => {
    const st = autoLaunch.write(!!on, !!silent);
    // 写完之后**再读一遍**回给界面：注册表写失败（权限 / 组策略）时不会抛异常，
    // 只能靠回读发现"其实没生效"。
    return st;
  });

  // 「打开系统的启动项设置」—— 我们没法可靠地判断"被任务管理器禁用了"（那个状态在
  // StartupApproved 的二进制值里），所以干脆把真话交给系统自己说。
  // ★ 写死这一个 URI，不接任意字符串，避免变成"能开任何东西"的后门。
  handle('app:openStartupSettings', async () => {
    if (process.platform === 'win32') {
      await shell.openExternal('ms-settings:startupapps');
      return true;
    }
    throw new Error('这个入口只在 Windows 下有效');
  });

  // 设置页只获取状态。打开设置时也可重试暂时失败的加密迁移。
  handle('cookie:info', loadCookieInfo);
  handle('cookie:set', saveCookie);

  // ---------- 播放队列记忆（v2.12.4） ----------
  //  具体读写逻辑在 src/queue-store.js（抽出去是为了能脱离 Electron 单测）。
  //  ★ source（"这次是从哪个页面点进来的"）**不存** —— 它指向的内存视图
  //    重启后根本不存在，恢复出来只会让「定位」按钮跳到一个空页面。
  handle('queue:load', () => queueStore.load(QUEUE_FILE));
  handle('queue:save', (data) => queueStore.save(QUEUE_FILE, data));

  // ---------- 听歌统计（v2.13.0） ----------
  //  ★ kind 只有两种：'play'（听够了，次数 +1）/ 'listen'（只是在听，只加秒数）。
  //    界面那边决定什么时候算"听够"，主进程只管记 —— 判定规则要跟着 audio 走，
  //    放主进程拿不到 currentTime。
  handle('stats:load', () => statsData());
  handle('stats:record', (entry, kind) => {
    statsStore.record(statsData(), entry, kind === 'play' ? 'play' : 'listen');
    saveStatsSoon();
    return true;
  });

  // ---------- 关于 / 检查更新（v2.12.4） ----------
  handle('app:version', () => ({ version: app.getVersion(), repo: GH_REPO }));

  //  ★ 连不上 GitHub **不算错误**：国内不翻墙访问 api.github.com 十次有八次失败，
  //    把它当错误弹红字只会让人以为软件坏了。所以这里区分 reason='offline'，
  //    界面据此说"连不上，自己去 Releases 看看"而不是报错。
  //  ★ 只查 releases/latest（一个请求、不带 token、不统计下载）——
  //    不自动下载、不自动安装，避免"检查个更新就偷偷装东西"的观感。
  handle('update:check', async () => {
    const current = app.getVersion();
    let res;
    try {
      res = await fetch(`https://api.github.com/repos/${GH_REPO}/releases/latest`, {
        headers: { 'User-Agent': 'neko-music', Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(6000),
      });
    } catch (err) {
      const e = new Error(err.name === 'TimeoutError' ? '连接超时（6 秒）' : '连不上 GitHub');
      e.reason = 'offline';
      throw e;
    }
    if (!res.ok) {
      const e = new Error(`GitHub 返回 ${res.status}`);
      e.reason = 'offline';
      throw e;
    }
    const j = await res.json();
    const latest = String(j.tag_name || '').replace(/^v/, '');
    if (!/^\d+\.\d+\.\d+/.test(latest)) {
      const e = new Error('返回里没有版本号');
      e.reason = 'offline';
      throw e;
    }
    return {
      current,
      latest,
      hasUpdate: cmpVersion(latest, current) > 0,
      url: j.html_url || `https://github.com/${GH_REPO}/releases`,
    };
  });

  // ---------- B 站扫码登录（v2.12.4） ----------
  //  ★ qrcode_key 只走这两个通道：不写存档、不进日志。它是 3 分钟内能换一次登录的凭证，
  //    比 cookie 本身还敏感（cookie 至少还得配上你的账号）。
  // 扫码成功后在主进程加密保存，界面只接收登录状态。
  handle('bili:qrGenerate', () => qrLogin.qrGenerate());
  ipcMain.on('bili:qrCancel', () => { cookieRevision++; });
  handle('bili:qrPoll', async (key) => {
    const revision = cookieRevision;
    const result = await qrLogin.qrPoll(key);
    if (revision !== cookieRevision) return { state: 'expired' };
    if (result.state !== 'ok') return result;
    saveCookie(result.cookie);
    return { state: 'ok' };
  });

  // ---------- AI 歌词（v2.12.0） ----------
  //  ★ 这一组**都不接受渲染层传来的 Key**：主进程自己从 ai-key.bin 读。
  //    界面只知道"配没配"和一个掩码，明文永远不出主进程（拍板 #11）。
  handle('ai:keyInfo', () => aiLyrics.keyInfo());
  handle('ai:setKey', (text) => aiLyrics.setKey(text));
  handle('ai:clearKey', () => aiLyrics.clearKey());
  handle('ai:models', (o) => aiLyrics.listModels(aiOpts(o)));
  handle('ai:test', (o) => aiLyrics.testConnection(aiOpts(o)));
  handle('ai:testWebSearch', (o) => aiLyrics.testWebSearch(aiOpts(o)));
  //  提示词：主进程只**读**（默认值在这儿，自定义的在存档里）。
  //  为什么没有 ai:setPrompts：存档是整份 JSON 全量写的，两个进程各写一次会互相覆盖，
  //  所以"写提示词"归界面（它本来就是存档的 owner），主进程只负责给默认值和校验。
  handle('ai:getPrompts', () => aiLyrics.getPrompts());
  handle('ai:polish', (o) => {
    const opts = aiOpts(o);
    // 进度只能靠主进程主动推：invoke 是一次性的，中途推不出去（见 §5.1c）
    // ★ key 用 cacheKeyFor（界面传来的 base 优先）—— 本地歌没有 bvid/cid，
    //   拿它们拼会得到 #|gen，进度就画不到对应那首歌上
    opts.onProgress = (done, total) => pushAiProgress(o, 'polish', done, total);
    return aiLyrics.polishCached(opts);
  });
  handle('ai:generate', (o) => {
    const opts = aiOpts(o);
    opts.onProgress = (done, total) => pushAiProgress(o, 'gen', done, total);
    return aiLyrics.generateCached(opts);
  });
  // 只读缓存、**不调 API**（v2.12.0）：总开关关着时，已经整理过的成果照样能用 ——
  // 那是之前花过钱的，没必要因为关了开关就丢掉。返回 null = 这首没缓存。
  handle('ai:cachePeek', (key) => {
    const hit = aiLyrics.cacheGet(String(key || ''));
    return hit ? { lines: hit.lines, at: hit.at, mode: hit.mode } : null;
  });

  handle('ai:cacheStats', () => aiLyrics.cacheStats());
  //  传 key 只清这一首（「重新获取」用）；不传清空全部
  handle('ai:clearCache', (key) => aiLyrics.clearCache(key));

  handle('store:openDir', async () => {
    const message = await shell.openPath(path.dirname(DATA_FILE));
    if (message) throw new Error(message);
  });
  handle('store:load', () => archive.load(saved => {
    const data = migrate(saved || DEFAULT_DATA, { bgDir: BG_DIR });
    refreshLibraryCache(data);   // 刷新成功后才开放保存
    return data;
  }));

  // 存档写成"原子操作"：先写临时文件，写完了再改名顶替。
  // 这样万一写到一半断电/崩溃，原来的好文件还在，不会出现"存档变空"的惨剧。
  // ★ v2.12.5 抽成 saveStore：正常保存（handle）和退出兜底（store:save:now）共用一份。
  const saveStore = (data) => {
    archive.save(data);
    // ★ 存档是 local:// 白名单的来源 —— 存完必须立刻刷新，
    //   否则新导入的歌要等下一次 load 才能播（表现为"刚加进来点了没反应"）。
    refreshLibraryCache(data);
    return true;
  };

  handle('store:save', (data) => {
    saveStore(data);
    return true;
  });

  /* 退出兜底（v2.12.5）：渲染层 beforeunload 时用**单向消息**把没落盘的改动推过来。
     ★ 为什么不用 invoke：退出场景下 invoke 的"往返响应"不可靠 —— 渲染进程可能
     等不到回复就没了。send 只要消息进了主进程事件队列就**一定会被处理**：
     关窗瞬间消息已入队，主进程还活着（window-all-closed → app.quit 还要走几步）。
     队列保存有 800ms 防抖、主存档 300ms —— 不加这个兜底，"改完立刻关窗"会丢。 */
  ipcMain.on('store:save:now', (_e, data) => {
    try { saveStore(data); } catch (err) { console.error('[store:save:now]', err.message); }
  });
  ipcMain.on('queue:save:now', (_e, data) => {
    try { queueStore.save(QUEUE_FILE, data); } catch (err) { console.error('[queue:save:now]', err.message); }
  });
  // 缓存也兜一下：丢了可重建，但关窗瞬间把它写上，重启后合集徽章立即齐全（不用重新拉）
  ipcMain.on('cache-collect:save:now', (_e, data) => {
    try { cacheCollect.save(CACHE_COLLECT_FILE, data); } catch (err) { console.error('[cache-collect:save:now]', err.message); }
  });
  // v2.13.0：关窗时把"正在听的这一首"最后那点秒数补上，并立刻写盘。
  // 走 send 不走 invoke 的理由同上；丢掉的话最多损失一首歌的零头，不值得为它冒险。
  ipcMain.on('stats:record:now', (_e, entry, kind) => {
    try {
      statsStore.record(statsData(), entry, kind === 'play' ? 'play' : 'listen');
      saveStatsNow();
    } catch (err) { console.error('[stats:record:now]', err.message); }
  });

  // ---------- 合集缓存（v2.13.0） ----------
  //  collectParts / collectCovers 从主存档拆出来单独存（cache-collect.json）——
  //  它们是**可重建的缓存**（删了下次播放合集再拉），却曾占着主存档 4.2MB，
  //  让每次 persist（改个音量也触发）都全量重写 7.5MB。
  //  ★ 渲染层负责剥离：persist 的 payload 和退出兜底都不再带这两项；
  //    老存档第一次启动时渲染层会把它们搬进来（迁移），主存档下次保存自然瘦身。
  const CACHE_COLLECT_FILE = path.join(app.getPath('userData'), 'cache-collect.json');
  handle('cache-collect:load', () => cacheCollect.load(CACHE_COLLECT_FILE));
  handle('cache-collect:save', (data) => cacheCollect.save(CACHE_COLLECT_FILE, data));

  // 界面右上角自绘的三个窗口按钮：最小化 / 最大化(切换) / 关闭
  ipcMain.on('win-min', () => { if (mainWindow) mainWindow.minimize(); });
  ipcMain.on('win-max', () => {
    if (!mainWindow) return;
    // 已经是最大化就还原，否则最大化（一个按钮兼顾两种状态）
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  // ★★ v2.2.1 修的 bug：这里**必须走 mainWindow.close()**，让 close 事件去做决策
  //    （询问 / 缩小到托盘 / 彻底退出）。
  //    早先这一行直接调 requestMainWindowClose()，等于**绕过了整套决策** ——
  //    表现就是"第一次点 ✕，弹窗压根不出现，软件直接退干净了"。
  //    close() 会触发 mainWindow.on('close')：那里 preventDefault 之后再按
  //    settings.close.action 分流；真要退时它才会回头调 requestMainWindowClose() 走存盘握手。
  ipcMain.on('win-close', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  });
  ipcMain.on('win:close-handlers-ready', event => {
    if (event.sender === mainWindow?.webContents) closeHandlersReady = true;
  });
  ipcMain.on('win:close-ready', (event, ok) => {
    if (event.sender === mainWindow?.webContents) finishMainWindowClose(!!ok);
  });
  ipcMain.on('win:fullscreen', (flag) => { if (mainWindow) mainWindow.setFullScreen(!!flag); });

  // ---- mini 模式（v2.1.0）----
  // 界面那边已经先把 body.mini 类加好了（布局由 CSS 换），这里只负责窗口本身：
  //   进：记下"完整模式的样子" → 缩成 420×132（展开态 420×520）
  //   出：放开尺寸限制 → 还原成记下来的样子
  // 完事回推一条 win:mini-state，让界面把图标、☰ 的行为跟着切过来。
  // ★ 真正的逻辑在 win-mini.js 的 handleMiniRequest 里（抽出去是为了能离线实测）。
  ipcMain.on('win:mini', (_event, opts) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const o = (opts && typeof opts === 'object') ? opts : {};
    const st = handleMiniRequest(mainWindow, miniState, o, screen.getPrimaryDisplay().workAreaSize);
    // 回推状态 + 顺手刷新两样跟着 mini 变的东西（缩略图裁哪一块、托盘里的窗口模式打勾）
    pushMiniState(st);
  });

  // ---- 界面状态回传（v2.2.0）----
  // 歌名 / 播放状态 / 播放模式 / 桌面歌词 / 关窗行为 —— 界面推过来，主进程拿它画托盘菜单。
  // ★ 界面那边做了"状态没变就不发"的过滤（播放中这个会被频繁调到），这里再做一次兜底：
  //   真没变就什么都不做，免得把原生菜单反复重建。
  ipcMain.on('win:ui-state', (_event, st) => {
    const next = normalizeUiState(st);
    const prev = uiState;
    const changed = ['playing', 'hasTrack', 'title', 'playMode', 'lyricOn', 'lyricLocked', 'closeAction']
      .some((k) => next[k] !== prev[k]);
    const rectChanged = JSON.stringify(next.coverRect) !== JSON.stringify(prev.coverRect);
    if (!changed && !rectChanged) return;
    uiState = next;
    if (changed) {
      if (next.playing !== prev.playing || next.title !== prev.title || next.hasTrack !== prev.hasTrack) refreshThumbar();
      refreshTrayMenu();
    }
    if (rectChanged) applyThumbnailClip();
  });

  // ---- 关闭弹窗的结果（v2.2.0）----
  // 界面弹完窗之后回这里：action 只有 'quit' / 'tray' 两种；remember = 勾了「设为默认值」。
  ipcMain.on('win:close-choice', (_event, payload) => {
    const p = (payload && typeof payload === 'object') ? payload : {};
    // 界面只可能选这两个；万一传来别的东西，一律按"缩小到任务栏"处理（这个不会丢数据）
    const action = normalizeCloseAction(p.action) === 'quit' ? 'quit' : 'tray';
    if (p.remember) uiState = Object.assign({}, uiState, { closeAction: action });
    if (action === 'quit') requestMainWindowClose();   // 真退出：走存盘握手
    else hideMainWindow();                             // 缩小到任务栏：只藏起来
  });

  // ---- 自定义背景 ----
  // 弹系统文件选择框 → 把选中的图复制到 backgrounds/ → 返回文件名
  // ---- 自定义背景 ----
  // 弹系统文件选择框 → 把选中的图片/视频复制到 backgrounds/ → 返回文件名
  // kind: 'image'（默认，选图）| 'video'（选视频当背景）
  handle('bg:pick', async (kind) => {
    const isVideo = kind === 'video';
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const res = await dialog.showOpenDialog(win, {
      title: isVideo ? '选一段视频当背景' : '选一张图片当背景',
      properties: ['openFile'],
      filters: isVideo
        ? [{ name: '视频', extensions: ['mp4', 'webm', 'mov'] }]
        : [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }],
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) return null;

    const src = res.filePaths[0];
    const ext = path.extname(src).toLowerCase();
    if (!BG_MIME[ext]) {
      return { error: isVideo ? '这个视频格式不支持，换 mp4 / webm 吧' : '这个格式不支持，换 png / jpg / webp 吧' };
    }

    const sizeMB = fs.statSync(src).size / 1024 / 1024;
    if (isVideo && sizeMB > BG_VIDEO_MAX_MB) {
      return { error: `视频太大了（${sizeMB.toFixed(0)}MB），换一个小于 ${BG_VIDEO_MAX_MB}MB 的` };
    }

    fs.mkdirSync(BG_DIR, { recursive: true });
    clearBgDir(BG_DIR);   // 一次只留一份（图片和视频共用这个目录，避免堆积）

    const name = 'bg-' + Date.now().toString(36) + ext;
    fs.copyFileSync(src, path.join(BG_DIR, name));
    return { file: name, kind: isVideo ? 'video' : 'image', sizeMB: Number(sizeMB.toFixed(1)) };
  });

  handle('bg:clear', () => { clearBgDir(BG_DIR); return true; });

  // ---- 下载（v2.8.0）----
  // 任务状态归主进程（downloads.json），界面只负责"下指令"和"看结果"。
  handle('download:add', (tracks) => {
    const r = downloader.add(tracks);
    if (!r.needDir) saveDownloadsSoon();
    return r;   // needDir=true 时界面会弹"选下载位置"，选完再调一次
  });

  handle('download:list', () => ({
    tasks: downloader.list(),
    stats: downloader.stats(),
    dir: downloadSettings.dir || null,
  }));

  handle('download:pause',  (id) => downloader.pause(id));
  handle('download:resume', (id) => downloader.resume(id));
  handle('download:retry',  (id) => downloader.retry(id));
  handle('download:cancel', async (id) => Boolean(await downloader.cancel(id)));
  handle('download:remove', async (ids, deleteFile) => {
    const removed = [], failed = [];
    for (const id of (Array.isArray(ids) ? ids : [ids])) {
      try {
        const result = await downloader.remove(id, !!deleteFile);
        if (result) removed.push(result);
      } catch (error) { failed.push({id, error:error.message}); }
    }
    return {removed, failed};
  });
  handle('download:clearFinished', () => {
    const r = downloader.clearFinished();
    saveDownloadsSoon();
    return r;
  });

  // 选下载目录。properties 里带 createDirectory，让用户在对话框里就能顺手新建文件夹。
  handle('download:pickDir', async () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const res = await dialog.showOpenDialog(win, {
      title: '选一个文件夹，下载的歌存这里',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: downloadSettings.dir || app.getPath('music'),
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) return null;
    return { dir: res.filePaths[0] };
  });

  // 界面选完目录后告诉主进程，好让"立刻"就能下。
  // （真正的持久化还是界面写进 settings.download.dir，主进程不碰存档。）
  handle('download:setDir', (dir) => {
    const d = String(dir || '').trim();
    if (!d) throw new Error('目录不能为空');
    let ok = false;
    try { ok = fs.existsSync(d) && fs.statSync(d).isDirectory(); } catch (_) { ok = false; }
    if (!ok) throw new Error('这个文件夹不存在或打不开');
    downloadSettings.dir = d;
    return true;
  });

  // 打开下载目录。★ 不接受界面传路径，固定用设置里那一个 ——
  //   否则就等于给了网页一个"打开任意目录"的后门。
  handle('download:openDir', async () => {
    const dir = downloadSettings.dir;
    if (!dir) throw new Error('还没设置下载目录');
    if (!fs.existsSync(dir)) throw new Error('下载目录不存在了，请在设置里重新选择');
    const err = await shell.openPath(dir);
    if (err) throw new Error(err);
    return true;
  });

  // 定位必须使用已绑定的任务或确切登记在曲库中的路径。
  handle('download:reveal', (ref) => {
    let full;
    if (ref && ref.id) {
      const task = downloader.list().find(t => t.id === ref.id);
      full = boundDownloadPath(task);
    } else if (ref && ref.path && localWhitelist.has(path.resolve(ref.path))) {
      full = path.resolve(ref.path);
    }
    if (!full) throw new Error('原文件位置未知，请从本地歌曲中查找');
    if (!fs.existsSync(full)) throw new Error('文件不在了');
    shell.showItemInFolder(full);
    return true;
  });

  // ---- 本地歌曲：挑文件 / 挑文件夹 / 问文件在不在（v2.8.0）----
  // ★ 这里只做"文件系统那一半"：选、扫描、读大小。**绝不碰存档** ——
  //   本地歌曲库是界面在管的（界面才是 neko-data.json 的 owner），
  //   主进程要是也去写，两边会互相覆盖，用户会看到歌莫名其妙少一批。
  handle('local:pickFiles', async () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const res = await dialog.showOpenDialog(win, {
      title: '选歌导入（可以按住 Ctrl 多选）',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '音频文件', extensions: [...AUDIO_EXT].map((e) => e.slice(1)) }],
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) return null;
    return { paths: res.filePaths, truncated: false };
  });

  handle('local:pickFolder', async () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const res = await dialog.showOpenDialog(win, {
      title: '选一个文件夹，把里面的歌都导入',
      properties: ['openDirectory'],
    });
    if (res.canceled || !res.filePaths || !res.filePaths.length) return null;
    const root = res.filePaths[0];
    // ★ v2.8.0 修订：把根目录一起带回去 —— 界面要按"用户选的是哪个文件夹"给歌曲分组，
    //   不能自己从每首歌的路径去反推（反推在多级子目录下会分错，而且根目录名也可能重复）。
    //   界面那边只认这一个来源，所以这里是 folderRoot 的**唯一出处**。
    return Object.assign({ root }, scanAudioFolder(root));
  });

  // 批量问"这些文件还在不在、多大" —— 界面拿它标失效、算总占用
  handle('local:stat', (paths) => {
    const arr = Array.isArray(paths) ? paths : [paths];
    return require('./file-state').inspectFiles(arr);
  });

  // ---- 桌面歌词（第二个窗口） ----
  // 主窗口负责"给内容"，这里负责"转发和操作窗口本身"。
  ipcMain.on('lyric:open',   (_e, opts) => createLyricWindow(opts));
  ipcMain.on('lyric:close',  () => closeLyricWindow());
  ipcMain.on('lyric:push',   (_e, data) => { lastLyricData = data; pushToLyric('lyric:data', data); });
  ipcMain.on('lyric:style',  (_e, style) => { lastLyricStyle = style; pushToLyric('lyric:style', style); });
  ipcMain.on('lyric:resize', (_e, h) => {
    if (!lyricWindow || lyricWindow.isDestroyed()) return;
    const hh = Math.max(LYRIC_MIN_H, Math.round(Number(h) || LYRIC_MIN_H));
    const [w] = lyricWindow.getSize();
    lyricWindow.setSize(w, hh, false);
  });
  // 拖动：进入时把"光标相对窗口左上角的偏移"算出来，之后主进程自己跟着光标挪窗口。
  // 中间不再逐帧收消息 —— 那正是之前拖动一卡一卡的原因。
  ipcMain.on('lyric:drag-start', () => startLyricDrag());
  ipcMain.on('lyric:drag-end',   () => { stopLyricDrag(); scheduleLyricPosNotify(); });
  ipcMain.on('lyric:through', (_e, on) => {
    if (!lyricWindow || lyricWindow.isDestroyed()) return;
    // forward:true —— 开启时把鼠标事件转给下面的软件，等于"点穿过去"
    lyricWindow.setIgnoreMouseEvents(!!on, { forward: true });
  });
  // 悬浮窗上那排按钮（上一首 / 播放 / 下一首 / 字号 / 锁定 / 关闭）→ 转给主窗口执行
  ipcMain.on('lyric:cmd', (_e, cmd, arg) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.webContents.send('lyric:cmd', cmd, arg); } catch (_) { /* 忽略 */ }
    }
  });
}

// ============================================================
//  第 4.5 部分：桌面歌词（第二个窗口）
// ============================================================
//  这是一个独立的无边框小窗，浮在所有软件最上面，专门显示当前歌词。
//  它自己不播歌、也不联网 —— 所有内容都由主窗口推过来（见下面的 lyric:push）。
//
//  四个必须知道的点：
//    ① transparent:true + frame:false 才能做出"只有字、没有框"的效果；
//       同时 backgroundColor 必须是 #00000000，否则会是一整块黑。
//       底板和边框画不画，由页面里的 .bare 类决定（默认不画，只有字）。
//    ② alwaysOnTop 用 'screen-saver' 这一级 —— 比普通置顶更高，
//       别的软件全屏播放时也压得住（普通置顶会被全屏程序盖掉）。
//    ③ 窗口高度不固定：字号 / 行数 / 工具条大小变了之后由 lyric.js 量完回报（lyric:resize）。
//    ④ 鼠标穿透（clickThrough）开启后，点击会穿到下面的软件，
//       此时悬浮窗自己收不到点击 —— 所以关闭穿透的入口只能放在主窗口。
//    ⑤ 拖动由主进程跟着光标做（startLyricDrag）：整段拖动只通信两次，
//       逐帧走 IPC 会让拖动一卡一卡。
// ============================================================

let lyricWindow = null;

const LYRIC_W = 640;    // 悬浮窗宽度（高度按内容算）
const LYRIC_MIN_H = 56; // 高度下限，防止字号调到最小时窗口被压成一条线

/** 存档里的坐标还在不在某个显示器的可视范围内（换过显示器 / 改过分辨率就会失效） */
function lyricPosUsable(x, y, w, h) {
  if (typeof x !== 'number' || typeof y !== 'number' || !isFinite(x) || !isFinite(y)) return false;
  return screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    // 至少要露出右上角一小块，别整个飘到屏幕外面去
    return x >= a.x - w + 60 && x <= a.x + a.width - 60 &&
           y >= a.y - h + 24 && y <= a.y + a.height - 24;
  });
}

/** 默认位置：主显示器工作区底部居中、任务栏上方一点 */
function lyricDefaultBounds() {
  const a = screen.getPrimaryDisplay().workArea;
  const w = Math.min(LYRIC_W, Math.round(a.width * 0.6));
  const h = 104;
  return { x: a.x + Math.round((a.width - w) / 2), y: a.y + a.height - h - 56, w, h };
}

/** 往悬浮窗发消息（窗口可能已经关了，所以每次都要判一下） */
function pushToLyric(channel, payload) {
  if (!lyricWindow || lyricWindow.isDestroyed()) return;
  try { lyricWindow.webContents.send(channel, payload); } catch (_) { /* 窗口正在关闭，忽略 */ }
}

/* ---- 拖动：由主进程跟着光标走 ----
   为什么不让悬浮窗自己逐帧算：那样鼠标每动一下都要走一趟
   "渲染进程算 → IPC → 主进程挪窗口"，鼠标快的时候一秒钟几十上百趟，就成了"一卡一卡"。
   改成：开始拖的时候算一次"光标相对窗口左上角的偏移"，之后每 16 毫秒读一次真实光标位置，
   直接 setBounds —— 整段拖动只有开始 / 结束两次通信，中间一帧都不过 IPC。 */
let lyricDragOffset = null;   // 光标相对窗口左上角的偏移
let lyricDragSize = null;     // 开始拖那一刻的窗口尺寸（整段拖动里不会变，先记住省得每帧再问系统）
let lyricDragLast = null;     // 上一次设过去的位置（没变就不再去动窗口）
let lyricDragTimer = null;    // 跟随用的定时器
let lyricDragDeadline = 0;    // 安全绳

function startLyricDrag() {
  if (!lyricWindow || lyricWindow.isDestroyed()) return;
  const p = screen.getCursorScreenPoint();
  const b = lyricWindow.getBounds();
  lyricDragOffset = { x: p.x - b.x, y: p.y - b.y };
  lyricDragSize = { w: b.width, h: b.height };
  lyricDragLast = { x: b.x, y: b.y };
  lyricDragDeadline = Date.now() + 15000;   // 万一"拖完"那句没收到，15 秒后自动松手
  if (lyricDragTimer) return;
  lyricDragTimer = setInterval(() => {
    if (!lyricWindow || lyricWindow.isDestroyed()) { stopLyricDrag(); return; }
    if (!lyricDragOffset || Date.now() > lyricDragDeadline) {
      stopLyricDrag();
      scheduleLyricPosNotify();
      return;
    }
    const cur = screen.getCursorScreenPoint();
    const x = Math.round(cur.x - lyricDragOffset.x);
    const y = Math.round(cur.y - lyricDragOffset.y);
    if (x === lyricDragLast.x && y === lyricDragLast.y) return;   // 没动就别白干活
    lyricDragLast = { x, y };
    lyricWindow.setBounds({ x, y, width: lyricDragSize.w, height: lyricDragSize.h }, false);
  }, 16);
}

function stopLyricDrag() {
  if (lyricDragTimer) { clearInterval(lyricDragTimer); lyricDragTimer = null; }
  lyricDragOffset = null;
  lyricDragSize = null;
  lyricDragLast = null;
}

/* 窗口位置变了 → 隔 140 毫秒再把最终坐标告诉主窗口去存档。
   为什么不等每次挪动都发：拖动时窗口每 16 毫秒动一下，
   每次都发消息 + 每次都写盘，光这一项就能把拖动拖慢。 */
let lyricPosTimer = null;
function scheduleLyricPosNotify() {
  clearTimeout(lyricPosTimer);
  lyricPosTimer = setTimeout(() => {
    lyricPosTimer = null;
    if (!lyricWindow || lyricWindow.isDestroyed()) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const [x, y] = lyricWindow.getPosition();
    try { mainWindow.webContents.send('lyric:moved', { x, y }); } catch (_) { /* 忽略 */ }
  }, 140);
}

/* 最后一次推过去的样式和歌词。
   为什么要存：窗口刚创建时页面还没跑完脚本，这时候发过去的消息会被丢掉 ——
   等页面自己加载好了（did-finish-load）再补发一次，就不会出现"开着却是默认字号"。 */
let lastLyricStyle = null;
let lastLyricData = null;

function createLyricWindow(opts) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  if (lyricWindow && !lyricWindow.isDestroyed()) {
    pushToLyric('lyric:style', o);   // 已经开着了，只更新样式
    return;
  }

  const fb = lyricDefaultBounds();
  const useSaved = lyricPosUsable(o.x, o.y, fb.w, 104);

  lyricWindow = new BrowserWindow({
    x: useSaved ? Math.round(o.x) : fb.x,
    y: useSaved ? Math.round(o.y) : fb.y,
    width: fb.w,
    height: fb.h,
    frame: false,            // 无边框
    transparent: true,       // 背景透明，才只有字没有框
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,       // 不在任务栏里再占一个图标
    resizable: false,
    hasShadow: false,
    title: '桌面歌词',
    webPreferences: {
      preload: path.join(__dirname, 'preload-lyric.js'),  // 它有自己的传话筒
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  // 用更高一级的置顶：普通 alwaysOnTop 会被全屏程序盖住
  lyricWindow.setAlwaysOnTop(true, 'screen-saver');
  lyricWindow.loadFile(path.join(__dirname, 'ui', 'lyric.html'));

  // 位置变了（拖动中会连续触发）→ 防抖后再告诉主窗口存档
  lyricWindow.on('moved', () => scheduleLyricPosNotify());

  lyricWindow.on('closed', () => { stopLyricDrag(); lyricWindow = null; });
  // 拖到一半窗口被抢走焦点（比如误按 Alt+Tab）就松手，不然它会一直黏着光标
  lyricWindow.on('blur', () => stopLyricDrag());

  // 页面画好了再亮相，避免闪一下白块
  lyricWindow.once('ready-to-show', () => {
    if (!lyricWindow || lyricWindow.isDestroyed()) return;
    pushToLyric('lyric:style', o);
    if (o.clickThrough) lyricWindow.setIgnoreMouseEvents(true, { forward: true });
    lyricWindow.show();
  });

  // 页面脚本跑完了：把之前可能丢掉的消息补发一遍
  lyricWindow.webContents.once('did-finish-load', () => {
    if (!lyricWindow || lyricWindow.isDestroyed()) return;
    pushToLyric('lyric:style', lastLyricStyle || o);
    if (lastLyricData) pushToLyric('lyric:data', lastLyricData);
  });
}

function closeLyricWindow() {
  if (lyricWindow && !lyricWindow.isDestroyed()) lyricWindow.close();
}

// ============================================================
//  第 5 部分：启动
// ============================================================
app.whenReady().then(() => {
  // 告诉 Electron 这个应用本身是"深色"的。
  // 这样滚动条、右键菜单、系统弹窗这些"系统画的东西"也会跟着变深色，
  // 不会突然冒出一块刺眼的白色。我们没有浅色主题，所以写死 dark 就行。
  nativeTheme.themeSource = 'dark';

  // ★ v2.14.0：这次是不是"开机自启"带上来的。带了 --silent 就安静地只留托盘
  //   （详见 createWindow 的 ready-to-show —— 那里决定弹不弹窗）。
  bootSilent = parseStartupArgv(process.argv).silent;

  // safeStorage 在 ready 后使用。失败时保留原件，设置页提供重试。
  loadCookieInfo();

  // 先把本地歌曲库的白名单和下载设置装好 —— local:// 协议从**第一次请求**起就要能判断，
  // 不能等界面来调 store:load（那时候可能已经有人在播本地歌了，会被误判成 403）。
  try {
    refreshLibraryCache(migrate(readDataFile() || DEFAULT_DATA, { bgDir: BG_DIR }));
  } catch (err) {
    console.error('[启动] 预读本地歌曲库失败，按空库处理：', err.message);
    refreshLibraryCache(null);
  }
  // 接管上次没下完的任务：downloading / queued 一律先落成"已暂停"，
  // 等用户点继续 —— 不能一开机就自动放出一堆请求（B 站会限流）。
  try { downloader.adopt(readDownloadsFile()); } catch (_) {}

  registerBiliProtocol();
  registerBgProtocol(BG_DIR);
  registerLocalProtocol({ getWhitelist: () => playbackFiles, coversDir: COVERS_DIR });
  registerHandlers();
  createWindow();

  // ---- v2.2.0：托盘 / 任务栏缩略图按钮 / 任务栏右键任务 ----
  // 都必须在窗口建好之后 —— 它们要挂在 mainWindow 上（托盘除外，但菜单里要显示歌名）
  createTray();

  // ★ v2.14.0：静默启动的兜底。
  //   带了 --silent 却**没有托盘**，用户就"进程在跑、哪儿都点不到、只能开任务管理器"。
  //   宁可弹一个窗，也不能让人找不到软件。
  if (bootSilent && !tray) {
    console.error('[启动] 托盘没建起来，取消静默启动，直接显示窗口');
    bootSilent = false;
    showMainWindow();
  }

  // 静默启动时窗口还没显示，现在设缩略图按钮必然返回 false 并刷一条红字 ——
  // 留到真正 show 的那一刻补（见 createWindow 里的 on('show')）。
  if (!bootSilent) refreshThumbar();
  refreshUserTasks();

  // Windows 上点 Dock/任务栏图标重新打开窗口
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// 退出前把托盘图标销毁，否则它会**残留在托盘里**，直到鼠标划过去才消失
// （这条是从参考项目 biu 学来的，见 docs/参考实现研究-biu.md §2.5）
app.on('will-quit', () => {
  // 退出前把下载收干净：进行中的一律落成"已暂停"（保留 .part，下次能接着下），
  // 并把任务状态强制写一次盘 —— 平时是攒 1.5 秒写的，退出时不补这一下就会丢最近的进度。
  try {
    downloader.stopAll();
    saveDownloadsNow();
  } catch (err) {
    console.error('[退出] 收尾下载任务失败：', err.message);
  }
  // v2.13.0：统计也是攒 2 秒写的，退出时补一下（beforeunload 那条一般已经写过了，
  // 这里防的是"托盘退出 / 强制退出"这种没走渲染层 beforeunload 的路径）
  try { saveStatsNow(); } catch (err) {
    console.error('[退出] 保存听歌统计失败：', err.message);
  }
  destroyTray();
});

// 除了 macOS，其他系统关闭所有窗口就退出程序。
// ★ 注意：选「缩小到任务栏」时窗口是 hide() 而不是 close()，
//   所以这里**不会**被触发、app.quit() 也不会被调用 —— 后台播放正是靠这一点。
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
