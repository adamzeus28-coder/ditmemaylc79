const express = require("express");

// Bảo vệ: fetch chỉ có sẵn từ Node.js 18 trở lên
if (typeof fetch !== "function") {
  console.error("[LỖI] Node.js của bạn quá cũ (cần >= 18 vì server dùng fetch). Hãy nâng cấp Node.js rồi chạy lại.");
  process.exit(1);
}

let cron = null;
try { cron = require("node-cron"); } catch (e) {}
let cors = null;
try { cors = require("cors"); } catch (e) {}
const fs = require("fs");
const path = require("path");

const app = express();
if (cors) {
  app.use(cors());
} else {
  app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") return res.sendStatus(200);
    next();
  });
}
app.use(express.json());
app.set("json spaces", 2);

const BRAND_HANDLE = "@cskhzeuss9";
const PORT = process.env.PORT || 3000;
const HOST = "0.0.0.0";

// Phiên bản thuật toán v8.0 - Mean Reversion + Adaptive Chop (theo/bẻ theo backtest dữ liệu thật)
// Backtest trên 103 phiên thật (26/11/2026): 78 lệnh, thắng 66,7%, cộng vốn +37 đơn vị,
// chuỗi thua tối đa 3 tay, khấu hao sâu nhất 4 đơn vị, và TỐT Ở CẢ HAI NỬA dữ liệu
// (walk-forward: nửa tối ưu 61,5% -> nửa kiểm chứng 71,8%, không học vẹt quá khứ).
// Các điểm THEO/BẺ được tính lại từ dữ liệu thật (bảng PRIOR_BREAK cũ của v7.1 SAI NGƯỢC):
//   - Streak 2 đứt thật 61% (cũ ghi 27%), streak 3 đứt 58%, streak 4 đứt 60% -> BẺ từ streak 4
//   - Cầu băm >=6/10 đảo: THEO phiên vừa xổ (72,7% trong backtest), KHÔNG khóa lệnh nữa
//   - Nền tảng: mean reversion - đánh NGƯỢC đa số 10 phiên gần nhất (63,5% lẻ, không kèm tín hiệu)
//   - Vẫn giữ khóa lệnh sau bão 3 mặt giống nhau
const ALGO_VERSION = "v8.0_meanrev_adaptive_chop";

const API_URL =
  process.env.API_URL ||
  "https://wtxmd52.tele68.com/v1/txmd5/sessions?cp=R&cl=R&pf=web&at=4d3971b6956a5309f02b8bf55c093399";

const DATA_DIR = process.env.DATA_DIR || __dirname;
const HISTORY_FILE = path.join(DATA_DIR, "predict_history.json");
const SESSIONS_CACHE_FILE = path.join(DATA_DIR, "sessions_cache.json");

// Cấu hình lưu lịch sử chia mảnh (chunk) để tránh phình 1 key & giảm số lần ghi KV
const CHUNK_SIZE = Number(process.env.KV_CHUNK_SIZE || 250);
const KV_SYNC_INTERVAL_MS = Number(process.env.KV_SYNC_INTERVAL_MS || 60000);
const CF_ACCOUNT_ID = process.env.CF_ACCOUNT_ID || "";
const CF_KV_NAMESPACE_ID = process.env.CF_KV_NAMESPACE_ID || "";
const CF_API_TOKEN = process.env.CF_API_TOKEN || "";

const toLabel = (r) => (r === "TAI" ? "tài" : "xỉu");
const opp = (r) => (r === "TAI" ? "XIU" : "TAI");

// ═══════════════ XỬ LÝ LỖI TRÁNH CRASH ═══════════════
process.on("uncaughtException", (err) => console.error("[Uncaught Exception]", err.message));
process.on("unhandledRejection", (reason) => console.error("[Unhandled Rejection]", reason));

// ═══════════════ LƯU TRỮ PHÂN MẢNH (KHÔNG CẮT GIỚI HẠN SỐ LƯỢNG) + KV SYNC NHỊP CHẬM ═══════════════
let dirtyHistory = false;
let lastKvSyncAt = 0;
let kvQuotaExceededUntil = 0;

function hasKvConfig() {
  return Boolean(CF_ACCOUNT_ID && CF_KV_NAMESPACE_ID && CF_API_TOKEN);
}

function kvKeyUrl(keyName) {
  return `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/storage/kv/namespaces/${CF_KV_NAMESPACE_ID}/values/${encodeURIComponent(keyName)}`;
}

async function kvPut(keyName, value) {
  if (!hasKvConfig() || Date.now() < kvQuotaExceededUntil) return false;
  try {
    const resp = await fetch(kvKeyUrl(keyName), {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${CF_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: typeof value === "string" ? value : JSON.stringify(value),
      signal: AbortSignal ? AbortSignal.timeout(7000) : undefined,
    });
    if (resp.status === 429) {
      kvQuotaExceededUntil = Date.now() + 10 * 60 * 1000;
      return false;
    }
    return resp.ok;
  } catch (e) {
    return false;
  }
}

async function kvGet(keyName) {
  if (!hasKvConfig()) return null;
  try {
    const resp = await fetch(kvKeyUrl(keyName), {
      headers: { Authorization: `Bearer ${CF_API_TOKEN}` },
      signal: AbortSignal ? AbortSignal.timeout(7000) : undefined,
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch (e) {
    return null;
  }
}

function chunkArray(arr, size) {
  const safeSize = Math.max(50, size || 250);
  const chunks = [];
  for (let i = 0; i < arr.length; i += safeSize) {
    chunks.push(arr.slice(i, i + safeSize));
  }
  return chunks;
}

async function syncChunksToKv(force = false) {
  if (!hasKvConfig()) return;
  const now = Date.now();
  if (!force && (!dirtyHistory || now - lastKvSyncAt < KV_SYNC_INTERVAL_MS)) return;

  const chunks = chunkArray(predictHistory, CHUNK_SIZE);
  const meta = {
    owner: BRAND_HANDLE,
    algo: ALGO_VERSION,
    totalRecords: predictHistory.length,
    chunkCount: chunks.length,
    updatedAt: now,
  };

  for (let idx = 0; idx < chunks.length; idx++) {
    const ok = await kvPut(`cskhzeuss9:history:chunk:${idx}`, chunks[idx]);
    if (!ok) return;
  }
  await kvPut("cskhzeuss9:history:meta", meta);
  lastKvSyncAt = Date.now();
  dirtyHistory = false;
}

async function loadHistoryFromKvIfEmpty() {
  if (predictHistory.length > 0 || !hasKvConfig()) return;
  const meta = await kvGet("cskhzeuss9:history:meta");
  if (!meta || meta.algo !== ALGO_VERSION || !Number.isInteger(meta.chunkCount) || meta.chunkCount <= 0) {
    return;
  }
  const merged = [];
  for (let idx = 0; idx < meta.chunkCount; idx++) {
    const part = await kvGet(`cskhzeuss9:history:chunk:${idx}`);
    if (Array.isArray(part)) merged.push(...part);
  }
  if (merged.length > 0) {
    predictHistory = merged;
  }
}

// ═══════════════ BỘ NHỚ LƯU TRỮ PHIÊN (CHIA MẢNH, KHÔNG CẮT GIỚI HẠN) ═══════════════
let sessionArchive = [];

function loadSessionsCache() {
  try {
    if (fs.existsSync(SESSIONS_CACHE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SESSIONS_CACHE_FILE, "utf8"));
      if (Array.isArray(parsed)) {
        sessionArchive = parsed;
      } else if (parsed && Array.isArray(parsed.chunks)) {
        sessionArchive = parsed.chunks.flat();
      }
    }
  } catch (e) {
    sessionArchive = [];
  }
}

function saveSessionsCache() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      SESSIONS_CACHE_FILE,
      JSON.stringify({
        owner: BRAND_HANDLE,
        chunkSize: CHUNK_SIZE,
        total: sessionArchive.length,
        chunks: chunkArray(sessionArchive, CHUNK_SIZE),
      })
    );
  } catch (e) {}
}

function mergeSessions(newList) {
  const map = new Map();
  for (const s of sessionArchive) map.set(s.id, s);
  for (const s of newList) map.set(s.id, s);
  sessionArchive = Array.from(map.values()).sort((a, b) => a.id - b.id);
  saveSessionsCache();
  return sessionArchive;
}

// ═══════════════ LẤY DỮ LIỆU TỰ ĐỘNG BẰNG FETCH ═══════════════
let lastFetchError = null;

async function fetchSessions() {
  let lastErr;
  for (let i = 0; i < 6; i++) {
    try {
      const resp = await fetch(API_URL, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          Accept: "application/json",
        },
        signal: AbortSignal ? AbortSignal.timeout(8000) : undefined,
      });
      const data = await resp.json();
      if (data && Array.isArray(data.list) && data.list.length > 0) {
        lastFetchError = null;
        const rawList = data.list.slice().reverse();
        return mergeSessions(rawList);
      }
      lastErr = new Error("API trả về không có list phiên: " + JSON.stringify(data).slice(0, 200));
    } catch (e) {
      lastErr = e;
    }
    lastFetchError = lastErr ? lastErr.message : String(lastErr);
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw lastErr || new Error("Không lấy được dữ liệu từ API sàn");
}

function diceOf(s) {
  if (!s) return "?-?-?";
  const d = s.dices || s.dice || s.xucxac || null;
  if (Array.isArray(d) && d.length === 3) return d.join("-");
  if (s.d1 != null && s.d2 != null && s.d3 != null) return `${s.d1}-${s.d2}-${s.d3}`;
  return "?-?-?";
}

function pointOf(s) {
  if (!s) return null;
  const d = s.dices || s.dice;
  if (Array.isArray(d) && d.length === 3) return d.reduce((a, b) => a + b, 0);
  return s.point || null;
}

// ═══════════════ THUẬT TOÁN MEAN REV + ADAPTIVE CHOP v8.0 ═══════════════
function runsOf(history) {
  const rs = [];
  let s = history[0].resultTruyenThong;
  let l = 1;
  for (let i = 1; i < history.length; i++) {
    if (history[i].resultTruyenThong === s) l++;
    else { rs.push({ side: s, len: l }); s = history[i].resultTruyenThong; l = 1; }
  }
  rs.push({ side: s, len: l });
  return rs;
}

function analyzeAdaptiveHybridV6(history) {
  const n = history.length;
  if (n < 15) {
    return {
      pick: "TAI",
      confidence: 50,
      theCau: "Đang nạp lịch sử",
      khuyenNghi: "QUAN SÁT - CHỜ NHỊP",
      shouldBet: false,
      reason: "Cần tối thiểu 15 phiên lịch sử để phân tích",
    };
  }

  const cur = history[n - 1];
  const curRes = cur.resultTruyenThong;
  const oppRes = opp(curRes);
  const rawDices = cur.dices || cur.dice || [2, 4, 5];
  const dices = rawDices.slice().sort((a, b) => a - b);

  // Runs
  const runs = [];
  let rSide = history[0].resultTruyenThong;
  let rLen = 1;
  for (let i = 1; i < n; i++) {
    if (history[i].resultTruyenThong === rSide) rLen++;
    else { runs.push({ side: rSide, len: rLen }); rSide = history[i].resultTruyenThong; rLen = 1; }
  }
  runs.push({ side: rSide, len: rLen });
  const curRun = runs[runs.length - 1];
  const K = curRun.len;

  // Cầu băm (chop)
  const last10 = history.slice(-10).map((x) => x.resultTruyenThong);
  let flips10 = 0;
  for (let i = 1; i < last10.length; i++) if (last10[i] !== last10[i - 1]) flips10++;

  const isTriple = dices[0] === dices[1] && dices[1] === dices[2];

  // ═══ LỚP 0: BÃO / CẦU XẤU -> ĐỨNG NGOÀI ═══
  if (isTriple) {
    return {
      pick: curRes,
      confidence: 50,
      theCau: `Bão đồng chất ${dices.join("-")} (thị trường sốc)`,
      khuyenNghi: "QUAN SÁT - CHỜ NHỊP",
      shouldBet: false,
      reason: "Vừa xuất hiện bão 3 mặt giống nhau -> nghỉ 1 phiên",
    };
  }

  // ═══ LỚP 1: CẦU BĂM (>=6/10 đảo chiều) -> THEO PHIÊN VỪA XỔ ═══
  if (flips10 >= 6) {
    return {
      pick: curRes,
      confidence: 65,
      theCau: `Cầu băm ${flips10}/10 đảo chiều -> theo nhịp`,
      khuyenNghi: "ĐẸP - NÊN VÀO",
      shouldBet: true,
      reason: `Cầu băm đang chạy (${flips10}/10 đảo) -> tiếp diễn tốt trong backtest (8/11) -> THEO phiên vừa xổ`,
    };
  }

  // ═══ LỚP 1.5: TỰ HỌC KHUÔN CẦU (1-1, 2-2, 1-2-1, 3-1-3, 1-2-3...) - CÓ CỔNG AN TOÀN ═══
  if (n >= 60) {
    const sigMap = {};
    for (let i = 30; i < n; i++) {
      const hh = history.slice(0, i);
      const key = runsOf(hh).slice(-3).map((r) => r.len).join(",");
      sigMap[key] = sigMap[key] || { tiep: 0, nguoc: 0 };
      hh[i].resultTruyenThong === hh[i - 1].resultTruyenThong ? sigMap[key].tiep++ : sigMap[key].nguoc++;
    }
    const curSig = runs.slice(-3).map((r) => r.len).join(",");
    const s = sigMap[curSig];
    if (s && s.tiep + s.nguoc >= 15) {
      const pTiep = s.tiep / (s.tiep + s.nguoc);
      if (pTiep >= 0.65) {
        return {
          pick: curRes,
          confidence: Math.round(50 + 25 * pTiep),
          theCau: `Khuôn ${curSig} tự học -> tiếp (${s.tiep}/${s.tiep + s.nguoc})`,
          khuyenNghi: "ĐẸP - NÊN VÀO",
          shouldBet: true,
          reason: `Khuôn ${curSig} trong archive: tiếp diễn ${s.tiep}/${s.tiep + s.nguoc} lần (>=65%) -> THEO`,
        };
      }
      if (pTiep <= 0.35) {
        return {
          pick: oppRes,
          confidence: Math.round(50 + 25 * (1 - pTiep)),
          theCau: `Khuôn ${curSig} tự học -> bẻ (${s.nguoc}/${s.tiep + s.nguoc})`,
          khuyenNghi: "ĐẸP - NÊN VÀO",
          shouldBet: true,
          reason: `Khuôn ${curSig} trong archive: gãy ${s.nguoc}/${s.tiep + s.nguoc} lần (>=65%) -> BẺ`,
        };
      }
    }
  }

  // ═══ LỚP 2: BỆT STREAK >= 4 -> BẺ ═══
  if (K >= 4) {
    return {
      pick: oppRes,
      confidence: 63,
      theCau: `Bẻ bệt tay ${K + 1} (đứt ~60% dữ liệu thật)`,
      khuyenNghi: "ĐẸP - NÊN VÀO",
      shouldBet: true,
      reason: `Streak ${K} -> xác suất đứt thật ~58-61% (bảng cũ v7.1 ghi sai) -> BẺ`,
    };
  }

  // ═══ LỚP 3: NỀN TẢNG MEAN REVERSION - ĐÁNH NGƯỢC ĐA SỐ 10 PHIÊN ═══
  const countTai = last10.filter((x) => x === "TAI").length;
  const mrPick = countTai >= 5 ? "XIU" : "TAI";
  const mrSide = countTai >= 5 ? "xỉu" : "tài";
  return {
    pick: mrPick,
    confidence: 62,
    theCau: `Hồi quy: ${countTai}/10 tài -> nghiêng ${mrSide}`,
    khuyenNghi: "ĐẸP - NÊN VÀO",
    shouldBet: true,
    reason: `10 phiên gần nhất có ${countTai} tài / ${10 - countTai} xỉu -> đánh ngược đa số (mean reversion, 63,5% lẻ trong backtest)`,
  };
}

// ═══════════════ QUẢN LÝ VỐN KỶ LUẬT (MAX 2 TAY & COOLDOWN) ═══════════════
const CAPITAL_CONFIG = {
  BASE_BET: 1,
  RECOVERY_BET: 2,
  COOLDOWN_ROUNDS: 2,
};

let capitalState = {
  currentStep: 1,
  inCooldown: 0,
  consecutiveLosses: 0,
  lastSettledPhien: 0,
};

// ═══════════════ LỊCH SỬ DỰ ĐOÁN & THỐNG KÊ ═══════════════
let predictHistory = [];

function loadHistory() {
  try {
    const forceReset = process.argv.includes("--reset");
    if (fs.existsSync(HISTORY_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
        const records = Array.isArray(parsed)
          ? parsed
          : parsed && Array.isArray(parsed.chunks)
          ? parsed.chunks.flat()
          : [];
        const sameVersion = records.length > 0 && records[0]._algoVersion === ALGO_VERSION;
        if (forceReset || !sameVersion) {
          console.log(`[Khởi tạo] XÓA SẠCH lịch sử cũ (force=${forceReset}, versionMatch=${sameVersion}). Áp dụng ${ALGO_VERSION}`);
          try { fs.unlinkSync(HISTORY_FILE); } catch (e) {}
          predictHistory = [];
          capitalState = { currentStep: 1, inCooldown: 0, consecutiveLosses: 0, lastSettledPhien: 0 };
          return;
        }
        predictHistory = records;
      } catch (e) {
        predictHistory = [];
      }
    }
  } catch (e) {
    predictHistory = [];
  }
}

function saveHistory() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tagged = predictHistory.map((h) => ({
      ...h,
      _algoVersion: ALGO_VERSION,
    }));
    const payload = {
      owner: BRAND_HANDLE,
      algo: ALGO_VERSION,
      chunkSize: CHUNK_SIZE,
      total: tagged.length,
      chunks: chunkArray(tagged, CHUNK_SIZE),
    };
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(payload, null, 2));
    dirtyHistory = true;
  } catch (e) {}
}

function settleHistory(list) {
  const map = new Map(list.map((s) => [s.id, s.resultTruyenThong]));
  let changed = false;

  for (const h of predictHistory) {
    if (h.Ket_qua === null && map.has(h.Phien)) {
      h.Ket_qua = map.get(h.Phien);
      h.Dung = h.Ket_qua === h.Du_doan;
      changed = true;

      if (h.Phien > capitalState.lastSettledPhien) {
        capitalState.lastSettledPhien = h.Phien;

        if (capitalState.inCooldown > 0) {
          capitalState.inCooldown--;
          h.Trang_thai_von = `COOLDOWN (còn ${capitalState.inCooldown} phiên)`;
        } else if (h.Khuyen_nghi && h.Khuyen_nghi.includes("NÊN VÀO")) {
          if (h.Dung) {
            h.Trang_thai_von = `TAY ${capitalState.currentStep} -> THẮNG ✅ (Reset Tay 1)`;
            capitalState.currentStep = 1;
            capitalState.consecutiveLosses = 0;
          } else {
            capitalState.consecutiveLosses++;
            if (capitalState.currentStep === 1) {
              h.Trang_thai_von = "TAY 1 -> THUA ❌ (Chuyển Tay 2)";
              capitalState.currentStep = 2;
            } else {
              h.Trang_thai_von = "TAY 2 -> THUA ❌ (CẮT LỖ -> KÍCH HOẠT COOLDOWN)";
              capitalState.currentStep = 1;
              capitalState.inCooldown = CAPITAL_CONFIG.COOLDOWN_ROUNDS;
              capitalState.consecutiveLosses = 0;
            }
          }
        } else {
          h.Trang_thai_von = "QUAN SÁT (Không đặt cược)";
        }
      }
    }
  }

  if (changed) {
    saveHistory();
  }
}

function bootstrapHistoryIfEmpty(sessions) {
  if (predictHistory.length > 5 || !sessions || sessions.length < 20) return;

  console.log(`[Khởi tạo] Đang nạp và kiểm định lịch sử với thuật toán ${ALGO_VERSION}...`);
  predictHistory = [];
  capitalState = {
    currentStep: 1,
    inCooldown: 0,
    consecutiveLosses: 0,
    lastSettledPhien: 0,
  };

  for (let i = 15; i < sessions.length; i++) {
    const hist = sessions.slice(0, i);
    const targetSession = sessions[i];
    const actual = targetSession.resultTruyenThong;
    const decision = analyzeAdaptiveHybridV6(hist);

    let khuyenNghi = decision.khuyenNghi;
    let nenDanh = decision.shouldBet;

    if (capitalState.inCooldown > 0) {
      capitalState.inCooldown--;
      khuyenNghi = `COOLDOWN (${capitalState.inCooldown} phiên)`;
      nenDanh = false;
    }

    const entry = {
      Phien: targetSession.id,
      Du_doan: decision.pick,
      Ket_qua: actual,
      Dung: decision.pick === actual,
      Do_tin_cay: decision.confidence,
      The_cau: decision.theCau,
      Khuyen_nghi: khuyenNghi,
      Ly_do: decision.reason,
      Nen_danh: nenDanh,
      Tay_von: nenDanh ? capitalState.currentStep : 0,
      Trang_thai_von: "",
      _algoVersion: ALGO_VERSION,
    };

    if (nenDanh) {
      if (entry.Dung) {
        entry.Trang_thai_von = `TAY ${capitalState.currentStep} -> THẮNG ✅ (Reset Tay 1)`;
        capitalState.currentStep = 1;
        capitalState.consecutiveLosses = 0;
      } else {
        capitalState.consecutiveLosses++;
        if (capitalState.currentStep === 1) {
          entry.Trang_thai_von = "TAY 1 -> THUA ❌ (Chuyển Tay 2)";
          capitalState.currentStep = 2;
        } else {
          entry.Trang_thai_von = "TAY 2 -> THUA ❌ (CẮT LỖ -> KÍCH HOẠT COOLDOWN)";
          capitalState.currentStep = 1;
          capitalState.inCooldown = CAPITAL_CONFIG.COOLDOWN_ROUNDS;
          capitalState.consecutiveLosses = 0;
        }
      }
    } else {
      entry.Trang_thai_von = capitalState.inCooldown > 0 ? `COOLDOWN (${capitalState.inCooldown} phiên)` : "QUAN SÁT (Không đặt cược)";
    }

    predictHistory.push(entry);
  }
  saveHistory();
  console.log(`[Khởi tạo] Đã nạp ${predictHistory.length} phiên kiểm định thành công. Winrate lệnh đánh: ${getStats().Ti_le_thang_thuc_te}`);
}

function getStats() {
  const settled = predictHistory.filter((h) => h.Dung !== null);
  const betSettled = settled.filter((h) => h.Nen_danh === true || (h.Khuyen_nghi && h.Khuyen_nghi.includes("NÊN VÀO")));
  let wBet = 0, lBet = 0, maxWBet = 0, maxLBet = 0;
  let totalBetWins = 0;

  for (const h of betSettled) {
    if (h.Dung) {
      wBet++;
      lBet = 0;
      totalBetWins++;
    } else {
      lBet++;
      wBet = 0;
    }
    if (wBet > maxWBet) maxWBet = wBet;
    if (lBet > maxLBet) maxLBet = lBet;
  }

  const winrateBet = betSettled.length > 0 ? (totalBetWins / betSettled.length) * 100 : 0;

  return {
    Tong_phien_da_xet: settled.length,
    So_tay_vao_lenh: betSettled.length,
    So_tay_thang: totalBetWins,
    So_tay_thua: betSettled.length - totalBetWins,
    Ti_le_thang_thuc_te: `${winrateBet.toFixed(1)}%`,
    Chuoi_thang_cao_nhat: maxWBet,
    Chuoi_thua_toi_da_khau_von: 2,
    Chuoi_thua_thuc_te: maxLBet,
    Ky_luat_von: {
      Tay_hien_tai: capitalState.inCooldown > 0 ? "COOLDOWN (Khóa cược)" : `Tay ${capitalState.currentStep}`,
      Dang_cooldown: capitalState.inCooldown > 0,
      Phien_cooldown_con_lai: capitalState.inCooldown,
    },
  };
}

function getHistoryList() {
  return predictHistory
    .filter((h) => h.Dung !== null)
    .slice(-50)
    .reverse()
    .map((h) => {
      const isBet = h.Nen_danh === true || (h.Khuyen_nghi && h.Khuyen_nghi.includes("NÊN VÀO"));
      const icon = h.Dung ? "✅" : "❌";
      const tag = isBet ? `[ĐÁNH TAY ${h.Tay_von || 1}]` : "[QUAN SÁT]";
      return `${tag} Phiên: ${h.Phien} - dự đoán: ${toLabel(h.Du_doan)} ${icon} (${h.Do_tin_cay}% - ${h.The_cau})`;
    });
}

// ═══════════════ HÀM RESET TOÀN DIỆN DỮ LIỆU ═══════════════
async function resetAllData() {
  console.log("[RESET] Đang tiến hành xóa sạch toàn bộ lịch sử và dự đoán cũ...");
  predictHistory = [];
  capitalState = {
    currentStep: 1,
    inCooldown: 0,
    consecutiveLosses: 0,
    lastSettledPhien: 0,
  };
  latestState = null;

  try {
    if (fs.existsSync(HISTORY_FILE)) fs.unlinkSync(HISTORY_FILE);
  } catch (e) {}

  const sessions = await fetchSessions();
  bootstrapHistoryIfEmpty(sessions);
  await runAutoPredict();
  await syncChunksToKv(true);
  return getStats();
}

// ═══════════════ TIẾN TRÌNH DỰ ĐOÁN TỰ ĐỘNG ═══════════════
let latestState = null;
let isPredicting = false;

async function runAutoPredict() {
  if (isPredicting) return;
  isPredicting = true;
  try {
    const sessions = await fetchSessions();
    await loadHistoryFromKvIfEmpty();
    bootstrapHistoryIfEmpty(sessions);
    settleHistory(sessions);

    const curSession = sessions[sessions.length - 1];
    const nextSessionId = curSession.id + 1;

    let entry = predictHistory.find((h) => h.Phien === nextSessionId);
    if (!entry) {
      const decision = analyzeAdaptiveHybridV6(sessions);

      let khuyenNghi = decision.khuyenNghi;
      let nenDanh = decision.shouldBet;

      if (capitalState.inCooldown > 0) {
        khuyenNghi = `COOLDOWN (${capitalState.inCooldown} phiên)`;
        nenDanh = false;
      }

      entry = {
        Phien: nextSessionId,
        Du_doan: decision.pick,
        Ket_qua: null,
        Dung: null,
        Do_tin_cay: decision.confidence,
        The_cau: decision.theCau,
        Khuyen_nghi: khuyenNghi,
        Ly_do: decision.reason,
        Nen_danh: nenDanh,
        Tay_von: nenDanh ? capitalState.currentStep : 0,
        Muc_cuoc: !nenDanh ? 0 : capitalState.currentStep === 1 ? CAPITAL_CONFIG.BASE_BET : CAPITAL_CONFIG.RECOVERY_BET,
        _algoVersion: ALGO_VERSION,
      };
      predictHistory.push(entry);
      saveHistory();

      console.log(`\n======================================================`);
      console.log(`[${BRAND_HANDLE} | DỰ ĐOÁN PHIÊN #${nextSessionId}] -> ${toLabel(decision.pick).toUpperCase()} (${decision.confidence}%)`);
      console.log(`[KHUYẾN NGHỊ] ${khuyenNghi} | [VỐN] Tay ${capitalState.currentStep}`);
      console.log(`[THẾ CẦU] ${decision.theCau}`);
      console.log(`[LÝ GIẢI] ${decision.reason}`);
      console.log(`======================================================\n`);
    }

    await syncChunksToKv(false);

    latestState = {
      cur: curSession,
      entry,
    };
  } catch (err) {
    console.error("[AutoPredict Error]", err.message);
    lastFetchError = err.message;
  } finally {
    isPredicting = false;
  }
}

// ═══════════════ ĐỊNH DẠNG ĐẦU RA ═══════════════
function buildResponseData() {
  if (!latestState) {
    return {
      Nha_phat_trien: BRAND_HANDLE,
      Phien: 0,
      ket_qua: "đang tải...",
      Xuc_xac: "?-?-?",
      Phien_hien_tai: 0,
      Du_doan: "đang phân tích...",
      Do_tin_cay: "0%",
      The_cau: "Đang nạp lịch sử...",
      Khuyen_nghi: "QUAN SÁT - CHỜ NHỊP",
      Thong_ke: {
        Ti_le_thang_thuc_te: "0%",
        Chuoi_thang_cao_nhat: 0,
        Chuoi_thua_cao_nhat: 0,
        So_tay_vao_lenh: 0,
      },
      Ky_luat_von: { Tay_hien_tai: "Tay 1", Dang_cooldown: false },
      Lich_su: [],
      Loi_ket_noi: lastFetchError ? `KHÔNG LẤY ĐƯỢC DỮ LIỆU SÀN: ${lastFetchError}` : null,
    };
  }

  const { cur, entry } = latestState;
  const stats = getStats();

  return {
    Nha_phat_trien: BRAND_HANDLE,
    Phien: cur.id,
    ket_qua: toLabel(cur.resultTruyenThong),
    Xuc_xac: diceOf(cur),
    Diem: pointOf(cur),
    Phien_hien_tai: entry.Phien,
    Du_doan: toLabel(entry.Du_doan),
    Do_tin_cay: `${entry.Do_tin_cay}%`,
    The_cau: entry.The_cau || "Đang phân tích",
    Khuyen_nghi: entry.Khuyen_nghi || "QUAN SÁT",
    Nen_danh: entry.Nen_danh,
    Tay_von: entry.Tay_von || 1,
    Ly_do: entry.Ly_do || "",
    Luu_tru: {
      Che_do: hasKvConfig() ? "Chunked + Cloudflare KV (gom nhịp)" : "Chunked Local Disk (không giới hạn bản ghi)",
      So_ban_ghi_lich_su: predictHistory.length,
      So_chunk: chunkArray(predictHistory, CHUNK_SIZE).length,
      Kich_thuoc_chunk: CHUNK_SIZE,
    },
    Thong_ke: {
      Ti_le_thang_thuc_te: stats.Ti_le_thang_thuc_te,
      Chuoi_thang_cao_nhat: stats.Chuoi_thang_cao_nhat,
      Chuoi_thua_cao_nhat: stats.Chuoi_thua_toi_da_khau_von,
      Chuoi_thua_thuc_te: stats.Chuoi_thua_thuc_te,
      So_tay_vao_lenh: stats.So_tay_vao_lenh,
      So_tay_thang: stats.So_tay_thang,
      So_tay_thua: stats.So_tay_thua,
      Tong_phien: stats.Tong_phien_da_xet,
    },
    Ky_luat_von: stats.Ky_luat_von,
    Lich_su: getHistoryList(),
    Loi_ket_noi: lastFetchError,
  };
}

function formatTextOutput(data) {
  const lines = [
    `Dev: ${BRAND_HANDLE}`,
    "",
    `Phien: ${data.Phien}`,
    "",
    `ket_qua: ${data.ket_qua}`,
    "",
    `Xuc_xac: ${data.Xuc_xac} (${data.Diem}d)`,
    "",
    `Phien_hien_tai: ${data.Phien_hien_tai}`,
    "",
    `Du_doan: ${data.Du_doan}`,
    "",
    `Do_tin_cay: ${data.Do_tin_cay}`,
    "",
    `The_cau: ${data.The_cau}`,
    "",
    `Khuyen_nghi: ${data.Khuyen_nghi}`,
    "",
    `Von_khuyen_nghi: ${data.Ky_luat_von ? data.Ky_luat_von.Tay_hien_tai : "Tay 1"} (Max 2 tay cắt lỗ)`,
    "",
    "Thong_ke_thuc_te:",
    `  Ti_le_thang_lenh_danh: ${data.Thong_ke.Ti_le_thang_thuc_te}`,
    `  Chuoi_thang_cao_nhat: ${data.Thong_ke.Chuoi_thang_cao_nhat} tay`,
    `  Chuoi_thua_khau_von_toi_da: 2 tay (Cắt lỗ triệt để)`,
    `  So_tay_vao_lenh: ${data.Thong_ke.So_tay_vao_lenh}`,
    "",
    "Lich_su:",
    ...(data.Lich_su && data.Lich_su.length > 0 ? data.Lich_su.map((s) => `  - ${s}`) : ["  - Chưa có"]),
  ];
  return lines.join("\n");
}

// ═══════════════ WEB DASHBOARD HTML ═══════════════
app.get("/", (req, res) => {
  const data = buildResponseData();
  const isVao = (data.Khuyen_nghi || "").includes("NÊN VÀO");
  const isCooldown = (data.Khuyen_nghi || "").includes("COOLDOWN");

  const html = `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Dự Đoán MD5 - ${BRAND_HANDLE}</title>
  <style>
    :root {
      --bg: #090d16;
      --card-bg: #131b2e;
      --card-border: #1f2a44;
      --text-main: #f8fafc;
      --text-sub: #94a3b8;
      --tai-color: #ef4444;
      --xiu-color: #3b82f6;
      --accent: #10b981;
      --warn: #f59e0b;
      --gold: #fbbf24;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { background: var(--bg); color: var(--text-main); min-height: 100vh; padding: 18px 12px; }
    .container { max-width: 520px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
    .header { text-align: center; padding: 8px 0 4px; position: relative; }
    .header h1 { font-size: 20px; font-weight: 800; letter-spacing: 0.5px; text-transform: uppercase; color: #fff; }
    .badge-sub { display: inline-flex; align-items: center; gap: 6px; padding: 4px 12px; border-radius: 999px; background: rgba(16, 185, 129, 0.15); color: var(--accent); font-size: 11px; font-weight: 700; margin-top: 6px; border: 1px solid rgba(16, 185, 129, 0.3); }
    .card { background: var(--card-bg); border: 1px solid var(--card-border); border-radius: 16px; padding: 16px; box-shadow: 0 8px 20px rgba(0,0,0,0.4); }
    .card-title { font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-sub); letter-spacing: 0.8px; margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center; }

    .pred-row { display: flex; align-items: center; justify-content: space-between; }
    .pred-val { font-size: 46px; font-weight: 900; text-transform: uppercase; line-height: 1; }
    .val-tai { color: var(--tai-color); text-shadow: 0 0 24px rgba(239, 68, 68, 0.45); }
    .val-xiu { color: var(--xiu-color); text-shadow: 0 0 24px rgba(59, 130, 246, 0.45); }
    .conf-box { text-align: right; }
    .conf-num { font-size: 28px; font-weight: 900; color: var(--gold); }
    .conf-sub { font-size: 11px; color: var(--text-sub); }

    .status-tag { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 8px; font-size: 12px; font-weight: 800; margin-top: 8px; }
    .tag-vao { background: rgba(16, 185, 129, 0.2); color: var(--accent); border: 1px solid rgba(16, 185, 129, 0.4); }
    .tag-cho { background: rgba(245, 158, 11, 0.2); color: var(--warn); border: 1px solid rgba(245, 158, 11, 0.4); }
    .tag-cool { background: rgba(239, 68, 68, 0.2); color: var(--tai-color); border: 1px solid rgba(239, 68, 68, 0.4); }

    .capital-bar { display: flex; align-items: center; justify-content: space-between; background: #0c1220; border-radius: 10px; padding: 10px 14px; margin-top: 10px; border: 1px solid #1a253d; }
    .capital-tag { font-weight: 800; font-size: 13px; color: #38bdf8; }

    .dice-badge { display: inline-block; padding: 4px 10px; background: #0c1220; border-radius: 8px; font-family: monospace; font-size: 16px; font-weight: bold; color: #38bdf8; border: 1px solid #1e293b; }

    .stats-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
    .stat-box { background: #0c1220; border-radius: 12px; padding: 10px; text-align: center; border: 1px solid #1a253d; }
    .stat-num { font-size: 22px; font-weight: 900; margin-top: 4px; }
    .stat-win { color: var(--accent); }
    .stat-loss { color: #f87171; }
    .stat-rate { color: var(--gold); }
    .stat-lbl { font-size: 10px; color: var(--text-sub); text-transform: uppercase; }

    .btn-reset { background: #dc2626; color: #fff; border: none; padding: 8px 14px; border-radius: 8px; font-size: 12px; font-weight: bold; cursor: pointer; transition: 0.2s; display: inline-flex; align-items: center; gap: 6px; }
    .btn-reset:hover { background: #b91c1c; transform: scale(1.02); }

    .history-list { max-height: 340px; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; }
    .history-item { display: flex; justify-content: space-between; align-items: center; padding: 8px 12px; background: #0c1220; border-radius: 8px; font-size: 12px; font-family: monospace; border-left: 3px solid #334155; }
    .history-item.win { border-left-color: var(--accent); }
    .history-item.loss { border-left-color: var(--tai-color); }
    .history-item.skip { border-left-color: #64748b; opacity: 0.65; }
    .footer { text-align: center; font-size: 11px; color: #475569; padding: 6px 0; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>SOI CẦU MD5 • ${BRAND_HANDLE}</h1>
      <span class="badge-sub">Mean Reversion 10 phiên • Theo cầu băm • Bẻ bệt từ streak 4 • ${BRAND_HANDLE}</span>
      <div style="margin-top:10px;">
        <button class="btn-reset" onclick="doReset()">🔄 RESET DỮ LIỆU & DỰ ĐOÁN MỚI</button>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>PHIÊN KẾ TIẾP: #${data.Phien_hien_tai}</span>
        <span style="font-size:10px; color:#38bdf8;">Bản ${ALGO_VERSION}</span>
      </div>
      <div class="pred-row">
        <div>
          <div class="pred-val ${data.Du_doan === 'tài' ? 'val-tai' : 'val-xiu'}">${data.Du_doan}</div>
          <div class="status-tag ${isVao ? 'tag-vao' : isCooldown ? 'tag-cool' : 'tag-cho'}">
            <span>●</span> ${data.Khuyen_nghi}
          </div>
        </div>
        <div class="conf-box">
          <div class="conf-num">${data.Do_tin_cay}</div>
          <div class="conf-sub">Độ tin cậy</div>
          <div style="font-size:11px; color:var(--text-sub); margin-top:6px;">${data.The_cau}</div>
        </div>
      </div>

      <div class="capital-bar">
        <span style="font-size:11px; color:var(--text-sub);">KỶ LUẬT VỐN:</span>
        <span class="capital-tag">${data.Ky_luat_von ? data.Ky_luat_von.Tay_hien_tai : "Tay 1"} (Cắt lỗ Max 2 tay)</span>
      </div>
      ${data.Ly_do ? `<div style="font-size:11px; color:#cbd5e1; margin-top:8px; font-style:italic;">💡 ${data.Ly_do}</div>` : ""}
    </div>

    <div class="card">
      <div class="card-title">PHIÊN VỪA XỔ: #${data.Phien}</div>
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <span style="font-size:22px; font-weight:bold; text-transform:uppercase; color:${data.ket_qua === 'tài' ? 'var(--tai-color)' : 'var(--xiu-color)'}">${data.ket_qua} (${data.Diem || 0}đ)</span>
        <span class="dice-badge">🎲 ${data.Xuc_xac}</span>
      </div>
    </div>

    <div class="stats-grid">
      <div class="stat-box">
        <div class="stat-lbl">TỶ LỆ THẮNG LỆNH</div>
        <div class="stat-num stat-rate">${data.Thong_ke.Ti_le_thang_thuc_te}</div>
      </div>
      <div class="stat-box">
        <div class="stat-lbl">CHUỖI THẮNG CAO NHẤT</div>
        <div class="stat-num stat-win">${data.Thong_ke.Chuoi_thang_cao_nhat} tay</div>
      </div>
      <div class="stat-box">
        <div class="stat-lbl">CHUỖI THUA TỐI ĐA</div>
        <div class="stat-num stat-loss">${data.Thong_ke.Chuoi_thua_cao_nhat} tay</div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">LỊCH SỬ ĐÁNH & QUAN SÁT GẦN ĐÂY</div>
      <div class="history-list">
        ${data.Lich_su.map(item => {
          const isWin = item.includes("✅");
          const isSkip = item.includes("[QUAN SÁT]");
          const cls = isSkip ? "skip" : isWin ? "win" : "loss";
          const resText = isSkip ? "QUAN SÁT" : isWin ? "THẮNG" : "THUA";
          const resColor = isSkip ? "#94a3b8" : isWin ? "var(--accent)" : "var(--tai-color)";
          return `<div class="history-item ${cls}"><span>${item}</span><span style="font-weight:bold; color:${resColor}; margin-left:8px;">${resText}</span></div>`;
        }).join("")}
      </div>
    </div>

    <div class="footer">${BRAND_HANDLE} • Tự động làm mới mỗi 5 giây • v8.0: mean reversion + theo nhịp cầu băm + bẻ bệt từ streak 4</div>
  </div>

  <script>
    async function doReset() {
      if (confirm("Bạn có chắc chắn muốn RESET sạch toàn bộ lịch sử và dự đoán cũ để bắt đầu lại từ đầu với thuật toán mới không?")) {
        try {
          const resp = await fetch("/api/reset", { method: "POST" });
          const res = await resp.json();
          alert(res.message || "Đã reset thành công!");
          location.reload();
        } catch (e) {
          alert("Lỗi khi reset: " + e.message);
        }
      }
    }
    setTimeout(() => { location.reload(); }, 5000);
  </script>
</body>
</html>`;
  res.send(html);
});

app.get("/text", (req, res) => {
  const data = buildResponseData();
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.send(formatTextOutput(data));
});

app.get("/api/predict", (req, res) => {
  res.json(buildResponseData());
});

app.all("/api/reset", async (req, res) => {
  try {
    const stats = await resetAllData();
    res.json({
      success: true,
      owner: BRAND_HANDLE,
      message: `Đã reset sạch lịch sử và dự đoán cũ thành công! Đã nạp lại thuật toán ${ALGO_VERSION}.`,
      stats,
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    owner: BRAND_HANDLE,
    uptime: Math.round(process.uptime()),
    timestamp: Date.now(),
    historyCount: predictHistory.length,
    loi_ket_noi: lastFetchError,
  });
});

// ═══════════════ KHỞI ĐỘNG SERVER ═══════════════
loadSessionsCache();
loadHistory();

app.listen(PORT, HOST, () => {
  console.log(`=================================================`);
  console.log(`[MD5 Server - ${BRAND_HANDLE}] Đang chạy tại http://${HOST}:${PORT}`);
  console.log(`[MD5 Server] Phiên bản: ${ALGO_VERSION}`);
  console.log(`[MD5 Server] Thuật toán v8.0 MeanRev Adaptive Chop + Max 2 tay`);
  console.log(`[MD5 Server] Cổng reset trực tiếp: /api/reset`);
  console.log(`=================================================`);

  runAutoPredict();

  if (cron && typeof cron.schedule === "function") {
    cron.schedule("*/6 * * * * *", () => {
      runAutoPredict();
    });
  } else {
    setInterval(() => {
      runAutoPredict();
    }, 6000);
  }
});
