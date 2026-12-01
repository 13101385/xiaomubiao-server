/**
 * 睡前故事目录下发（PM-218，2026-11-29）
 *
 * GET /api/stories → { ok, dataVersion, generatedAt, total, stories }
 * 数据源：src/data/stories.json（由前端 utils/stories.js 的 STORIES 生成）。
 * 文件按 mtime 热加载，更新文件后无需改代码、无需重启（Railway 推文件即热加载）。
 * 前端远程优先＋打包兜底＋6h 节流：接口不可用时小程序照常读包内 113 篇。
 * 音频不走本接口：仍走 /story-audio/<id>.mp3 静态托管。
 */
const express = require('express');
const fs = require('fs');
const path = require('path');

const router = express.Router();

const DATA_FILE = process.env.STORIES_DATA_FILE || path.join(__dirname, '..', 'data', 'stories.json');

let cache = null; // { mtimeMs, raw }

function loadData() {
  try {
    const st = fs.statSync(DATA_FILE);
    if (!cache || cache.mtimeMs !== st.mtimeMs) {
      cache = { mtimeMs: st.mtimeMs, raw: JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) };
    }
    return cache.raw;
  } catch (e) {
    return null;
  }
}

router.get('/', (req, res) => {
  const raw = loadData();
  if (!raw || !Array.isArray(raw.stories) || !raw.stories.length) {
    return res.status(503).json({ ok: false, code: 'STORIES_DATA_MISSING', msg: '故事目录暂不可用' });
  }
  const stories = raw.stories.filter(s => s && typeof s.id === 'string' && s.id
    && typeof s.title === 'string' && s.title && typeof s.band === 'string' && s.band)
    .map(s => ({
      id: s.id, band: s.band, title: s.title,
      emoji: typeof s.emoji === 'string' ? s.emoji : '',
      minutes: Number(s.minutes) || 0,
      intro: typeof s.intro === 'string' ? s.intro : '',
      audioUrl: typeof s.audioUrl === 'string' ? s.audioUrl : '',
      paragraphs: Array.isArray(s.paragraphs) ? s.paragraphs : [],
      moral: typeof s.moral === 'string' ? s.moral : '',
      discuss: Array.isArray(s.discuss) ? s.discuss : []
    }));
  if (!stories.length) {
    return res.status(503).json({ ok: false, code: 'STORIES_DATA_MISSING', msg: '故事目录暂不可用' });
  }
  res.set('Cache-Control', 'public, max-age=1800');
  res.json({
    ok: true,
    dataVersion: raw.dataVersion || '',
    generatedAt: raw.generatedAt || '',
    total: stories.length,
    stories
  });
});

module.exports = router;
module.exports._internals = { loadData };
