import express from 'express';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import { getPool, sql } from '../db/pool.js';
import { getOrderByCode } from '../services/order.service.js';
import { startRecording, startCompositeRecording, stopRecording, listActiveRecordings, getVideoDir, buildVideoName, getVideoDurationInSeconds } from '../services/video.service.js';
import { startHlsPreview, stopHlsPreview, listActiveLive } from '../services/live.service.js';
import { closeDailyData, getDailyClosingPreview, getDailyReportDir, listDailyClosingReports, resolveDailyReportFile } from '../services/daily-closing.service.js';
const router = express.Router();
const imageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
const storageDir = process.env.STORAGE_DIR || './storage';
const ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';
function safeName(s){ return String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_'); }
function redactRtspCredentials(s){ return String(s || '').replace(/(rtsp:\/\/)[^@\s]+@/gi,'$1***@'); }
function getSnapshotDir(){ const dir=path.resolve(path.join(storageDir,'snapshots')); fs.mkdirSync(dir,{recursive:true}); return dir; }
function getDirectUploadDir(){ const dir=path.resolve(path.join(storageDir,'uploads')); fs.mkdirSync(dir,{recursive:true}); return dir; }
function buildSnapshotName(orderCode, sessionId){ return `${safeName(orderCode)}_${sessionId}_${Date.now()}.jpg`; }
function saveImageBuffer(buf, fileName){ const outPath=path.join(getSnapshotDir(), fileName); fs.writeFileSync(outPath, buf); const stat=fs.statSync(outPath); return { outPath, size: stat.size||0 }; }
function captureRtspToJpeg(rtspUrl, outPath){ return new Promise((resolve,reject)=>{ const args=['-rtsp_transport','tcp','-i',rtspUrl,'-frames:v','1','-vf',`scale='min(1280,iw)':-2`,'-q:v','4','-y',outPath]; const proc=spawn(ffmpegPath,args,{stdio:['ignore','ignore','pipe']}); let err=''; proc.stderr.on('data',d=>err+=d.toString().slice(-1500)); proc.on('exit',code=>code===0?resolve():reject(new Error(err||'FFmpeg snapshot failed'))); }); }

const directVideoUpload = multer({
  storage: multer.diskStorage({
    destination: (_req,_file,cb)=>cb(null,getDirectUploadDir()),
    filename: (req,file,cb)=>{
      const ext=file.mimetype?.includes('webm') ? 'webm' : 'mp4';
      cb(null,`.upload_${safeName(req.params.sessionId)}_${safeName(file.fieldname)}_${uuidv4()}.${ext}`);
    }
  }),
  limits: { fileSize: 8 * 1024 * 1024 * 1024, files:2 }
});

function cleanupDirectUploads(req){
  for(const files of Object.values(req.files || {})){
    for(const file of files || []){
      try{ if(file.path && fs.existsSync(file.path)) fs.unlinkSync(file.path); }catch{}
    }
  }
}

function moveDirectUpload(sourcePath,targetPath){
  const videoRoot=path.resolve(getVideoDir());
  const resolvedTarget=path.resolve(targetPath);
  if(path.dirname(resolvedTarget)!==videoRoot) throw new Error('Đường dẫn lưu video không hợp lệ');
  if(fs.existsSync(resolvedTarget)) fs.unlinkSync(resolvedTarget);
  fs.renameSync(sourcePath,resolvedTarget);
}

function removeCancelledVideo(filePath, sessionId){
  if(!filePath) return false;
  const videoRoot=path.resolve(getVideoDir());
  const resolvedTarget=path.resolve(filePath);
  if(path.dirname(resolvedTarget)!==videoRoot){
    console.warn(`[PACKING][${sessionId}] Bỏ qua xóa file ngoài thư mục video: ${resolvedTarget}`);
    return false;
  }
  if(!fs.existsSync(resolvedTarget)) return false;
  fs.unlinkSync(resolvedTarget);
  return true;
}

export async function ensurePackingDualCameraSchema(){
  const pool=await getPool();
  await pool.request().batch(`
    ALTER TABLE "PackingSessions" ADD COLUMN IF NOT EXISTS "CameraId2" INTEGER;
    ALTER TABLE "PackingSessions" ADD COLUMN IF NOT EXISTS "VideoPath2" VARCHAR(1000);
    ALTER TABLE "PackingSessions" ADD COLUMN IF NOT EXISTS "VideoFileName2" VARCHAR(255);
    ALTER TABLE "PackingSessions" ADD COLUMN IF NOT EXISTS "VideoSizeBytes2" BIGINT;
    ALTER TABLE "PackingSessions" ADD COLUMN IF NOT EXISTS "CompositeMode" VARCHAR(40);
    ALTER TABLE "PackingSessions" ADD COLUMN IF NOT EXISTS "SessionType" VARCHAR(30) NOT NULL DEFAULT 'PACKING';
    ALTER TABLE "PackingSessions" ADD COLUMN IF NOT EXISTS "ReturnTrackingNumber" VARCHAR(255);
    ALTER TABLE "PackingSessions" ADD COLUMN IF NOT EXISTS "ReturnReason" VARCHAR(500);
    ALTER TABLE "Orders" ADD COLUMN IF NOT EXISTS "ReturnTrackingNumber" VARCHAR(255);
  `);
}

router.get('/sessions', async (req,res,next)=>{ 
  try{ 
    await ensurePackingDualCameraSchema();
    const pool=await getPool(); 
    const q = `%${req.query.q || ''}%`;
    const rs=await pool.request().input('q',sql.NVarChar,q).query(`
      SELECT ps.*, 
        (SELECT x.FileName FROM PackingSnapshots x WHERE x.SessionId=ps.SessionId ORDER BY x.CapturedAt ASC LIMIT 1) AS FirstSnapshotFileName,
        o.CustomerName AS OrderCustomerName, o.Phone AS OrderCustomerPhone, o.Channel, o.TrackingNumbers, o.ReturnTrackingNumber AS OrderReturnTrackingNumber, 
        c.CameraName, c.ConnectionType, c2.CameraName AS CameraName2, c2.ConnectionType AS ConnectionType2
      FROM PackingSessions ps
      LEFT JOIN Orders o ON ps.OrderId=o.OrderId
      LEFT JOIN Cameras c ON ps.CameraId=c.CameraId
      LEFT JOIN Cameras c2 ON ps.CameraId2=c2.CameraId
      WHERE ps.OrderCode LIKE @q
         OR COALESCE(ps.CustomerName, o.CustomerName) LIKE @q
         OR COALESCE(ps.CustomerPhone, o.Phone) LIKE @q
         OR COALESCE(o.TrackingNumbers,'') LIKE @q
         OR COALESCE(ps.ReturnTrackingNumber,'') LIKE @q
         OR COALESCE(o.ReturnTrackingNumber,'') LIKE @q
         OR COALESCE(ps.SessionType,'') LIKE @q
         OR COALESCE(ps.OperatorName,'') LIKE @q
         OR COALESCE(ps.OperatorUsername,'') LIKE @q
         OR COALESCE(c.CameraName,'') LIKE @q
         OR COALESCE(c2.CameraName,'') LIKE @q
         OR COALESCE(c.ConnectionType,'') LIKE @q
      ORDER BY COALESCE(ps.CompletedAt, ps.StartedAt) DESC, ps.StartedAt DESC`); 
    const rows = rs.recordset;
    let probeCount = 0;
    for (const r of rows) {
      if ((r.DurationSeconds == null || r.DurationSeconds === 0) && r.VideoFileName) {
        if (probeCount < 20) {
          const vPath = r.VideoPath && fs.existsSync(r.VideoPath) ? r.VideoPath : path.join(getVideoDir(), r.VideoFileName);
          const dur = getVideoDurationInSeconds(vPath);
          if (dur != null && dur > 0) {
            r.DurationSeconds = dur;
            pool.request()
              .input('SessionId', sql.UniqueIdentifier, r.SessionId)
              .input('DurationSeconds', sql.Int, dur)
              .query('UPDATE PackingSessions SET DurationSeconds=@DurationSeconds WHERE SessionId=@SessionId')
              .catch(() => null);
          }
          probeCount++;
        }
      }
    }
    res.json(rows);
  }catch(e){next(e)} 
});
router.get('/active', (req,res)=>res.json({ active: listActiveRecordings(), live: listActiveLive() }));

router.post('/start', async (req,res,next)=>{
  try{
    await ensurePackingDualCameraSchema();
    const { orderCode, cameraId, cameraId2, operatorName, sessionType = 'PACKING', returnTrackingNumber = null, returnReason = null } = req.body;
    const loginUser = req.user || {};
    const order = await getOrderByCode(orderCode);
    if(!order) return res.status(404).json({ message:'Không tìm thấy đơn hàng' });
    const pool=await getPool();
    let cam;
    let cam2;
    const hasCameraId = cameraId !== undefined && cameraId !== null && cameraId !== '';
    const hasCameraId2 = cameraId2 !== undefined && cameraId2 !== null && cameraId2 !== '';
    if(hasCameraId){
      const parsedCameraId=Number(cameraId);
      if(!Number.isInteger(parsedCameraId) || parsedCameraId<=0) return res.status(400).json({ message:'Camera 1 không hợp lệ' });
      const rs=await pool.request().input('id',sql.Int,parsedCameraId).query('SELECT * FROM Cameras WHERE CameraId=@id AND IsActive=1');
      cam=rs.recordset[0];
      if(!cam) return res.status(400).json({ message:`Camera 1 (ID ${parsedCameraId}) không tồn tại hoặc đã ngưng hoạt động` });
    }
    if(hasCameraId2){
      const parsedCameraId2=Number(cameraId2);
      if(!Number.isInteger(parsedCameraId2) || parsedCameraId2<=0) return res.status(400).json({ message:'Camera 2 không hợp lệ' });
      const rs=await pool.request().input('id',sql.Int,parsedCameraId2).query('SELECT * FROM Cameras WHERE CameraId=@id AND IsActive=1');
      cam2=rs.recordset[0];
      if(!cam2) return res.status(400).json({ message:`Camera 2 (ID ${parsedCameraId2}) không tồn tại hoặc đã ngưng hoạt động` });
    }
    if(!hasCameraId){ const rs=await pool.request().query('SELECT TOP 1 * FROM Cameras WHERE IsActive=1 ORDER BY IsDefault DESC, CameraId'); cam=rs.recordset[0]; }
    if(!cam) return res.status(400).json({ message:'Chưa khai báo camera' });
    if(cam2 && cam2.CameraId===cam.CameraId) return res.status(400).json({ message:'Camera 2 phải khác Camera chính' });
    const connectionType = String(cam.ConnectionType || 'RTSP').toUpperCase();
    const sessionId=uuidv4();
    let videoPath = null;
    let videoFileName = null;
    let videoPath2 = null;
    let videoFileName2 = null;
    let liveUrl = null;
    let compositeMode = null;
    let status = connectionType === 'DIRECT' ? 'RECORDING_DIRECT' : 'RECORDING';
    const normalizedSessionType = String(sessionType || 'PACKING').toUpperCase();
    const cleanReturnTracking = String(returnTrackingNumber || '').trim() || null;
    const cleanReturnReason = String(returnReason || '').trim() || null;
    if(connectionType === 'RTSP'){
      if(!cam.RtspUrl) return res.status(400).json({ message:'Camera RTSP chưa có RtspUrl' });
      const cam2Type=String(cam2?.ConnectionType || '').toUpperCase();
      if(cam2 && cam2Type!=='RTSP') return res.status(400).json({ message:'Camera phụ cho ghép server phải là RTSP. Với USB/DIRECT, hãy chọn camera phụ trực tiếp trên trình duyệt.' });
      if(cam2 && !cam2.RtspUrl) return res.status(400).json({ message:'Camera phụ RTSP chưa có RtspUrl' });
      const rec = cam2?.RtspUrl
        ? startCompositeRecording({ sessionId, orderCode, mainRtspUrl: cam.RtspUrl, pipRtspUrl: cam2.RtspUrl })
        : startRecording({ sessionId, orderCode, rtspUrl: cam.RtspUrl });
      const live = startHlsPreview({ sessionId, rtspUrl: cam.RtspUrl });
      videoPath = rec.outPath;
      videoFileName = rec.fileName;
      videoPath2 = rec.outPath2 || null;
      videoFileName2 = rec.fileName2 || null;
      compositeMode = cam2?.RtspUrl ? 'RTSP_PIP_ORIGINAL' : null;
      liveUrl = live.liveUrl;
    }
    await pool.request()
      .input('SessionId',sql.UniqueIdentifier,sessionId)
      .input('OrderId',sql.Int,order.OrderId)
      .input('CameraId',sql.Int,cam.CameraId)
      .input('CameraId2',sql.Int,cam2?.CameraId||null)
      .input('OrderCode',sql.NVarChar,orderCode)
      .input('Status',sql.NVarChar,status)
      .input('VideoPath',sql.NVarChar,videoPath)
      .input('VideoFileName',sql.NVarChar,videoFileName)
      .input('VideoPath2',sql.NVarChar,videoPath2)
      .input('VideoFileName2',sql.NVarChar,videoFileName2)
      .input('CompositeMode',sql.NVarChar,compositeMode)
      .input('QrPayload',sql.NVarChar,cleanReturnTracking || orderCode)
      .input('OperatorName',sql.NVarChar,operatorName||loginUser.fullName||null)
      .input('OperatorUsername',sql.NVarChar,loginUser.username||null)
      .input('OperatorUserId',sql.Int,loginUser.userId||null)
      .input('CustomerName',sql.NVarChar,order.CustomerName||null)
      .input('CustomerPhone',sql.NVarChar,order.Phone||null)
      .input('SessionType',sql.NVarChar,normalizedSessionType)
      .input('ReturnTrackingNumber',sql.NVarChar,cleanReturnTracking)
      .input('ReturnReason',sql.NVarChar,cleanReturnReason)
      .query(`INSERT INTO PackingSessions(SessionId,OrderId,CameraId,CameraId2,OperatorUserId,OrderCode,Status,VideoPath,VideoFileName,VideoPath2,VideoFileName2,CompositeMode,QrPayload,OperatorName,OperatorUsername,CustomerName,CustomerPhone,SessionType,ReturnTrackingNumber,ReturnReason)
              VALUES(@SessionId,@OrderId,@CameraId,@CameraId2,@OperatorUserId,@OrderCode,@Status,@VideoPath,@VideoFileName,@VideoPath2,@VideoFileName2,@CompositeMode,@QrPayload,@OperatorName,@OperatorUsername,@CustomerName,@CustomerPhone,@SessionType,@ReturnTrackingNumber,@ReturnReason)`);

    if(normalizedSessionType === 'RETURN'){
      await pool.request()
        .input('id', sql.Int, order.OrderId)
        .input('ReturnTrackingNumber', sql.NVarChar, cleanReturnTracking)
        .query("UPDATE Orders SET Status='RETURN_INSPECTING', ReturnTrackingNumber=COALESCE(@ReturnTrackingNumber, ReturnTrackingNumber), UpdatedAt=SYSUTCDATETIME() WHERE OrderId=@id");
    } else {
      await pool.request().input('id',sql.Int,order.OrderId).query("UPDATE Orders SET Status='PACKING', UpdatedAt=SYSUTCDATETIME() WHERE OrderId=@id");
    }
    res.json({ sessionId, order, camera: cam, camera2: cam2||null, videoFileName, videoFileName2, connectionType, liveUrl, sessionType: normalizedSessionType, returnTrackingNumber: cleanReturnTracking });
  }catch(e){next(e)}
});


router.post('/pause/:sessionId', async (req,res,next)=>{
  try{
    const pool=await getPool();
    await pool.request().input('SessionId',sql.UniqueIdentifier,req.params.sessionId).query("UPDATE PackingSessions SET Status='PAUSED' WHERE SessionId=@SessionId AND Status IN ('RECORDING','RECORDING_DIRECT')");
    res.json({ ok:true, paused:true, message:'Đã tạm dừng phiên đóng gói. Camera trực tiếp sẽ pause MediaRecorder trên trình duyệt.' });
  }catch(e){next(e)}
});

router.post('/resume/:sessionId', async (req,res,next)=>{
  try{
    const pool=await getPool();
    await pool.request().input('SessionId',sql.UniqueIdentifier,req.params.sessionId).query("UPDATE PackingSessions SET Status=CASE WHEN Status='PAUSED' THEN 'RECORDING' ELSE Status END WHERE SessionId=@SessionId");
    res.json({ ok:true, resumed:true, message:'Đã quay tiếp phiên đóng gói.' });
  }catch(e){next(e)}
});

router.post('/cancel/:sessionId', async (req,res,next)=>{
  try{
    await ensurePackingDualCameraSchema();
    const sessionId=req.params.sessionId;
    const pool=await getPool();
    const rs=await pool.request()
      .input('SessionId',sql.UniqueIdentifier,sessionId)
      .query('SELECT * FROM PackingSessions WHERE SessionId=@SessionId');
    const s=rs.recordset[0];
    if(!s) return res.status(404).json({ message:'Không tìm thấy phiên đóng gói' });
    if(s.Status==='COMPLETED') return res.status(409).json({ message:'Phiên đã hoàn tất nên không thể hủy' });

    const reason=String(req.body?.reason || 'Client không thể bắt đầu quay camera').trim().slice(0,900);
    const [recordingResult, liveResult]=await Promise.all([
      stopRecording(sessionId).catch(error=>({ stopped:false, error:error.message })),
      stopHlsPreview(sessionId,{ cleanup:true }).catch(error=>({ stopped:false, error:error.message }))
    ]);

    const removedFiles=[];
    for(const filePath of [s.VideoPath,s.VideoPath2]){
      try{
        if(removeCancelledVideo(filePath,sessionId)) removedFiles.push(path.basename(filePath));
      }catch(error){
        console.error(`[PACKING][${sessionId}] Không thể xóa video của phiên đã hủy:`,error.message);
      }
    }

    const cancelNote=`Hủy phiên: ${reason}`;
    const transaction=pool.transaction();
    await transaction.begin();
    try{
      await transaction.request()
        .input('SessionId',sql.UniqueIdentifier,sessionId)
        .input('Note',sql.NVarChar(1000),cancelNote)
        .query(`UPDATE PackingSessions
                SET Status='FAILED', CompletedAt=COALESCE(CompletedAt,CURRENT_TIMESTAMP),
                    VideoPath=NULL, VideoFileName=NULL, VideoPath2=NULL, VideoFileName2=NULL,
                    VideoSizeBytes=NULL, VideoSizeBytes2=NULL, CompositeMode=NULL, Note=@Note
                WHERE SessionId=@SessionId AND Status<>'COMPLETED'`);
      await transaction.request()
        .input('OrderId',sql.Int,s.OrderId)
        .input('SessionId',sql.UniqueIdentifier,sessionId)
        .query(`UPDATE Orders
                SET Status='PENDING', UpdatedAt=CURRENT_TIMESTAMP
                WHERE OrderId=@OrderId AND Status='PACKING'
                  AND NOT EXISTS (
                    SELECT 1 FROM PackingSessions activeSession
                    WHERE activeSession.OrderId=Orders.OrderId
                      AND activeSession.SessionId<>@SessionId
                      AND activeSession.Status IN ('RECORDING','RECORDING_DIRECT','PAUSED')
                  )`);
      await transaction.commit();
    }catch(error){
      await transaction.rollback().catch(()=>null);
      throw error;
    }

    console.warn(`[PACKING][${sessionId}] Đã hủy phiên: ${reason}`,{
      recordingStopped:recordingResult.stopped,
      liveStopped:liveResult.stopped,
      removedFiles
    });
    res.json({ cancelled:true, sessionId, status:'FAILED', recordingStopped:!!recordingResult.stopped, liveStopped:!!liveResult.stopped, removedFiles });
  }catch(e){next(e)}
});

router.post('/snapshot/:sessionId', imageUpload.single('image'), async (req,res,next)=>{
  try{
    const sessionId=req.params.sessionId;
    const pool=await getPool();
    const rs=await pool.request().input('SessionId',sql.UniqueIdentifier,sessionId).query(`SELECT ps.*, c.RtspUrl, c.ConnectionType FROM PackingSessions ps LEFT JOIN Cameras c ON ps.CameraId=c.CameraId WHERE ps.SessionId=@SessionId`);
    const s=rs.recordset[0]; if(!s) return res.status(404).json({message:'Session not found'});
    const fileName=buildSnapshotName(s.OrderCode, sessionId);
    let outPath, size;
    if(req.file){
      const saved=saveImageBuffer(req.file.buffer, fileName); outPath=saved.outPath; size=saved.size;
    }else{
      outPath=path.join(getSnapshotDir(), fileName);
      if(!s.RtspUrl) return res.status(400).json({message:'Không có RTSP URL để chụp hình. Với camera trực tiếp, client cần gửi file ảnh.'});
      await captureRtspToJpeg(s.RtspUrl, outPath);
      size=fs.statSync(outPath).size || 0;
    }
    await pool.request()
      .input('SessionId',sql.UniqueIdentifier,sessionId)
      .input('OrderId',sql.Int,s.OrderId)
      .input('OrderCode',sql.NVarChar,s.OrderCode)
      .input('FileName',sql.NVarChar,fileName)
      .input('FilePath',sql.NVarChar,outPath)
      .input('FileSizeBytes',sql.BigInt,size)
      .input('CapturedByUserId',sql.Int,req.user?.userId||null)
      .input('CapturedByName',sql.NVarChar,req.user?.fullName||null)
      .query(`INSERT INTO PackingSnapshots(SessionId,OrderId,OrderCode,FileName,FilePath,FileSizeBytes,CapturedByUserId,CapturedByName) VALUES(@SessionId,@OrderId,@OrderCode,@FileName,@FilePath,@FileSizeBytes,@CapturedByUserId,@CapturedByName)`);
    res.json({ ok:true, fileName, imageUrl:`/snapshots/${fileName}`, size });
  }catch(e){next(e)}
});

router.get('/snapshots/:sessionId', async (req,res,next)=>{
  try{
    const pool=await getPool();
    const rs=await pool.request().input('SessionId',sql.UniqueIdentifier,req.params.sessionId).query('SELECT * FROM PackingSnapshots WHERE SessionId=@SessionId ORDER BY CapturedAt ASC');
    res.json(rs.recordset.map(x=>({...x, imageUrl:`/snapshots/${x.FileName}`})));
  }catch(e){next(e)}
});

router.post('/complete/:sessionId', async (req,res,next)=>{
  try{
    await ensurePackingDualCameraSchema();
    const sessionId=req.params.sessionId;
    const pool=await getPool();
    const rs=await pool.request().input('SessionId',sql.UniqueIdentifier,sessionId).query('SELECT * FROM PackingSessions WHERE SessionId=@SessionId');
    const s=rs.recordset[0]; if(!s) return res.status(404).json({message:'Session not found'});
    const info=await stopRecording(sessionId);
    const mainSize=info.size || (s.VideoPath && fs.existsSync(s.VideoPath) ? fs.statSync(s.VideoPath).size : 0);
    const camera2Size=info.camera2?.size || (s.VideoPath2 && fs.existsSync(s.VideoPath2) ? fs.statSync(s.VideoPath2).size : 0);
    await stopHlsPreview(sessionId, { cleanup:false }).catch(()=>null);
    if(!info.stopped || !mainSize || (s.VideoFileName2 && !camera2Size)){
      console.error(`[PACKING][${sessionId}] FFmpeg không tạo đủ video`,{ reason:info.reason||info.error||'empty output', mainSize, camera2Size, stderr:redactRtspCredentials(info.stderr) });
      await pool.request().input('SessionId',sql.UniqueIdentifier,sessionId).query("UPDATE PackingSessions SET Status='FAILED', CompletedAt=SYSUTCDATETIME() WHERE SessionId=@SessionId");
      return res.status(500).json({ message:s.VideoFileName2 && !camera2Size?'Không lưu được video gốc Camera 2':'Không lưu được video đóng gói' });
    }
    const videoFilePath = s.VideoPath && fs.existsSync(s.VideoPath) ? s.VideoPath : path.join(getVideoDir(), s.VideoFileName);
    const videoDuration = getVideoDurationInSeconds(videoFilePath) ?? info.duration ?? 0;
    await pool.request().input('SessionId',sql.UniqueIdentifier,sessionId).input('VideoSizeBytes',sql.BigInt,mainSize).input('VideoSizeBytes2',sql.BigInt,camera2Size||null).input('DurationSeconds',sql.Int,videoDuration).query("UPDATE PackingSessions SET Status='COMPLETED', CompletedAt=SYSUTCDATETIME(), VideoSizeBytes=@VideoSizeBytes, VideoSizeBytes2=@VideoSizeBytes2, DurationSeconds=@DurationSeconds WHERE SessionId=@SessionId");
    const nextOrderStatus = String(s.SessionType || '').toUpperCase() === 'RETURN' ? 'RETURN_CHECKED' : 'PACKED';
    await pool.request().input('OrderId',sql.Int,s.OrderId).input('Status',sql.NVarChar,nextOrderStatus).query("UPDATE Orders SET Status=@Status, UpdatedAt=SYSUTCDATETIME() WHERE OrderId=@OrderId");
    res.json({ completed:true, ...info, duration:videoDuration, fileName2:s.VideoFileName2||null, videoUrl:`/videos/${s.VideoFileName}`, video2Url:s.VideoFileName2?`/videos/${s.VideoFileName2}`:null });
  }catch(e){next(e)}
});

router.post('/complete-direct/:sessionId', directVideoUpload.fields([{name:'video',maxCount:1},{name:'video2',maxCount:1}]), async (req,res,next)=>{
  try{
    await ensurePackingDualCameraSchema();
    const sessionId=req.params.sessionId;
    const mainFile=req.files?.video?.[0];
    const camera2File=req.files?.video2?.[0] || null;
    if(!mainFile){ cleanupDirectUploads(req); return res.status(400).json({message:'Chưa nhận được file video từ trình duyệt'}); }
    const pool=await getPool();
    const rs=await pool.request().input('SessionId',sql.UniqueIdentifier,sessionId).query('SELECT * FROM PackingSessions WHERE SessionId=@SessionId');
    const s=rs.recordset[0]; if(!s){ cleanupDirectUploads(req); return res.status(404).json({message:'Session not found'}); }
    const ext = mainFile.mimetype?.includes('webm') ? 'webm' : 'mp4';
    const fileName = buildVideoName(s.OrderCode, sessionId, ext);
    const outPath = path.join(getVideoDir(), fileName);
    moveDirectUpload(mainFile.path,outPath);
    const stat = fs.statSync(outPath);
    let fileName2=null, outPath2=null, stat2=null;
    if(camera2File){
      const ext2=camera2File.mimetype?.includes('webm') ? 'webm' : 'mp4';
      fileName2=buildVideoName(`${s.OrderCode}_camera2_original`,sessionId,ext2);
      outPath2=path.join(getVideoDir(),fileName2);
      moveDirectUpload(camera2File.path,outPath2);
      stat2=fs.statSync(outPath2);
    }
    const probedDuration = getVideoDurationInSeconds(outPath);
    const duration = probedDuration != null ? probedDuration : Math.round(Number(req.body.durationSeconds || 0));
    await pool.request()
      .input('SessionId',sql.UniqueIdentifier,sessionId)
      .input('VideoPath',sql.NVarChar,outPath)
      .input('VideoFileName',sql.NVarChar,fileName)
      .input('VideoPath2',sql.NVarChar,outPath2)
      .input('VideoFileName2',sql.NVarChar,fileName2)
      .input('VideoSizeBytes',sql.BigInt,stat.size||0)
      .input('VideoSizeBytes2',sql.BigInt,stat2?.size||null)
      .input('CompositeMode',sql.NVarChar,fileName2?'DIRECT_PIP_ORIGINAL':null)
      .input('DurationSeconds',sql.Int,duration)
      .query("UPDATE PackingSessions SET Status='COMPLETED', CompletedAt=SYSUTCDATETIME(), VideoPath=@VideoPath, VideoFileName=@VideoFileName, VideoPath2=@VideoPath2, VideoFileName2=@VideoFileName2, VideoSizeBytes=@VideoSizeBytes, VideoSizeBytes2=@VideoSizeBytes2, CompositeMode=@CompositeMode, DurationSeconds=@DurationSeconds WHERE SessionId=@SessionId");
    const nextOrderStatus = String(s.SessionType || '').toUpperCase() === 'RETURN' ? 'RETURN_CHECKED' : 'PACKED';
    await pool.request().input('OrderId',sql.Int,s.OrderId).input('Status',sql.NVarChar,nextOrderStatus).query("UPDATE Orders SET Status=@Status, UpdatedAt=SYSUTCDATETIME() WHERE OrderId=@OrderId");
    res.json({ completed:true, stopped:true, outPath, fileName, outPath2, fileName2, size:stat.size||0, size2:stat2?.size||0, duration, videoUrl:`/videos/${fileName}`, video2Url:fileName2?`/videos/${fileName2}`:null });
  }catch(e){ cleanupDirectUploads(req); next(e) }
});

router.post('/cleanup-old-videos', async (req, res, next) => {
  try {
    const days = Math.max(1, Number(req.body?.days || 90));
    const cutoffDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const pool = await getPool();
    const videoDir = path.resolve(getVideoDir());

    // 1. Lấy danh sách các phiên có video đã tạo trước mốc ngày cutoff
    const rs = await pool.request()
      .input('cutoff', sql.DateTime2, cutoffDate)
      .query(`SELECT SessionId, OrderCode, VideoPath, VideoFileName, VideoPath2, VideoFileName2, VideoSizeBytes, VideoSizeBytes2, StartedAt, CompletedAt
              FROM PackingSessions
              WHERE (VideoFileName IS NOT NULL OR VideoFileName2 IS NOT NULL OR VideoPath IS NOT NULL OR VideoPath2 IS NOT NULL)
                AND COALESCE(CompletedAt, StartedAt) < @cutoff`);

    const sessions = rs.recordset || [];
    let deletedFilesCount = 0;
    let freedBytes = 0;
    const handledFiles = new Set();

    // 2. Xóa các file video vật lý tương ứng trên ổ cứng
    for (const s of sessions) {
      const candidates = [
        s.VideoPath && fs.existsSync(s.VideoPath) ? path.resolve(s.VideoPath) : null,
        s.VideoFileName ? path.resolve(path.join(videoDir, s.VideoFileName)) : null,
        s.VideoPath2 && fs.existsSync(s.VideoPath2) ? path.resolve(s.VideoPath2) : null,
        s.VideoFileName2 ? path.resolve(path.join(videoDir, s.VideoFileName2)) : null
      ].filter(Boolean);

      for (const targetFile of candidates) {
        if (handledFiles.has(targetFile)) continue;
        handledFiles.add(targetFile);

        const rel = path.relative(videoDir, targetFile);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;

        try {
          if (fs.existsSync(targetFile) && fs.statSync(targetFile).isFile()) {
            const size = fs.statSync(targetFile).size || 0;
            fs.unlinkSync(targetFile);
            deletedFilesCount++;
            freedBytes += size;
          }
        } catch (fileErr) {
          console.warn(`[Cleanup] Không thể xóa file ${targetFile}:`, fileErr.message);
        }
      }
    }

    // 3. Cập nhật trạng thái trong Database để giao diện không còn trỏ tới file đã xóa
    if (sessions.length > 0) {
      await pool.request()
        .input('cutoff', sql.DateTime2, cutoffDate)
        .query(`UPDATE PackingSessions
                SET VideoPath = NULL,
                    VideoFileName = NULL,
                    VideoPath2 = NULL,
                    VideoFileName2 = NULL,
                    VideoSizeBytes = NULL,
                    VideoSizeBytes2 = NULL,
                    Note = COALESCE(Note || ' ', '') || '[Đã dọn dẹp video > 90 ngày]'
                WHERE (VideoFileName IS NOT NULL OR VideoFileName2 IS NOT NULL OR VideoPath IS NOT NULL OR VideoPath2 IS NOT NULL)
                  AND COALESCE(CompletedAt, StartedAt) < @cutoff`);
    }

    // 4. Quét thêm các file video mồ côi (orphaned files) trong thư mục storage nếu cũ hơn 90 ngày
    try {
      if (fs.existsSync(videoDir)) {
        const diskFiles = fs.readdirSync(videoDir);
        for (const fname of diskFiles) {
          const ext = path.extname(fname).toLowerCase();
          if (['.mp4', '.webm', '.mkv'].includes(ext)) {
            const fpath = path.resolve(path.join(videoDir, fname));
            if (!handledFiles.has(fpath) && fs.existsSync(fpath)) {
              const stat = fs.statSync(fpath);
              if (stat.mtime < cutoffDate) {
                fs.unlinkSync(fpath);
                deletedFilesCount++;
                freedBytes += stat.size || 0;
                handledFiles.add(fpath);
              }
            }
          }
        }
      }
    } catch (orphanErr) {
      console.warn('[Cleanup] Lỗi quét file mồ côi:', orphanErr.message);
    }

    const freedMB = Number((freedBytes / (1024 * 1024)).toFixed(2));
    console.info(`[Cleanup] Đã dọn dẹp ${deletedFilesCount} file video (> ${days} ngày), giải phóng ${freedMB} MB`);

    res.json({
      success: true,
      days,
      cutoffDate,
      deletedSessionsCount: sessions.length,
      deletedFilesCount,
      freedBytes,
      freedMB
    });
  } catch (e) {
    next(e);
  }
});

// Xóa danh sách video & dữ liệu phiên đóng gói (hỗ trợ xóa tất cả, theo mốc ngày hoặc theo danh sách ID)
router.post('/delete-sessions', async (req, res, next) => {
  try {
    const pool = await getPool();
    const rawPool = pool.rawPool || pool;
    const videoDir = path.resolve(getVideoDir());
    const snapshotDir = path.resolve(getSnapshotDir());
    const { sessionIds, scope = 'all', days, deleteFiles = true } = req.body || {};

    let targetSessions = [];

    if (Array.isArray(sessionIds) && sessionIds.length > 0) {
      const placeholders = sessionIds.map((_, i) => `$${i + 1}`).join(',');
      const rs = await rawPool.query(
        `SELECT ps."SessionId", ps."VideoPath", ps."VideoFileName", ps."VideoPath2", ps."VideoFileName2",
                ps."StartedAt", ps."CompletedAt",
                array_agg(sn."FilePath") FILTER (WHERE sn."FilePath" IS NOT NULL) AS "Snapshots"
         FROM "PackingSessions" ps
         LEFT JOIN "PackingSnapshots" sn ON ps."SessionId" = sn."SessionId"
         WHERE ps."SessionId" IN (${placeholders})
         GROUP BY ps."SessionId"`,
        sessionIds
      );
      targetSessions = rs.rows || [];
    } else {
      let cutoffClause = '';
      const params = [];
      let numDays = null;
      if (days && !isNaN(Number(days))) numDays = Number(days);
      else if (scope === '30') numDays = 30;
      else if (scope === '60') numDays = 60;
      else if (scope === '90') numDays = 90;

      if (numDays !== null && numDays > 0) {
        const cutoffDate = new Date(Date.now() - numDays * 24 * 60 * 60 * 1000);
        cutoffClause = 'WHERE COALESCE(ps."CompletedAt", ps."StartedAt") < $1';
        params.push(cutoffDate);
      }

      const rs = await rawPool.query(
        `SELECT ps."SessionId", ps."VideoPath", ps."VideoFileName", ps."VideoPath2", ps."VideoFileName2",
                ps."StartedAt", ps."CompletedAt",
                array_agg(sn."FilePath") FILTER (WHERE sn."FilePath" IS NOT NULL) AS "Snapshots"
         FROM "PackingSessions" ps
         LEFT JOIN "PackingSnapshots" sn ON ps."SessionId" = sn."SessionId"
         ${cutoffClause}
         GROUP BY ps."SessionId"`,
        params
      );
      targetSessions = rs.rows || [];
    }

    if (targetSessions.length === 0) {
      return res.json({ success: true, deletedCount: 0, freedBytes: 0, freedMB: 0 });
    }

    let freedBytes = 0;
    let deletedFilesCount = 0;
    const handledFiles = new Set();

    if (deleteFiles) {
      for (const s of targetSessions) {
        const videoFiles = [
          s.VideoPath && fs.existsSync(s.VideoPath) ? path.resolve(s.VideoPath) : null,
          s.VideoFileName ? path.resolve(path.join(videoDir, s.VideoFileName)) : null,
          s.VideoPath2 && fs.existsSync(s.VideoPath2) ? path.resolve(s.VideoPath2) : null,
          s.VideoFileName2 ? path.resolve(path.join(videoDir, s.VideoFileName2)) : null
        ].filter(Boolean);

        for (const vf of videoFiles) {
          if (handledFiles.has(vf)) continue;
          handledFiles.add(vf);
          const rel = path.relative(videoDir, vf);
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
          try {
            if (fs.existsSync(vf) && fs.statSync(vf).isFile()) {
              const sz = fs.statSync(vf).size || 0;
              fs.unlinkSync(vf);
              freedBytes += sz;
              deletedFilesCount++;
            }
          } catch (_) {}
        }

        const snaps = Array.isArray(s.Snapshots) ? s.Snapshots : [];
        for (const snap of snaps) {
          if (!snap) continue;
          const snapPath = path.resolve(snap);
          if (handledFiles.has(snapPath)) continue;
          handledFiles.add(snapPath);
          try {
            if (fs.existsSync(snapPath) && fs.statSync(snapPath).isFile()) {
              const sz = fs.statSync(snapPath).size || 0;
              fs.unlinkSync(snapPath);
              freedBytes += sz;
              deletedFilesCount++;
            }
          } catch (_) {}
        }
      }
    }

    const idsToDelete = targetSessions.map(s => s.SessionId);
    await rawPool.query(
      `DELETE FROM "PackingSnapshots" WHERE "SessionId" = ANY($1::uuid[])`,
      [idsToDelete]
    );
    const delRes = await rawPool.query(
      `DELETE FROM "PackingSessions" WHERE "SessionId" = ANY($1::uuid[])`,
      [idsToDelete]
    );

    const freedMB = Number((freedBytes / (1024 * 1024)).toFixed(2));
    console.info(`[DeleteSessions] Đã xóa ${delRes.rowCount || idsToDelete.length} phiên video (${freedMB} MB)`);

    res.json({
      success: true,
      deletedCount: delRes.rowCount || idsToDelete.length,
      deletedFilesCount,
      freedBytes,
      freedMB
    });
  } catch (e) {
    next(e);
  }
});

// Chốt dữ liệu ngày: xem trước thống kê các đơn đã quay video trong ngày
router.get('/daily-closing/preview', async (req, res, next) => {
  try {
    const data = await getDailyClosingPreview(req.query.date);
    res.json({ ...data, reportDir: getDailyReportDir() });
  } catch (e) {
    next(e);
  }
});

// Chốt dữ liệu ngày: thống kê, xuất Excel và lưu local
router.post('/daily-closing', async (req, res, next) => {
  try {
    const { date } = req.body || {};
    const result = await closeDailyData({ dateStr: date, user: req.user || null, isAuto: false });
    res.json({
      ok: true,
      message: `Đã chốt dữ liệu ngày ${result.date} (${result.summary.totalOrders} đơn / ${result.summary.totalSessions} clip) và lưu Excel tại ${result.filePath}`,
      ...result,
      reportDir: getDailyReportDir()
    });
  } catch (e) {
    next(e);
  }
});

// Danh sách các lần chốt dữ liệu ngày đã lưu
router.get('/daily-closing/history', async (_req, res, next) => {
  try {
    const rows = await listDailyClosingReports(60);
    res.json({ reportDir: getDailyReportDir(), rows });
  } catch (e) {
    next(e);
  }
});

// Tải file Excel chốt dữ liệu ngày đã lưu local
router.get('/daily-closing/download/:fileName', async (req, res, next) => {
  try {
    const filePath = resolveDailyReportFile(req.params.fileName);
    if (!filePath) return res.status(404).json({ message: 'Không tìm thấy file báo cáo trên máy chủ' });
    res.setHeader('Cache-Control', 'private, no-store');
    res.download(filePath, path.basename(filePath));
  } catch (e) {
    next(e);
  }
});

export default router;
