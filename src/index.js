/**
 * 主入口
 */
const path = require('path');

// 手动加载 .env 文件（不依赖 dotenv 包）
const fs = require('fs');
const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, 'utf8').split('\n').forEach(line => {
    line = line.trim();
    if (line && !line.startsWith('#')) {
      const [key, ...valueParts] = line.split('=');
      if (key && valueParts.length > 0) {
        process.env[key.trim()] = valueParts.join('=').trim().replace(/^["']|["']$/g, '');
      }
    }
  });
}

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { config } = require('./config');
const db = require('./db');
const authRoutes = require('./routes/auth');
const examRoutes = require('./routes/exam');
const posterRoutes = require('./routes/poster');
const chatRoutes = require('./routes/chat');
const reminderRoutes = require('./routes/reminder'); const feedbackRoutes = require('./routes/feedback');
const homeworkRoutes = require('./routes/homework');
const weekendRoutes = require('./routes/weekend');
const storiesRoutes = require('./routes/stories'); const classTaskRoutes = require('./routes/class-task');
const welcomeRoutes = require('./routes/welcome');
const analyticsRoutes = require('./routes/analytics');
const familyRoutes = require('./routes/family');
const adminRoutes = require('./routes/admin');
const ttsRoutes = require('./routes/tts');
const { startReminderScheduler } = require('./reminder-scheduler');
const wxStats = require('./wx-stats');

const app = express();
const PORT = config.port;

// 中间件（必须在路由之前）
// crossOriginResourcePolicy 放开：小程序开发者工具的图片渲染器会遵循 CORP，
// same-origin 会导致 <image> 远程图空白（预览大图走原生生涯不受影响）
app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors());
app.use(express.json({ limit: '50mb' }));

/**
 * POST /api/poster/upload-composed
 * 上传合成海报：base64 存入数据库（持久卷），重启不丢
 * ext 可选 png/jpg（默认按 base64 魔数自动识别）
 */
app.post('/api/poster/upload-composed', (req, res) => {
  const { posterId, accountId, imageBase64 } = req.body;
  if (!posterId || !accountId || !imageBase64) {
    return res.status(400).json({ ok: false, msg: '缺少参数' });
  }
  const base64Data = imageBase64.replace(/^data:image\/\w+;base64,/, '');
  // 依据魔数识别类型：JPEG(FFD8) / PNG(89 50)
  let ext = String(req.body.ext || '').toLowerCase();
  if (ext !== 'jpg' && ext !== 'png') {
    const head = Buffer.from(base64Data.slice(0, 8), 'base64');
    ext = (head[0] === 0xFF && head[1] === 0xD8) ? 'jpg' : 'png';
  }
  const key = 'composed/' + posterId + '.' + ext;
  const url = '/api/poster/composed/' + posterId + '.' + ext;

  db.putBlob(key, base64Data)
    .then(() => db.updatePoster(posterId, accountId, { composedUrl: url }))
    .then(success => {
      if (success) res.json({ ok: true, composedUrl: url });
      else res.status(500).json({ ok: false, msg: '数据库更新失败（海报不存在?）' });
    })
    .catch(err => {
      console.error('[UPLOAD] 存储失败:', err.message);
      res.status(500).json({ ok: false, msg: err.message });
    });
});


// 健康检查
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// API 路由
app.use('/api/auth', authRoutes);
app.use('/api/exam', examRoutes);
app.use('/api/poster', posterRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/reminder', reminderRoutes);
app.use('/api/homework', homeworkRoutes);
app.use('/api/weekend', weekendRoutes);
app.use('/api/stories', storiesRoutes); app.use('/api/class-task', classTaskRoutes);
app.use('/api/welcome', welcomeRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/tts', ttsRoutes);
app.use('/api/family', familyRoutes);
app.use('/admin', express.static(path.join(__dirname, '..', 'public', 'admin'))); app.use('/api/admin', adminRoutes); app.use('/api', feedbackRoutes);
// 睡前故事音频静态托管：story-audio/<故事id>.mp3（AI 合成语音，文件带 ID3 标识）
app.use('/story-audio', express.static(path.join(__dirname, '..', 'story-audio'), { maxAge: '7d', immutable: true }));
// 首页欢迎宣传位图片静态托管：public/welcome/<文件名>（文件名带版本号，换图升名；不设 immutable 以便同名订正）
app.use('/welcome', express.static(path.join(__dirname, '..', 'public', 'welcome'), { maxAge: '1d' }));
// 英语打卡（PM-91）音频与配图静态托管：word-audio/<包>-<序号>.mp3（单词发音）、
// word-audio/<包>-<序号>-ex.mp3（例句发音）、word-audio/img/<包>-<序号>.png（词卡配图）；
// 发音为 AI 合成语音；文件名即词卡键、内容长期不变，故 immutable 长缓存
app.use('/word-audio', express.static(path.join(__dirname, '..', 'word-audio'), { maxAge: '7d', immutable: true }));

// 错误处理
app.use((err, req, res, next) => {
  // body 解析失败（非法/截断 JSON）返回 400 而非 500
  if (err.type === 'entity.parse.failed' || err.status === 400) {
    return res.status(400).json({ ok: false, msg: '请求体格式错误（非法 JSON）' });
  }
  console.error('[ERROR]', err.stack);
  res.status(500).json({ ok: false, msg: '服务器内部错误' });
});

// 启动服务
async function start() {
  try {
    await db.init();

    // 磁盘治理测量（2026-11-28，只读）：DB 文件大小、空页、各大表占用，日志前缀 [DBSIZE]，不改任何数据
    try {
      const fsd = require('fs');
      const dbDir = path.dirname(config.db.path);
      let diskFree = -1;
      try { const sf = fsd.statfsSync(dbDir); diskFree = sf.bavail * sf.bsize; } catch (e) {}
      const fileSize = fsd.statSync(config.db.path).size;
      let walSize = 0;
      try { walSize = fsd.statSync(config.db.path + '-wal').size; } catch (e) {}
      const pc = await db.getSql('PRAGMA page_count');
      const fc = await db.getSql('PRAGMA freelist_count');
      const ps = await db.getSql('PRAGMA page_size');
      console.log('[DBSIZE] file=' + fileSize + ' wal=' + walSize + ' pageCount=' + (pc && pc.page_count) + ' freelist=' + (fc && fc.freelist_count) + ' pageSize=' + (ps && ps.page_size) + ' diskFree=' + diskFree);
      const blobs = await db.getSql('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(data)),0) AS bytes FROM poster_blobs');
      console.log('[DBSIZE] poster_blobs n=' + (blobs && blobs.n) + ' bytes=' + (blobs && blobs.bytes));
      const pl = await db.getSql('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(content)),0)+COALESCE(SUM(LENGTH(config)),0) AS bytes FROM posters');
      console.log('[DBSIZE] posters n=' + (pl && pl.n) + ' textBytes=' + (pl && pl.bytes));
      const top = await db.allSql('SELECT account_id, COUNT(*) AS n FROM posters GROUP BY account_id ORDER BY n DESC LIMIT 8');
      console.log('[DBSIZE] posters by account: ' + (top || []).map(r => r.account_id + '=' + r.n).join(' '));
      const fam = await db.getSql('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(payload)),0) AS bytes FROM family_data');
      console.log('[DBSIZE] family_data n=' + (fam && fam.n) + ' bytes=' + (fam && fam.bytes));
      const ana = await db.getSql('SELECT COUNT(*) AS n FROM analytics_events');
      const exa = await db.getSql('SELECT COUNT(*) AS n FROM exams');
      const usr = await db.getSql('SELECT COUNT(*) AS n FROM users');
      console.log('[DBSIZE] analytics_events=' + (ana && ana.n) + ' exams=' + (exa && exa.n) + ' users=' + (usr && usr.n));
    } catch (e) {
      console.warn('[DBSIZE] 测量失败（不影响启动）:', e.message);
    }

    // PM-87：异步生成与进程脱钩后，上个进程中断遗留的 generating 记录不会自己完成，
    // 启动时统一置 failed 并写明原因，家长可在「我的试卷」里一键重试
    try {
      const stale = await db.failStaleGeneratingExams('服务重启，生成中断了，请点重试');
      if (stale > 0) console.log('[EXAM] 启动清扫：' + stale + ' 份中断的生成中试卷已置为失败待重试');
    } catch (e) {
      console.warn('[EXAM] 启动清扫失败（不影响启动）:', e.message);
    }

    startReminderScheduler();

    // 微信官方数据（流量主口径）：启动后延迟同步一次，之后每日 08:30 由调度 tick 触发；
    // 同步失败只记录状态供后台概览诚实展示，不影响服务启动
    wxStats.startWxStatsSync();

    app.listen(PORT, () => {
      console.log(`[SERVER] Running on http://localhost:${PORT}`);
      console.log(`[SERVER] Health: http://localhost:${PORT}/health`);
      console.log(`[SERVER] API: http://localhost:${PORT}/api/auth`);
      console.log(`[SERVER] WX_APPID: ${config.wx.appid || '(not set)'}`);
    });
  } catch (err) {
    console.error('[FATAL] Failed to start:', err.message);
    process.exit(1);
  }
}

start();
