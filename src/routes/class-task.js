/**
 * 家委代发班级任务（PM-206，2026-11-29）
 *
 * POST /api/class-task/create → { ok, code, task }：家委发结构化班级任务，后端发码。
 * GET  /api/class-task/:code[?accountId=] → { ok, task, claimed }：取码展示；不存在 404
 *   NOT_FOUND，过期 410 EXPIRED。accountId 只用于查本人是否已接单，不带也不报错。
 * POST /api/class-task/:code/claim { accountId } → { ok }：接单记账；重复接单 409
 *   ALREADY_CLAIMED，不存在 404，过期 410。
 *
 * 码口径（复用试卷分享码形态 PM-28）：`ct_` + crypto.randomBytes(8).hex，与 `xc_` 同构；
 * 分享链接只带 code、绝不带 accountId。码有效期至截止日期当天 23:59:59（+08:00）。
 * 同一账号对同一码只可接单一次（class_task_claims 主键 (code, account_id) 兜底）。
 * 订阅消息：无新增模板——接单后任务落成本地普通任务（source:'school'），提醒窄同步
 * （今明两天任务镜像）自动覆盖开始前提醒与 20:30 未完成汇总。
 * 限流：每账号每日最多建 10 个班级任务（防刷；与试卷 DAILY_LIMIT=20 同类口径）。
 */
const express = require('express');
const crypto = require('crypto');

const router = express.Router();
const db = require('../db');

const MAX_CREATE_PER_DAY = 10;
const MAX_TITLE_LEN = 30;
const MAX_DESC_LEN = 200;
const MAX_SOURCE_LEN = 20;

/** 与试卷 genExamCode 同构的发码：ct_ + 16 位 hex */
function genClassTaskCode() {
  return 'ct_' + crypto.randomBytes(8).toString('hex');
}

function isDateStr(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + 'T00:00:00+08:00').getTime());
}

/** 码有效期：截止日期当天 23:59:59（+08:00） */
function expiresAtMs(dueDate) {
  return new Date(dueDate + 'T23:59:59+08:00').getTime();
}

function publicTask(row) {
  // 建码时 db.createClassTask 按惯例 resolve 传入的 task 对象（camelCase），取码时
  // db.getClassTaskByCode 回的是数据库行（snake_case）：两形都认，免得建码响应丢 dueDate。
  return {
    code: row.code,
    title: row.title,
    description: row.description || '',
    dueDate: row.due_date || row.dueDate,
    sourceName: row.source_name || row.sourceName || '班级家委',
    createdAt: row.created_at || row.createdAt
  };
}

router.post('/create', async (req, res) => {
  const { accountId, title, description = '', dueDate, sourceName = '' } = req.body || {};
  if (!accountId) return res.status(400).json({ ok: false, msg: '缺少 accountId' });
  const t = String(title || '').trim().slice(0, MAX_TITLE_LEN);
  if (!t) return res.status(400).json({ ok: false, msg: '先写上班级任务的标题' });
  if (!isDateStr(dueDate)) return res.status(400).json({ ok: false, msg: '先选一个截止日期' });
  const today = new Date();
  const todayStr = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
  // 注意：服务器时区为 UTC，todayStr 按服务器本地日期算；dueDate 与 today 比较只用于
  // 拦过去日期——北京时间比 UTC 快 8 小时，UTC 的今天 00:00–08:00 对应北京时间今天，
  // 用服务器今天作下限不会把北京时间的今天误判为过去（只会把北京时间的昨天放行到
  // UTC 今天，接收端 joinTonight 另有北京时间口径二次拦截）。
  if (dueDate < todayStr) return res.status(400).json({ ok: false, msg: '截止日期不能是过去的日子' });
  try {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const created = await db.countClassTasksToday(accountId, startOfDay.getTime());
    if (created >= MAX_CREATE_PER_DAY) {
      return res.status(429).json({ ok: false, msg: '今天已发 ' + MAX_CREATE_PER_DAY + ' 个班级任务，明天再发吧' });
    }
    // 码冲突极小概率：UNIQUE 冲突时重发一次（最多 3 次）
    let code = '';
    let saved = null;
    for (let attempt = 0; attempt < 3 && !saved; attempt++) {
      code = genClassTaskCode();
      try {
        saved = await db.createClassTask({
          code,
          accountId,
          title: t,
          description: String(description || '').trim().slice(0, MAX_DESC_LEN),
          dueDate,
          sourceName: String(sourceName || '').trim().slice(0, MAX_SOURCE_LEN) || '班级家委',
          expiresAt: expiresAtMs(dueDate),
          createdAt: Date.now()
        });
      } catch (e) {
        if (!/UNIQUE constraint failed/.test(e.message || '')) throw e;
      }
    }
    if (!saved) return res.status(500).json({ ok: false, msg: '发码失败，请重试' });
    res.json({ ok: true, code: saved.code, task: publicTask(saved) });
  } catch (err) {
    console.error('[CLASS-TASK] create error:', err.message);
    res.status(500).json({ ok: false, msg: '发布失败：' + err.message });
  }
});

router.get('/:code', async (req, res) => {
  const code = String(req.params.code || '').trim();
  const accountId = String(req.query.accountId || '');
  if (!code) return res.status(404).json({ ok: false, code: 'NOT_FOUND', msg: '任务不存在' });
  try {
    const row = await db.getClassTaskByCode(code);
    if (!row) return res.status(404).json({ ok: false, code: 'NOT_FOUND', msg: '这个班级任务不存在' });
    if (Date.now() > row.expires_at) return res.status(410).json({ ok: false, code: 'EXPIRED', msg: '这个班级任务已过截止日期' });
    const claimed = accountId ? await db.hasClassTaskClaim(code, accountId) : false;
    res.json({ ok: true, task: publicTask(row), claimed });
  } catch (err) {
    console.error('[CLASS-TASK] get error:', err.message);
    res.status(500).json({ ok: false, msg: '获取任务失败' });
  }
});

router.post('/:code/claim', async (req, res) => {
  const code = String(req.params.code || '').trim();
  const accountId = (req.body && req.body.accountId) || '';
  if (!code) return res.status(404).json({ ok: false, code: 'NOT_FOUND', msg: '任务不存在' });
  if (!accountId) return res.status(400).json({ ok: false, msg: '缺少 accountId' });
  try {
    const row = await db.getClassTaskByCode(code);
    if (!row) return res.status(404).json({ ok: false, code: 'NOT_FOUND', msg: '这个班级任务不存在' });
    if (Date.now() > row.expires_at) return res.status(410).json({ ok: false, code: 'EXPIRED', msg: '这个班级任务已过截止日期' });
    if (await db.hasClassTaskClaim(code, accountId)) {
      return res.status(409).json({ ok: false, code: 'ALREADY_CLAIMED', msg: '你已经接过这个任务了' });
    }
    await db.addClassTaskClaim(code, accountId);
    res.json({ ok: true });
  } catch (err) {
    // 并发重复接单撞主键时按已接单回（不报 500）
    if (/UNIQUE constraint failed/.test(err.message || '')) {
      return res.status(409).json({ ok: false, code: 'ALREADY_CLAIMED', msg: '你已经接过这个任务了' });
    }
    console.error('[CLASS-TASK] claim error:', err.message);
    res.status(500).json({ ok: false, msg: '接单失败' });
  }
});

module.exports = router;
module.exports._internals = { genClassTaskCode, expiresAtMs, isDateStr };
