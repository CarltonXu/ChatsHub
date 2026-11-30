'use strict';
const {workerData,parentPort}=require('node:worker_threads');
require('./wechat-voice').decodeVoice(Buffer.from(workerData)).then(r=>parentPort.postMessage(r),e=>parentPort.postMessage({code:e.message==='voice_format'?e.message:'voice_decode_failed'}));
