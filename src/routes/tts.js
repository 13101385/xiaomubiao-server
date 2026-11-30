/**
 * 按需 TTS 路由（阿里云 NLS 短文本合成）
 *
 * POST /api/tts/speak   body: { accountId, text, voice?, rate? }
 *   - text：1–300 字（NLS 短文本上限）；voice 只接受 zhiyuan，rate 只接受 -200
 *   - 成功返回 audio/mpeg 字节流（内存直出，服务端零落盘）
 *   - 凭据：签发 NLS token 复用 SMS 同款 ALIYUN_ACCESS_KEY_ID / ALIYUN_ACCESS_KEY_SECRET
 *     （经 src/config.js 的 sms 段读取）；AppKey 只读环境变量 ALIYUN_NLS_APPKEY
 *     （config.nls.appKey），无默认值、无硬编码
 *   - 限流：每账号 30 次/分钟，内存固定窗口（口径同 src/routes/analytics.js 的防灌水计数）
 *   - 失败一律返回明确错误码（code + msg），前端据此降级，绝不返回假音频
 *
 * 机制参考：~/workspace/tools/aliyun-nls/nls_tts.py（仅参考 CreateToken 签名与合成接口机制；
 * 该脚本的本地凭据读取方式与写死的 AppKey 均不复用、不复制）
 */
const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const router = express.Router();
const { config } = require('../config');

const NLS_META_URL = 'https://nls-meta.cn-shanghai.aliyuncs.com/';
const NLS_TTS_URL = 'https://nls-gateway-cn-shanghai.aliyuncs.com/stream/v1/tts';
const VOICE = 'zhiyuan';
const RATE = -200; // 默认语速（与故事页知媛 -200 常驻口径一致）
const ALLOWED_RATES = [-300, -200, -100]; // 协调员订正（2026-11-30）：听写页语速慢／正常／快三档映射为 -300／-200／-100，后端须全接受，只认 -200 会拒掉两档；合成时按请求 rate 出声
const MAX_TEXT_LEN = 300;
const TTS_LIMIT = 30; // 每账号每分钟最多 30 次
const TTS_WINDOW_MS = 60 * 1000;
const TOKEN_SAFETY_MS = 10 * 60 * 1000; // token 提前 10 分钟视为过期（留足余量）

/* ---------- 内存 token 缓存（不落盘：后端磁盘实剩约 0.28MB） ---------- */
let tokenCache = { token: '', expiresAt: 0 };

/* ---------- 内存限流：accountId -> { count, windowStart } ---------- */
const ttsHits = new Map();

function rateExceeded(key) {
  const now = Date.now();
  const rec = ttsHits.get(key);
  if (!rec || now - rec.windowStart >= TTS_WINDOW_MS) {
    ttsHits.set(key, { count: 1, windowStart: now });
    return false;
  }
  rec.count += 1;
  return rec.count > TTS_LIMIT;
}

/** 阿里云 RPC 签名用 percent-encode（RFC3986：encodeURIComponent 再补 ! ' ( ) *） */
function percentEncode(s) {
  return encodeURIComponent(String(s)).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/** HMAC-SHA1 签名：stringToSign = POST&%2F&<编码后的排序查询串>，key = secret + '&' */
function signParams(params, secret) {
  const qs = Object.keys(params).sort().map(k => percentEncode(k) + '=' + percentEncode(params[k])).join('&');
  const stringToSign = 'POST&' + percentEncode('/') + '&' + percentEncode(qs);
  return crypto.createHmac('sha1', secret + '&').update(stringToSign, 'utf8').digest('base64');
}

/** 签发 NLS token（CreateToken，内存缓存，带过期时间） */
async function getNlsToken() {
  const now = Date.now();
  if (tokenCache.token && tokenCache.expiresAt > now + TOKEN_SAFETY_MS) return tokenCache.token;
  const accessKeyId = config.sms.accessKeyId;
  const accessKeySecret = config.sms.accessKeySecret;
  if (!accessKeyId || !accessKeySecret) {
    const err = new Error('未配置阿里云 AccessKey（ALIYUN_ACCESS_KEY_ID / ALIYUN_ACCESS_KEY_SECRET）');
    err.code = 'TTS_NOT_CONFIGURED';
    err.status = 503;
    throw err;
  }
  const params = {
    AccessKeyId: accessKeyId,
    Action: 'CreateToken',
    Version: '2019-02-28',
    Format: 'JSON',
    RegionId: 'cn-shanghai',
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    SignatureMethod: 'HMAC-SHA1',
    SignatureVersion: '1.0',
    SignatureNonce: crypto.randomUUID()
  };
  params.Signature = signParams(params, accessKeySecret);
  const res = await axios.post(NLS_META_URL, new URLSearchParams(params).toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 30000
  });
  const token = res.data && res.data.Token;
  if (!token || !token.Id || !token.ExpireTime) {
    const err = new Error('签发 NLS token 失败：上游未返回有效 token');
    err.code = 'TTS_TOKEN_FAILED';
    err.status = 502;
    throw err;
  }
  tokenCache = { token: token.Id, expiresAt: token.ExpireTime * 1000 };
  return tokenCache.token;
}

/** 调 NLS 短文本合成接口，返回 mp3 字节（Buffer，内存 only，不写盘） */
async function synthesize(text, token, rate) {
  const res = await axios.post(NLS_TTS_URL, {
    appkey: config.nls.appKey,
    token: token,
    text: text,
    format: 'mp3',
    sample_rate: 16000,
    voice: VOICE,
    volume: 50,
    speech_rate: rate,
    pitch_rate: 0
  }, {
    headers: { 'Content-Type': 'application/json' },
    responseType: 'arraybuffer',
    timeout: 60000,
    validateStatus: null
  });
  const ctype = String((res.headers && res.headers['content-type']) || '');
  if (res.status !== 200 || ctype.indexOf('audio') < 0) {
    const detail = Buffer.from(res.data || []).toString('utf8').slice(0, 300);
    const err = new Error('语音合成失败（上游 HTTP ' + res.status + '）' + (detail ? '：' + detail : ''));
    err.code = 'TTS_SYNTH_FAILED';
    err.status = 502;
    throw err;
  }
  return Buffer.from(res.data);
}

router.post('/speak', async (req, res) => {
  const body = req.body || {};
  const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  const voice = body.voice === undefined ? VOICE : body.voice;
  const rate = body.rate === undefined ? RATE : body.rate;

  if (!accountId) return res.status(400).json({ ok: false, code: 'INVALID_ACCOUNT', msg: '缺少 accountId' });
  if (!text) return res.status(400).json({ ok: false, code: 'INVALID_TEXT', msg: '缺少 text' });
  if (text.length > MAX_TEXT_LEN) return res.status(400).json({ ok: false, code: 'INVALID_TEXT', msg: 'text 最多 ' + MAX_TEXT_LEN + ' 字' });
  if (voice !== VOICE) return res.status(400).json({ ok: false, code: 'INVALID_VOICE', msg: '仅支持语音 zhiyuan' });
  if (ALLOWED_RATES.indexOf(Number(rate)) < 0) return res.status(400).json({ ok: false, code: 'INVALID_RATE', msg: '语速仅支持 -300／-200／-100' });

  // AppKey 缺失：端点整体不可用，503 明示（不走合成、不返回假音频）
  if (!config.nls.appKey) {
    return res.status(503).json({ ok: false, code: 'TTS_NOT_CONFIGURED', msg: '语音服务未配置（缺少 ALIYUN_NLS_APPKEY 环境变量）' });
  }

  if (rateExceeded(accountId)) {
    return res.status(429).json({ ok: false, code: 'RATE_LIMITED', msg: '语音请求太频繁了，请稍后再试' });
  }

  try {
    const token = await getNlsToken();
    const audio = await synthesize(text, token, Number(rate));
    res.set('Content-Type', 'audio/mpeg');
    res.set('Content-Length', String(audio.length));
    res.set('Cache-Control', 'no-store');
    res.send(audio);
  } catch (err) {
    console.error('[TTS] speak error:', err.message);
    const status = err.status || 500;
    const code = err.code || 'TTS_FAILED';
    res.status(status).json({ ok: false, code: code, msg: err.message || '语音合成失败，请稍后再试' });
  }
});

module.exports = router;
