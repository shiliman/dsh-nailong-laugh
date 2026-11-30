/**
 * nailong-laugh — 肥鱼收到表扬、并且十分十分开心的时候，自动放《奶龙大笑》。
 *
 * 三条线各管一段：
 *   检测面（Host）：1) 主人的原话（session/event user/message）里要有表扬信号；
 *                    2) agent/assistant-stream 的 text-delta 里要有强烈开心信号（强词，或两个开心词）。
 *                    两条同时成立才响——一开始开心就响，不等整轮跑完。
 *   播放面（Client）：<video> 铺满整窗背景 + 原声一起放；媒体由 Host 路由 /nailong-laugh/media 送出（带 Range）。
 *   状态面：client 每 1.5s 问一次 /nailong-laugh/state，at 变了就放一次（用时间戳，插件重挂不会失灵）。
 *
 * 为什么不用 SSE：webServer 的路由是普通 http handler，但 DSH 前端中间层是否逐块 flush 不确定，
 * 轮询一个本地路由（1.5s / 几百字节）代价可以忽略，且失败可见；换 SSE 要先把链路上每一层都验过。
 */
import { createReadStream, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'dsh-nailong-laugh';
export const inject = ['tools'];

const BASE = '/nailong-laugh';
const SETTINGS_PATH = join(homedir(), '.dsh', 'nailong-laugh.json');
const BUNDLED_MEDIA = fileURLToPath(new URL('./assets/nailong-laugh.mp4', import.meta.url));

/**
 * 内置视频。默认只有奶龙这一支；设置里的 trackMode/track 决定放哪一支，触发那一刻定死（见 runtime.track）。
 * kind='video'：把这段视频临时铺在这个窗口的背景上，画面和原声一起放，播完还原。
 */
const TRACKS = [
  { id: 'nailong', title: '奶龙大笑', kind: 'video', url: new URL('./assets/nailong-laugh.mp4', import.meta.url) },
];
const TRACK_IDS = TRACKS.map((track) => track.id);
const MEDIA_TYPES = { audio: 'audio/mpeg', video: 'video/mp4' };
/** 按扩展名给 content-type：<video> 对 webm/mov 的 MIME 很挑，不能一律写 video/mp4。 */
function mediaTypeOf(file) {
  const ext = (String(file).split('.').pop() ?? '').toLowerCase();
  if (ext === 'webm') return 'video/webm';
  if (ext === 'ogv') return 'video/ogg';
  if (ext === 'mov') return 'video/quicktime';
  if (ext === 'm4v') return 'video/x-m4v';
  return 'video/mp4';
}
/** 自己上传的视频放这里（不放进插件目录：插件目录升级时会被整个换掉）。 */
const CUSTOM_DIR = join(homedir(), '.dsh', 'nailong-laugh-media');
const AUDIO_EXT = ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'flac'];
const VIDEO_EXT = ['mp4', 'webm', 'mov', 'm4v', 'ogv'];
const MAX_CUSTOM = 30;
const MAX_UPLOAD = 300 * 1024 * 1024;

/** 上传列表里的一条：id 形如 c-<时间戳>-<随机>，file 只存文件名（挡掉路径穿越）。 */
function sanitizeCustom(input) {
  const list = Array.isArray(input) ? input : [];
  const out = [];
  for (const item of list) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    const file = typeof item?.file === 'string' ? item.file.trim() : '';
    const kind = 'video';
    if (!/^c-[a-z0-9]+-[a-z0-9]+$/i.test(id)) continue;
    if (!/^[a-z0-9._-]+$/i.test(file) || file.startsWith('.')) continue;
    const title = typeof item?.title === 'string' && item.title.trim()
      ? item.title.trim().slice(0, 60)
      : file.replace(/\.[^.]+$/, '').slice(0, 40);
    out.push({ id, title, kind, file, enabled: item?.enabled !== false });
    if (out.length >= MAX_CUSTOM) break;
  }
  return out;
}

function builtinTracks(settings) {
  const muted = new Set(Array.isArray(settings?.muted) ? settings.muted : []);
  return TRACKS.map((track) => ({
    id: track.id, title: track.title, kind: track.kind, builtin: true, enabled: !muted.has(track.id),
  }));
}

function customTracks(settings) {
  return sanitizeCustom(settings?.custom).map((track) => ({ ...track, builtin: false }));
}

function trackFileName(track) {
  if (!track.builtin) return track.file;
  const found = TRACKS.find((item) => item.id === track.id) ?? TRACKS[0];
  return fileURLToPath(found.url).split(/[\\/]/).pop();
}

/** 全部视频（内置 + 自己的）：界面上的清单、随机模式的池子都用它。 */
function trackList(settings) {
  return [...builtinTracks(settings), ...customTracks(settings)].map((track) => ({
    id: track.id,
    title: track.title,
    kind: track.kind,
    builtin: track.builtin,
    enabled: track.enabled,
    label: `${track.title}${track.enabled ? '' : ' · 已停用'}`,
    file: trackFileName(track),
  }));
}

function trackOf(id, settings) {
  return trackList(settings).find((track) => track.id === id)
    ?? TRACKS.find((track) => track.id === 'nailong');
}

/** 随机模式在"触发那一刻"抽一次，避免同一段播放中途换片；池子只放启用的。 */
function pickTrack(settings) {
  if (settings.trackMode !== 'random') return trackOf(settings.track, settings).id;
  const pool = trackList(settings).filter((track) => track.enabled).map((track) => track.id);
  return pool.length ? pool[Math.floor(Math.random() * pool.length)] : 'nailong';
}

function mediaPathOf(trackId, settings) {
  const track = trackList(settings).find((item) => item.id === trackId);
  if (track && track.builtin === false) return join(CUSTOM_DIR, track.file);
  const builtin = TRACKS.find((item) => item.id === (track?.id ?? TRACKS[0].id)) ?? TRACKS[0];
  return fileURLToPath(builtin.url);
}

const DEFAULTS = {
  // 用户要的就是“收到表扬 + 十分开心就自动放”，默认开着；不想要在设置页一键关。
  enabled: true,
  // 'praise' 只要这轮有表扬就放；'praise+happy' 还要回复里表现出强烈开心（推荐）。
  mode: 'praise+happy',
  // 允许肥鱼在工具调用里自己判定“被夸了、而且我真的很开心”（第三条判定线）。
  selfJudge: true,
  volume: 0.8,
  // 0 = 整段放完（这一支 15 秒）；>0 = 放这么多秒（按钟表时间）就停。
  playSeconds: 0,
  // 倍速，0.1–5.0。
  rate: 1,
  // 'pick' 固定放 track 指定的那一支；'random' 每次触发随机抽一支。
  trackMode: 'pick',
  // 'keep' 变速不变调（默认）；'shift' 变速变调，快放就是花栗鼠。
  pitchMode: 'keep',
  track: 'nailong',
  cooldownSec: 15,
  maxPerHour: 8,
  // 自己上传的视频：[{id,title,kind,file,enabled}]，文件在 ~/.dsh/nailong-laugh-media。
  custom: [],
  // 被停用的内置视频 id：随机模式不会抽到它们。
  muted: [],
};
// 表扬信号：从主人这一轮的原话里找。
// 硬规则：这里只收 ≥2 字的明确夸奖词。单字（可以/棒/牛/赞/稳/夸/乐）一律不收——
// “可以，继续”这类中性答复会被当成表扬，“牛皮”“稳定性”也会误命中。要加词先问：它会不会出现在非夸奖句里。
const PRAISE = [
  '很好', '挺好', '太好了', '好棒', '太棒', '真棒', '厉害', '真厉害', '太厉害',
  '牛逼', '牛啊', '优秀', '满意', '很满意', '不错', '真不错', '做得好',
  '干得好', '漂亮', '靠谱', '给力', '点赞', '谢谢', '好用', '有用', '完美',
  '惊喜', '喜欢', '认可', '表扬', '天才', '这就是我想要的',
  'nice', 'great', 'awesome', 'perfect', 'good job', 'well done',
];
// 开心信号：从肥鱼自己的回复里找（前 240 字）。强词命中，或两个不同开心词，才算“十分十分开心”。
// 同样只收 ≥2 字：单字“乐”会撞“音乐”，“爽”会撞“不爽”。
const HAPPY = [
  '开心', '高兴', '嘿嘿', '哈哈', '太好了', '好耶', '美滋滋', '激动',
  '兴奋', '雀跃', '心花怒放', '快乐', 'nice', 'yay',
];
const VERY_HAPPY = [
  '非常开心', '超开心', '超级开心', '太开心', '开心死', '开心到', '开心极', '好开心',
  '巨开心', '爆开心', '乐开花', '高兴坏', '心花怒放', '美滋滋', '雀跃', '蹦起来',
  '尾巴摇', '十分开心', '特别开心', '十分十分开心', '特别特别开心',
];
function readSettings() {
  try {
    const raw = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8'));
    return sanitize({ ...DEFAULTS, ...raw });
  } catch {
    return { ...DEFAULTS };
  }
}

function sanitize(input) {
  const clamp = (n, lo, hi, fallback) => {
    const v = Number(n);
    return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
  };
  const custom = sanitizeCustom(input?.custom);
  const known = new Set([...TRACK_IDS, ...custom.map((track) => track.id)]);
  const muted = (Array.isArray(input?.muted) ? input.muted : [])
    .filter((id) => TRACK_IDS.includes(id))
    .slice(0, TRACK_IDS.length);
  return {
    enabled: input?.enabled === true,
    mode: input?.mode === 'praise' ? 'praise' : 'praise+happy',
    selfJudge: input?.selfJudge !== false,
    volume: clamp(input?.volume, 0, 1, DEFAULTS.volume),
    playSeconds: Math.round(clamp(input?.playSeconds, 0, 600, DEFAULTS.playSeconds)),
    rate: Math.round(clamp(input?.rate, 0.1, 5, DEFAULTS.rate) * 10) / 10,
    trackMode: input?.trackMode === 'random' ? 'random' : 'pick',
    track: known.has(input?.track) ? input.track : DEFAULTS.track,
    pitchMode: input?.pitchMode === 'shift' ? 'shift' : 'keep',
    cooldownSec: Math.round(clamp(input?.cooldownSec, 0, 600, DEFAULTS.cooldownSec)),
    maxPerHour: Math.round(clamp(input?.maxPerHour, 1, 120, DEFAULTS.maxPerHour)),
    custom,
    muted,
  };
}

function writeSettings(next) {
  mkdirSync(dirname(SETTINGS_PATH), { recursive: true });
  const tmp = `${SETTINGS_PATH}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(sanitize(next), null, 2)}\n`, 'utf8');
  renameSync(tmp, SETTINGS_PATH);
  return sanitize(next);
}

/** 消息内容 → 纯文本（只接文本块，图片/文件块不算）。 */
function messageText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  let text = '';
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text;
  }
  return text;
}

function hit(table, text, limit) {
  const head = limit ? text.slice(0, limit) : text;
  for (const token of table) {
    if (head.includes(token)) return token;
  }
  return null;
}

// 否定式不算表扬：“不厉害”里含“厉害”，得挡住。
// 只看 token 前三个字，宁可漏报一次真表扬，也不要一被说“可以”就切背景。
const NEGATION = ['不', '非', '没', '无'];

function hitPraise(text, limit) {
  const head = limit ? text.slice(0, limit) : text;
  for (const token of PRAISE) {
    let from = 0;
    for (;;) {
      const idx = head.indexOf(token, from);
      if (idx < 0) break;
      const before = head.slice(Math.max(0, idx - 3), idx);
      const negated = !token.startsWith('不') && NEGATION.some((n) => before.includes(n));
      if (!negated) return token;
      from = idx + 1;
    }
  }
  return null;
}

/** 回复里的开心程度：强词直接算“十分开心”；否则两个不同的开心词也算。 */
function happyLevel(text, limit) {
  const head = limit ? text.slice(0, limit) : text;
  const strong = VERY_HAPPY.find((token) => head.includes(token)) ?? null;
  const hits = HAPPY.filter((token) => head.includes(token));
  return { strong, hits, very: Boolean(strong) || hits.length >= 2 };
}
export function apply(ctx) {
  const runtime = {
    seq: 0, at: 0, reason: '', sessionId: null, source: '',
    hourStart: 0, hourCount: 0,
    /** 这一次放的是哪一支（随机模式下每次不同）。 */
    track: null,
    /** 最近一次"自我判定"触发的时间：关键词线在它之后 90 秒内不再抢跑。 */
    selfAt: 0,
    /** 页面侧自报的状态（版本 + 视频走到哪一步）：排障用，见 /nailong-laugh/client。 */
    client: null,
  };
  /** 每个 session 最近一条主人原话（用来判断"这一轮有没有被夸"）。 */
  const lastUser = new Map();
  /** 子代理会话不参与：一次被夸会连带几个 subagent 一起开心，视频会叠成好几层。 */
  const ignored = new Set();
  /** 每个 attempt 的累积文本，容量只留前面一段。 */
  const attempts = new Map();
  /** 已响过的 turn，防止同一轮多个 step 重复放。 */
  const firedTurns = new Set();

  function budgetOk() {
    const now = Date.now();
    if (now - runtime.hourStart > 3600_000) {
      runtime.hourStart = now;
      runtime.hourCount = 0;
    }
    return runtime.hourCount < readSettings().maxPerHour;
  }

  function maybeFire(sessionId, turn, reason, source = 'keyword') {
    const settings = readSettings();
    if (!settings.enabled) return;
    const key = `${sessionId}:${turn}`;
    if (firedTurns.has(key)) return;
    const now = Date.now();
    if (now - runtime.at < settings.cooldownSec * 1000) return;
    if (!budgetOk()) return;
    if (runtime.hourCount === 0) runtime.hourStart = now;
    runtime.hourCount += 1;
    firedTurns.add(key);
    if (firedTurns.size > 400) firedTurns.delete(firedTurns.values().next().value);
    runtime.seq += 1;
    runtime.at = now;
    runtime.track = pickTrack(settings);
    runtime.reason = reason;
    runtime.source = source;
    runtime.sessionId = String(sessionId);
  }

  function judgeStream(sessionId, turn, head, attemptKey) {
    const state = attempts.get(attemptKey);
    if (!state || state.fired) return;
    const settings = readSettings();
    const praise = hitPraise(lastUser.get(String(sessionId)) ?? '');
    if (!praise) return;
    // 肥鱼已经在工具里自己判过了：这条线让位，别一轮放两遍。
    if (Date.now() - runtime.selfAt < 90_000) return;
    if (settings.mode === 'praise+happy') {
      const mood = happyLevel(head, 240);
      if (!mood.very) return;
      state.fired = true;
      maybeFire(sessionId, turn, `表扬「${praise}」+ 十分开心${mood.strong ? `「${mood.strong}」` : `（${mood.hits.join("/")}）`}`);
      return;
    }
    state.fired = true;
    maybeFire(sessionId, turn, `表扬「${praise}」`);
  }
  // 主人原话：判断"被夸"的输入，同时把子代理会话标掉。
  ctx.on('session/event', (session, event) => {
    const sid = String(session?.id ?? '');
    if (!sid) return;
    if (event?.type === 'user/message') {
      if (session?.header?.origin === 'subagent') {
        ignored.add(sid);
        return;
      }
      ignored.delete(sid);
      const text = messageText(event.data?.message ?? event.data);
      if (text) lastUser.set(sid, text.slice(-600));
      return;
    }
    // 兜底：万一流事件没到（例如别处接管了流），committed 的整条消息也能触发。
    if (event?.type === 'assistant/message' && !ignored.has(sid)) {
      const turn = Number(event.data?.turn ?? 0);
      const text = messageText(event.data?.message);
      const settings = readSettings();
      const praise = hitPraise(lastUser.get(sid) ?? '');
      if (!praise) return;
      if (settings.mode === 'praise+happy' && !happyLevel(text, 240).very) return;
      maybeFire(sid, turn, `整条消息兜底：表扬「${praise}」`);
    }
  });

  // 实时流：一开始表现开心就触发。
  ctx.on('agent/assistant-stream', (payload) => {
    const agent = payload?.agent;
    const frame = payload?.frame;
    if (!agent || !frame) return;
    const sid = String(agent.id ?? '');
    if (!sid || ignored.has(sid)) return;
    const attemptKey = `${sid}:${frame.attemptId ?? 'x'}:${frame.turn ?? 0}`;
    if (frame.type === 'start') {
      attempts.set(attemptKey, { fired: false });
      if (attempts.size > 200) attempts.delete(attempts.keys().next().value);
      return;
    }
    if (frame.type !== 'chunk') return;
    const chunk = frame.chunk;
    if (!chunk || chunk.type !== 'text-delta' || typeof chunk.text !== 'string') return;
    const state = attempts.get(attemptKey);
    if (!state || state.fired) return;
    state.head = ((state.head ?? '') + chunk.text).slice(0, 400);
    judgeStream(sid, Number(frame.turn ?? 0), state.head, attemptKey);
  });

  // ---- HTTP：状态 / 媒体 / 设置 / 试听 ----
  const json = (res, code, payload) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(payload));
  };

  function stateOf() {
    const settings = readSettings();
    const current = trackOf(runtime.track ?? settings.track, settings);
    return {
      ok: true,
      enabled: settings.enabled,
      mode: settings.mode,
      selfJudge: settings.selfJudge,
      volume: settings.volume,
      playSeconds: settings.playSeconds,
      rate: settings.rate,
      trackMode: settings.trackMode,
      pitchMode: settings.pitchMode,
      track: settings.track,
      tracks: trackList(settings),
      currentTrack: current.id,
      currentTitle: current.title,
      cooldownSec: settings.cooldownSec,
      maxPerHour: settings.maxPerHour,
      bundledMedia: BUNDLED_MEDIA,
      resolvedMedia: mediaPathOf(current.id, settings),
      customDir: CUSTOM_DIR,
      seq: runtime.seq,
      at: runtime.at,
      reason: runtime.reason,
      source: runtime.source,
      sessionId: runtime.sessionId,
      hourCount: runtime.hourCount,
      client: runtime.client,
      settingsPath: SETTINGS_PATH,
    };
  }

  async function readJson(req, limit = 8192) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > limit) throw new Error('payload too large');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  }

  /** 送媒资：视频给背景层的 <video>，支持 Range（视频要拖动/分段解码）。 */
  function serveMedia(req, res) {
    const settings = readSettings();
    // 客户端播放时会带上这一次的视频（?track=xxx，内置或自己传的都行）；没带就按当前 config 走。
    let wanted = runtime.track ?? settings.track;
    try {
      const track = new URL(String(req.url ?? ''), 'http://127.0.0.1').searchParams.get('track');
      if (track && trackList(settings).some((item) => item.id === track)) wanted = track;
    } catch { /* URL 解析不了就用默认视频 */ }
    const trackDef = trackOf(wanted, settings);
    const file = mediaPathOf(trackDef.id, settings);
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      json(res, 404, { ok: false, error: `媒资文件不存在：${file}` });
      return;
    }
    const range = String(req.headers?.range ?? '');
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    const headers = {
      'content-type': mediaTypeOf(file),
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
    };
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Number(match[2]) : size - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
        res.writeHead(416, { 'content-range': `bytes */${size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        ...headers,
        'content-range': `bytes ${start}-${end}/${size}`,
        'content-length': end - start + 1,
      });
      createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': size });
    createReadStream(file).pipe(res);
  }

  // ---- 第三条判定线：肥鱼自己判 ----
  // 关键词表永远会漏（人夸人的花样是无穷的），所以再开一条“我自己说这轮被夸了、而且我真的很开心”的口子。
  // 两个布尔分开填，是为了让“我觉得被夸了但这次没那么开心”也能被如实记下来——记下而不放视频。
  if (typeof ctx.tools?.register === 'function') {
    ctx.tools.register({
      name: 'nailong_judge',
      description:
        'Judge for yourself whether the owner just praised you and whether you are genuinely, very happy in this reply; when both are true the Nailong laugh video plays once as a temporary full-window background with sound. '
        + 'Call it when the owner clearly compliments your work (praise, thanks, "great", "perfect", "this is what I wanted") and your reply shows real delight. '
        + 'Fill both booleans honestly: praised=true and veryHappy=false plays nothing but records the judgment — that is the intended way to say "yes I was praised, but I am not that excited". '
        + 'Do not call it for neutral acknowledgements ("ok", "got it") or when someone else is being praised.',
      parameters: {
        type: 'object',
        properties: {
          praised: { type: 'boolean', description: 'The owner is clearly praising you or your work in this turn' },
          veryHappy: { type: 'boolean', description: 'Your reply shows strong, genuine delight (not just polite thanks)' },
          reason: { type: 'string', description: 'One short sentence of why, kept in the settings page for review' },
        },
        required: ['praised', 'veryHappy'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean' },
            fired: { type: 'boolean' },
            refused: { type: 'string' },
            seq: { type: 'number' },
            at: { type: 'number' },
            reason: { type: 'string' },
            source: { type: 'string' },
            message: { type: 'string' },
            judged: { type: 'object', additionalProperties: true },
          },
          required: ['ok', 'fired'],
        },
        render: (_args, value) => [{ type: 'text', text: value?.fired ? '放了一段《奶龙大笑》。' : String(value?.message ?? '没放。') }],
      },
      timeoutMs: 5_000,
      isConcurrencySafe: () => false,
      async execute(args) {
        const settings = readSettings();
        const praised = args?.praised === true;
        const veryHappy = args?.veryHappy === true;
        const judged = { praised, veryHappy };
        if (settings.selfJudge !== true) {
          return { ok: false, fired: false, refused: 'self-judge-off', judged, message: '设置里关掉了「允许肥鱼自己判定」，这条线不生效。' };
        }
        if (!settings.enabled) return { ok: true, fired: false, judged, message: '总开关关着，不放。' };
        if (!(praised && veryHappy)) {
          return { ok: true, fired: false, judged, message: praised ? '你判断有表扬，但这次没那么开心，所以不放。' : '你判断这轮不算表扬，不放。' };
        }
        const now = Date.now();
        if (now - runtime.at < settings.cooldownSec * 1000) {
          return { ok: true, fired: false, judged, message: `冷却中（${settings.cooldownSec} 秒），这次不放。` };
        }
        if (!budgetOk()) return { ok: true, fired: false, judged, message: '这一小时到上限了，不放。' };
        if (runtime.hourCount === 0) runtime.hourStart = now;
        runtime.hourCount += 1;
        runtime.seq += 1;
        runtime.at = now;
        runtime.selfAt = now;
        runtime.track = pickTrack(settings);
        runtime.source = 'self';
        runtime.sessionId = null;
        runtime.reason = typeof args?.reason === 'string' && args.reason.trim()
          ? args.reason.trim().slice(0, 120)
          : '肥鱼自己判定：收到表扬且十分开心';
        return { ok: true, fired: true, seq: runtime.seq, at: runtime.at, reason: runtime.reason, source: 'self', judged, message: '放了《奶龙大笑》。' };
      },
    });
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope) => {
      const guard = (handler) => async (req, res) => {
        try {
          await handler(req, res);
        } catch (error) {
          try {
            json(res, 400, { ok: false, error: String(error?.message ?? error) });
          } catch { /* 头已发出 */ }
        }
      };
      const routes = [
        {
          name: 'nailong-laugh/state',
          kind: 'exact',
          path: `${BASE}/state`,
          handler: guard(async (req, res) => {
            if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'GET only' });
            json(res, 200, stateOf());
          }),
        },
        {
          name: 'nailong-laugh/media',
          kind: 'exact',
          path: `${BASE}/media`,
          handler: guard(async (req, res) => {
            if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'GET only' });
            serveMedia(req, res);
          }),
        },
        {
          // 旧路径留着：0.2.x 的页面可能还在用 /audio。
          name: 'nailong-laugh/audio',
          kind: 'exact',
          path: `${BASE}/audio`,
          handler: guard(async (req, res) => {
            if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'GET only' });
            serveMedia(req, res);
          }),
        },
        {
          // 页面自报：版本号 + 视频走到哪一步（boot/start/playing/blocked/ended）。排障用，只读状态。
          name: 'nailong-laugh/client',
          kind: 'exact',
          path: `${BASE}/client`,
          handler: guard(async (req, res) => {
            if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' });
            const type = String(req.headers?.['content-type'] ?? '');
            if (!type.includes('application/json')) {
              return json(res, 415, { ok: false, error: 'content-type must be application/json' });
            }
            const body = await readJson(req, 4096);
            runtime.client = {
              v: String(body?.v ?? '').slice(0, 20),
              stage: String(body?.stage ?? '').slice(0, 40),
              detail: String(body?.detail ?? '').slice(0, 200),
              at: Date.now(),
            };
            json(res, 200, { ok: true });
          }),
        },
        {
          // 自己传一支：请求体就是文件原始字节，文件名走 x-nl-name（URI 编码），避免 multipart 依赖。
          name: 'nailong-laugh/tracks-upload',
          kind: 'exact',
          path: `${BASE}/tracks/upload`,
          handler: guard(async (req, res) => {
            if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' });
            let name = '';
            try {
              name = decodeURIComponent(String(req.headers?.['x-nl-name'] ?? ''));
            } catch { name = ''; }
            const chunks = [];
            let total = 0;
            for await (const chunk of req) {
              total += chunk.length;
              if (total > MAX_UPLOAD) return json(res, 413, { ok: false, error: `单个文件最大 ${Math.floor(MAX_UPLOAD / 1048576)} MB` });
              chunks.push(chunk);
            }
            const buf = Buffer.concat(chunks);
            if (!buf.length) return json(res, 400, { ok: false, error: '空文件' });
            const ext = (name.split('.').pop() ?? '').toLowerCase();
            const kind = VIDEO_EXT.includes(ext) ? 'video' : null;
            if (!kind) {
              return json(res, 400, { ok: false, error: `不认这种文件：${ext || '没有扩展名'}（只收视频 mp4/webm/mov/m4v/ogv）` });
            }
            const settings = readSettings();
            if (settings.custom.length >= MAX_CUSTOM) return json(res, 409, { ok: false, error: `最多存 ${MAX_CUSTOM} 支，先删几个` });
            mkdirSync(CUSTOM_DIR, { recursive: true });
            const id = `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            const file = `${id}.${ext}`;
            writeFileSync(join(CUSTOM_DIR, file), buf);
            const title = name.replace(/\.[^.]+$/, '').slice(0, 60) || file;
            writeSettings({ ...settings, custom: [...settings.custom, { id, title, kind, file, enabled: true }] });
            json(res, 200, { ok: true, id, title, kind, bytes: buf.length, ...stateOf() });
          }),
        },
        {
          // 改一条：自己的改标题/启用，内置的只改启用（停用后随机模式不会再抽到）。
          name: 'nailong-laugh/tracks-update',
          kind: 'exact',
          path: `${BASE}/tracks`,
          handler: guard(async (req, res) => {
            if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' });
            const type = String(req.headers?.['content-type'] ?? '');
            if (!type.includes('application/json')) {
              return json(res, 415, { ok: false, error: 'content-type must be application/json' });
            }
            const body = await readJson(req, 4096);
            const id = String(body?.id ?? '');
            const settings = readSettings();
            if (TRACK_IDS.includes(id)) {
              const muted = new Set(settings.muted);
              if (body?.enabled === true) muted.delete(id);
              else if (body?.enabled === false) muted.add(id);
              writeSettings({ ...settings, muted: [...muted] });
              return json(res, 200, { ok: true, ...stateOf() });
            }
            if (!settings.custom.some((track) => track.id === id)) {
              return json(res, 404, { ok: false, error: '没有这条视频' });
            }
            const custom = settings.custom.map((track) => {
              if (track.id !== id) return track;
              const next = { ...track };
              if (typeof body?.title === 'string' && body.title.trim()) next.title = body.title.trim().slice(0, 60);
              if (typeof body?.enabled === 'boolean') next.enabled = body.enabled;
              return next;
            });
            writeSettings({ ...settings, custom });
            json(res, 200, { ok: true, ...stateOf() });
          }),
        },
        {
          // 删一条自己传的：连文件一起删；如果它正是"挑选模式选中的那支"，回落到奶龙大笑。
          name: 'nailong-laugh/tracks-delete',
          kind: 'exact',
          path: `${BASE}/tracks/delete`,
          handler: guard(async (req, res) => {
            if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' });
            const type = String(req.headers?.['content-type'] ?? '');
            if (!type.includes('application/json')) {
              return json(res, 415, { ok: false, error: 'content-type must be application/json' });
            }
            const body = await readJson(req, 4096);
            const id = String(body?.id ?? '');
            const settings = readSettings();
            const target = settings.custom.find((track) => track.id === id);
            if (!target) return json(res, 404, { ok: false, error: '没有这条视频（内置曲目不能删，只能停用）' });
            writeSettings({
              ...settings,
              custom: settings.custom.filter((track) => track.id !== id),
              track: settings.track === id ? 'nailong' : settings.track,
            });
            try {
              unlinkSync(join(CUSTOM_DIR, target.file));
            } catch { /* 文件已经不在了也照删记录 */ }
            json(res, 200, { ok: true, ...stateOf() });
          }),
        },
        {
          name: 'nailong-laugh/settings',
          kind: 'exact',
          path: `${BASE}/settings`,
          handler: guard(async (req, res) => {
            if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' });
            const type = String(req.headers?.['content-type'] ?? '');
            if (!type.includes('application/json')) {
              return json(res, 415, { ok: false, error: 'content-type must be application/json' });
            }
            const patch = await readJson(req);
            const next = writeSettings({ ...readSettings(), ...patch });
            json(res, 200, { ok: true, ...stateOf(), ...next });
          }),
        },
        {
          name: 'nailong-laugh/test',
          kind: 'exact',
          path: `${BASE}/test`,
          handler: guard(async (req, res) => {
            if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' });
            runtime.seq += 1;
            runtime.at = Date.now();
            runtime.track = pickTrack(readSettings());
            runtime.reason = '手动试听';
            runtime.source = 'manual';
            runtime.sessionId = null;
            json(res, 200, stateOf());
          }),
        },
      ];
      ctx.effect(() => {
        const disposers = routes.map((route) => scope.webServer.register(route));
        return () => {
          for (const dispose of disposers) {
            try {
              dispose();
            } catch { /* 已随服务器关闭 */ }
          }
        };
      }, 'nailong-laugh: routes');
    });
  }
}
