/**
 * 订阅消息提醒调度（进程内，每 5 分钟一轮）
 * 时区：固定按 Asia/Shanghai 计算（中国无夏令时，UTC+8 恒定），不依赖服务器 TZ。
 *
 * 1) 任务开始提醒：任务开始前 10 分钟内、状态 todo、未提醒过、额度 > 0 → 发送，
 *    成功后额度 -1 并标记 reminded_start，绝不重复。
 * 2) 未完成提醒：每天 20:30–21:30 窗口内（错过 20:30 可补发，sent_log 保证每账号每天 ≤1 条）：
 *    当日仍有 todo/doing 任务的账号发一条汇总。
 * 3) 每日精选：每天 07:30–07:45 窗口内，对开启每日精选（同步字段 dailyPush）且有
 *    今日卡钩子的账号，用「备忘录任务提醒」模板（与开始提醒共用额度池）推一条
 *    今日亲子话题；sent_log（kind='daily'）保证每账号每天 ≤1 条。
 */
const db = require('./db');
const wxapi = require('./wxapi');
const wxStats = require('./wx-stats');
const { TEMPLATES, buildStartData, buildDueData, buildPreEndData, buildEndData, buildDailyData, calcStreakDays } = require('./reminder-config');

const TICK_MS = 5 * 60 * 1000;
const DUE_START_MIN = 20 * 60 + 30; // 20:30
const DUE_END_MIN = 21 * 60 + 30;   // 21:30
const DAILY_START_MIN = 7 * 60 + 30; // 07:30
const DAILY_END_MIN = 7 * 60 + 45;   // 07:45

let timer = null;
let ticking = false;

function pad(n) { return String(n).padStart(2, '0'); }

/** 上海当前时间：{ date: 'YYYY-MM-DD', minutes: 当日分钟数 } */
function shanghaiNow() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return {
    date: d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes()
  };
}

function addDays(dateStr, n) {
  const [y, m, dd] = dateStr.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1, dd + n));
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
}

function minOf(hhmm) {
  const parts = String(hhmm || '').split(':');
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  return (isNaN(h) ? 0 : h) * 60 + (isNaN(m) ? 0 : m);
}

/** PM-197 根治：读用户免打扰时段（前端快照 gp:settings.quietStart/quietEnd，
 *  随 /api/family/sync 上云，存 family_data.payload）。读不到／未设置 → 不静默。
 *  失败一律 fail-open（宁可多推，不静默丢提醒）。 */
async function inQuietHours197(accountId, nowMin) {
  try {
    const row = await db.getFamilyData(accountId);
    if (!row || !row.payload) return false;
    const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
    const s = (payload && payload.data && payload.data['gp:settings']) || {};
    const qs = minOf(s.quietStart), qe = minOf(s.quietEnd);
    if (qs === qe) return false;
    if (qs < qe) return nowMin >= qs && nowMin < qe;
    return nowMin >= qs || nowMin < qe; // 跨午夜
  } catch (e) { return false; }
}

/**
 * 发送一条订阅消息并处理额度：
 * - errcode 0：扣额度，返回 true
 * - errcode 43101：用户未订阅/拒收，与本地额度不一致 → 本地额度归零对齐，返回 false
 * - 其它错误：不扣额度不标记，下一轮重试，返回 false
 */
async function inQuietHours(accountId, nowMin) { try { const pref = await db.getReminderPrefs(accountId); if (pref && (pref.quiet_start || pref.quiet_end)) { const qs = minOf(pref.quiet_start), qe = minOf(pref.quiet_end); if (qs === qe) return false; if (qs < qe) return nowMin >= qs && nowMin < qe; return nowMin >= qs || nowMin < qe; } } catch (e) {} return inQuietHours197(accountId, nowMin); } async function quietEndMinutes(accountId) { try { const pref = await db.getReminderPrefs(accountId); const qe = pref && pref.quiet_end ? minOf(pref.quiet_end) : NaN; if (Number.isFinite(qe) && pref.quiet_start && minOf(pref.quiet_start) !== qe) return qe; } catch (e) {} return null; } async function sendAndSettle(accountId, templateId, openid, data, page) {
  let resp;
  try {
    resp = await wxapi.sendSubscribeMessage({ openid, templateId, data, page });
  } catch (e) {
    console.warn('[REMINDER] 发送请求失败:', accountId, e.message);
    return false;
  }
  if (resp.errcode === 0) {
    await db.decReminderQuota(accountId, templateId);
    return true;
  }
  if (resp.errcode === 43101) {
    console.warn('[REMINDER] 用户未订阅(43101)，额度归零:', accountId, templateId);
    await db.setReminderQuota(accountId, templateId, 0);
    return false;
  }
  console.warn('[REMINDER] 发送失败:', accountId, templateId, resp.errcode, resp.errmsg);
  return false;
}

async function scanStartReminders(now) {
  const candidates = await db.listStartCandidates(now.date);
  for (const t of candidates) {
    const delta = minOf(t.start_time) - now.minutes;
    const lead = [5,10,30].indexOf(Number(t.lead_minutes)) >= 0 ? Number(t.lead_minutes) : 10; if (delta <= 0 || delta > lead) continue;
    const sub = await db.getReminderSub(t.account_id, TEMPLATES.start);
    if (!sub || !sub.open_id || sub.quota <= 0) continue;
    if (await inQuietHours(t.account_id, now.minutes)) continue; // PM-197：免打扰时段内跳过
    const ok = await sendAndSettle(
      t.account_id, TEMPLATES.start, sub.open_id,
      buildStartData(t.child_name, t.task_name, t.date, t.start_time), 'pages/task-detail/task-detail?id=' + encodeURIComponent(t.task_key) + '&from=remind'
    );
    if (ok) {
      await db.markTaskReminded(t.id);
      console.log('[REMINDER] 开始提醒已发送:', t.account_id, t.task_name, t.start_time);
    }
  }
}

async function scanPreEndReminders(now) { const candidates = await db.listPreEndCandidates(now.date); const starts = await db.listStartCandidates(now.date); for (const t of candidates) { const delta = minOf(t.end_time) - now.minutes; if (delta <= 0 || delta > 10) continue; const sub = await db.getReminderSub(t.account_id, TEMPLATES.start); if (!sub || !sub.open_id || sub.quota <= 0) continue; if (await inQuietHours(t.account_id, now.minutes)) continue; if (sub.quota <= 1 && starts.some(s => s.account_id === t.account_id && minOf(s.start_time) - now.minutes > 0 && minOf(s.start_time) - now.minutes <= 30)) continue; const ok = await sendAndSettle(t.account_id, TEMPLATES.start, sub.open_id, buildPreEndData(t.child_name, t.task_name, t.date, t.end_time), 'pages/task-detail/task-detail?id=' + encodeURIComponent(t.task_key) + '&from=remind'); if (ok) { await db.markTaskPreEndReminded(t.id); console.log('[REMINDER] 结束前提醒已发送:', t.account_id, t.task_name, t.end_time); } } } async function scanEndReminders(now) { const candidates = await db.listEndCandidates(now.date); const starts = await db.listStartCandidates(now.date); for (const t of candidates) { const over = now.minutes - minOf(t.end_time); if (over < 0 || over > 15) continue; if (t.status !== 'doing') continue; const sub = await db.getReminderSub(t.account_id, TEMPLATES.due); if (!sub || !sub.open_id || sub.quota <= 0) continue; if (await inQuietHours(t.account_id, now.minutes)) continue; if (sub.quota <= 1 && starts.some(s => s.account_id === t.account_id && minOf(s.start_time) - now.minutes > 0 && minOf(s.start_time) - now.minutes <= 30)) continue; const ok = await sendAndSettle(t.account_id, TEMPLATES.due, sub.open_id, buildEndData(t.task_name, t.date, t.end_time), 'pages/task-detail/task-detail?id=' + encodeURIComponent(t.task_key) + '&from=remind'); if (ok) { await db.markTaskEndReminded(t.id); console.log('[REMINDER] 结束提醒已发送:', t.account_id, t.task_name, t.end_time); } } } async function scanDueReminders(now) {
  // PM-414：免打扰时段结束后在 quiet_end +15 分钟内补发；非免打扰时段仍限 20:30-21:30（按账号判断，见下文）。
  const groups = await db.listUnfinishedByAccount(now.date);
  for (const g of groups) {
    if (await db.hasSentLog(g.account_id, 'due', now.date)) continue;
    const sub = await db.getReminderSub(g.account_id, TEMPLATES.due);
    if (!sub || !sub.open_id || sub.quota <= 0) continue;
    const quiet = await inQuietHours(g.account_id, now.minutes); if (quiet) { const qe = await quietEndMinutes(g.account_id); if (qe === null) continue; if (now.minutes < qe || now.minutes > qe + 15) continue; } else if (now.minutes < DUE_START_MIN || now.minutes > DUE_END_MIN) continue; // PM-414：免打扰时段结束后 15 分钟内补发
    // PM-335③：断签提醒句——本汇总只发给当日有未完成任务的账号（当日未全打卡已隐含），
    // 连续 ≥3 天时汇总末尾拼一句断签提醒，不单独发一条、不新增打扰；算不出时不拼（fail-closed）
    let streak = 0;
    try { streak = await dueStreakForAccount(g.account_id, g.first_child, now.date); } catch (e) { streak = 0; }
    const ok = await sendAndSettle(
      g.account_id, TEMPLATES.due, sub.open_id,
      buildDueData(g.first_name, g.n, now.date, streak, g.p), 'pages/tasks/tasks?from=remind'
    );
    if (ok) {
      await db.addSentLog(g.account_id, 'due', now.date);
      console.log('[REMINDER] 未完成提醒已发送:', g.account_id, '未完成', g.n, '项');
    }
  }
}

/**
 * PM-335③：为 20:30 未完成汇总算断签句所需的连续天数（首条未完成任务所属孩子）。
 * 数据源：家庭云端快照 family_data.payload（gp:children／gp:tasks／gp:settings 全量任务史；
 * reminder_tasks 只留昨今两天、算不出 ≥3 天；与前端 engine.streakDays 同口径，
 * 空日跳过、冻结日／已守护日跳过；每周 N 次任务的 PM-338 周口径未复刻）。
 * Fail-closed：快照缺失／非当日同步／孩子名对不上，一律返回 0（不拼断签句、不误报）。
 * 快照须为当日同步：savedAt 的上海日期须等于今天，否则任务状态可能滞后。
 */
async function scanDueRemindersDeferred(now) { if (now.minutes > 720) return; const yesterday = addDays(now.date, -1); const groups = await db.listUnfinishedByAccount(yesterday); for (const g of groups) { if (await db.hasSentLog(g.account_id, 'due', yesterday)) continue; const sub = await db.getReminderSub(g.account_id, TEMPLATES.due); if (!sub || !sub.open_id || sub.quota <= 0) continue; const qe = await quietEndMinutes(g.account_id); if (qe === null) continue; if (now.minutes < qe || now.minutes > qe + 15) continue; let streak = 0; try { streak = await dueStreakForAccount(g.account_id, g.first_child, yesterday); } catch (e) { streak = 0; } const ok = await sendAndSettle(g.account_id, TEMPLATES.due, sub.open_id, buildDueData(g.first_name, g.n, yesterday, streak, g.p), 'pages/tasks/tasks?from=remind'); if (ok) { await db.addSentLog(g.account_id, 'due', yesterday); console.log('[REMINDER] 未完成提醒已发送（免打扰后补发）:', g.account_id, '未完成', g.n, '项'); } } } async function dueStreakForAccount(accountId, childName, today) {
  const row = await db.getFamilyData(accountId);
  if (!row || !row.payload) return 0;
  let payload;
  try { payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload; } catch (e) { return 0; }
  const data = (payload && payload.data) || {};
  const saved = payload.savedAt ? new Date(payload.savedAt) : null;
  if (!saved || isNaN(saved.getTime())) return 0;
  const savedSh = new Date(saved.getTime() + 8 * 3600 * 1000);
  const savedDate = savedSh.getUTCFullYear() + '-' + pad(savedSh.getUTCMonth() + 1) + '-' + pad(savedSh.getUTCDate());
  if (savedDate !== today) return 0;
  const children = data['gp:children'] || [];
  const child = (children || []).find(c => c && c.name === childName);
  if (!child) return 0;
  const tasks = data['gp:tasks'] || [];
  const settings = data['gp:settings'] || {};
  const frozen = Object.keys(((settings.streakFreezes || {})[child.id]) || {});
  const guarded = Object.keys((((settings.streakGuard || {})[child.id] || {}).guarded) || {});
  return calcStreakDays(tasks, child.id, today, frozen, guarded);
}

async function scanDailyPush(now) {
  // PM-411：每日精选按账号 daily_time ±15 分钟窗口推送（见循环内判断）。
  const targets = await db.listDailyPushTargets(now.date);
  // 黑盒修复（2026-11-19）：目标为 0 / 无订阅 / 额度为 0 时此前直接 continue、无任何日志，
  // 漏发完全隐形；此处逐项留痕，成功日志保持不变
  if (!targets.length) {
    console.warn('[REMINDER] 每日精选无目标:', now.date, '目标数 0（当日无开启每日精选且带话题钩子的账号）');
    return;
  }
  let sent = 0, alreadySent = 0, noSub = 0, noQuota = 0;
  for (const h of targets) {
    const pref = await db.getReminderPrefs(h.account_id); const dailyMin = pref && pref.daily_time ? minOf(pref.daily_time) : DAILY_START_MIN; if (now.minutes < dailyMin - 15 || now.minutes > dailyMin + 15) continue; if (await db.hasSentLog(h.account_id, 'daily', now.date)) { alreadySent++; continue; }
    if (await inQuietHours(h.account_id, now.minutes)) continue; // PM-197：免打扰时段内跳过
    // 每日精选复用开始提醒模板：查同一模板的 openid 与共用额度池
    const sub = await db.getReminderSub(h.account_id, TEMPLATES.start);
    if (!sub || !sub.open_id) {
      console.warn('[REMINDER] 每日精选无订阅，跳过:', h.account_id, '无备忘录任务提醒模板订阅行');
      noSub++;
      continue;
    }
    if (sub.quota <= 0) {
      console.warn('[REMINDER] 每日精选额度为 0，跳过:', h.account_id, 'quota', sub.quota);
      noQuota++;
      continue;
    }
    const ok = await sendAndSettle(
      h.account_id, TEMPLATES.start, sub.open_id,
      buildDailyData(h.topic_q, now.date),
      'pages/daily/daily' // 每日精选落点：今日精选页（开始/未完成提醒不传，仍落首页）
    );
    if (ok) {
      await db.addSentLog(h.account_id, 'daily', now.date);
      sent++;
      console.log('[REMINDER] 每日精选已发送:', h.account_id, h.topic_q);
    }
  }
  if (noSub || noQuota) {
    console.warn('[REMINDER] 每日精选本轮小结:', now.date, '目标', targets.length, '已发', sent, '已发过', alreadySent, '无订阅', noSub, '额度为 0', noQuota);
  }
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const now = shanghaiNow();
    await scanDailyPush(now);
    await scanStartReminders(now); await scanPreEndReminders(now); await scanEndReminders(now);
    await scanDueReminders(now); await scanDueRemindersDeferred(now);
    await db.cleanupReminderData(addDays(now.date, -1), addDays(now.date, -7));
    // 微信官方数据每日同步：08:30 后首个 tick 触发（内部日粒度去重、失败 30 分钟后重试），
    // 只记同步状态、绝不阻塞或影响提醒主流程
    try { wxStats.maybeDailySync(now); } catch (e) { /* 忽略 */ }
  } catch (e) {
    console.error('[REMINDER] 调度轮次失败:', e.message);
  } finally {
    ticking = false;
  }
}

function startReminderScheduler() {
  if (timer) return;
  timer = setInterval(tick, TICK_MS);
  if (timer.unref) timer.unref();
  // 启动后先跑一轮（错过整点窗口时未完成提醒可补发）
  tick();
  console.log('[REMINDER] 调度已启动（每 5 分钟，Asia/Shanghai）');
}

module.exports = { startReminderScheduler, _tick: tick, _shanghaiNow: shanghaiNow, _scanDailyPush: scanDailyPush, _dueStreakForAccount: dueStreakForAccount };
