# 奶龙大笑 · 实现细节

这份文档讲它是怎么接进宿主的、判定和播放各自落在哪、改哪里会动到什么。日常使用看 `README.md` 就够。

## 一、插件形态

- 包名 `dsh-nailong-laugh`，`type: module`，宿主入口 `index.js`，页面入口 `client.js`。
- 宿主侧用到的服务：`tools`（注册 `nailong_judge`）、`webServer`（九条路由），以及 `session/event`、`agent/assistant-stream` 两个事件。
- 页面侧用到的插槽：`settings.section`（设置页一栏）；样式全部走 `--dsw-alias-*` token，跟随主题明暗。
- bundle 注册在 `cordis.patch.yml`，profile 的 `package.json` 用 `link:` 指到本目录，`dsh.profile.bundles` 里加包名。

## 二、判定：三张词表 + 两个条件

词表在 `index.js` 顶部：

- `PRAISE`：明确夸奖，至少两个字（`很好`/`太棒`/`厉害`/`满意`/`做得好`/`靠谱`/`完美`/`这就是我想要的`…）。
- `HAPPY`：普通开心（`开心`/`高兴`/`嘿嘿`/`哈哈`/`美滋滋`/`雀跃`/`nice`…）。
- `VERY_HAPPY`：强烈开心（`非常开心`/`太开心`/`开心死`/`心花怒放`/`尾巴摇`/`十分十分开心`…）。

几个刻意的取舍：

- **不收单字**：「可以」「棒」「牛」「赞」这类泛词跳过。用户明确说过，单说「可以」不能当作「被夸且高兴」，会误触发。
- **否定式排除**：命中位置往前看一个字符，是 `不`/`非`/`没`/`无` 就不算（「不太厉害」不响）。
- **表扬只从用户原话取**：`lastUser` 存用户这一轮的消息，截最后 600 字，判定时只看前 160 字。
- **开心从肥鱼回复取**：流式 chunk 拼出的前 400 字里找；`very` 成立的条件是命中强开心词，或同时命中两个不同的普通开心词。

`mode` 有两档：`praise+happy`（默认，两个条件都要）和 `praise`（只要表扬，给想看得勤的人）。

## 三、三条触发线

### 1. 关键词线（默认开）

`agent/assistant-stream` 按 `attemptId` 建 attempt，收 `chunk.type === 'text-delta'` 不断拼 `head`，每次追加 12 字以上重判一次（`judgeStream`）。判定成立 → `maybeFire`。

另外挂 `assistant/message` 做兜底：有些回复不走流式，或流式在插件加载前就开始了。

### 2. 自己判（模型调工具）

```
nailong_judge({ praised: boolean, veryHappy: boolean, reason?: string })
```

两个都为 true 才放。放成功后把 `runtime.selfAt` 记成当前时间——关键词线看到 90 秒内有自判，就让位，避免一轮放两遍。设置里关掉 `selfJudge` 时，工具返回 `{ ok: false, refused: 'self-judge-off' }`。

### 3. 手动

`POST /nailong-laugh/test` 直接让 `seq += 1`，**不走开关、冷却和小时额度检查**——这是「预览素材」的语义，页面上的「放一次看看」就用它。

## 四、节流

`maybeFire` 依次检查：

1. 开关 `enabled`；
2. 同一 `sessionId:turn` 只放一次（`firedTurns`，Set 上限 400）；
3. 冷却：距上次触发不足 `cooldownSec` 秒就返回；
4. 小时额度：滚动一小时窗口内 `hourCount < maxPerHour`（跨小时自动清零）。

子代理会话（`session.header.origin === 'subagent'`）在 `session/event` 里就进 `ignored`，后面所有线都不看它们。

## 五、状态与轮询

`runtime` 是纯内存态：

```js
{ seq, at, reason, sessionId, source, hourStart, hourCount, track, selfAt, client }
```

`stateOf()` 把设置 + runtime + 曲目清单拼成页面要的快照。页面每 1.5 秒 `GET /state`，用 `at > lastAt` 判断有没有新触发（不用 `seq`：插件重挂后 `seq` 归零，`at` 是毫秒时间戳不会倒退）。页面刷新后首轮 `lastAt` 为 null，如果 `Date.now() - at < 10000` 也补放一次，避免「刚触发就刷新页面」把这次吞掉。

`client` 字段是页面自报的 `{ v, stage, detail, at }`，只用于排障：能看到视频走到 `boot / prime / start / playing / blocked / ended` 哪一步。

## 六、媒体

- 内置：`assets/nailong-laugh.mp4`，通过 `new URL('./assets/...', import.meta.url)` 解析，安装方式（link / 拷贝）都不影响。
- 自己的：`~/.dsh/nailong-laugh-media/`，清单在设置的 `custom` 数组里。
- `mergeTracks()` 把内置 + 自定义合成一张表，`pickTrack()` 按 `trackMode` 选：`pick` 用 `track`，`random` 只在 `enabled` 的条目里抽。触发那一刻定死 `runtime.track`，播放中途不会换片。
- `/media` 支持 `Range: bytes=a-b`：解析失败或越界夹到文件大小，回 `206 + Content-Range`；`contentType` 由扩展名决定（`video/mp4`/`video/webm`/`video/ogg`/`video/quicktime`/`video/x-m4v`）。

## 七、上传与清洗

- 请求体就是文件原始字节，文件名走 `x-nl-name`（`encodeURIComponent`），不依赖 multipart。
- 上限：单个 300 MB（`MAX_UPLOAD`）、最多 30 支（`MAX_CUSTOM`）。
- 扩展名白名单：`mp4 / webm / mov / m4v / ogv`；其它一律 415，文案「只收视频…」。
- 落盘文件名 `c-<时间戳>-<序号>.<ext>`，原始标题只存进清单，不参与路径。
- 停用的条目不进随机池，但「挑选」模式仍可以指定它（方便预览）。
- 删除会连文件一起删；内置条目不能删，只能停用。

## 八、页面播放层

`playMv(videoTrack, { volume, rate, secs, keepPitch })`：

1. `ensureMv()` 建 `.nl-mv` 固定层（`z-index:-1`）+ `<video data-nl-video>` + 半透明 scrim。
2. `paintBase()` 从 `#root` 往上，把背景不透明、且尺寸接近整窗的元素背景临时置透明，原值记在 `mvPaint`；同时给 `<html>` 挂 `data-nl-mv`，让 `body` 透明。
3. 设 `volume`、`playbackRate`、`preservesPitch`（`keep` 档三个前缀都写），`play()`。
4. `onended` → `stopMv()`；`playSeconds > 0` 时用定时器提前停。
5. `stopMv()` 还原 base 背景、逐项还原 `mvPaint`、隐藏层、`currentTime = 0`。

视频用 `object-fit: contain`：480×552 的竖屏在宽窗口里居中显示，两侧留黑，不裁切、不做模糊放大。

自动播放策略：页面在任意 `pointerdown`/`keydown`（只监听一次）时调 `prime()`——静音 `play()` 一下再 `pause()` 归零，把这次交互「存」给后续的带声播放。

## 九、已知边界

- 背景透明化依赖宿主 DOM 结构（`#root` 及其祖先）；主题若用不透明画布承载，视觉上会只剩黑底 + 视频。
- 关键词线是词表近似，不是语义理解；好在有「自己判」和手动试听兜底。
- 只支持 Web 客户端有画面；CLI 下插件仍在，但没有可视层。
- 后台窗口的定时器会被浏览器节流：插件除了 1.5 秒轮询，还在 `visibilitychange` / `focus` 时立即补一次，把后台期间欠下的触发马上消化；否则一次触发可能晚 40 多秒才播放。
- 这一版只收视频，不支持纯音频曲目（关羽之歌那边的能力没有搬过来）。

## 十、自测

`test/smoke.mjs` 用桩 `ctx` 把 `index.js` 真跑起来：假 webServer 收集九条路由、假 stream 造助手输出、假 req/res 走上传与 Range。跑之前会临时清空 `~/.dsh/nailong-laugh.json`，结束后还原。48 项断言，任何一项失败进程退出码为 1。
