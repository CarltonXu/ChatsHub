'use strict';
// This file also loads inside the unpacked scan worker: keep it dependency-free.
const sensitiveTerms=['合同','协议书','身份证','护照','营业执照','发票','转账','收据','银行流水','工资单','病历','诊断报告','invoice','passport','bank statement','contract'];
const sensitiveFile=(value)=>typeof value==='string'&&sensitiveTerms.some(term=>value.toLowerCase().includes(term));
module.exports={sensitiveTerms,sensitiveFile};
