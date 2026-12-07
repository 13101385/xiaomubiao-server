/**
* 订阅消息提醒：模板与字段映射配置
*
* 模板均在 mp 后台「订阅消息 → 我的模板」中选用公共模板库模板，一次性订阅。
*
* 字段键名规则（微信订阅消息）：data 的 key = 关键词类型 + 该关键词在模板中的位置序号
* （从 1 起，跨类型连续编号），value 统一为 { value: string}。
* - thing：文本，≤20 字；time：时间，如 "2026-11-12 16:30"
*
* 【2026-11-13 已按 mp 后台模板详情逐字校准，旧推断编号曾导致真机 47003】
* 字段编号规则：编号 = 该关键词在模板全部关键词中的位置（跨类型连续计数），
* 不是按类型分别计数。
*
* 备忘录任务提醒 hDYtrJ5uosH_J6KmrzOBEjHnhgDv4GyI-xweACoPL0A（模板编号 39922）
* 实际字段：提醒标题 {{thing1}}、开始时间 {{time3}}、温馨提示 {{thing4}}
* → data = { thing1: 提醒标题, time3: 开始时间, thing4: 温馨提示}
*
* 任务即将到期提醒 6n5DOgzR1a5qS3PrqSz5Ph7Lv6zsVpIyK_ptWWo8itM（模板编号 27165）
* 实际字段：任务名称 {{thing1}}、任务到期时间 {{time2}}、任务状态 {{phrase3}}、温馨提示 {{thing5}}
* → data = { thing1: 任务名称, time2: 任务到期时间, phrase3: 任务状态, thing5: 温馨提示}
* phrase 类型为短语（宜 ≤5 字），状态用「未完成」。
*/
const TEMPLATES = {
start: 'hDYtrJ5uosH_J6KmrzOBEjHnhgDv4GyI-xweACoPL0A',
due: '6n5DOgzR1a5qS3PrqSz5Ph7Lv6zsVpIyK_ptWWo8itM'
};

const TEMPLATE_IDS = [TEMPLATES.start, TEMPLATES.due];

function kindOfTemplate(templateId) {
if (templateId === TEMPLATES.start) return 'start';
if (templateId === TEMPLATES.due) return 'due';
return '';
}

/** thing 类型最长 20 字，超出截断 */
function thing(v) {
const s = String(v == null? '': v);
return { value: s.length > 20? s.slice(0, 20): s};
}

function timeVal(v) {
return { value: String(v == null? '': v)};
}

/** 开始提醒 payload：标题「{孩子}的任务要开始啦：{任务名}」 */
function buildStartData(childName, taskName, date, startTime) {
const title = (childName? childName + '的任务要开始啦：': '任务要开始啦：') + (taskName || '新任务');
return {
thing1: thing(title),
time3: timeVal(date + ' ' + startTime),
thing4: thing('记得提前准备，按时开始哦')
};
}

function buildPreEndData(childName, taskName, date, endTime) { return { thing1: thing('「' + (taskName || '新任务') + '」快到时间了'), time3: timeVal(date + ' ' + endTime), thing4: thing('快结束了，记得收尾提交哦') }; } /** 未完成提醒 payload：第一条未完成任务名 + 总数 + 当日 21:30 到期 */
function buildDueData(firstTaskName, count, date, streak, pendingCount) {
  // PM-335③：断签提醒句——当日未打卡且连续天数 ≥3 天时，汇总末尾（thing5 温馨提示）
  // 改拼「今天再打卡 1 件，连续 X 天就保住了」，不单独发一条、不新增打扰；
  // thing 限 20 字，整句替换才能保住原文（两位数 X 去空格防截断丢字）；其余日子仍拼原汇总句
  const sentence = buildStreakSaveSentence(streak);
  const pending = Math.floor(pendingCount) || 0;
  const pendingSentence = pending > 0
    ? (count + ' 项未完成，' + pending + ' 项等你批，睡前收尾')
    : '';
  return {
    thing1: thing(firstTaskName || '今日任务'),
    time2: timeVal(date + ' 21:30'),
    phrase3: { value: '未完成' },
    thing5: thing(pendingSentence || sentence || ('还有 ' + count + ' 项未完成，睡前一起收尾'))
  };
}

/**
 * PM-335③：断签提醒句（纯函数）。
 * 连续 <3 天返回 ''（不拼）；X 为两位数时去空格，防 thing 20 字截断丢掉末字「了」。
 * 单数字 X 时原文恰为 20 字：'今天再打卡 1 件，连续 5 天就保住了'。
 */
function buildEndData(taskName, date, endTime) { return { thing1: thing(taskName || '今日任务'), time2: timeVal(date + ' ' + endTime), phrase3: { value: '进行中' }, thing5: thing('时间到了，记得提交完成情况') }; } function buildStreakSaveSentence(streak) {
  const n = Math.floor(streak) || 0;
  if (n < 3) return '';
  if (n >= 10) return '今天再打卡1件，连续' + n + '天就保住了';
  return '今天再打卡 1 件，连续 ' + n + ' 天就保住了';
}

/** 'YYYY-MM-DD' 加减天（UTC 口径，与前端 utils/time.addDays 同值） */
function addDaysStr(dateStr, n) {
  const p = String(dateStr || '').split('-');
  const d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])));
  d.setUTCDate(d.getUTCDate() + (n || 0));
  const m = d.getUTCMonth() + 1, day = d.getUTCDate();
  return d.getUTCFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (day < 10 ? '0' : '') + day;
}

/**
 * PM-335③：按快照任务算连续天数（纯函数）。
 * 与前端 engine.streakDays 同口径：今天未全完成就从昨天算；全完成日＋1；无任务空日／
 * 冻结日／已守护日跳过不计、不断连；一路回溯上限 366 天。
 * @param {Array} tasks 快照 gp:tasks（{ childId, date, status }）
 * @param {string} childId 孩子 id
 * @param {string} today 当日 'YYYY-MM-DD'
 * @param {Array} frozenDates 冻结日 ['YYYY-MM-DD']（可空）
 * @param {Array} guardedDates 已守护日 ['YYYY-MM-DD']（可空）
 */
function calcStreakDays(tasks, childId, today, frozenDates, guardedDates) {
  const list = (tasks || []).filter(t => t && t.childId === childId);
  const dayTasks = d => list.filter(t => t.date === d);
  const dayAllDone = d => {
    const ts = dayTasks(d);
    return ts.length > 0 && ts.every(t => t.status === 'done');
  };
  const frozen = new Set(frozenDates || []);
  const guarded = new Set(guardedDates || []);
  let streak = 0;
  let d = today;
  if (!dayAllDone(d)) d = addDaysStr(d, -1); // 今天还没完成就从昨天算
  for (let guard = 0; guard < 366; guard++) {
    if (dayAllDone(d)) { streak++; d = addDaysStr(d, -1); continue; }
    if (frozen.has(d) || guarded.has(d)) { d = addDaysStr(d, -1); continue; }
    if (!dayTasks(d).length) { d = addDaysStr(d, -1); continue; } // 无任务空日跳过，不算漏练
    break;
  }
  return streak;
}

/**
 * 每日精选 payload：复用「备忘录任务提醒」模板（与开始提醒共用模板与额度池）。
 * 提醒标题「今日亲子话题：{问题}」；thing 上限 20 字：问题过长时截断并加省略号
 * （推送只是钩子，完整问题在小程序今日卡里看）。
 */
function buildDailyData(topicQ, date) {
const prefix = '今日亲子话题：';
let q = String(topicQ || '今天和孩子聊点什么？');
if ((prefix + q).length > 20) q = q.slice(0, 20 - prefix.length - 1) + '…';
return {
thing1: thing(prefix + q),
time3: timeVal(date + ' 07:30'),
thing4: thing('点开看看答案和今天的科普，陪孩子聊 2 分钟')
};
}

/**
 * 测试提醒 payload：复用「备忘录任务提醒」模板，设置页「发一条测试提醒」立即发送。
 * dateTime 为上海当前时间 'YYYY-MM-DD HH:mm'。
 */
function buildTestData(dateTime) {
return {
thing1: thing('测试提醒：通道已打通'),
time3: timeVal(dateTime),
thing4: thing('明早 7:30 你会收到亲子读物')
};
}

module.exports = { TEMPLATES, TEMPLATE_IDS, kindOfTemplate, buildStartData, buildDueData, buildPreEndData, buildEndData, buildDailyData, buildTestData, buildStreakSaveSentence, calcStreakDays };
