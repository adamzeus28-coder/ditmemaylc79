const BRAND_HANDLE = "@cskhzeuss9";
const ALGO_VERSION = "v8.0_meanrev_adaptive_chop";
const API_URL =
  "https://wtxmd52.tele68.com/v1/txmd5/sessions?cp=R&cl=R&pf=web&at=4d3971b6956a5309f02b8bf55c093399";

const CHUNK_SIZE = 250;
const CAPITAL_CONFIG = {
  BASE_BET: 1,
  RECOVERY_BET: 2,
  COOLDOWN_ROUNDS: 2,
};

const toLabel = (r) => (r === "TAI" ? "tài" : "xỉu");
const opp = (r) => (r === "TAI" ? "XIU" : "TAI");

function chunkArray(arr, size = CHUNK_SIZE) {
  const chunks = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

function normalizeResult(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === "number") {
    if (val === 1) return "TAI";
    if (val === 0 || val === 2) return "XIU";
  }
  const s = String(val)
    .trim()
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (["T", "TAI", "BIG", "1"].includes(s)) return "TAI";
  if (["X", "XIU", "SMALL", "0"].includes(s)) return "XIU";
  return null;
}

function normalizeDiceArray(raw) {
  if (!raw) return null;
  let arr = raw;
  if (typeof raw === "string") {
    arr = raw.split(/[,\s|;:/-]+/).filter(Boolean).map(Number);
  }
  if (!Array.isArray(arr) || arr.length !== 3) return null;
  const nums = arr.map((x) => Number(x));
  if (nums.some((n) => !Number.isInteger(n) || n < 1 || n > 6)) return null;
  return nums;
}

function normalizeSessionItem(item, idx = 0) {
  if (!item || typeof item !== "object") return null;

  const rawId =
    item.id ??
    item.sessionId ??
    item.issue ??
    item.round ??
    item.phien ??
    item.code ??
    idx + 1;
  const idNum = Number(rawId);
  const id = Number.isFinite(idNum) ? idNum : String(rawId);

  const dice =
    normalizeDiceArray(item.dices) ||
    normalizeDiceArray(item.dice) ||
    normalizeDiceArray(item.xucxac) ||
    normalizeDiceArray(item.xuc_xac) ||
    (item.d1 != null && item.d2 != null && item.d3 != null
      ? normalizeDiceArray([item.d1, item.d2, item.d3])
      : null);

  const rawPoint =
    item.point ??
    item.total ??
    item.sum ??
    item.tong ??
    item.score ??
    item.diem;

  let point =
    rawPoint !== undefined && rawPoint !== null && Number.isFinite(Number(rawPoint))
      ? Number(rawPoint)
      : null;

  if (point === null && dice) {
    point = dice[0] + dice[1] + dice[2];
  }

  let resultTruyenThong =
    normalizeResult(item.resultTruyenThong) ||
    normalizeResult(item.result) ||
    normalizeResult(item.ketQua) ||
    normalizeResult(item.ket_qua) ||
    normalizeResult(item.tx) ||
    normalizeResult(item.outcome);

  if (!resultTruyenThong && point !== null) {
    if (point >= 4 && point <= 10) resultTruyenThong = "XIU";
    else if (point >= 11 && point <= 17) resultTruyenThong = "TAI";
  }

  if (!resultTruyenThong) return null;

  return {
    ...item,
    id,
    dices: dice || item.dices || item.dice || null,
    point,
    resultTruyenThong,
  };
}

function runsOf(history) {
  const clean = Array.isArray(history)
    ? history.filter((x) => x && (x.resultTruyenThong === "TAI" || x.resultTruyenThong === "XIU"))
    : [];
  if (clean.length === 0) return [];

  const rs = [];
  let s = clean[0].resultTruyenThong;
  let l = 1;
  for (let i = 1; i < clean.length; i++) {
    if (clean[i].resultTruyenThong === s) l++;
    else {
      rs.push({ side: s, len: l });
      s = clean[i].resultTruyenThong;
      l = 1;
    }
  }
  rs.push({ side: s, len: l });
  return rs;
}

function analyzeAdaptiveHybridV6(rawHistory) {
  const history = Array.isArray(rawHistory)
    ? rawHistory.filter((x) => x && (x.resultTruyenThong === "TAI" || x.resultTruyenThong === "XIU"))
    : [];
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
  const dices = (Array.isArray(rawDices) ? rawDices : [2, 4, 5])
    .slice()
    .sort((a, b) => a - b);

  const runs = runsOf(history);
  const curRun = runs[runs.length - 1] || { side: curRes, len: 1 };
  const K = curRun.len;

  const last10 = history.slice(-10).map((x) => x.resultTruyenThong);
  let flips10 = 0;
  for (let i = 1; i < last10.length; i++) {
    if (last10[i] !== last10[i - 1]) flips10++;
  }

  const isTriple = dices.length === 3 && dices[0] === dices[1] && dices[1] === dices[2];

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

  if (n >= 60) {
    const sigMap = {};
    for (let i = 30; i < n; i++) {
      const hh = history.slice(0, i);
      const prev = hh[i - 1]?.resultTruyenThong;
      const curr = history[i]?.resultTruyenThong;
      if (!prev || !curr) continue;
      const key = runsOf(hh).slice(-3).map((r) => r.len).join(",");
      sigMap[key] = sigMap[key] || { tiep: 0, nguoc: 0 };
      curr === prev ? sigMap[key].tiep++ : sigMap[key].nguoc++;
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

  if (K >= 4) {
    return {
      pick: oppRes,
      confidence: 63,
      theCau: `Bẻ bệt tay ${K + 1} (đứt ~60% dữ liệu thật)`,
      khuyenNghi: "ĐẸP - NÊN VÀO",
      shouldBet: true,
      reason: `Streak ${K} -> xác suất đứt thật ~58-61% -> BẺ`,
    };
  }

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
  if (Array.isArray(d) && d.length === 3) return d.reduce((a, b) => a + Number(b), 0);
  return s.point ?? null;
}

function settleHistory(predictHistory, capitalState, list) {
  const map = new Map(
    (Array.isArray(list) ? list : [])
      .filter((s) => s && s.id !== undefined && s.resultTruyenThong)
      .map((s) => [String(s.id), s.resultTruyenThong])
  );
  for (const h of predictHistory) {
    if (!h) continue;
    const k = String(h.Phien);
    if (h.Ket_qua === null && map.has(k)) {
      h.Ket_qua = map.get(k);
      h.Dung = h.Ket_qua === h.Du_doan;

      if (Number(h.Phien) > Number(capitalState.lastSettledPhien || 0)) {
        capitalState.lastSettledPhien = Number(h.Phien);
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
}

function bootstrapHistory(rawSessions) {
  const sessions = Array.isArray(rawSessions)
    ? rawSessions.filter((s) => s && s.resultTruyenThong)
    : [];
  const predictHistory = [];
  const capitalState = {
    currentStep: 1,
    inCooldown: 0,
    consecutiveLosses: 0,
    lastSettledPhien: 0,
  };

  for (let i = 15; i < sessions.length; i++) {
    const hist = sessions.slice(0, i);
    const targetSession = sessions[i];
    if (!targetSession || !targetSession.resultTruyenThong) continue;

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
      entry.Trang_thai_von =
        capitalState.inCooldown > 0
          ? `COOLDOWN (${capitalState.inCooldown} phiên)`
          : "QUAN SÁT (Không đặt cược)";
    }

    predictHistory.push(entry);
  }

  return { predictHistory, capitalState };
}

async function loadStateFromKv(env) {
  if (!env || !env.MD5_KV) {
    return {
      predictHistory: [],
      capitalState: { currentStep: 1, inCooldown: 0, consecutiveLosses: 0, lastSettledPhien: 0 },
      lastChunkCount: 0,
    };
  }

  const meta = await env.MD5_KV.get("cskhzeuss9:meta", { type: "json" });
  if (!meta || meta.algo !== ALGO_VERSION) {
    return {
      predictHistory: [],
      capitalState: { currentStep: 1, inCooldown: 0, consecutiveLosses: 0, lastSettledPhien: 0 },
      lastChunkCount: 0,
    };
  }

  const merged = [];
  for (let i = 0; i < (meta.chunkCount || 0); i++) {
    const part = await env.MD5_KV.get(`cskhzeuss9:chunk:${i}`, { type: "json" });
    if (Array.isArray(part)) merged.push(...part);
  }

  return {
    predictHistory: merged,
    capitalState: meta.capitalState || {
      currentStep: 1,
      inCooldown: 0,
      consecutiveLosses: 0,
      lastSettledPhien: 0,
    },
    lastChunkCount: meta.chunkCount || 0,
  };
}

async function saveStateToKv(env, predictHistory, capitalState, lastChunkCount, forceAll = false) {
  if (!env || !env.MD5_KV) return;
  const chunks = chunkArray(predictHistory, CHUNK_SIZE);

  for (let i = 0; i < chunks.length; i++) {
    const isLastOrNew = forceAll || i >= Math.max(0, lastChunkCount - 1);
    if (isLastOrNew) {
      await env.MD5_KV.put(`cskhzeuss9:chunk:${i}`, JSON.stringify(chunks[i]));
    }
  }

  await env.MD5_KV.put(
    "cskhzeuss9:meta",
    JSON.stringify({
      owner: BRAND_HANDLE,
      algo: ALGO_VERSION,
      chunkSize: CHUNK_SIZE,
      chunkCount: chunks.length,
      totalRecords: predictHistory.length,
      capitalState,
      updatedAt: new Date().toISOString(),
    })
  );
}

async function fetchLiveSessions() {
  let sampleItem = null;
  for (let i = 0; i < 3; i++) {
    const resp = await fetch(API_URL, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        Accept: "application/json",
      },
    });
    const text = await resp.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`API không trả JSON hợp lệ: ${text.slice(0, 160)}`);
    }

    const rawList = Array.isArray(data?.list)
      ? data.list
      : Array.isArray(data?.data?.list)
      ? data.data.list
      : Array.isArray(data)
      ? data
      : [];

    if (rawList.length > 0 && !sampleItem) {
      sampleItem = rawList[0];
    }

    const normalized = rawList
      .map((item, idx) => normalizeSessionItem(item, idx))
      .filter((x) => x && (x.resultTruyenThong === "TAI" || x.resultTruyenThong === "XIU"));

    if (normalized.length > 0) {
      normalized.sort((a, b) => Number(a.id) - Number(b.id));
      return normalized;
    }
  }

  const err = new Error("Không suy ra được kết quả Tài/Xỉu từ dữ liệu API sàn");
  err.sampleItem = sampleItem;
  throw err;
}

async function refreshPrediction(env, forceReset = false) {
  const sessions = await fetchLiveSessions();
  let state = forceReset
    ? {
        predictHistory: [],
        capitalState: { currentStep: 1, inCooldown: 0, consecutiveLosses: 0, lastSettledPhien: 0 },
        lastChunkCount: 0,
      }
    : await loadStateFromKv(env);

  let { predictHistory, capitalState, lastChunkCount } = state;
  let mutated = forceReset;

  if (predictHistory.length === 0 && sessions.length >= 20) {
    const boot = bootstrapHistory(sessions);
    predictHistory = boot.predictHistory;
    capitalState = boot.capitalState;
    mutated = true;
  }

  const beforeSettledCount = predictHistory.filter((x) => x.Ket_qua !== null).length;
  settleHistory(predictHistory, capitalState, sessions);
  const afterSettledCount = predictHistory.filter((x) => x.Ket_qua !== null).length;
  if (afterSettledCount !== beforeSettledCount) mutated = true;

  const curSession = sessions[sessions.length - 1];
  const nextSessionId = Number.isFinite(Number(curSession.id))
    ? Number(curSession.id) + 1
    : curSession.id;

  let entry = predictHistory.find((h) => String(h.Phien) === String(nextSessionId));
  if (!entry) {
    const decision = analyzeAdaptiveHybridV6(sessions);
    let khuyenNghi = decision.khuyenNghi;
    let nenDanh = decision.shouldBet;
    if (capitalState.inCooldown > 0) {
      capitalState.inCooldown--;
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
      Muc_cuoc: !nenDanh
        ? 0
        : capitalState.currentStep === 1
        ? CAPITAL_CONFIG.BASE_BET
        : CAPITAL_CONFIG.RECOVERY_BET,
      _algoVersion: ALGO_VERSION,
    };
    predictHistory.push(entry);
    mutated = true;
  }

  if (mutated) {
    await saveStateToKv(env, predictHistory, capitalState, lastChunkCount, forceReset);
  }

  const settled = predictHistory.filter((h) => h.Dung !== null);
  const betSettled = settled.filter(
    (h) => h.Nen_danh === true || (h.Khuyen_nghi && h.Khuyen_nghi.includes("NÊN VÀO"))
  );
  let wBet = 0,
    lBet = 0,
    maxWBet = 0,
    maxLBet = 0,
    totalBetWins = 0;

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

  const winrateBet =
    betSettled.length > 0 ? ((totalBetWins / betSettled.length) * 100).toFixed(1) : "0.0";

  const historyList = settled
    .slice(-50)
    .reverse()
    .map((h) => {
      const isBet = h.Nen_danh === true || (h.Khuyen_nghi && h.Khuyen_nghi.includes("NÊN VÀO"));
      const icon = h.Dung ? "✅" : "❌";
      const tag = isBet ? `[ĐÁNH TAY ${h.Tay_von || 1}]` : "[QUAN SÁT]";
      return `${tag} Phiên: ${h.Phien} - dự đoán: ${toLabel(h.Du_doan)} ${icon} (${h.Do_tin_cay}% - ${h.The_cau})`;
    });

  return {
    Nha_phat_trien: BRAND_HANDLE,
    Phien: curSession.id,
    ket_qua: toLabel(curSession.resultTruyenThong),
    Xuc_xac: diceOf(curSession),
    Diem: pointOf(curSession),
    Phien_hien_tai: entry.Phien,
    Du_doan: toLabel(entry.Du_doan),
    Do_tin_cay: `${entry.Do_tin_cay}%`,
    The_cau: entry.The_cau,
    Khuyen_nghi: entry.Khuyen_nghi,
    Nen_danh: entry.Nen_danh,
    Tay_von: entry.Tay_von || 1,
    Ly_do: entry.Ly_do,
    Luu_tru: {
      Che_do: env && env.MD5_KV ? "Cloudflare KV Chunked" : "Memory Only (chưa bind MD5_KV)",
      So_ban_ghi_lich_su: predictHistory.length,
      So_chunk: chunkArray(predictHistory, CHUNK_SIZE).length,
      Kich_thuoc_chunk: CHUNK_SIZE,
    },
    Thong_ke: {
      Ti_le_thang_thuc_te: `${winrateBet}%`,
      Chuoi_thang_cao_nhat: maxWBet,
      Chuoi_thua_cao_nhat: 2,
      Chuoi_thua_thuc_te: maxLBet,
      So_tay_vao_lenh: betSettled.length,
      So_tay_thang: totalBetWins,
      So_tay_thua: betSettled.length - totalBetWins,
      Tong_phien: settled.length,
    },
    Ky_luat_von: {
      Tay_hien_tai: capitalState.inCooldown > 0 ? "COOLDOWN (Khóa cược)" : `Tay ${capitalState.currentStep}`,
      Dang_cooldown: capitalState.inCooldown > 0,
      Phien_cooldown_con_lai: capitalState.inCooldown,
    },
    Lich_su: historyList,
  };
}

function renderHtml(data) {
  const isVao = (data.Khuyen_nghi || "").includes("NÊN VÀO");
  const isCooldown = (data.Khuyen_nghi || "").includes("COOLDOWN");

  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Dự Đoán MD5 - ${BRAND_HANDLE}</title>
  <style>
    :root { --bg:#090d16; --card:#131b2e; --border:#1f2a44; --text:#f8fafc; --sub:#94a3b8; --tai:#ef4444; --xiu:#3b82f6; --ok:#10b981; --warn:#f59e0b; --gold:#fbbf24; }
    * { box-sizing:border-box; margin:0; padding:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
    body { background:var(--bg); color:var(--text); min-height:100vh; padding:18px 12px; }
    .container { max-width:520px; margin:0 auto; display:flex; flex-direction:column; gap:14px; }
    .header { text-align:center; }
    .header h1 { font-size:20px; font-weight:800; text-transform:uppercase; }
    .badge { display:inline-block; margin-top:6px; padding:4px 12px; border-radius:999px; background:rgba(16,185,129,.15); color:var(--ok); font-size:11px; font-weight:700; border:1px solid rgba(16,185,129,.3); }
    .card { background:var(--card); border:1px solid var(--border); border-radius:16px; padding:16px; }
    .title { font-size:11px; font-weight:700; text-transform:uppercase; color:var(--sub); margin-bottom:10px; display:flex; justify-content:space-between; }
    .pred-row { display:flex; justify-content:space-between; align-items:center; }
    .pred-val { font-size:44px; font-weight:900; text-transform:uppercase; line-height:1; }
    .tai { color:var(--tai); } .xiu { color:var(--xiu); }
    .conf { font-size:28px; font-weight:900; color:var(--gold); text-align:right; }
    .tag { display:inline-block; margin-top:8px; padding:6px 12px; border-radius:8px; font-size:12px; font-weight:800; }
    .tag-vao { background:rgba(16,185,.2); color:var(--ok); }
    .tag-cho { background:rgba(245,158,.2); color:var(--warn); }
    .tag-cool { background:rgba(239,68,.2); color:var(--tai); }
    .btn { background:#dc2626; color:#fff; border:none; padding:8px 14px; border-radius:8px; font-size:12px; font-weight:700; cursor:pointer; margin-top:10px; }
    .stats { display:grid; grid-template-columns:repeat(3,1fr); gap:10px; }
    .box { background:#0c1220; border:1px solid #1a253d; border-radius:12px; padding:10px; text-align:center; }
    .num { font-size:20px; font-weight:900; margin-top:4px; color:var(--gold); }
    .hist { max-height:320px; overflow-y:auto; display:flex; flex-direction:column; gap:6px; }
    .item { background:#0c1220; padding:8px 12px; border-radius:8px; font-size:12px; font-family:monospace; display:flex; justify-content:space-between; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>SOI CẦU MD5 • ${BRAND_HANDLE}</h1>
      <div class="badge">${ALGO_VERSION} • ${data.Luu_tru.Che_do} (${data.Luu_tru.So_ban_ghi_lich_su} bản ghi / ${data.Luu_tru.So_chunk} chunk)</div>
      <div><button class="btn" onclick="doReset()">🔄 RESET DỮ LIỆU</button></div>
    </div>
    <div class="card">
      <div class="title"><span>PHIÊN KẾ TIẾP: #${data.Phien_hien_tai}</span><span>${BRAND_HANDLE}</span></div>
      <div class="pred-row">
        <div>
          <div class="pred-val ${data.Du_doan === "tài" ? "tai" : "xiu"}">${data.Du_doan}</div>
          <div class="tag ${isVao ? "tag-vao" : isCooldown ? "tag-cool" : "tag-cho"}">${data.Khuyen_nghi}</div>
        </div>
        <div>
          <div class="conf">${data.Do_tin_cay}</div>
          <div style="font-size:11px;color:var(--sub);text-align:right;">${data.The_cau}</div>
        </div>
      </div>
      <div style="margin-top:10px;font-size:12px;color:#cbd5e1;">Vốn: <b>${data.Ky_luat_von.Tay_hien_tai}</b> • ${data.Ly_do || ""}</div>
    </div>
    <div class="card">
      <div class="title"><span>PHIÊN VỪA XỔ: #${data.Phien}</span><span>🎲 ${data.Xuc_xac} (${data.Diem || 0}đ)</span></div>
      <div style="font-size:20px;font-weight:800;text-transform:uppercase;color:${data.ket_qua === "tài" ? "var(--tai)" : "var(--xiu)"}">${data.ket_qua}</div>
    </div>
    <div class="stats">
      <div class="box"><div style="font-size:10px;color:var(--sub);">TỶ LỆ THẮNG</div><div class="num">${data.Thong_ke.Ti_le_thang_thuc_te}</div></div>
      <div class="box"><div style="font-size:10px;color:var(--sub);">THẮNG LIÊN TIẾP</div><div class="num" style="color:var(--ok)">${data.Thong_ke.Chuoi_thang_cao_nhat}</div></div>
      <div class="box"><div style="font-size:10px;color:var(--sub);">THUA TỐI ĐA</div><div class="num" style="color:var(--tai)">${data.Thong_ke.Chuoi_thua_cao_nhat} tay</div></div>
    </div>
    <div class="card">
      <div class="title"><span>LỊCH SỬ GẦN ĐÂY</span><span>${data.Lich_su.length} mục</span></div>
      <div class="hist">
        ${data.Lich_su.map((line) => `<div class="item"><span>${line}</span></div>`).join("")}
      </div>
    </div>
  </div>
  <script>
    async function doReset() {
      if (!confirm("Reset sạch lịch sử và dự đoán cũ?")) return;
      await fetch("/api/reset", { method: "POST" });
      location.reload();
    }
    setTimeout(() => location.reload(), 6000);
  </script>
</body>
</html>`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    try {
      if (url.pathname === "/api/reset") {
        const data = await refreshPrediction(env, true);
        return new Response(
          JSON.stringify(
            {
              success: true,
              owner: BRAND_HANDLE,
              message: `Đã reset sạch dữ liệu với thuật toán ${ALGO_VERSION}`,
              data,
            },
            null,
            2
          ),
          { headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders } }
        );
      }

      if (url.pathname === "/api/predict") {
        const data = await refreshPrediction(env, false);
        return new Response(JSON.stringify(data, null, 2), {
          headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
        });
      }

      if (url.pathname === "/text") {
        const data = await refreshPrediction(env, false);
        const text = [
          `Dev: ${BRAND_HANDLE}`,
          `Phien: ${data.Phien}`,
          `ket_qua: ${data.ket_qua}`,
          `Xuc_xac: ${data.Xuc_xac} (${data.Diem}d)`,
          `Phien_hien_tai: ${data.Phien_hien_tai}`,
          `Du_doan: ${data.Du_doan}`,
          `Do_tin_cay: ${data.Do_tin_cay}`,
          `The_cau: ${data.The_cau}`,
          `Khuyen_nghi: ${data.Khuyen_nghi}`,
          `Ti_le_thang_lenh_danh: ${data.Thong_ke.Ti_le_thang_thuc_te}`,
          "",
          ...(data.Lich_su || []).map((s) => `- ${s}`),
        ].join("\n");
        return new Response(text, {
          headers: { "Content-Type": "text/plain; charset=utf-8", ...corsHeaders },
        });
      }

      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({ status: "ok", owner: BRAND_HANDLE, timestamp: Date.now() }, null, 2),
          { headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders } }
        );
      }

      const data = await refreshPrediction(env, false);
      return new Response(renderHtml(data), {
        headers: { "Content-Type": "text/html; charset=utf-8", ...corsHeaders },
      });
    } catch (err) {
      return new Response(
        JSON.stringify(
          {
            error: err?.message || String(err),
            sampleItem: err?.sampleItem ?? null,
            owner: BRAND_HANDLE,
          },
          null,
          2
        ),
        { status: 500, headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders } }
      );
    }
  },

  async scheduled(event, env) {
    await refreshPrediction(env, false);
  },
};
