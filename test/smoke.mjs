// 无宿主冒烟测试：用桩 ctx 把 index.js 跑起来，验证"表扬 + 十分开心"的判定、九条路由与媒资。
// 运行：node test/smoke.mjs（用 DSH 自带 node，或 ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>"）
// 会临时改 ~/.dsh/nailong-laugh.json，结束后原样还原（原来没有就删掉）。
import { existsSync, readFileSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Readable, Writable } from 'node:stream';

const SETTINGS = join(homedir(), '.dsh', 'nailong-laugh.json');
const backup = existsSync(SETTINGS) ? readFileSync(SETTINGS, 'utf8') : null;
// 自测从干净配置起步：否则"默认值"类断言会被本机正在用的设置带跑。
mkdirSync(dirname(SETTINGS), { recursive: true });
writeFileSync(SETTINGS, JSON.stringify({}, null, 2));

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) {
    pass += 1;
    console.log('PASS ' + name);
  } else {
    fail += 1;
    console.log('FAIL ' + name + (extra ? ' :: ' + extra : ''));
  }
}

function setCfg(patch) {
  mkdirSync(dirname(SETTINGS), { recursive: true });
  const base = existsSync(SETTINGS) ? JSON.parse(readFileSync(SETTINGS, 'utf8')) : {};
  writeFileSync(SETTINGS, JSON.stringify({ ...base, ...patch }, null, 2));
}

function fakeRes() {
  const out = { code: 0, headers: null, body: '' };
  return {
    out,
    writeHead(code, headers) {
      out.code = code;
      out.headers = headers;
    },
    end(body) {
      out.body = body == null ? '' : String(body);
    },
    on() {},
  };
}

// ---- 桩宿主 ----
const handlers = new Map();
const injected = [];
const tools = new Map();
const ctx = {
  on(type, fn) {
    handlers.set(type, fn);
    return () => handlers.delete(type);
  },
  inject(names, fn) {
    injected.push(fn);
  },
  effect(fn) {
    const dispose = fn();
    return typeof dispose === 'function' ? dispose : () => {};
  },
  tools: {
    register(tool) {
      tools.set(tool.name, tool);
      return () => tools.delete(tool.name);
    },
  },
};

const mod = await import(pathToFileURL(join(process.cwd(), 'index.js')).href);
mod.apply(ctx);

const routes = new Map();
const scope = {
  webServer: {
    register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  },
};
for (const fn of injected) fn(scope);

const session = { id: 's1', header: { origin: 'user' } };
const say = (text, s = session) =>
  handlers.get('session/event')(s, { type: 'user/message', data: { content: [{ type: 'text', text }] } });
const frame = (f) => handlers.get('agent/assistant-stream')({ agent: { id: f.agent ?? 's1' }, frame: f });
function turnStart(turn, attemptId = 'a' + turn, agent = 's1') {
  frame({ type: 'start', attemptId, turn, attempt: 0, revision: 0, agent });
}
function delta(turn, text, attemptId = 'a' + turn, agent = 's1') {
  frame({ type: 'chunk', attemptId, turn, attempt: 0, revision: 0, index: 0, time: 0, agent, chunk: { type: 'text-delta', text } });
}
async function state() {
  const res = fakeRes();
  await routes.get('/nailong-laugh/state').handler({ method: 'GET', headers: {} }, res);
  return JSON.parse(res.out.body);
}

// ---- 1. 默认关：什么也不响 ----
setCfg({ enabled: false, cooldownSec: 0, maxPerHour: 50 });
ok('九条路由都挂上（state/media/audio/client/tracks×3/settings/test）', routes.size === 9, [...routes.keys()].join(','));
say('很好，这个方案我很满意');
turnStart(1);
delta(1, '太开心了，尾巴摇起来');
ok('开关关闭时不响', (await state()).seq === 0);

// ---- 2. 开启：表扬 + 强开心 = 响一次 ----
setCfg({ enabled: true, mode: 'praise+happy', cooldownSec: 0, maxPerHour: 50 });
say('很好，这个方案我很满意');
turnStart(2);
delta(2, '太开心了，尾巴摇起来');
ok('表扬 + 强开心触发', (await state()).seq === 1);
delta(2, '，真的特别开心');
ok('同一轮不重复响', (await state()).seq === 1);

// ---- 3. 只有表扬、没有开心：不响 ----
say('很好，这个文件改好了');
turnStart(3);
delta(3, '这个文件已经改好了，说明在下面');
ok('只有表扬、没有开心不响', (await state()).seq === 1);

// ---- 4. 用户报过的误触发：只说"可以" ----
say('可以');
turnStart(4);
delta(4, '太好了，正在处理');
ok('单说"可以"不响（回归）', (await state()).seq === 1);

// ---- 5. 否定式不算表扬 ----
say('不太厉害');
turnStart(5);
delta(5, '非常开心，嘿嘿');
ok('"不太厉害"不响', (await state()).seq === 1);

// ---- 6. 两个不同开心词也算"十分开心" ----
say('谢谢你');
turnStart(6);
delta(6, '心里美滋滋的，嘿嘿');
ok('两个开心词触发', (await state()).seq === 2);

// ---- 7. 客气话不误伤 ----
say('谢谢，帮我看一下这个文件');
turnStart(7);
delta(7, '不客气，这个文件不存在');
ok('客气话不误伤', (await state()).seq === 2);

// ---- 8. 冷却期内不响 ----
setCfg({ cooldownSec: 60 });
say('太棒了，完美');
turnStart(8);
delta(8, '非常开心');
ok('冷却期内不响', (await state()).seq === 2);
setCfg({ cooldownSec: 0 });

// ---- 9. 子代理会话被排除 ----
const sub = { id: 's2', header: { origin: 'subagent' } };
say('很好，你太厉害了', sub);
turnStart(9, 'a9', 's2');
delta(9, '太开心了', 'a9', 's2');
ok('子代理会话不响', (await state()).seq === 2);

// ---- 10. 试听 & 设置写回 ----
const testRes = fakeRes();
await routes.get('/nailong-laugh/test').handler({ method: 'POST', headers: {} }, testRes);
ok('试听让 seq 前进', JSON.parse(testRes.out.body).seq === 3);

const savedRes = fakeRes();
await routes.get('/nailong-laugh/settings').handler(
  { method: 'POST', headers: { 'content-type': 'application/json' }, [Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify({ volume: 0.35, cooldownSec: 7 })); } },
  savedRes,
);
const saved = JSON.parse(savedRes.out.body);
ok('设置写回生效', saved.ok === true && saved.volume === 0.35 && saved.cooldownSec === 7, savedRes.out.body);
ok('设置落盘', JSON.parse(readFileSync(SETTINGS, 'utf8')).volume === 0.35);

const badRes = fakeRes();
await routes.get('/nailong-laugh/settings').handler(
  { method: 'POST', headers: { 'content-type': 'text/plain' }, [Symbol.asyncIterator]: async function* () {} },
  badRes,
);
ok('非 JSON 请求被 415 挡住', badRes.out.code === 415);

// ---- 11. 第三条线：肥鱼自己判 ----
ok('注册了 nailong_judge 工具', tools.has('nailong_judge'));
const judge = tools.get('nailong_judge');
setCfg({ enabled: true, cooldownSec: 0, selfJudge: true });
const base = (await state()).seq;
const t1 = await judge.execute({ praised: true, veryHappy: true, reason: '测试：被夸且特别开心' });
ok('自己判定：被夸 + 特别开心 → 放一次', t1.fired === true && t1.seq === base + 1, JSON.stringify(t1));
const t2 = await judge.execute({ praised: true, veryHappy: false });
ok('自己判定：只被夸、没那么开心 → 不放', t2.fired === false);
// 自己判过之后，关键词线 90 秒内让位
say('很好，很完美');
turnStart(12);
delta(12, '太开心了，尾巴摇起来');
ok('自我判定后 90 秒内关键词不抢跑', (await state()).seq === base + 1);
setCfg({ selfJudge: false });
const t3 = await judge.execute({ praised: true, veryHappy: true });
ok('关掉自我判定后被拒', t3.ok === false && t3.refused === 'self-judge-off', JSON.stringify(t3));
setCfg({ selfJudge: true });

// ---- 12. 播放时长与倍速 ----
setCfg({ enabled: true, playSeconds: 25, rate: 1.5 });
const pr = await state();
ok('时长与倍速写进状态', pr.playSeconds === 25 && pr.rate === 1.5, JSON.stringify({ playSeconds: pr.playSeconds, rate: pr.rate }));
const clamped = (setCfg({ playSeconds: 9999, rate: 9 }), await state());
ok('越界的时长与倍速被夹回', clamped.playSeconds === 600 && clamped.rate === 5, JSON.stringify({ playSeconds: clamped.playSeconds, rate: clamped.rate }));
const tenth = (setCfg({ rate: 0.27 }), await state());
ok('倍速按 0.1 取整', tenth.rate === 0.3, JSON.stringify({ rate: tenth.rate }));
setCfg({ playSeconds: 0, rate: 1 });

// ---- 13. 曲目：只有一支视频 ----
const list = (setCfg({ trackMode: 'pick', track: 'nailong' }), await state());
ok('内置只有一支奶龙视频', Array.isArray(list.tracks) && list.tracks.length === 1 && list.tracks[0].kind === 'video', JSON.stringify(list.tracks));
ok('曲目标签不再带"音频/MV"后缀', list.tracks[0].label === '奶龙大笑', JSON.stringify(list.tracks[0].label));
ok('默认挑选模式且是奶龙大笑', list.trackMode === 'pick' && list.track === 'nailong');
ok('状态带媒体路径（bundled/resolved）', typeof list.bundledMedia === 'string' && typeof list.resolvedMedia === 'string' && /nailong-laugh\.mp4$/.test(list.resolvedMedia), JSON.stringify({ bundledMedia: list.bundledMedia, resolvedMedia: list.resolvedMedia }));
const badTrack = (setCfg({ track: 'nope' }), await state());
ok('不认识的曲目回落到奶龙大笑', badTrack.track === 'nailong', JSON.stringify({ track: badTrack.track }));
setCfg({ trackMode: 'random' });
const seen = new Set();
for (let i = 0; i < 20; i += 1) {
  await routes.get('/nailong-laugh/test').handler({ method: 'POST', headers: {} }, fakeRes());
  seen.add((await state()).currentTrack);
}
ok('随机模式只有奶龙一支', [...seen].join(',') === 'nailong', JSON.stringify([...seen]));
setCfg({ trackMode: 'pick', track: 'nailong' });

// ---- 14. 媒资：video/mp4 + Range ----
function callMedia(track, range) {
  return new Promise((resolve) => {
    const chunks = [];
    const sink = new Writable({
      write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
    });
    sink.writeHead = function (code, headers) { this.statusCode = code; this.headers = headers ?? {}; return this; };
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve({ code: sink.statusCode ?? 200, headers: sink.headers ?? {}, bytes: chunks.reduce((n, b) => n + b.length, 0) });
    };
    sink.on('finish', finish);
    sink.on('close', finish);
    Promise.resolve(routes.get('/nailong-laugh/media').handler(
      { method: 'GET', url: '/nailong-laugh/media?track=' + track, headers: { range } },
      sink,
    )).catch((error) => { if (!settled) { settled = true; resolve({ code: 0, headers: {}, bytes: 0, error: String(error && error.message) }); } });
    setTimeout(finish, 4000);
  });
}
{
  const video = await callMedia('nailong', 'bytes=0-1023');
  ok('视频路由回 video/mp4 + 206', video.code === 206 && String(video.headers['content-type']).startsWith('video/mp4'), JSON.stringify(video).slice(0, 220));
  ok('视频 Range 只送回 1024 字节', video.bytes === 1024, JSON.stringify({ bytes: video.bytes }));
  ok('content-range 指向 568213 字节', String(video.headers['content-range'] ?? '').endsWith('/568213'), String(video.headers['content-range']));
}

// ---- 15. 变速音高模式 ----
const pitchDefault = (setCfg({}), await state());
ok('默认变速不变调', pitchDefault.pitchMode === 'keep', JSON.stringify({ pitchMode: pitchDefault.pitchMode }));
const pitchShift = (setCfg({ pitchMode: 'shift' }), await state());
ok('可以切成变调', pitchShift.pitchMode === 'shift');
const pitchBad = (setCfg({ pitchMode: 'nope' }), await state());
ok('不认识的音高模式回落到不变调', pitchBad.pitchMode === 'keep');

// ---- 16. 自己上传的视频：传 → 列表 → 播 → 停用 → 改名 → 删 ----
const fakeVideo = Buffer.alloc(4096, 7);
function upload(name, buf) {
  const req = Readable.from([buf]);
  req.method = 'POST';
  req.headers = { 'x-nl-name': encodeURIComponent(name) };
  const res = fakeRes();
  return Promise.resolve(routes.get('/nailong-laugh/tracks/upload').handler(req, res)).then(() => JSON.parse(res.out.body));
}
function postJson(path, body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  const res = fakeRes();
  return Promise.resolve(routes.get(path).handler(req, res)).then(() => JSON.parse(res.out.body));
}
{
  const bad = await upload('notes.txt', Buffer.from('hello'));
  ok('不认的文件类型被拒', bad.ok === false && /只收视频/.test(String(bad.error)), JSON.stringify(bad).slice(0, 200));

  const up = await upload('我的测试视频.mp4', fakeVideo);
  ok('上传成功并进入清单', up.ok === true && up.tracks.length === 2 && up.tracks[1].title === '我的测试视频', JSON.stringify(up.tracks.map((t) => t.title)));
  const mine = up.tracks[1];
  ok('上传的标成视频、默认启用、文件落在 customDir', mine.kind === 'video' && mine.enabled === true && existsSync(join(up.customDir, mine.file)), JSON.stringify(mine));
  ok('上传的文件字节一致', readFileSync(join(up.customDir, mine.file)).length === fakeVideo.length);

  const play = await callMedia(mine.id, 'bytes=0-1023');
  ok('自己传的视频也能走媒资路由（206 + 1024 字节）', play.code === 206 && play.bytes === 1024, JSON.stringify(play).slice(0, 200));

  const off = await postJson('/nailong-laugh/tracks', { id: mine.id, enabled: false });
  const offRow = off.tracks.find((t) => t.id === mine.id);
  ok('停用后列表里标记为已停用', off.ok === true && offRow && offRow.enabled === false && /已停用/.test(offRow.label), JSON.stringify(offRow));
  setCfg({ trackMode: 'random' });
  let hitOff = false;
  for (let i = 0; i < 100; i += 1) {
    await routes.get('/nailong-laugh/test').handler({ method: 'POST', headers: {} }, fakeRes());
    if ((await state()).currentTrack === mine.id) hitOff = true;
  }
  ok('停用的曲目不参与随机（100 次没抽到）', hitOff === false);
  setCfg({ trackMode: 'pick', track: mine.id });
  const pickMine = await state();
  ok('停用的曲目仍可在挑选模式里指定', pickMine.track === mine.id, JSON.stringify({ track: pickMine.track, currentTrack: pickMine.currentTrack }));

  const renamed = await postJson('/nailong-laugh/tracks', { id: mine.id, title: '改过的名字', enabled: true });
  ok('可以改标题并重新启用', renamed.tracks.find((t) => t.id === mine.id)?.title === '改过的名字');

  const del = await postJson('/nailong-laugh/tracks/delete', { id: mine.id });
  ok('删除后清单回到一支', del.ok === true && del.tracks.length === 1);
  ok('删除会连文件一起删掉', !existsSync(join(del.customDir, mine.file)));
  const delBuiltin = await postJson('/nailong-laugh/tracks/delete', { id: 'nailong' });
  ok('内置曲目不能删，只能停用', delBuiltin.ok === false && /内置曲目不能删/.test(String(delBuiltin.error)), JSON.stringify(delBuiltin).slice(0, 160));
  const delMissing = await postJson('/nailong-laugh/tracks/delete', { id: 'c-nope-0' });
  ok('删不存在的曲目报 404 语义', delMissing.ok === false, JSON.stringify(delMissing).slice(0, 160));
  setCfg({ track: 'nailong', trackMode: 'pick' });
}

// ---- 还原现场 ----
if (backup === null) {
  if (existsSync(SETTINGS)) unlinkSync(SETTINGS);
} else {
  writeFileSync(SETTINGS, backup);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
