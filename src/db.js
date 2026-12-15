/**
 * 数据库模块 - SQLite
 * 存储用户账号信息
 */
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const { config } = require('./config');

let db = null;

async function init() {
  const dir = path.dirname(config.db.path);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  
  return new Promise((resolve, reject) => {
    db = new sqlite3.Database(config.db.path, (err) => {
      if (err) return reject(err);
      console.log('[DB] Connected to SQLite:', config.db.path);
 
      createTables().then(resolve).catch(reject);
    });
  });
}

function createTables() {
  const tables = [
    'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, open_id TEXT UNIQUE, phone TEXT UNIQUE, login_type TEXT NOT NULL, name TEXT DEFAULT \'\', pin_hash TEXT DEFAULT \'\', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS parent_records (account_id TEXT PRIMARY KEY, parent_name TEXT NOT NULL, pin_hash TEXT NOT NULL, has_registered INTEGER DEFAULT 0, avatar_key TEXT DEFAULT \'\', avatar_type TEXT DEFAULT \'\', avatar_updated_at INTEGER DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS sms_codes (phone TEXT NOT NULL, code TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER DEFAULT 0, created_at INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS exams (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, open_id TEXT DEFAULT \'\', subject TEXT NOT NULL, grade TEXT NOT NULL, title TEXT NOT NULL, config TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'ready\', fail_reason TEXT DEFAULT \'\', created_at INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS posters (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, open_id TEXT DEFAULT \'\', theme TEXT NOT NULL, grade TEXT NOT NULL, title TEXT NOT NULL, source TEXT NOT NULL, config TEXT NOT NULL, content TEXT NOT NULL, image_url TEXT DEFAULT \'\', composed_url TEXT DEFAULT \'\', variant TEXT DEFAULT \'\', created_at INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS poster_blobs (key TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL)',
    // 订阅消息提醒：额度表（每账号每模板一行，quota 为微信一次性订阅的剩余可发送条数）
    'CREATE TABLE IF NOT EXISTS reminder_subs (account_id TEXT NOT NULL, template_id TEXT NOT NULL, open_id TEXT DEFAULT \'\', quota INTEGER DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY(account_id, template_id))',
    // 订阅消息提醒：窄同步的任务镜像（仅提醒所需字段：孩子名/任务名/日期/起止时间/状态）
    'CREATE TABLE IF NOT EXISTS reminder_tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, task_key TEXT NOT NULL, child_name TEXT DEFAULT \'\', task_name TEXT DEFAULT \'\', date TEXT NOT NULL, start_time TEXT DEFAULT \'\', end_time TEXT DEFAULT \'\', status TEXT DEFAULT \'\', reminded_start INTEGER DEFAULT 0, updated_at INTEGER NOT NULL, UNIQUE(account_id, date, task_key))',
    // 订阅消息提醒：发送流水（防重复：如未完成提醒每账号每天最多一条）
    'CREATE TABLE IF NOT EXISTS reminder_sent_log (account_id TEXT NOT NULL, kind TEXT NOT NULL, day TEXT NOT NULL, sent_at INTEGER NOT NULL, PRIMARY KEY(account_id, kind, day))',
    // 订阅消息提醒：每日精选的今日卡钩子镜像 + 开关（按账号+日期一行，早间推送引用）
    'CREATE TABLE IF NOT EXISTS reminder_daily_hooks (account_id TEXT NOT NULL, date TEXT NOT NULL, topic_q TEXT DEFAULT \'\', science_title TEXT DEFAULT \'\', band TEXT DEFAULT \'\', daily_push INTEGER DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY(account_id, date))', 'CREATE TABLE IF NOT EXISTS reminder_prefs (account_id TEXT PRIMARY KEY, daily_time TEXT DEFAULT \'07:30\', quiet_start TEXT DEFAULT \'\', quiet_end TEXT DEFAULT \'\', updated_at INTEGER NOT NULL)', 'CREATE TABLE IF NOT EXISTS feedbacks (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT DEFAULT \'\', category TEXT DEFAULT \'\', content TEXT NOT NULL, contact TEXT DEFAULT \'\', app_version TEXT DEFAULT \'\', created_at INTEGER NOT NULL)',
    // 用户行为埋点：小程序 utils/track 攒批上报（POST /api/analytics/events），只存枚举/计数型元数据，props 为 JSON 文本
    'CREATE TABLE IF NOT EXISTS analytics_events (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT DEFAULT \'\', child_id TEXT DEFAULT \'\', session_id TEXT DEFAULT \'\', event TEXT NOT NULL, props TEXT DEFAULT \'{}\', client_ts INTEGER DEFAULT 0, server_ts INTEGER NOT NULL, app_version TEXT DEFAULT \'\')',
    // 家庭核心数据云端快照（1.5.69 信任修复）：孩子/任务/积分等本地数据的云端备份，一账号一行，payload 为前端全量快照 JSON
    'CREATE TABLE IF NOT EXISTS family_data (account_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL)', /* PM-206 家委代发班级任务：分享码即班级群内的访问凭证 */ 'CREATE TABLE IF NOT EXISTS class_tasks (code TEXT PRIMARY KEY, account_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT DEFAULT \'\', due_date TEXT NOT NULL, source_name TEXT DEFAULT \'班级家委\', expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)', 'CREATE TABLE IF NOT EXISTS class_task_claims (code TEXT NOT NULL, account_id TEXT NOT NULL, claimed_at INTEGER NOT NULL, PRIMARY KEY(code, account_id))'
  ];
  
  const indexes = [
    'CREATE INDEX IF NOT EXISTS idx_users_open_id ON users(open_id)',
    'CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone)',
    'CREATE INDEX IF NOT EXISTS idx_sms_codes_phone ON sms_codes(phone)',
    'CREATE INDEX IF NOT EXISTS idx_sms_codes_expires ON sms_codes(expires_at)',
    'CREATE INDEX IF NOT EXISTS idx_exams_account ON exams(account_id)', 'CREATE INDEX IF NOT EXISTS idx_exams_code ON exams(code)',
    'CREATE INDEX IF NOT EXISTS idx_posters_account ON posters(account_id)',
    'CREATE INDEX IF NOT EXISTS idx_reminder_tasks_scan ON reminder_tasks(date, status, reminded_start)',
    'CREATE INDEX IF NOT EXISTS idx_reminder_tasks_account ON reminder_tasks(account_id, date)', 'CREATE INDEX IF NOT EXISTS idx_feedbacks_created ON feedbacks(created_at)', 'CREATE INDEX IF NOT EXISTS idx_feedbacks_account ON feedbacks(account_id, created_at)', 'CREATE INDEX IF NOT EXISTS idx_analytics_event_ts ON analytics_events(event, server_ts)', 'CREATE INDEX IF NOT EXISTS idx_analytics_account_ts ON analytics_events(account_id, server_ts)'
  ];
  
  return new Promise((resolve, reject) => {
    db.serialize(() => {
      let count = 0;
      // +13：十三条幂等加列 ALTER TABLE（posters 三列 + parent_records 头像三列 + exams 状态两列 + exams 分享 code 一列 + reminder_tasks 四列）
      const total = tables.length + indexes.length + 13;
      const done = () => {
        count++;
        if (count === total) {
          console.log('[DB] Tables created/verified');
          resolve();
        }
      };
      
      tables.forEach(sql => db.run(sql, done));
      indexes.forEach(sql => db.run(sql, done));
      // 幂等加列：posters 表可能已存在（CREATE TABLE IF NOT EXISTS 不会补列），
      // 列已存在时 ALTER TABLE 会报错，直接忽略即可
      db.run("ALTER TABLE posters ADD COLUMN image_url TEXT DEFAULT ''", (err) => {
        if (err) {
          console.warn('[DB] posters 加 image_url 列失败（列可能已存在，忽略）:', err.message);
        }
        done();
      });
      db.run("ALTER TABLE posters ADD COLUMN composed_url TEXT DEFAULT ''", (err) => {
        if (err) {
          console.warn('[DB] posters 加 composed_url 列失败（列可能已存在，忽略）:', err.message);
        }
        done();
      });
      db.run("ALTER TABLE posters ADD COLUMN variant TEXT DEFAULT ''", (err) => {
        if (err) {
          console.warn('[DB] posters 加 variant 列失败（列可能已存在，忽略）:', err.message);
        }
        done();
      });
      db.run("ALTER TABLE reminder_tasks ADD COLUMN lead_minutes INTEGER DEFAULT 10", (err) => { if (err) console.warn('[DB] reminder_tasks.lead_minutes 迁移失败（可忽略）:', err.message); done(); }); db.run("ALTER TABLE reminder_tasks ADD COLUMN end_remind INTEGER DEFAULT 0", (err) => { if (err) console.warn('[DB] reminder_tasks.end_remind 迁移失败（可忽略）:', err.message); done(); }); db.run("ALTER TABLE reminder_tasks ADD COLUMN reminded_pre_end INTEGER DEFAULT 0", (err) => { if (err) console.warn('[DB] reminder_tasks.reminded_pre_end 迁移失败（可忽略）:', err.message); done(); }); db.run("ALTER TABLE reminder_tasks ADD COLUMN reminded_end INTEGER DEFAULT 0", (err) => { if (err) console.warn('[DB] reminder_tasks.reminded_end 迁移失败（可忽略）:', err.message); done(); }); // 幂等加列：parent_records 头像字段（老库兼容，列已存在时忽略报错）
      db.run("ALTER TABLE parent_records ADD COLUMN avatar_key TEXT DEFAULT ''", (err) => {
        if (err) {
          console.warn('[DB] parent_records 加 avatar_key 列失败（列可能已存在，忽略）:', err.message);
        }
        done();
      });
      db.run("ALTER TABLE parent_records ADD COLUMN avatar_type TEXT DEFAULT ''", (err) => {
        if (err) {
          console.warn('[DB] parent_records 加 avatar_type 列失败（列可能已存在，忽略）:', err.message);
        }
        done();
      });
      db.run("ALTER TABLE parent_records ADD COLUMN avatar_updated_at INTEGER DEFAULT 0", (err) => {
        if (err) {
          console.warn('[DB] parent_records 加 avatar_updated_at 列失败（列可能已存在，忽略）:', err.message);
        }
        done();
      });
      // 幂等加列：exams 生成状态（PM-87 服务端异步生成：generating/ready/failed；老库已有试卷
      // 都是同步生成完才落库的，默认 'ready' 与事实一致）；列已存在时忽略报错
      db.run("ALTER TABLE exams ADD COLUMN status TEXT NOT NULL DEFAULT 'ready'", (err) => {
        if (err) {
          console.warn('[DB] exams 加 status 列失败（列可能已存在，忽略）:', err.message);
        }
        done();
      });
      db.run("ALTER TABLE exams ADD COLUMN fail_reason TEXT DEFAULT ''", (err) => {
        if (err) {
          console.warn('[DB] exams 加 fail_reason 列失败（列可能已存在，忽略）:', err.message);
        }
        done();
      });
      // 幂等加列：exams 分享 code（PM-28：分享链接只带 code 不带 accountId；存量试卷 code
      // 为空，下发时由路由层懒回填，老试卷原 id 路径不受影响）；列已存在时忽略报错
      db.run("ALTER TABLE exams ADD COLUMN code TEXT DEFAULT ''", (err) => {
        if (err) {
          console.warn('[DB] exams 加 code 列失败（列可能已存在，忽略）:', err.message);
        }
        done();
      });
      // 一次性迁移：旧的 /composed/ 静态路径存放在容器临时层，重启即丢。
      // 成品图已改存数据库（poster_blobs），清空死指针以便重新生成。
      db.run("UPDATE posters SET composed_url = '' WHERE composed_url LIKE '/composed/%'", (err) => {
        if (err) console.warn('[DB] 清理失效 composed_url 失败:', err.message);
        else console.log('[DB] 已清理指向临时层的失效 composed_url');
      });
      // 一次性回填（PM-92／INS-137）：/api/poster/save 旧版丢了 imageUrl，成品图记录
      // image_url 恒为空串（列表无封面、详情 404）；图地址其实存在 content.imageUrl 里，
      // 启动时把这类空壳记录的 image_url 回填回来。幂等：只动 image_url 为空的记录。
      db.run("UPDATE posters SET image_url = json_extract(content, '$.imageUrl') WHERE source = 'image' AND (image_url IS NULL OR image_url = '') AND json_extract(content, '$.imageUrl') IS NOT NULL AND json_extract(content, '$.imageUrl') != ''", (err) => {
        if (err) console.warn('[DB] 回填 posters.image_url 失败:', err.message);
        else console.log('[DB] 已回填 posters.image_url（PM-92 空壳记录修复）');
      });
      // 一次性回填（PM-37）：posters.variant 从 title 按与前端 detectPosterVariant
      // 完全一致的规则推导（一行一判，只写空值行）。CASE 按行求值：先剥掉尾部
      // 「（横版）」再看是否以变体后缀结尾；标题中部偶然出现变体词（如
      // 「线稿涂色版赏析」）判成品。幂等：只动 variant 为空的记录。
      // 校验：本 SQL 已用 python sqlite3 在 18 条标题矩阵上与前端 JS 实现逐条比对，全一致。
      db.run("UPDATE posters SET variant = CASE WHEN substr(s.t, -5) = '线稿涂色版' OR (substr(s.t, -7, 1) IN ('（', '(') AND substr(s.t, -6, 5) = '线稿涂色版' AND substr(s.t, -1, 1) IN ('）', ')')) THEN 'lineart' WHEN substr(s.t, -5) = '留白填字版' OR (substr(s.t, -7, 1) IN ('（', '(') AND substr(s.t, -6, 5) = '留白填字版' AND substr(s.t, -1, 1) IN ('）', ')')) THEN 'blank' ELSE 'color' END FROM (SELECT id, rtrim(CASE WHEN substr(rtrim(title), -4, 1) IN ('（', '(') AND substr(rtrim(title), -3, 2) = '横版' AND substr(rtrim(title), -1, 1) IN ('）', ')') THEN substr(rtrim(title), 1, length(rtrim(title)) - 4) ELSE rtrim(title) END) AS t FROM posters) AS s WHERE posters.id = s.id AND (posters.variant IS NULL OR posters.variant = '')", (err) => {
        if (err) console.warn('[DB] 回填 posters.variant 失败:', err.message);
        else console.log('[DB] 已回填 posters.variant（PM-37 存量标题推导）');
      });
    });
  });
}

function getUserByOpenId(openId) {
  return new Promise((resolve, reject) => {
    db.get('SELECT * FROM users WHERE open_id = ?', [openId], (err, row) => {
      if (err) reject(err);
      else resolve(row || null);
    });
  });
}

function getUserByPhone(phone) {
  return new Promise((resolve, reject) => {
    db.get('SELECT * FROM users WHERE phone = ?', [phone], (err, row) => {
      if (err) reject(err);
      else resolve(row || null);
    });
  });
}

function upsertUser(openId, phone, loginType) {
  const id = generateUserId(openId, phone);
  const now = Date.now();
  
  return new Promise((resolve, reject) => {
    db.get('SELECT id FROM users WHERE id = ?', [id], async (err, row) => {
      if (err) return reject(err);
      
      if (row) {
        db.run('UPDATE users SET updated_at = ? WHERE id = ?', [now, id], (err) => {
          if (err) return reject(err);
          resolve({ id, openId, phone, loginType, updated_at: now });
        });
      } else {
        db.run(
          'INSERT INTO users (id, open_id, phone, login_type, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          [id, openId || null, phone || null, loginType, now, now],
          function(err) {
            if (err) return reject(err);
            resolve({ id, openId, phone, loginType, created_at: now });
          }
        );
      }
    });
  });
}

function updateUserName(userId, name) {
  return new Promise((resolve, reject) => {
    db.run('UPDATE users SET name = ?, updated_at = ? WHERE id = ?', [name, Date.now(), userId], (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function generateUserId(openId, phone) {
  const crypto = require('crypto');
  const hash = crypto.createHash('sha256');
  hash.update(openId || phone || '');
  return 'u_' + hash.digest('hex').slice(0, 16);
}

function saveSmsCode(phone, code) {
  const now = Date.now();
  return new Promise((resolve, reject) => {
    db.run(
      'INSERT INTO sms_codes (phone, code, expires_at, created_at) VALUES (?, ?, ?, ?)',
      [phone, code, now + 5 * 60 * 1000, now],
      (err) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

async function verifySmsCode(phone, code) {
  const record = await new Promise((resolve, reject) => {
    db.get(
      'SELECT * FROM sms_codes WHERE phone = ? AND code = ? AND used = 0 AND expires_at > ? ORDER BY created_at DESC LIMIT 1',
      [phone, code, Date.now()],
      (err, row) => {
        if (err) reject(err);
        else resolve(row);
      }
    );
  });
  
  if (!record) return { ok: false, msg: '验证码错误' };
  
  await new Promise((resolve, reject) => {
    db.run("UPDATE sms_codes SET used = 1 WHERE phone = ? AND code = ?", [phone, code], (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
  
  return { ok: true };
}

function getParentRecord(accountId) {
  return new Promise((resolve, reject) => {
    db.get('SELECT * FROM parent_records WHERE account_id = ?', [accountId], (err, row) => {
      if (err) reject(err);
      else resolve(row || null);
    });
  });
}

function saveParentRecord(accountId, parentName, pinHash) {
  const now = Date.now();
  return new Promise((resolve, reject) => {
    db.get('SELECT account_id FROM parent_records WHERE account_id = ?', [accountId], async (err, row) => {
      if (err) return reject(err);
      
      if (row) {
        db.run(
          'UPDATE parent_records SET parent_name = ?, pin_hash = ?, has_registered = 1, updated_at = ? WHERE account_id = ?',
          [parentName, pinHash, now, accountId],
          (err) => {
            if (err) return reject(err);
            resolve({ accountId, parentName, hasRegistered: 1 });
          }
        );
      } else {
        db.run(
          'INSERT INTO parent_records (account_id, parent_name, pin_hash, has_registered, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
          [accountId, parentName, pinHash, now, now],
          (err) => {
            if (err) return reject(err);
            resolve({ accountId, parentName, hasRegistered: 1 });
          }
        );
      }
    });
  });
}

/**
 * 家长资料同步（头像/昵称）：按 accountId upsert，不触碰 pin_hash / has_registered
 * 行不存在则插入（pin_hash 置空字符串、has_registered 保持 0），注册逻辑仍走 saveParentRecord
 * @param {string} accountId
 * @param {{name?: string, avatarKey?: string, avatarType?: string, avatarUpdatedAt?: number}} fields
 * @returns {Promise<object|null>} 更新后的 parent_records 行
 */
function upsertParentProfile(accountId, fields) {
  const now = Date.now();
  const name = fields && typeof fields.name === 'string' ? fields.name : undefined;
  const avatarKey = fields && typeof fields.avatarKey === 'string' ? fields.avatarKey : undefined;
  const avatarType = fields && typeof fields.avatarType === 'string' ? fields.avatarType : undefined;
  const avatarUpdatedAt = fields && fields.avatarUpdatedAt ? fields.avatarUpdatedAt : undefined;

  return new Promise((resolve, reject) => {
    db.get('SELECT account_id FROM parent_records WHERE account_id = ?', [accountId], (err, row) => {
      if (err) return reject(err);

      if (row) {
        const sets = [];
        const values = [];
        if (name !== undefined) { sets.push('parent_name = ?'); values.push(name); }
        if (avatarKey !== undefined) { sets.push('avatar_key = ?'); values.push(avatarKey); }
        if (avatarType !== undefined) { sets.push('avatar_type = ?'); values.push(avatarType); }
        if (avatarUpdatedAt !== undefined) { sets.push('avatar_updated_at = ?'); values.push(avatarUpdatedAt); }
        sets.push('updated_at = ?');
        values.push(now, accountId);
        db.run(
          'UPDATE parent_records SET ' + sets.join(', ') + ' WHERE account_id = ?',
          values,
          (err2) => {
            if (err2) return reject(err2);
            getParentRecord(accountId).then(resolve).catch(reject);
          }
        );
      } else {
        db.run(
          'INSERT INTO parent_records (account_id, parent_name, pin_hash, has_registered, avatar_key, avatar_type, avatar_updated_at, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)',
          [
            accountId,
            name !== undefined ? name : '',
            '',
            avatarKey !== undefined ? avatarKey : '',
            avatarType !== undefined ? avatarType : '',
            avatarUpdatedAt !== undefined ? avatarUpdatedAt : 0,
            now, now
          ],
          (err2) => {
            if (err2) return reject(err2);
            getParentRecord(accountId).then(resolve).catch(reject);
          }
        );
      }
    });
  });
}

function isParentRegistered(accountId) {
  return new Promise((resolve, reject) => {
    db.get(
      'SELECT has_registered FROM parent_records WHERE account_id = ?',
      [accountId],
      (err, row) => {
        if (err) reject(err);
        else resolve(row ? row.has_registered === 1 : false);
      }
    );
  });
}

/* ==================== 试卷（exams） ==================== */

function createExam(exam) {
  // 列名与参数同序一一对应；占位符由列数生成，防手写 VALUES 个数漂移
  // （2026-12-15 P0：手写 14 个 ? 对 12 列，生成试卷提交即报
  //  "14 values for 12 columns"，createPoster 同款一并修）
  const columns = ['id', 'account_id', 'open_id', 'subject', 'grade', 'title', 'config', 'content', 'status', 'fail_reason', 'code', 'created_at'];
  const values = [exam.id, exam.accountId, exam.openId || '', exam.subject, exam.grade, exam.title, exam.config, exam.content, exam.status || 'ready', exam.failReason || '', exam.code || '', exam.createdAt];
  return new Promise((resolve, reject) => {
    db.run(
      'INSERT INTO exams (' + columns.join(', ') + ') VALUES (' + columns.map(() => '?').join(', ') + ')',
      values,
      (err) => {
        if (err) reject(err);
        else resolve(exam);
      }
    );
  });
}

function listExams(accountId) {
  return new Promise((resolve, reject) => {
    db.all(
      'SELECT id, account_id, subject, grade, title, status, fail_reason, code, created_at FROM exams WHERE account_id = ? ORDER BY created_at DESC LIMIT 100',
      [accountId],
      (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      }
    );
  });
}

/** PM-167：游客试卷迁移——把 from 账号名下的试卷改归属到 to 账号。
 * 只改 account_id 归属字段，不删数据、不改内容；幂等（再调一次迁移 0 条）。
  * exams.id 全局唯一、无账号级唯一冲突，「只迁移未归属冲突的记录」即 WHERE account_id = from
   * 天然满足：已归属到 to 的记录不在 from 名下，不会被重复迁移。 */
function migrateExams(fromAccountId, toAccountId) {
    return new Promise((resolve, reject) => {
          db.run(
                  'UPDATE exams SET account_id = ? WHERE account_id = ?',
                  [toAccountId, fromAccountId],
                  function (err) {
                            if (err) reject(err);
                            else resolve({ migrated: this.changes || 0 });
                  }
                );
    });
}

/** PM-87：异步生成完成——回填标题与题目内容，状态转 ready 并清失败原因 */
function updateExamReady(examId, title, content) {
  return new Promise((resolve, reject) => {
    db.run(
      "UPDATE exams SET title = ?, content = ?, status = 'ready', fail_reason = '' WHERE id = ?",
      [title, content, examId],
      function (err) {
        if (err) reject(err);
        else resolve(this.changes > 0);
      }
    );
  });
}

/** PM-87：异步生成失败——状态转 failed 并记录家长可读的失败原因 */
function updateExamFailed(examId, reason) {
  return new Promise((resolve, reject) => {
    db.run(
      "UPDATE exams SET status = 'failed', fail_reason = ? WHERE id = ?",
      [String(reason || '生成失败').slice(0, 200), examId],
      function (err) {
        if (err) reject(err);
        else resolve(this.changes > 0);
      }
    );
  });
}

/** PM-87：失败重试——状态转回 generating 并清失败原因 */
function resetExamGenerating(examId) {
  return new Promise((resolve, reject) => {
    db.run(
      "UPDATE exams SET status = 'generating', fail_reason = '' WHERE id = ? AND status = 'failed'",
      [examId],
      function (err) {
        if (err) reject(err);
        else resolve(this.changes > 0);
      }
    );
  });
}

/** QA 5 轮第 1 轮：回写试卷 config（失败重试次数计数落在 config.retryCount，防无限重试绕过每日限额烧上游） */
function updateExamConfig(examId, config) {
  return new Promise((resolve, reject) => {
    db.run(
      'UPDATE exams SET config = ? WHERE id = ?',
      [String(config || '{}'), examId],
      function (err) {
        if (err) reject(err);
        else resolve(this.changes > 0);
      }
    );
  });
}

/** PM-87：同账号当前生成中的试卷数（并发上限防滥用） */
function countGeneratingExams(accountId) {
  return new Promise((resolve, reject) => {
    db.get(
      "SELECT COUNT(*) AS n FROM exams WHERE account_id = ? AND status = 'generating'",
      [accountId],
      (err, row) => {
        if (err) reject(err);
        else resolve(row ? row.n : 0);
      }
    );
  });
}

/** PM-87：服务启动清扫——上个进程中断遗留的 generating 全部置 failed（原因明示可重试） */
function failStaleGeneratingExams(reason) {
  return new Promise((resolve, reject) => {
    db.run(
      "UPDATE exams SET status = 'failed', fail_reason = ? WHERE status = 'generating'",
      [String(reason || '生成中断，请重试').slice(0, 200)],
      function (err) {
        if (err) reject(err);
        else resolve(this.changes || 0);
      }
    );
  });
}

function getExam(examId, accountId) {
  return new Promise((resolve, reject) => {
    db.get(
      'SELECT * FROM exams WHERE id = ? AND account_id = ?',
      [examId, accountId],
      (err, row) => {
        if (err) reject(err);
        else resolve(row || null);
      }
    );
  });
}

/** PM-28：按分享 code 查卷（不带账号条件——归属校验由路由层按请求方会话做，不是本人的卷返回 404） */
function getExamByCode(code) {
  return new Promise((resolve, reject) => {
    if (!code) return resolve(null);
    db.get(
      'SELECT * FROM exams WHERE code = ?',
      [String(code)],
      (err, row) => {
        if (err) reject(err);
        else resolve(row || null);
      }
    );
  });
}

/** PM-28：为存量试卷回填 code（仅当 code 为空时写入，防覆盖已有 code） */
function setExamCode(examId, code) {
  return new Promise((resolve, reject) => {
    db.run(
      "UPDATE exams SET code = ? WHERE id = ? AND (code IS NULL OR code = '')",
      [String(code || ''), examId],
      function (err) {
        if (err) reject(err);
        else resolve(this.changes > 0);
      }
    );
  });
}

/** PM-206：新建班级任务（code 为主键；冲突时抛错由路由层重发码） */ function createClassTask(task) { return new Promise((resolve, reject) => { db.run('INSERT INTO class_tasks (code, account_id, title, description, due_date, source_name, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [task.code, task.accountId, task.title, task.description || '', task.dueDate, task.sourceName || '班级家委', task.expiresAt, task.createdAt], (err) => { if (err) reject(err); else resolve(task); }); }); } /** PM-206：按分享 code 查班级任务（不带账号条件——code 即班级群内的访问凭证） */ function getClassTaskByCode(code) { return new Promise((resolve, reject) => { if (!code) return resolve(null); db.get('SELECT * FROM class_tasks WHERE code = ?', [String(code)], (err, row) => { if (err) reject(err); else resolve(row || null); }); }); } /** PM-206：某账号是否已接过某码 */ function hasClassTaskClaim(code, accountId) { return new Promise((resolve, reject) => { db.get('SELECT 1 AS x FROM class_task_claims WHERE code = ? AND account_id = ?', [String(code), accountId], (err, row) => { if (err) reject(err); else resolve(!!row); }); }); } /** PM-206：记一笔接单（主键冲突时抛错由路由层按 ALREADY_CLAIMED 回） */ function addClassTaskClaim(code, accountId) { return new Promise((resolve, reject) => { db.run('INSERT INTO class_task_claims (code, account_id, claimed_at) VALUES (?, ?, ?)', [String(code), accountId, Date.now()], (err) => (err ? reject(err) : resolve(true))); }); } /** PM-206：某账号当日已建班级任务数（限流用） */ function countClassTasksToday(accountId, startOfDay) { return new Promise((resolve, reject) => { db.get('SELECT COUNT(*) AS n FROM class_tasks WHERE account_id = ? AND created_at >= ?', [accountId, startOfDay], (err, row) => { if (err) reject(err); else resolve(row ? row.n : 0); }); }); } function deleteExam(examId, accountId) {
  return new Promise((resolve, reject) => {
    db.run(
      'DELETE FROM exams WHERE id = ? AND account_id = ?',
      [examId, accountId],
      function (err) {
        if (err) reject(err);
        else resolve(this.changes > 0);
      }
    );
  });
}

function countExamsToday(accountId, startOfDay) {
  return new Promise((resolve, reject) => {
    db.get(
      'SELECT COUNT(*) AS n FROM exams WHERE account_id = ? AND created_at >= ?',
      [accountId, startOfDay],
      (err, row) => {
        if (err) reject(err);
        else resolve(row ? row.n : 0);
      }
    );
  });
}

/* ==================== 手抄报（posters） ==================== */

function createPoster(poster) {
  // 同 createExam：占位符由列数生成，防手写个数漂移（2026-12-15 P0 同款）
  const columns = ['id', 'account_id', 'open_id', 'theme', 'grade', 'title', 'source', 'config', 'content', 'image_url', 'variant', 'created_at'];
  const values = [poster.id, poster.accountId, poster.openId || '', poster.theme, poster.grade, poster.title, poster.source, poster.config, poster.content, poster.imageUrl || '', poster.variant || '', poster.createdAt];
  return new Promise((resolve, reject) => {
    db.run(
      'INSERT INTO posters (' + columns.join(', ') + ') VALUES (' + columns.map(() => '?').join(', ') + ')',
      values,
      (err) => {
        if (err) reject(err);
        else resolve(poster);
      }
    );
  });
}

function listPosters(accountId) {
  return new Promise((resolve, reject) => {
    db.all(
      'SELECT id, account_id, theme, grade, title, source, image_url, composed_url, variant, created_at FROM posters WHERE account_id = ? ORDER BY created_at DESC LIMIT 300',
      [accountId],
      (err, rows) => {
        if (err) reject(err);
        else resolve((rows || []).map(r => ({ ...r, imageUrl: r.image_url || '', composedUrl: r.composed_url || '' })));
      }
    );
  });
}

/**
 * 公共模板成品库：只出官方账号的预生成成品（与 admin.js 的 OFFICIAL_ACCOUNT_ID 同口径，
 * 可用 env OFFICIAL_ACCOUNT_ID 覆盖）。历史上不按账号过滤，导致用户自生成/早期历史记录
 * （如含「书写小贴士」残留的旧版式）混入模板页展示；用户自己的作品走 listPosters 按账号读取，不受此过滤影响。
 * 排序：优先已合成文字的成品，再按时间倒序
 */
function listLibraryPosters(theme, limit) {
  return new Promise((resolve, reject) => {
    const n = Math.max(1, Math.min(parseInt(limit, 10) || 12, 50));
    db.all(
      "SELECT id, theme, grade, title, source, image_url, composed_url, variant, created_at FROM posters WHERE theme = ? AND source = 'image' AND image_url != '' AND account_id = ? ORDER BY (composed_url != '') DESC, created_at DESC LIMIT " + n,
      [theme, process.env.OFFICIAL_ACCOUNT_ID || 'acc_16yue1j'],
      (err, rows) => {
        if (err) reject(err);
        else resolve((rows || []).map(r => ({ ...r, imageUrl: r.image_url || '', composedUrl: r.composed_url || '' })));
      }
    );
  });
}


/**
 * 公共模板成品库主题清单：与 listLibraryPosters 同口径（官方账号、image 源、有图），
 * 按主题聚合计数，供小程序手抄报入口页动态生成主题格（新主题入库即有入口，不必发版）。
 */
function listLibraryThemes() {
  return new Promise((resolve, reject) => {
    db.all(
      "SELECT theme, COUNT(*) AS cnt, SUM(CASE WHEN variant = 'lineart' THEN 1 ELSE 0 END) AS n_lineart, SUM(CASE WHEN variant = 'blank' THEN 1 ELSE 0 END) AS n_blank, SUM(CASE WHEN variant = 'color' THEN 1 ELSE 0 END) AS n_color FROM posters WHERE source = 'image' AND image_url != '' AND account_id = ? GROUP BY theme",
      [process.env.OFFICIAL_ACCOUNT_ID || 'acc_16yue1j'],
      (err, rows) => {
        if (err) reject(err);
        else resolve((rows || []).map(r => ({ theme: r.theme, count: r.cnt, variants: { color: r.n_color || 0, lineart: r.n_lineart || 0, blank: r.n_blank || 0 } })));
      }
    );
  });
}

/** 管理用：列出全部成品图（含 account_id），用于批量重合成 */
function allPostersForAdmin() {
  return new Promise((resolve, reject) => {
    db.all(
      "SELECT id, theme, title, source, image_url, composed_url, variant, account_id FROM posters ORDER BY created_at DESC",
      (err, rows) => {
        if (err) reject(err);
        else resolve((rows || []).map(r => ({
          id: r.id, theme: r.theme, title: r.title, source: r.source,
          imageUrl: r.image_url || '', composedUrl: r.composed_url || '',
          accountId: r.account_id || '', variant: r.variant || ''
        })));
      }
    );
  });
}

function getPoster(posterId, accountId) {
  return new Promise((resolve, reject) => {
    db.get(
      'SELECT * FROM posters WHERE id = ? AND account_id = ?',
      [posterId, accountId],
      (err, row) => {
        if (err) reject(err);
        else resolve(row ? { ...row, imageUrl: row.image_url || '', composedUrl: row.composed_url || '' } : null);
      }
    );
  });
}

function deletePoster(posterId, accountId) {
  return new Promise((resolve, reject) => {
    db.run(
      'DELETE FROM posters WHERE id = ? AND account_id = ?',
      [posterId, accountId],
      function (err) {
        if (err) return reject(err);
        if (this.changes <= 0) return resolve(false);
        // 同步删成品图 blob，防孤儿图堆积把磁盘写满（2026-11-21 教训：只删行不删图，残留 899 份/327MB）
        db.run(
          'DELETE FROM poster_blobs WHERE key IN (?, ?)',
          ['composed/' + posterId + '.jpg', 'composed/' + posterId + '.png'],
          (e2) => {
            if (e2) console.error('[DB] deletePoster blob cleanup failed:', e2.message);
            resolve(true);
          }
        );
      }
    );
  });
}

/**
 * 统计某账号当日 AI 生成的手抄报数量（仅统计 source = 'ai'，本地模板保存不占限额）
 */
function countPostersToday(accountId, startOfDay) {
  return new Promise((resolve, reject) => {
    db.get(
      "SELECT COUNT(*) AS n FROM posters WHERE account_id = ? AND source = 'ai' AND created_at >= ?",
      [accountId, startOfDay],
      (err, row) => {
        if (err) reject(err);
        else resolve(row ? row.n : 0);
      }
    );
  });
}

/**
 * 成品图二进制存储（base64），存放在持久卷上的 SQLite 中，
 * 不依赖容器临时文件系统（重启不丢）
 */
function putBlob(key, data) {
  return new Promise((resolve, reject) => {
    db.run(
      'INSERT INTO poster_blobs (key, data, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data, created_at = excluded.created_at',
      [key, data, Date.now()],
      (err) => (err ? reject(err) : resolve(true))
    );
  });
}

function getBlob(key) {
  return new Promise((resolve, reject) => {
    db.get('SELECT data FROM poster_blobs WHERE key = ?', [key], (err, row) => {
      if (err) reject(err);
      else resolve(row ? row.data : null);
    });
  });
}

/**
 * 更新海报的 composed_url（文字合成后的成品图）
 */
function updatePoster(posterId, accountId, data) {
  return new Promise((resolve, reject) => {
    const fields = [];
    const values = [];
    if (data.composedUrl !== undefined) { fields.push('composed_url = ?'); values.push(data.composedUrl || ''); }
    if (fields.length === 0) return resolve(false);
    values.push(posterId, accountId);
    db.run(
      'UPDATE posters SET ' + fields.join(', ') + ' WHERE id = ? AND account_id = ?',
      values,
      function(err) {
        if (err) reject(err);
        else resolve(this.changes > 0);
      }
    );
  });
}

function countImagesToday(accountId, startOfDay) {
  return new Promise((resolve, reject) => {
    db.get(
      "SELECT COUNT(*) AS n FROM posters WHERE account_id = ? AND source = 'image' AND created_at >= ?",
      [accountId, startOfDay],
      (err, row) => {
        if (err) reject(err);
        else resolve(row ? row.n : 0);
      }
    );
  });
}

/* ==================== 订阅消息提醒（reminder） ==================== */

/**
 * 登记一次订阅额度（+1）；openId 非空时同步更新该账号所有模板行的 open_id
 */
function addReminderQuota(accountId, templateId, openId) {
  const now = Date.now();
  return new Promise((resolve, reject) => {
    db.run(
      `INSERT INTO reminder_subs (account_id, template_id, open_id, quota, updated_at)
       VALUES (?, ?, ?, 1, ?)
       ON CONFLICT(account_id, template_id) DO UPDATE SET
         quota = quota + 1,
         open_id = CASE WHEN excluded.open_id != '' THEN excluded.open_id ELSE open_id END,
         updated_at = excluded.updated_at`,
      [accountId, templateId, openId || '', now],
      (err) => {
        if (err) return reject(err);
        if (openId) {
          db.run('UPDATE reminder_subs SET open_id = ? WHERE account_id = ?', [openId, accountId], () => {});
        }
        getReminderSub(accountId, templateId).then(resolve).catch(reject);
      }
    );
  });
}

/**
 * 记录账号 open_id（同步任务时带 code 换得）：为已知模板建占位行（quota 0），并刷新 open_id
 */
function touchReminderOpenid(accountId, openId, templateIds) {
  const now = Date.now();
  return new Promise((resolve, reject) => {
    db.serialize(() => {
      (templateIds || []).forEach(tid => {
        db.run(
          `INSERT OR IGNORE INTO reminder_subs (account_id, template_id, open_id, quota, updated_at)
           VALUES (?, ?, ?, 0, ?)`,
          [accountId, tid, openId, now]
        );
      });
      db.run(
        'UPDATE reminder_subs SET open_id = ?, updated_at = ? WHERE account_id = ?',
        [openId, now, accountId],
        (err) => (err ? reject(err) : resolve(true))
      );
    });
  });
}

function getReminderSub(accountId, templateId) {
  return new Promise((resolve, reject) => {
    db.get(
      'SELECT * FROM reminder_subs WHERE account_id = ? AND template_id = ?',
      [accountId, templateId],
      (err, row) => {
        if (err) reject(err);
        else resolve(row || null);
      }
    );
  });
}

function listReminderSubs(accountId) {
  return new Promise((resolve, reject) => {
    db.all(
      'SELECT * FROM reminder_subs WHERE account_id = ?',
      [accountId],
      (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      }
    );
  });
}

/** 原子扣减额度：quota>0 才扣，返回是否扣成功 */
function decReminderQuota(accountId, templateId) {
  return new Promise((resolve, reject) => {
    db.run(
      'UPDATE reminder_subs SET quota = quota - 1, updated_at = ? WHERE account_id = ? AND template_id = ? AND quota > 0',
      [Date.now(), accountId, templateId],
      function (err) {
        if (err) reject(err);
        else resolve(this.changes > 0);
      }
    );
  });
}

/** 强制设置额度（如微信返回 43101 用户未订阅/额度不一致时归零对齐） */
function setReminderQuota(accountId, templateId, quota) {
  return new Promise((resolve, reject) => {
    db.run(
      'UPDATE reminder_subs SET quota = ?, updated_at = ? WHERE account_id = ? AND template_id = ?',
      [quota, Date.now(), accountId, templateId],
      (err) => (err ? reject(err) : resolve(true))
    );
  });
}

/**
 * 按账号+日期覆盖同步任务镜像；同 task_key 已发过开始提醒的，保留 reminded_start 防止重复推送
 * @param {Array<{taskKey, childName, taskName, startTime, endTime, status}>} tasks
 */
function replaceReminderDayTasks(accountId, date, tasks) {
  const now = Date.now();
  return new Promise((resolve, reject) => {
    db.all(
      'SELECT task_key, reminded_start, reminded_pre_end, reminded_end FROM reminder_tasks WHERE account_id = ? AND date = ?',
      [accountId, date],
      (err, rows) => {
        if (err) return reject(err);
        const reminded = {};
        const remindedPreEnd = {}; const remindedEnd = {}; (rows || []).forEach(r => { if (r.reminded_start) reminded[r.task_key] = 1; if (r.reminded_pre_end) remindedPreEnd[r.task_key] = 1; if (r.reminded_end) remindedEnd[r.task_key] = 1; });
        db.serialize(() => {
          db.run('DELETE FROM reminder_tasks WHERE account_id = ? AND date = ?', [accountId, date]);
          const stmt = db.prepare(
            `INSERT INTO reminder_tasks
               (account_id, task_key, child_name, task_name, date, start_time, end_time, status, reminded_start, reminded_pre_end, reminded_end, lead_minutes, end_remind, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          );
          (tasks || []).forEach(t => {
            stmt.run([
              accountId, String(t.taskKey || ''), String(t.childName || '').slice(0, 50),
              String(t.taskName || '').slice(0, 100), date,
              String(t.startTime || ''), String(t.endTime || ''), String(t.status || ''),
              reminded[String(t.taskKey || '')] ? 1 : 0, remindedPreEnd[String(t.taskKey || '')] ? 1 : 0, remindedEnd[String(t.taskKey || '')] ? 1 : 0, Number(t.leadMinutes) || 10, t.endRemind ? 1 : 0, now
            ]);
          });
          stmt.finalize((e) => (e ? reject(e) : resolve(true)));
        });
      }
    );
  });
}

/** 开始提醒候选：某日未开始（todo）且未提醒过的任务 */
function markTaskPreEndReminded(id) { return new Promise((resolve, reject) => { db.run('UPDATE reminder_tasks SET reminded_pre_end = 1, updated_at = ? WHERE id = ?', [Date.now(), id], (err) => (err ? reject(err) : resolve(true))); }); } function markTaskEndReminded(id) { return new Promise((resolve, reject) => { db.run('UPDATE reminder_tasks SET reminded_end = 1, updated_at = ? WHERE id = ?', [Date.now(), id], (err) => (err ? reject(err) : resolve(true))); }); } function listPreEndCandidates(date) { return new Promise((resolve, reject) => { db.all("SELECT * FROM reminder_tasks WHERE date = ? AND end_time != '' AND end_remind = 1 AND reminded_pre_end = 0 AND status IN ('todo','doing') ORDER BY end_time ASC", [date], (err, rows) => (err ? reject(err) : resolve(rows || []))); }); } function listEndCandidates(date) { return new Promise((resolve, reject) => { db.all("SELECT * FROM reminder_tasks WHERE date = ? AND status = 'doing' AND reminded_end = 0 AND end_time != '' ORDER BY end_time ASC", [date], (err, rows) => (err ? reject(err) : resolve(rows || []))); }); } function listStartCandidates(date) {
  return new Promise((resolve, reject) => {
    db.all(
      "SELECT * FROM reminder_tasks WHERE date = ? AND status = 'todo' AND reminded_start = 0 AND start_time != '' ORDER BY start_time ASC",
      [date],
      (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      }
    );
  });
}

function markTaskReminded(id) {
  return new Promise((resolve, reject) => {
    db.run(
      'UPDATE reminder_tasks SET reminded_start = 1, updated_at = ? WHERE id = ?',
      [Date.now(), id],
      (err) => (err ? reject(err) : resolve(true))
    );
  });
}

/**
 * 未完成提醒汇总：某日仍有未完成（todo/doing）任务的账号
 * 返回 [{ account_id, n, first_name, first_child }]，first 为开始时间最早的一条
 */
function listUnfinishedByAccount(date) {
  return new Promise((resolve, reject) => {
    db.all(
      `SELECT account_id,
              COUNT(*) AS n,
              (SELECT task_name FROM reminder_tasks t2
                WHERE t2.account_id = t.account_id AND t2.date = t.date
                  AND t2.status IN ('todo', 'doing')
                ORDER BY t2.start_time ASC LIMIT 1) AS first_name,
              (SELECT child_name FROM reminder_tasks t3
                WHERE t3.account_id = t.account_id AND t3.date = t.date
                  AND t3.status IN ('todo', 'doing')
                ORDER BY t3.start_time ASC LIMIT 1) AS first_child,
                (SELECT COUNT(*) FROM reminder_tasks t4 WHERE t4.account_id = t.account_id AND t4.date = t.date AND t4.status = 'pending') AS p
       FROM reminder_tasks t
       WHERE date = ? AND status IN ('todo', 'doing')
       GROUP BY account_id`,
      [date],
      (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      }
    );
  });
}

function hasSentLog(accountId, kind, day) {
  return new Promise((resolve, reject) => {
    db.get(
      'SELECT 1 AS x FROM reminder_sent_log WHERE account_id = ? AND kind = ? AND day = ?',
      [accountId, kind, day],
      (err, row) => {
        if (err) reject(err);
        else resolve(!!row);
      }
    );
  });
}

function addSentLog(accountId, kind, day) {
  return new Promise((resolve, reject) => {
    db.run(
      'INSERT OR IGNORE INTO reminder_sent_log (account_id, kind, day, sent_at) VALUES (?, ?, ?, ?)',
      [accountId, kind, day, Date.now()],
      (err) => (err ? reject(err) : resolve(true))
    );
  });
}

/**
 * 保存某日的今日卡钩子与每日精选开关（按账号+日期覆盖）
 * @param {{topicQ?: string, scienceTitle?: string, band?: string}} hook
 */
function replaceReminderDailyHook(accountId, date, hook, dailyPush) {
  const h = hook || {};
  return new Promise((resolve, reject) => {
    db.run(
      `INSERT INTO reminder_daily_hooks (account_id, date, topic_q, science_title, band, daily_push, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, date) DO UPDATE SET
         topic_q = excluded.topic_q, science_title = excluded.science_title,
         band = excluded.band, daily_push = excluded.daily_push, updated_at = excluded.updated_at`,
      [accountId, date,
        String(h.topicQ || '').slice(0, 100), String(h.scienceTitle || '').slice(0, 100),
        String(h.band || '').slice(0, 10), dailyPush ? 1 : 0, Date.now()],
      (err) => (err ? reject(err) : resolve(true))
    );
  });
}


function upsertReminderPrefs(accountId, prefs) { const p = prefs || {}; const dailyTime = ['07:00','07:30','08:00'].indexOf(p.dailyTime) >= 0 ? p.dailyTime : '07:30'; const TIME_RE = /^\d{1,2}:\d{2}$/; const qs = TIME_RE.test(String(p.quietStart || '')) ? String(p.quietStart) : ''; const qe = TIME_RE.test(String(p.quietEnd || '')) ? String(p.quietEnd) : ''; return new Promise((resolve, reject) => { db.run(`INSERT INTO reminder_prefs (account_id, daily_time, quiet_start, quiet_end, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET daily_time = excluded.daily_time, quiet_start = excluded.quiet_start, quiet_end = excluded.quiet_end, updated_at = excluded.updated_at`, [accountId, dailyTime, qs, qe, Date.now()], (err) => (err ? reject(err) : resolve(true))); }); } function getReminderPrefs(accountId) { return new Promise((resolve, reject) => { db.get('SELECT * FROM reminder_prefs WHERE account_id = ?', [accountId], (err, row) => { if (err) reject(err); else resolve(row || null); }); }); } /** 某日开启了每日精选且同步了话题钩子的账号（早间推送目标） */
function listDailyPushTargets(date) {
  return new Promise((resolve, reject) => {
    db.all(
      "SELECT * FROM reminder_daily_hooks WHERE date = ? AND daily_push = 1 AND topic_q != ''",
      [date],
      (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      }
    );
  });
}

/** 清理过期镜像与流水（保留近 7 天流水防重复即可） */
function cleanupReminderData(beforeDate, beforeDay) {
  return new Promise((resolve) => {
    db.run('DELETE FROM reminder_tasks WHERE date < ?', [beforeDate], () => {
      db.run('DELETE FROM reminder_daily_hooks WHERE date < ?', [beforeDate], () => {
        db.run('DELETE FROM reminder_sent_log WHERE day < ?', [beforeDay], () => resolve(true));
      });
    });
  });
}

function createFeedback(f) { return new Promise((resolve, reject) => { db.run('INSERT INTO feedbacks (account_id, category, content, contact, app_version, created_at) VALUES (?, ?, ?, ?, ?, ?)', [f.accountId || '', f.category || '', f.content, f.contact || '', f.appVersion || '', Date.now()], function (err) { if (err) reject(err); else resolve(this.lastID); }); }); } function countFeedbacksSince(accountId, since) { return new Promise((resolve, reject) => { db.get('SELECT COUNT(*) AS n FROM feedbacks WHERE account_id = ? AND created_at >= ?', [accountId || '', since], (err, row) => { if (err) reject(err); else resolve(row ? row.n : 0); }); }); } function listFeedbacks(limit, offset) { const n = Math.max(1, Math.min(parseInt(limit, 10) || 50, 200)); const off = Math.max(0, parseInt(offset, 10) || 0); return new Promise((resolve, reject) => { db.all('SELECT id, account_id, category, content, contact, app_version, created_at FROM feedbacks ORDER BY created_at DESC LIMIT ? OFFSET ?', [n, off], (err, rows) => { if (err) reject(err); else resolve((rows || []).map(r => ({ id: r.id, accountId: r.account_id || '', category: r.category || '', content: r.content, contact: r.contact || '', appVersion: r.app_version || '', createdAt: r.created_at }))); }); }); } function getFamilyData(accountId) { return new Promise((resolve, reject) => { db.get('SELECT account_id, payload, updated_at FROM family_data WHERE account_id = ?', [accountId || ''], (err, row) => { if (err) reject(err); else resolve(row ? { accountId: row.account_id, payload: row.payload, updatedAt: row.updated_at } : null); }); }); }
function upsertFamilyData(accountId, payload, updatedAt) { return new Promise((resolve, reject) => { db.run('INSERT INTO family_data (account_id, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at', [accountId || '', payload, updatedAt || Date.now()], function (err) { if (err) reject(err); else resolve({ changes: this.changes }); }); }); }
function insertAnalyticsEvents(events) { return new Promise((resolve, reject) => { const list = Array.isArray(events) ? events : []; if (!list.length) return resolve(0); const ph = list.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(','); const params = []; list.forEach(ev => { params.push(ev.accountId || '', ev.childId || '', ev.sessionId || '', ev.event, ev.propsJson || '{}', ev.clientTs || 0, ev.serverTs || Date.now(), ev.appVersion || ''); }); db.run('INSERT INTO analytics_events (account_id, child_id, session_id, event, props, client_ts, server_ts, app_version) VALUES ' + ph, params, function (err) { if (err) reject(err); else resolve(this.changes); }); }); } function runSql(sql, params) { return new Promise((resolve, reject) => { db.run(sql, params || [], function (err) { if (err) reject(err); else resolve({ changes: this.changes, lastID: this.lastID }); }); }); } function getSql(sql, params) { return new Promise((resolve, reject) => { db.get(sql, params || [], (err, row) => { if (err) reject(err); else resolve(row || null); }); }); } function allSql(sql, params) { return new Promise((resolve, reject) => { db.all(sql, params || [], (err, rows) => { if (err) reject(err); else resolve(rows || []); }); }); } function close() {
  return new Promise((resolve, reject) => {
    if (db) {
      db.close((err) => {
        if (err) reject(err);
        else { db = null; resolve(); }
      });
    } else {
      resolve();
    }
  });
}

/**
 * 注销账号：删除该账号的全部数据（家长记录/试卷/手抄报及成品图）
 */
function deleteAccountData(accountId) {
  return new Promise((resolve, reject) => {
    db.serialize(() => {
      db.all('SELECT id FROM posters WHERE account_id = ?', [accountId], (err, rows) => {
        if (err) return reject(err);
        const ids = (rows || []).map(r => r.id);
        const keys = ['avatar:' + accountId];
        ids.forEach(id => { keys.push('composed/' + id + '.jpg', 'composed/' + id + '.png'); });
                // 逐表顺序删除：任一失败即 reject（P1-3 修复：中间表失败不再静默报成功，
        // 否则前端收到 ok:true 会清本机、用户以为服务端数据已删干净）
        const tables = [
          'posters', 'exams', 'reminder_subs', 'reminder_tasks',
          'reminder_sent_log', 'reminder_daily_hooks', 'analytics_events',
          'family_data', 'parent_records'
        ];
        let i = 0;
        const step = () => {
          if (i >= tables.length) {
            if (!keys.length) return resolve(true);
            const ph = keys.map(() => '?').join(',');
            return db.run('DELETE FROM poster_blobs WHERE key IN (' + ph + ')', keys, (e) => (e ? reject(e) : resolve(true)));
          }
          const t = tables[i++];
          db.run('DELETE FROM ' + t + ' WHERE account_id = ?', [accountId], (e) => {
            if (e) return reject(e);
            step();
          });
        };
        step();
      });
    });
  });
}

module.exports = {
  init, close,
  getUserByOpenId, getUserByPhone, upsertUser, updateUserName,
  saveSmsCode, verifySmsCode,
  getParentRecord, saveParentRecord, upsertParentProfile, isParentRegistered,
  createExam, listExams, getExam, getExamByCode, setExamCode, deleteExam, countExamsToday, migrateExams, createClassTask, getClassTaskByCode, hasClassTaskClaim, addClassTaskClaim, countClassTasksToday,
  updateExamReady, updateExamFailed, resetExamGenerating, countGeneratingExams, failStaleGeneratingExams, updateExamConfig,
  createPoster, listPosters, listLibraryPosters, listLibraryThemes, allPostersForAdmin, getPoster, deletePoster, updatePoster,
  putBlob, getBlob, createFeedback, countFeedbacksSince, listFeedbacks, insertAnalyticsEvents, runSql, getSql, allSql,
  getFamilyData, upsertFamilyData,
  deleteAccountData,
  countPostersToday, countImagesToday,
  addReminderQuota, touchReminderOpenid, getReminderSub, listReminderSubs,
  decReminderQuota, setReminderQuota,
  replaceReminderDayTasks, listStartCandidates, listPreEndCandidates, listEndCandidates, markTaskReminded, markTaskPreEndReminded, markTaskEndReminded, listUnfinishedByAccount,
  replaceReminderDailyHook, listDailyPushTargets, upsertReminderPrefs, getReminderPrefs,
  hasSentLog, addSentLog, cleanupReminderData
};
