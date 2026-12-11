import fs from 'fs';
import path from 'path';
import XLSX from 'xlsx';
import { getPool } from '../db/pool.js';

const storageDir = process.env.STORAGE_DIR || './storage';
const TIMEZONE = process.env.DAILY_CLOSING_TZ || 'Asia/Ho_Chi_Minh';

export function getDailyReportDir() {
  const configured = (process.env.DAILY_REPORT_DIR || '').trim();
  const dir = configured ? path.resolve(configured) : path.resolve(path.join(storageDir, 'daily-reports'));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getTodayLocalDateStr(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function getNowLocalTimeStr(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${map.hour}:${map.minute}`;
}

function formatLocalDateTime(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(d);
}

function formatFileTimestamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${map.year}${map.month}${map.day}_${map.hour}${map.minute}${map.second}`;
}

export async function ensureDailyClosingSchema() {
  const pool = await getPool();
  const rawPool = pool.rawPool || pool;
  await rawPool.query(`
    CREATE TABLE IF NOT EXISTS "DailyClosingReports" (
      "ReportId" SERIAL PRIMARY KEY,
      "ReportDate" DATE NOT NULL,
      "TotalOrders" INT NOT NULL DEFAULT 0,
      "TotalSessions" INT NOT NULL DEFAULT 0,
      "PackingOrders" INT NOT NULL DEFAULT 0,
      "PackingSessions" INT NOT NULL DEFAULT 0,
      "ReturnOrders" INT NOT NULL DEFAULT 0,
      "ReturnSessions" INT NOT NULL DEFAULT 0,
      "TotalVideoSizeBytes" BIGINT NOT NULL DEFAULT 0,
      "TotalDurationSeconds" INT NOT NULL DEFAULT 0,
      "FileName" VARCHAR(255) NOT NULL,
      "FilePath" TEXT NOT NULL,
      "ClosedByUserId" INT NULL,
      "ClosedByName" VARCHAR(255) NULL,
      "IsAuto" BOOLEAN NOT NULL DEFAULT FALSE,
      "CreatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

function normalizeDateStr(dateStr) {
  const clean = String(dateStr || '').trim();
  if (!clean) return getTodayLocalDateStr();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    throw new Error('Định dạng ngày không hợp lệ (cần YYYY-MM-DD)');
  }
  return clean;
}

export async function getDailyClosingPreview(dateStr) {
  const targetDate = normalizeDateStr(dateStr);
  const pool = await getPool();
  const rawPool = pool.rawPool || pool;

  const rs = await rawPool.query(
    `SELECT
        ps."SessionId",
        ps."OrderId",
        ps."OrderCode",
        ps."SessionType",
        ps."Status" AS "SessionStatus",
        ps."StartedAt",
        ps."CompletedAt",
        ps."DurationSeconds",
        ps."VideoFileName",
        ps."VideoFileName2",
        ps."VideoSizeBytes",
        ps."VideoSizeBytes2",
        ps."OperatorName",
        ps."OperatorUsername",
        ps."ReturnTrackingNumber",
        ps."ReturnReason",
        ps."Note" AS "SessionNote",
        o."Id_Sapo",
        o."TrackingNumbers",
        o."ReturnTrackingNumber" AS "OrderReturnTrackingNumber",
        o."CustomerName",
        o."Phone" AS "CustomerPhone",
        o."Channel",
        o."Status" AS "OrderStatus",
        c."CameraName",
        c2."CameraName" AS "CameraName2",
        (SELECT COUNT(*)::int FROM "PackingSnapshots" sn WHERE sn."SessionId" = ps."SessionId") AS "SnapshotCount"
     FROM "PackingSessions" ps
     LEFT JOIN "Orders" o ON ps."OrderId" = o."OrderId"
     LEFT JOIN "Cameras" c ON ps."CameraId" = c."CameraId"
     LEFT JOIN "Cameras" c2 ON ps."CameraId2" = c2."CameraId"
     WHERE ps."Status" = 'COMPLETED'
       AND (COALESCE(ps."CompletedAt", ps."StartedAt") AT TIME ZONE $2)::date = $1::date
     ORDER BY COALESCE(ps."CompletedAt", ps."StartedAt") ASC, ps."StartedAt" ASC`,
    [targetDate, TIMEZONE]
  );

  const rows = rs.rows || [];
  const allOrders = new Set();
  const packingOrders = new Set();
  const returnOrders = new Set();

  let packingSessions = 0;
  let returnSessions = 0;
  let totalVideoSizeBytes = 0;
  let totalDurationSeconds = 0;

  for (const r of rows) {
    const type = String(r.SessionType || 'PACKING').toUpperCase();
    const orderKey = r.OrderId ?? r.OrderCode;
    if (orderKey !== null && orderKey !== undefined) allOrders.add(String(orderKey));

    if (type === 'RETURN') {
      returnSessions++;
      if (orderKey !== null && orderKey !== undefined) returnOrders.add(String(orderKey));
    } else {
      packingSessions++;
      if (orderKey !== null && orderKey !== undefined) packingOrders.add(String(orderKey));
    }

    totalVideoSizeBytes += Number(r.VideoSizeBytes || 0) + Number(r.VideoSizeBytes2 || 0);
    totalDurationSeconds += Number(r.DurationSeconds || 0);
  }

  return {
    date: targetDate,
    summary: {
      totalOrders: allOrders.size,
      totalSessions: rows.length,
      packingOrders: packingOrders.size,
      packingSessions,
      returnOrders: returnOrders.size,
      returnSessions,
      totalVideoSizeBytes,
      totalVideoSizeMB: Number((totalVideoSizeBytes / (1024 * 1024)).toFixed(2)),
      totalDurationSeconds
    },
    rows
  };
}

function mapRowForExcel(row, index) {
  const isReturn = String(row.SessionType || 'PACKING').toUpperCase() === 'RETURN';
  const sizeBytes = Number(row.VideoSizeBytes || 0) + Number(row.VideoSizeBytes2 || 0);
  return {
    'STT': index + 1,
    'Loại': isReturn ? 'Hàng hoàn' : 'Hàng thường',
    'Mã đơn hàng': row.OrderCode || '',
    'ID Sapo': row.Id_Sapo ? String(row.Id_Sapo) : '',
    'Mã vận đơn gốc': row.TrackingNumbers || '',
    'Mã vận đơn hoàn': row.ReturnTrackingNumber || row.OrderReturnTrackingNumber || '',
    'Trạng thái đơn': row.OrderStatus || '',
    'Khách hàng': row.CustomerName || '',
    'SĐT': row.CustomerPhone || '',
    'Kênh bán': row.Channel || '',
    'Nhân viên quay': row.OperatorName || row.OperatorUsername || '',
    'Camera 1': row.CameraName || '',
    'Camera 2': row.CameraName2 || '',
    'Thời gian bắt đầu': formatLocalDateTime(row.StartedAt),
    'Thời gian hoàn tất': formatLocalDateTime(row.CompletedAt),
    'Thời lượng (giây)': Number(row.DurationSeconds || 0),
    'Dung lượng (MB)': Number((sizeBytes / (1024 * 1024)).toFixed(2)),
    'Số ảnh chụp': Number(row.SnapshotCount || 0),
    'File video chính': row.VideoFileName || '',
    'File video phụ': row.VideoFileName2 || '',
    'Lý do hoàn': row.ReturnReason || '',
    'Ghi chú': row.SessionNote || ''
  };
}

function autoFitColumns(worksheet, dataRows) {
  if (!dataRows || dataRows.length === 0) return;
  const headers = Object.keys(dataRows[0]);
  worksheet['!cols'] = headers.map(h => {
    let maxLen = h.length;
    for (const row of dataRows) {
      const val = row[h] == null ? '' : String(row[h]);
      if (val.length > maxLen) maxLen = val.length;
    }
    return { wch: Math.min(Math.max(maxLen + 3, 10), 48) };
  });
}

function buildSheetFromRows(rows) {
  const mapped = rows.map((r, i) => mapRowForExcel(r, i));
  const sheet = mapped.length > 0
    ? XLSX.utils.json_to_sheet(mapped)
    : XLSX.utils.aoa_to_sheet([['Không có dữ liệu']]);
  autoFitColumns(sheet, mapped);
  return sheet;
}

export async function closeDailyData({ dateStr, user = null, isAuto = false } = {}) {
  await ensureDailyClosingSchema();
  const preview = await getDailyClosingPreview(dateStr);
  const { date, summary, rows } = preview;
  const now = new Date();
  const closedByName = isAuto ? 'Hệ thống tự động' : (user?.fullName || user?.username || 'Nhân viên');

  const wb = XLSX.utils.book_new();

  // Sheet 1: Tổng hợp
  const overviewRows = [
    { 'Chỉ tiêu': 'Ngày chốt dữ liệu', 'Giá trị': date },
    { 'Chỉ tiêu': 'Thời điểm xuất báo cáo', 'Giá trị': formatLocalDateTime(now) },
    { 'Chỉ tiêu': 'Người chốt / Hình thức', 'Giá trị': isAuto ? 'Tự động cuối ngày' : closedByName },
    { 'Chỉ tiêu': 'Tổng số đơn đã quay video', 'Giá trị': summary.totalOrders },
    { 'Chỉ tiêu': 'Số đơn hàng thường (Đóng gói)', 'Giá trị': summary.packingOrders },
    { 'Chỉ tiêu': 'Số đơn hàng hoàn', 'Giá trị': summary.returnOrders },
    { 'Chỉ tiêu': 'Tổng số phiên / clip video', 'Giá trị': summary.totalSessions },
    { 'Chỉ tiêu': 'Số clip hàng thường', 'Giá trị': summary.packingSessions },
    { 'Chỉ tiêu': 'Số clip hàng hoàn', 'Giá trị': summary.returnSessions },
    { 'Chỉ tiêu': 'Tổng thời lượng quay (giây)', 'Giá trị': summary.totalDurationSeconds },
    { 'Chỉ tiêu': 'Tổng dung lượng video (MB)', 'Giá trị': summary.totalVideoSizeMB }
  ];
  const overviewSheet = XLSX.utils.json_to_sheet(overviewRows);
  overviewSheet['!cols'] = [{ wch: 34 }, { wch: 28 }];
  XLSX.utils.book_append_sheet(wb, overviewSheet, 'TongHop');

  // Sheet 2: Tất cả đơn đã quay
  XLSX.utils.book_append_sheet(wb, buildSheetFromRows(rows), 'TatCaDonDaQuay');

  // Sheet 3: Hàng thường
  const packingRows = rows.filter(r => String(r.SessionType || 'PACKING').toUpperCase() !== 'RETURN');
  XLSX.utils.book_append_sheet(wb, buildSheetFromRows(packingRows), 'HangThuong');

  // Sheet 4: Hàng hoàn
  const returnRows = rows.filter(r => String(r.SessionType || 'PACKING').toUpperCase() === 'RETURN');
  XLSX.utils.book_append_sheet(wb, buildSheetFromRows(returnRows), 'HangHoan');

  const reportDir = getDailyReportDir();
  const fileName = `ChotDuLieuNgay_${date}_${formatFileTimestamp(now)}.xlsx`;
  const filePath = path.join(reportDir, fileName);
  XLSX.writeFile(wb, filePath);

  const pool = await getPool();
  const rawPool = pool.rawPool || pool;
  const insertRs = await rawPool.query(
    `INSERT INTO "DailyClosingReports" (
      "ReportDate", "TotalOrders", "TotalSessions",
      "PackingOrders", "PackingSessions",
      "ReturnOrders", "ReturnSessions",
      "TotalVideoSizeBytes", "TotalDurationSeconds",
      "FileName", "FilePath", "ClosedByUserId", "ClosedByName", "IsAuto"
    ) VALUES ($1::date, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
    RETURNING *`,
    [
      date,
      summary.totalOrders,
      summary.totalSessions,
      summary.packingOrders,
      summary.packingSessions,
      summary.returnOrders,
      summary.returnSessions,
      summary.totalVideoSizeBytes,
      summary.totalDurationSeconds,
      fileName,
      filePath,
      user?.userId || null,
      closedByName,
      Boolean(isAuto)
    ]
  );

  return {
    report: insertRs.rows[0],
    date,
    summary,
    rows,
    fileName,
    filePath
  };
}

export async function listDailyClosingReports(limit = 60) {
  await ensureDailyClosingSchema();
  const pool = await getPool();
  const rawPool = pool.rawPool || pool;
  const rs = await rawPool.query(
    `SELECT * FROM "DailyClosingReports"
     ORDER BY "ReportDate" DESC, "CreatedAt" DESC
     LIMIT $1`,
    [limit]
  );
  return (rs.rows || []).map(r => ({
    ...r,
    fileExists: Boolean(r.FilePath && fs.existsSync(r.FilePath))
  }));
}

export function resolveDailyReportFile(fileName) {
  const clean = String(fileName || '');
  if (!clean || clean === '.' || clean === '..' || clean.includes('/') || clean.includes('\\') || path.basename(clean) !== clean) {
    throw new Error('Tên file báo cáo không hợp lệ');
  }
  const dir = path.resolve(getDailyReportDir());
  const target = path.resolve(path.join(dir, clean));
  const rel = path.relative(dir, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Đường dẫn file báo cáo không hợp lệ');
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    return null;
  }
  return target;
}

let schedulerTimer = null;
let lastAutoClosedDate = null;

export function startDailyClosingScheduler() {
  if (String(process.env.DAILY_AUTO_CLOSE_ENABLED || 'true').toLowerCase() === 'false') {
    console.info('[DailyClosing] Tự động chốt dữ liệu cuối ngày đang tắt (DAILY_AUTO_CLOSE_ENABLED=false)');
    return;
  }
  if (schedulerTimer) return;

  const targetTime = String(process.env.DAILY_AUTO_CLOSE_TIME || '23:55').trim();
  console.info(`[DailyClosing] Đã bật tự động chốt dữ liệu mỗi ngày lúc ${targetTime} (${TIMEZONE}), lưu tại: ${getDailyReportDir()}`);

  schedulerTimer = setInterval(async () => {
    try {
      const now = new Date();
      const currentTime = getNowLocalTimeStr(now);
      const today = getTodayLocalDateStr(now);
      if (currentTime !== targetTime || lastAutoClosedDate === today) return;

      lastAutoClosedDate = today;
      await ensureDailyClosingSchema();
      const pool = await getPool();
      const rawPool = pool.rawPool || pool;
      const existing = await rawPool.query(
        `SELECT 1 FROM "DailyClosingReports" WHERE "ReportDate" = $1::date AND "IsAuto" = TRUE LIMIT 1`,
        [today]
      );
      if (existing.rows.length > 0) return;

      const result = await closeDailyData({ dateStr: today, isAuto: true });
      console.info(`[DailyClosing] Đã tự động chốt dữ liệu ngày ${today}: ${result.summary.totalOrders} đơn (${result.summary.totalSessions} clip) -> ${result.filePath}`);
    } catch (err) {
      console.error('[DailyClosing] Lỗi tự động chốt dữ liệu ngày:', err.message);
    }
  }, 30 * 1000);
}
