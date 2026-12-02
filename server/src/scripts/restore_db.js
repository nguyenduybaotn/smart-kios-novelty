import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import pg from 'pg';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../../.env'), override: true });

const { Client } = pg;

const rootDir = path.resolve(__dirname, '../../../');
const sqlFile = path.join(rootDir, 'VisionAIKiosk_backup.sql');
const zipFile = path.join(rootDir, 'VisionAIKiosk_backup.zip');

const pgConfig = {
  host: process.env.PG_HOST || 'localhost',
  port: Number(process.env.PG_PORT || 5432),
  user: process.env.PG_USER || 'postgres',
  password: process.env.PG_PASSWORD || 'leanerp123456'
};

const targetDb = process.env.PG_DATABASE || 'VisionAIKiosk';

async function runSchemaMigrations(dbClient) {
  console.log('🛠️  Đang kiểm tra và migrate cấu trúc bảng / trường thông tin (không đụng dữ liệu)...');

  await dbClient.query(`
    -- Đảm bảo các cột Sapo & ERP trên bảng Orders
    ALTER TABLE IF EXISTS "Orders" ADD COLUMN IF NOT EXISTS "Id_Sapo" BIGINT;
    ALTER TABLE IF EXISTS "Orders" ADD COLUMN IF NOT EXISTS "TrackingNumbers" VARCHAR(2000);
    ALTER TABLE IF EXISTS "Orders" ADD COLUMN IF NOT EXISTS "SapoSyncedAt" TIMESTAMP;
    ALTER TABLE IF EXISTS "Orders" ADD COLUMN IF NOT EXISTS "SapoSyncError" VARCHAR(2000);
    ALTER TABLE IF EXISTS "Orders" ADD COLUMN IF NOT EXISTS "ErpOid" VARCHAR(50);
    ALTER TABLE IF EXISTS "Orders" ADD COLUMN IF NOT EXISTS "ErpOrderNo" VARCHAR(120);
    ALTER TABLE IF EXISTS "Orders" ADD COLUMN IF NOT EXISTS "LoaiDonHang" VARCHAR(100);
    ALTER TABLE IF EXISTS "Orders" ADD COLUMN IF NOT EXISTS "ErpProcessedAt" TIMESTAMP;
    ALTER TABLE IF EXISTS "Orders" ADD COLUMN IF NOT EXISTS "ErpProcessResult" VARCHAR(2000);
    ALTER TABLE IF EXISTS "Orders" ADD COLUMN IF NOT EXISTS "ReturnTrackingNumber" VARCHAR(255);
    ALTER TABLE IF EXISTS "Orders" ALTER COLUMN "UpdatedAt" DROP NOT NULL;

    -- Đảm bảo các cột Dual Camera & Hàng hoàn trên bảng PackingSessions
    ALTER TABLE IF EXISTS "PackingSessions" ADD COLUMN IF NOT EXISTS "CameraId2" INTEGER;
    ALTER TABLE IF EXISTS "PackingSessions" ADD COLUMN IF NOT EXISTS "VideoPath2" VARCHAR(1000);
    ALTER TABLE IF EXISTS "PackingSessions" ADD COLUMN IF NOT EXISTS "VideoFileName2" VARCHAR(255);
    ALTER TABLE IF EXISTS "PackingSessions" ADD COLUMN IF NOT EXISTS "VideoSizeBytes2" BIGINT;
    ALTER TABLE IF EXISTS "PackingSessions" ADD COLUMN IF NOT EXISTS "CompositeMode" VARCHAR(40);
    ALTER TABLE IF EXISTS "PackingSessions" ADD COLUMN IF NOT EXISTS "SessionType" VARCHAR(30) NOT NULL DEFAULT 'PACKING';
    ALTER TABLE IF EXISTS "PackingSessions" ADD COLUMN IF NOT EXISTS "ReturnTrackingNumber" VARCHAR(255);
    ALTER TABLE IF EXISTS "PackingSessions" ADD COLUMN IF NOT EXISTS "ReturnReason" VARCHAR(500);

    -- Index Sapo duy nhất
    CREATE UNIQUE INDEX IF NOT EXISTS ux_orders_id_sapo ON "Orders"("Id_Sapo") WHERE "Id_Sapo" IS NOT NULL;
  `);

  // Sequence cho các bảng Sapo (tránh lỗi null id khi insert mới)
  try {
    await dbClient.query(`
      CREATE SEQUENCE IF NOT EXISTS "SapoAddresses_SapoAddressId_seq";
      ALTER TABLE IF EXISTS "SapoAddresses" ALTER COLUMN "SapoAddressId" SET DEFAULT nextval('"SapoAddresses_SapoAddressId_seq"');
      SELECT setval('"SapoAddresses_SapoAddressId_seq"', GREATEST(COALESCE((SELECT MAX("SapoAddressId") FROM "SapoAddresses"), 0) + 1, nextval('"SapoAddresses_SapoAddressId_seq"')), false);

      CREATE SEQUENCE IF NOT EXISTS "SapoRelatedRecords_SapoRelatedRecordId_seq";
      ALTER TABLE IF EXISTS "SapoRelatedRecords" ALTER COLUMN "SapoRelatedRecordId" SET DEFAULT nextval('"SapoRelatedRecords_SapoRelatedRecordId_seq"');
      SELECT setval('"SapoRelatedRecords_SapoRelatedRecordId_seq"', GREATEST(COALESCE((SELECT MAX("SapoRelatedRecordId") FROM "SapoRelatedRecords"), 0) + 1, nextval('"SapoRelatedRecords_SapoRelatedRecordId_seq"')), false);
    `);
  } catch (_) {}

  console.log('✅ Hoàn tất migrate cấu trúc trường thông tin!');
}

async function main() {
  console.log('========================================================');
  console.log('       VISION AI KIOSK - CÀI ĐẶT CƠ SỞ DỮ LIỆU');
  console.log('========================================================\n');

  // 1. Kết nối tới PostgreSQL hệ thống (database 'postgres')
  console.log(`🔌 Đang kết nối tới PostgreSQL (${pgConfig.host}:${pgConfig.port}) với tài khoản "${pgConfig.user}"...`);
  const rootClient = new Client({
    ...pgConfig,
    database: 'postgres'
  });

  try {
    await rootClient.connect();
    console.log('✅ Kết nối PostgreSQL thành công!');
  } catch (err) {
    console.error('\n❌ Không thể kết nối tới PostgreSQL!');
    console.error('Chi tiết lỗi:', err.message);
    console.error('\n👉 Gợi ý khắc phục:');
    console.error('1. Đảm bảo dịch vụ PostgreSQL đã được khởi động trên máy.');
    console.error(`2. Kiểm tra mật khẩu trong file "server/.env" (hiện tại: ${pgConfig.password}).`);
    process.exit(1);
  }

  // 2. Kiểm tra và tạo database nếu chưa tồn tại
  const checkDb = await rootClient.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [targetDb]);
  const dbExisted = checkDb.rows.length > 0;
  if (!dbExisted) {
    console.log(`🔨 Đang tạo database "${targetDb}"...`);
    await rootClient.query(`CREATE DATABASE "${targetDb}"`);
    console.log(`✅ Đã tạo database "${targetDb}"!`);
  } else {
    console.log(`ℹ️ Database "${targetDb}" đã tồn tại.`);
  }
  await rootClient.end();

  // 3. Kết nối vào database mục tiêu
  const dbClient = new Client({
    ...pgConfig,
    database: targetDb
  });
  await dbClient.connect();

  // Kiểm tra xem database đã có các bảng dữ liệu chưa
  const tableCheck = await dbClient.query(`SELECT to_regclass('public."Orders"') IS NOT NULL AS has_orders`);
  const hasExistingSchema = Boolean(tableCheck.rows[0]?.has_orders);

  if (dbExisted && hasExistingSchema) {
    console.log(`\n🛡️  Database "${targetDb}" đã có sẵn dữ liệu -> CHỈ MIGRATE CẤU TRÚC, KHÔNG THÊM HAY SỬA DỮ LIỆU!`);
    await runSchemaMigrations(dbClient);

    const ordersCount = (await dbClient.query('SELECT COUNT(*) FROM "Orders"')).rows[0].count;
    const camerasCount = (await dbClient.query('SELECT COUNT(*) FROM "Cameras"')).rows[0].count;
    const usersCount = (await dbClient.query('SELECT COUNT(*) FROM "Users"')).rows[0].count;

    console.log('\n📊 DỮ LIỆU HIỆN TẠI ĐƯỢC GIỮ NGUYÊN:');
    console.log(`  - Đơn hàng:  ${ordersCount} đơn`);
    console.log(`  - Camera:    ${camerasCount} camera`);
    console.log(`  - Tài khoản: ${usersCount} người dùng`);

    await dbClient.end();
    console.log('\n========================================================');
    console.log('🎉 MIGRATE CẤU TRÚC DATABASE HOÀN TẤT (GIỮ NGUYÊN DATA)!');
    console.log('========================================================\n');
    return;
  }

  // 4. Trường hợp Database mới tinh: Kiểm tra và giải nén file zip nếu cần
  if (!fs.existsSync(sqlFile)) {
    if (fs.existsSync(zipFile)) {
      console.log('📦 Đang giải nén file VisionAIKiosk_backup.zip...');
      try {
        execSync(`powershell -Command "Expand-Archive -Path '${zipFile}' -DestinationPath '${rootDir}' -Force"`, { stdio: 'inherit' });
        console.log('✅ Giải nén thành công!\n');
      } catch (err) {
        console.error('❌ Lỗi khi giải nén file zip:', err.message);
        process.exit(1);
      }
    } else {
      console.error('❌ Không tìm thấy file VisionAIKiosk_backup.sql hoặc VisionAIKiosk_backup.zip!');
      process.exit(1);
    }
  }

  console.log(`\n📥 Bắt đầu nạp dữ liệu khởi tạo vào database "${targetDb}"...`);

  // Tạm tắt kiểm tra ràng buộc ngoại (FK) trong phiên nạp để tránh cảnh báo bản ghi mồ côi
  try {
    await dbClient.query("SET session_replication_role = 'replica';");
    await dbClient.query('ALTER TABLE IF EXISTS "Orders" ALTER COLUMN "UpdatedAt" DROP NOT NULL;');
  } catch (_) {}

  const fileStats = fs.statSync(sqlFile);
  const totalBytes = fileStats.size;
  let readBytes = 0;
  let lastReportedPercent = -1;

  const fileStream = fs.createReadStream(sqlFile);
  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity
  });

  let currentCommand = '';
  let commandCount = 0;

  for await (const line of rl) {
    readBytes += Buffer.byteLength(line, 'utf8') + 1;
    const trimmed = line.trim();

    // Bỏ qua dòng comment hoặc dòng trống
    if (!trimmed || trimmed.startsWith('--')) {
      continue;
    }

    currentCommand += line + '\n';

    // Kết thúc câu lệnh bằng dấu ;
    if (trimmed.endsWith(';')) {
      if (currentCommand.includes('CREATE TABLE IF NOT EXISTS "Orders"')) {
        currentCommand = currentCommand.replace(/"UpdatedAt"\s+TIMESTAMP\s+NOT\s+NULL/gi, '"UpdatedAt" TIMESTAMP');
      }

      try {
        await dbClient.query(currentCommand);
        commandCount++;
        if (currentCommand.includes('CREATE TABLE IF NOT EXISTS "Orders"')) {
          await dbClient.query('ALTER TABLE IF EXISTS "Orders" ALTER COLUMN "UpdatedAt" DROP NOT NULL;').catch(() => null);
        }
      } catch (cmdErr) {
        // Bỏ qua lỗi trùng lặp nếu đã có
        if (!cmdErr.message.includes('already exists')) {
          console.warn('\n⚠️ Cảnh báo lệnh SQL:', cmdErr.message.slice(0, 150));
        }
      }
      currentCommand = '';

      const percent = Math.floor((readBytes / totalBytes) * 100);
      if (percent % 10 === 0 && percent !== lastReportedPercent) {
        lastReportedPercent = percent;
        process.stdout.write(`\r⏳ Tiến độ nạp dữ liệu: ${percent}%...`);
      }
    }
  }

  // Chạy câu lệnh còn lại nếu có
  if (currentCommand.trim()) {
    try {
      await dbClient.query(currentCommand);
    } catch (_) {}
  }

  console.log('\r⏳ Tiến độ nạp dữ liệu: 100%!');
  console.log(`✅ Đã thực thi thành công ${commandCount} khối lệnh SQL!`);

  // Kiểm tra số lượng bản ghi sau khi nạp
  const ordersCount = (await dbClient.query('SELECT COUNT(*) FROM "Orders"')).rows[0].count;
  const camerasCount = (await dbClient.query('SELECT COUNT(*) FROM "Cameras"')).rows[0].count;
  const usersCount = (await dbClient.query('SELECT COUNT(*) FROM "Users"')).rows[0].count;

  console.log('\n📊 THỐNG KÊ DỮ LIỆU ĐÃ NẠP:');
  console.log(`  - Đơn hàng:  ${ordersCount} đơn`);
  console.log(`  - Camera:    ${camerasCount} camera`);
  console.log(`  - Tài khoản: ${usersCount} người dùng`);

  // Khôi phục lại trạng thái kiểm tra ràng buộc ban đầu, lấp đầy UpdatedAt và chạy migrate cấu trúc
  try {
    await dbClient.query('UPDATE "Orders" SET "UpdatedAt" = COALESCE("UpdatedAt", "CreatedAt", CURRENT_TIMESTAMP) WHERE "UpdatedAt" IS NULL;');
    await runSchemaMigrations(dbClient);
    await dbClient.query("SET session_replication_role = 'origin';");
  } catch (_) {}

  await dbClient.end();

  console.log('\n========================================================');
  console.log('🎉 CÀI ĐẶT CƠ SỞ DỮ LIỆU HOÀN TẤT THÀNH CÔNG 100%!');
  console.log('Bây giờ bạn có thể nhấp đúp file "Chay-Kiosk.bat" để làm việc.');
  console.log('========================================================\n');
}

main().catch(err => {
  console.error('\n❌ LỖI KHÔNG MONG MUỐN:', err);
  process.exit(1);
});
